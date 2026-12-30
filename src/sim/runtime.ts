// Pure browser/worker/Node runtime wrapper around Perfwright's perfsim.wasm and MCU runners.
import type { Board, Layout } from '../core/types.ts';
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import { makeCatalog, type PwCatalog } from '../third_party/perfwright/core/doc.mjs';
import { compile, Nano, Python, readHex, readPython, Sketch } from '../third_party/perfwright/core/mcu.mjs';
import { isSimulated, simNetlist, type PwSimNetlist } from '../third_party/perfwright/core/sim.mjs';
import { toSimDoc, type ToSimDocOptions, type ToSimDocResult, useSimTest } from './doc.ts';

useSimTest(isSimulated);

export interface PerfsimLoaded {
  step(seconds: number): void;
  pin(index: number, volts: number, ohms: number): void;
  setSwitch(index: number, closed: boolean): void;
  setResistance(index: number, ohms: number): void;
  volts(): Float64Array;
  currents(itemCount: number): Float64Array;
  time(): number;
}

export interface PerfsimEngine {
  exports: any;
  load(netlistText: string, nodeCount: number): PerfsimLoaded;
}

export async function instantiatePerfsim(wasmBytes: ArrayBuffer | Uint8Array): Promise<PerfsimEngine> {
  const buf = wasmBytes instanceof Uint8Array ? new Uint8Array(wasmBytes) : new Uint8Array(wasmBytes);
  const res = (await WebAssembly.instantiate(buf.buffer, {})) as unknown as WebAssembly.WebAssemblyInstantiatedSource;
  const x: any = res.instance.exports;
  const says = (n: number) => new TextDecoder().decode(new Uint8Array(x.memory.buffer, x.sim_text(), n));

  return {
    exports: x,
    load(netlistText: string, nodeCount: number) {
      const bytes = new TextEncoder().encode(netlistText);
      const addr = x.sim_buffer(bytes.length);
      new Uint8Array(x.memory.buffer, addr, bytes.length).set(bytes);
      const bad = x.sim_load();
      if (bad) throw new Error(`perfsim load failed: ${says(bad)}`);
      const n = Math.max(1, nodeCount) + 1;
      return {
        step(seconds: number) {
          const err = x.sim_step(1, seconds);
          if (err) throw new Error(`perfsim step failed: ${says(err)}`);
        },
        pin(index: number, volts: number, ohms: number) {
          x.sim_pin(index, volts, ohms);
        },
        setSwitch(index: number, closed: boolean) {
          x.sim_switch(index, closed ? 1 : 0);
        },
        setResistance(index: number, ohms: number) {
          x.sim_set(index, ohms);
        },
        volts() {
          return new Float64Array(x.memory.buffer, x.sim_voltages(), n);
        },
        currents(itemCount: number) {
          return new Float64Array(x.memory.buffer, x.sim_currents(), itemCount);
        },
        time() {
          return x.sim_time();
        },
      };
    },
  };
}

export function createCatalog(json: { parts: any[] }): PwCatalog {
  return makeCatalog(json);
}

export interface RunBoardOptions extends ToSimDocOptions {
  /** Sketch source (Arduino C++ or Python/MicroPython). */
  source?: string;
  /** Compiled Intel HEX (Arduino ATmega328P via avr8js). */
  hex?: string;
  /** Initial interactive part states keyed by our partId (e.g. { sw1: 1 } for button pressed) or Perfwright ref. */
  state?: Record<string, any>;
  /** Sensor readings keyed by `${partId}:${knobName}` (e.g. { bme: 23.5 } or { "bme:C": 23.5 }). */
  sensors?: Record<string, number>;
  /** Circuit time to simulate in seconds (default 0.25). */
  seconds?: number;
  /** Wall-clock deadline in ms (default Infinity). */
  deadlineMs?: number;
}

export interface RunBoardResult {
  translated: ToSimDocResult;
  netlist: PwSimNetlist;
  serial: string;
  board: any;
  volts: Float64Array;
  currents: Float64Array;
  /** Item current in mA by our partId (first item of that part, e.g. LED or resistor). */
  partCurrentMa: Record<string, number>;
  /** Node voltage in V by translated net name. */
  netVolts: Record<string, number>;
  simulatedSeconds: number;
  wallMs: number;
}

export function runBoard(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  engine: PerfsimEngine,
  opts: RunBoardOptions = {},
): RunBoardResult {
  const t0 = performance.now();
  const translated = toSimDoc(board, layout, cat, opts);

  // Remap user state keys from our partId -> Perfwright ref
  const pwState: Record<string, any> = {};
  for (const [k, v] of Object.entries(opts.state ?? {})) {
    const colon = k.indexOf(':');
    if (colon >= 0) {
      const pid = k.slice(0, colon);
      const ref = translated.partIdToRef[pid] ?? pid;
      pwState[`${ref}${k.slice(colon)}`] = v;
    } else {
      const ref = translated.partIdToRef[k] ?? k;
      pwState[ref] = v;
    }
  }

  // Determine which MCU ref runs code
  const mcuPart = translated.doc.parts.find(p => boardOf(p.id));
  const runMcu = Boolean(mcuPart && (opts.source !== undefined || opts.hex !== undefined));
  const netlist = simNetlist(translated.doc, cat, pwState, { mcu: runMcu ? mcuPart!.ref : false });

  // Append a 10 kOhm quiescent supply load (0.5 mA @ 5V) at the end of the netlist for each powered I2C/listener/1-wire
  // peripheral so an unwired GND floats up to VCC instead of sticking to 0 V via SPICE Gmin.
  const extraLoads: string[] = [];
  for (const mcu of netlist.mcus) {
    for (const d of [...(mcu.i2c || []), ...(mcu.lines || [])]) {
      if (d.vcc != null && d.gnd != null && d.vcc !== d.gnd) {
        extraLoads.push(`R ${d.vcc} ${d.gnd} 10000`);
      }
    }
  }
  const simText = extraLoads.length ? `${netlist.text}\n${extraLoads.join('\n')}` : netlist.text;

  const maxNode = Math.max(0, ...Object.values(netlist.nodes), ...Object.values(netlist.holes));
  const sim = engine.load(simText, maxNode);

  // Wire sensor callbacks if provided
  const sensorMap: Record<string, number> = {};
  for (const [k, v] of Object.entries(opts.sensors ?? {})) {
    const colon = k.indexOf(':');
    if (colon >= 0) {
      const pid = k.slice(0, colon);
      const ref = translated.partIdToRef[pid] ?? pid;
      sensorMap[`${ref}:${k.slice(colon + 1)}`] = v;
    } else {
      const ref = translated.partIdToRef[k] ?? k;
      sensorMap[ref] = v;
    }
  }
  for (const mcu of netlist.mcus) {
    for (const d of [...(mcu.i2c || []), ...(mcu.lines || []), ...(mcu.listeners || [])]) {
      d.see = (name: string) => sensorMap[`${d.ref}:${name}`];
    }
  }

  let serial = '';
  const decoder = new TextDecoder();
  const onSerial = (b: number) => {
    if (serial.length < 20000) serial += decoder.decode(Uint8Array.of(b), { stream: true });
  };

  let runner: any = null;
  const seconds = opts.seconds ?? 0.25;
  let simulatedSeconds = 0;

  if (runMcu && netlist.mcu) {
    const spec = boardOf(mcuPart!.id)!;
    if (opts.hex !== undefined) {
      const { program } = readHex(opts.hex);
      runner = new Nano(program, sim, netlist.mcu, onSerial);
    } else if (spec.language === 'arduino') {
      const program = compile(opts.source!);
      runner = new Sketch(program, sim, netlist.mcu, onSerial);
    } else {
      const program = readPython(opts.source!, spec.language);
      runner = new Python(program, sim, netlist.mcu, onSerial);
    }
    const deadline = opts.deadlineMs ? performance.now() + opts.deadlineMs : Infinity;
    simulatedSeconds = runner.run(seconds, deadline);
  } else {
    const steps = Math.max(10, Math.round(seconds / 1e-3));
    const dt = seconds / steps;
    for (let i = 0; i < steps; i++) sim.step(dt);
    simulatedSeconds = seconds;
  }

  const volts = new Float64Array(sim.volts());
  const lineCount = netlist.text ? netlist.text.split('\n').length : 0;
  const currents = new Float64Array(sim.currents(lineCount));

  const partCurrentMa: Record<string, number> = {};
  for (const item of netlist.items) {
    const pid = translated.refToPartId[item.ref];
    if (!pid || pid in partCurrentMa) continue;
    if (item.index >= 0 && item.index < currents.length) {
      partCurrentMa[pid] = currents[item.index] * 1000;
    }
  }

  const netVolts: Record<string, number> = {};
  for (const [name, node] of Object.entries(netlist.nodes)) {
    netVolts[name] = volts[node] ?? 0;
  }

  return {
    translated,
    netlist,
    serial,
    board: runner,
    volts,
    currents,
    partCurrentMa,
    netVolts,
    simulatedSeconds,
    wallMs: performance.now() - t0,
  };
}
