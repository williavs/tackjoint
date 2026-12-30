// Live stepping simulation engine implementing SimEngine over Perfwright's perfsim.wasm + MCU runners.
import { check, expandTrails } from '../core/access.ts';
import { padsOwner } from '../core/extras.ts';
import type { Board, Layout } from '../core/types.ts';
import { boardOf, codeName } from '../third_party/perfwright/core/boards.mjs';
import { type PwCatalog, netMap } from '../third_party/perfwright/core/doc.mjs';
import { letterColumn } from '../third_party/perfwright/core/font.mjs';
import { listenerModel } from '../third_party/perfwright/core/listeners.mjs';
import { Nano, Python, Sketch, compile, readHex, readPython } from '../third_party/perfwright/core/mcu.mjs';
import { parseValue } from '../third_party/perfwright/core/names.mjs';
import { type PwSimNetlist, simNetlist } from '../third_party/perfwright/core/sim.mjs';
import type { ToSimDocResult } from './doc.ts';
import {
  type SimAudioChunk,
  type SimBoardReport,
  type SimCodeInput,
  type SimDisplayFrame,
  type SimEngine,
  type SimFault,
  type SimLoadSpec,
  type SimPartState,
  type SimPinState,
  type SimStepResult,
  hashBytes,
  ledColorHex,
  parseCodeError,
} from './engine.ts';
import { EspBoard, type EspEmuRuntime, type EspProfileStats } from './espBoard.ts';
import { type PreparedEspFirmware, espBoardInfoOf, prepareEspFirmware } from './espFirmware.ts';
import { combineFaults, staticSimFaults } from './faults.ts';
import { checkCodeForBoard, inspectBoardForSim } from './inspect.ts';
import { type McuPowerInfo, applyBoardPower, diagnoseUnpoweredMcu } from './power.ts';
import type { PerfsimEngine, PerfsimLoaded } from './runtime.ts';

const MAX_SERIAL_CHARS = 50_000;

function renderOledRgba(device: any): { width: number; height: number; rgba: Uint8ClampedArray } {
  const width = 128;
  const height = 64;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const lit = Boolean(device.lit?.(x, y));
      const o = (y * width + x) * 4;
      if (lit) {
        rgba[o] = 224;
        rgba[o + 1] = 247;
        rgba[o + 2] = 255;
        rgba[o + 3] = 255;
      } else {
        rgba[o] = 11;
        rgba[o + 1] = 15;
        rgba[o + 2] = 20;
        rgba[o + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

function renderLcdRgba(device: any): { width: number; height: number; rgba: Uint8ClampedArray } {
  const lines: string[] = device.lines?.() ?? ['                ', '                '];
  const rows = Math.max(1, lines.length);
  const cols = Math.max(1, lines[0]?.length ?? 16);
  const cellW = 6;
  const cellH = 9;
  const pad = 4;
  const width = cols * cellW + pad * 2;
  const height = rows * cellH + pad * 2;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const lit = Boolean(device.light ?? true);
  const bg: [number, number, number] = lit ? [126, 178, 72] : [58, 74, 48];
  const fg: [number, number, number] = lit ? [24, 40, 18] : [36, 48, 30];
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = bg[0];
    rgba[i * 4 + 1] = bg[1];
    rgba[i * 4 + 2] = bg[2];
    rgba[i * 4 + 3] = 255;
  }
  for (let r = 0; r < rows; r++) {
    const str = lines[r] ?? '';
    for (let c = 0; c < cols; c++) {
      const ch = str.charCodeAt(c) || 32;
      const x0 = pad + c * cellW;
      const y0 = pad + r * cellH;
      for (let cx = 0; cx < 5; cx++) {
        const colBits = letterColumn(ch, cx);
        for (let cy = 0; cy < 7; cy++) {
          if ((colBits >> cy) & 1) {
            const o = ((y0 + cy) * width + (x0 + cx)) * 4;
            rgba[o] = fg[0];
            rgba[o + 1] = fg[1];
            rgba[o + 2] = fg[2];
            rgba[o + 3] = 255;
          }
        }
      }
    }
  }
  return { width, height, rgba };
}

export function renderDotsRgba(device: any): { width: number; height: number; rgba: Uint8ClampedArray } {
  const rows: number[] = device.dots?.() ?? Array(8).fill(0);
  const scale = 8;
  const width = 8 * scale;
  const height = 8 * scale;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const r = Math.floor(y / scale);
      const c = Math.floor(x / scale);
      const dx = (x % scale) - scale / 2 + 0.5;
      const dy = (y % scale) - scale / 2 + 0.5;
      const inDot = dx * dx + dy * dy <= (scale * 0.36) ** 2;
      const on = inDot && Boolean(((rows[r] ?? 0) >> (7 - c)) & 1);
      const o = (y * width + x) * 4;
      rgba[o] = on ? 255 : inDot ? 26 : 18;
      rgba[o + 1] = on ? 42 : inDot ? 18 : 18;
      rgba[o + 2] = on ? 42 : inDot ? 20 : 20;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}

export function renderDigitsRgba(device: any): { width: number; height: number; rgba: Uint8ClampedArray } {
  const segs: number[] = device.segments?.() ?? [0, 0, 0, 0];
  const width = 96;
  const height = 36;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 16;
    rgba[i * 4 + 1] = 18;
    rgba[i * 4 + 2] = 22;
    rgba[i * 4 + 3] = 255;
  }
  const rect = (x0: number, y0: number, w: number, h: number, on: boolean) => {
    const col = on ? [255, 62, 54] : [24, 20, 22];
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        if (x < 0 || x >= width || y < 0 || y >= height) continue;
        const o = (y * width + x) * 4;
        rgba[o] = col[0];
        rgba[o + 1] = col[1];
        rgba[o + 2] = col[2];
        rgba[o + 3] = 255;
      }
    }
  };
  const digitX = [7, 27, 54, 74];
  const oy = 5;
  const bars: readonly [number, number, number, number, number][] = [
    [2, 0, 11, 3, 1], [12, 2, 3, 11, 2], [12, 13, 3, 11, 4], [2, 23, 11, 3, 8],
    [0, 13, 3, 11, 16], [0, 2, 3, 11, 32], [2, 12, 11, 3, 64],
  ];
  for (const pass of [false, true]) {
    for (let d = 0; d < Math.min(4, segs.length); d++) {
      const b = segs[d] ?? 0, ox = digitX[d];
      for (const [dx, dy, w, h, bit] of bars) if (Boolean(b & bit) === pass) rect(ox + dx, oy + dy, w, h, pass);
    }
  }
  if ((segs[1] ?? 0) & 0x80) {
    rect(46, oy + 7, 3, 3, true);
    rect(46, oy + 16, 3, 3, true);
  }
  return { width, height, rgba };
}

export function renderStripRgba(device: any): { width: number; height: number; rgba: Uint8ClampedArray } {
  const cols: any[] = device.colours ?? device.leds ?? [];
  const n = Math.max(1, cols.length), cell = 8, width = n * cell, height = cell;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < n; i++) {
    const entry = cols[i];
    const [r, g, b] = Array.isArray(entry)
      ? [entry[0] ?? 0, entry[1] ?? 0, entry[2] ?? 0]
      : typeof entry === 'number'
        ? [(entry >> 16) & 255, (entry >> 8) & 255, entry & 255]
        : [0, 0, 0];
    const lit = r > 0 || g > 0 || b > 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < cell; x++) {
        const sq = x >= 1 && x < cell - 1 && y >= 1 && y < cell - 1;
        const o = (y * width + i * cell + x) * 4;
        rgba[o] = sq ? (lit ? r : 36) : 0;
        rgba[o + 1] = sq ? (lit ? g : 38) : 0;
        rgba[o + 2] = sq ? (lit ? b : 40) : 0;
        rgba[o + 3] = sq ? 255 : 0;
      }
    }
  }
  return { width, height, rgba };
}

function renderDarkRgba(kind: SimDisplayFrame['kind'], width: number, height: number): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (kind === 'strip') return rgba;
  const bg: [number, number, number] =
    kind === 'lcd'
      ? [58, 74, 48]
      : kind === 'dots'
        ? [18, 18, 20]
        : kind === 'digits'
          ? [16, 18, 22]
          : [11, 15, 20];
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = bg[0];
    rgba[i * 4 + 1] = bg[1];
    rgba[i * 4 + 2] = bg[2];
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function looksLikeReadsSerial(code?: SimCodeInput | null): boolean {
  if (!code) return false;
  if ((code.bytes && code.bytes.length > 0) || (code.files && code.files.length > 0)) return true;
  if (!code.text) return false;
  return /\bSerial\.(available|read|readString|parseInt|parseFloat)\b|\bsys\.stdin\b|\binput\s*\(/.test(code.text);
}

export class PerfwrightSimEngine implements SimEngine {
  private cat: PwCatalog;
  private wasm: PerfsimEngine;
  private espRuntime: EspEmuRuntime | null = null;
  private board: Board | null = null;
  private layout: Layout | null = null;
  private report: SimBoardReport | null = null;
  private translated: ToSimDocResult | null = null;
  private netlist: PwSimNetlist | null = null;
  private sim: PerfsimLoaded | null = null;
  private runner: any = null;
  private staticFaults: SimFault[] = [];
  private latestFaults: SimFault[] = [];
  private latestPins: SimPinState[] = [];
  private pwPinToOur = new Map<string, string>();
  private mcuCodeRefs = new Map<string, string[]>();
  private burnedParts = new Set<string>();
  private inputState: Record<string, number> = {};
  private sensorValues: Record<string, number> = {};
  private displayVersions = new Map<
    string,
    { version: number; rawVer: number; hash: string; width: number; height: number; kind: SimDisplayFrame['kind']; dark: boolean }
  >();
  private displaySeq = 0;
  private simLines: string[] = [];
  private primaryMcuPower: McuPowerInfo | null = null;
  private mcuPowered = true;
  private mcuPinIndices = new Set<number>();
  private mcuPinRequests = new Map<number, { volts: number; ohms: number }>();
  private lastRailV = 0;
  private simProxy: {
    step(seconds: number): void;
    pin(index: number, volts: number, ohms: number): void;
    volts(): Float64Array;
    currents(n: number): Float64Array;
  } | null = null;
  private compiledCode:
    | { kind: 'hex' | 'ino' | 'py'; program: any }
    | { kind: 'bin'; prepared: PreparedEspFirmware; psramBytes?: number }
    | null = null;
  private onSerialCb: ((b: number) => void) | null = null;
  private lineCount = 0;
  private running = false;
  private paused = false;
  private stopped = false;
  private crashed: { message: string; line?: number } | undefined;
  private simTime = 0;
  private serialAll = '';
  private serialPending = '';
  private decoder = new TextDecoder();
  private readsSerial = false;
  private holeNodeMap = new Map<string, number>(); // our holeId -> sim node index
  private pinNodeMap = new Map<string, number>(); // "partId.pinName" -> sim node index
  private pinCompMap = new Map<string, string>(); // "partId.pinName" -> connected component root
  private pinJoinedMap = new Map<string, string[]>(); // "partId.pinName" -> readable connected part labels
  private audioNote: string | null = null;

  // PWM / step-average accumulators for LEDs (reset each step() call)
  private ledItems: { partId: string; index: number; color: string; channel?: 'r' | 'g' | 'b' }[] = [];
  private ledCurrentSum = new Float64Array(0);
  private ledCurrentPeak = new Float64Array(0);
  private ledPulsedBefore: boolean[] = [];
  private stepDtAccum = 0;

  constructor(cat: PwCatalog, wasm: PerfsimEngine, espRuntime: EspEmuRuntime | null = null) {
    this.cat = cat;
    this.wasm = wasm;
    this.espRuntime = espRuntime;
  }

  setEspRuntime(runtime: EspEmuRuntime): void {
    this.espRuntime = runtime;
  }

  getEspProfile(): EspProfileStats | null {
    return this.runner instanceof EspBoard ? this.runner.profile : null;
  }

  getReport(): SimBoardReport | null {
    return this.report;
  }

  load(spec: SimLoadSpec): void {
    this.dispose();
    this.board = spec.board;
    this.layout = spec.layout;
    this.burnedParts.clear();
    this.inputState = {};
    this.sensorValues = {};
    this.displayVersions.clear();
    this.displaySeq = 0;
    this.simLines = [];
    this.primaryMcuPower = null;
    this.mcuPowered = true;
    this.mcuPinIndices.clear();
    this.mcuPinRequests.clear();
    this.lastRailV = 0;
    this.simProxy = null;
    this.compiledCode = null;
    this.onSerialCb = null;
    this.serialAll = '';
    this.serialPending = '';
    this.simTime = 0;
    this.running = false;
    this.paused = false;
    this.stopped = false;
    this.crashed = undefined;
    this.audioNote = null;
    this.readsSerial = looksLikeReadsSerial(spec.code);

    const { report, translated } = inspectBoardForSim(spec.board, spec.layout, this.cat, {
      power: spec.power,
      supplyVolts: spec.supplyVolts,
      values: spec.values,
    });
    this.report = report;
    this.translated = translated;
    if (translated.padNotes.length) report.missingNotes.push(...translated.padNotes);

    // Initialize default control/sensor values
    for (const ctl of report.controls) {
      if (ctl.kind === 'sensor' && ctl.knob) {
        const ref = translated.partIdToRef[ctl.partId] ?? ctl.partId;
        this.sensorValues[`${ref}:${ctl.knob}`] = ctl.value;
      } else if (ctl.kind === 'pot') {
        this.inputState[ctl.id] = ctl.value / 100;
      } else {
        this.inputState[ctl.id] = ctl.value;
      }
    }

    // Validate code before compiling if board has MCU
    const check = checkCodeForBoard(report, spec.code);
    if (!check.ok) {
      const err: Error & { line?: number } = new Error(check.error || 'Could not run code.');
      if (check.line !== undefined) err.line = check.line;
      throw err;
    }

    const pwState: Record<string, any> = {};
    for (const [k, v] of Object.entries(this.inputState)) {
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

    const mcuParts = translated.doc.parts.filter(p => boardOf(p.id));
    const mcuPart = mcuParts[0];
    const hasCodePayload = Boolean(
      spec.code &&
        ((spec.code.bytes && spec.code.bytes.length > 0) ||
          (spec.code.files && spec.code.files.length > 0) ||
          (spec.code.text ?? '').trim().length > 0),
    );
    const runMcu = Boolean(mcuPart && hasCodePayload);
    const mcuArg = runMcu ? (mcuParts.length > 1 ? mcuParts.map(p => p.ref) : mcuPart!.ref) : false;
    const netlist = simNetlist(translated.doc, translated.cat, pwState, { mcu: mcuArg });
    this.netlist = netlist;

    // Post-process netlist for real MCU power (remove phantom USB rail V sources when not USB-powered, add regulators & own load)
    const poweredNet = applyBoardPower(netlist, translated, spec.board, translated.cat, {
      selectedPower: report.selectedPower,
      supplyVolts: spec.supplyVolts,
    });
    this.primaryMcuPower = poweredNet.primaryMcu;
    this.mcuPowered = this.primaryMcuPower ? false : true;

    // Quiescent load for powered I2C/1-wire/listener peripherals so unwired GND floats cleanly
    const extraLoads: string[] = [];
    for (const mcu of netlist.mcus) {
      for (const d of [...(mcu.i2c || []), ...(mcu.lines || [])]) {
        if (d.vcc != null && d.gnd != null && d.vcc !== d.gnd) {
          extraLoads.push(`R ${d.vcc} ${d.gnd} 10000`);
        }
      }
    }
    const finalLines = extraLoads.length ? [...poweredNet.lines, ...extraLoads] : poweredNet.lines;
    this.simLines = finalLines;
    this.lineCount = finalLines.length;
    const simText = finalLines.join('\n');

    const maxNode = Math.max(0, ...Object.values(netlist.nodes), ...Object.values(netlist.holes));
    const rawSim = this.wasm.load(simText, maxNode);
    this.sim = rawSim;

    for (const p of netlist.mcu?.pins ?? []) {
      this.mcuPinIndices.add(p.index);
    }

    // Prepare LED current accumulators
    this.ledItems = [];
    for (const item of netlist.items) {
      if (item.kind !== 'led') continue;
      const pid = translated.refToPartId[item.ref];
      if (!pid) continue;
      const part = spec.board.parts[pid];
      const rep = translated.parts[pid];
      const color = ledColorHex(`${rep?.value ?? ''} ${part?.value ?? ''} ${part?.label ?? ''}`);
      this.ledItems.push({ partId: pid, index: item.index, color });
    }
    this.ledCurrentSum = new Float64Array(this.ledItems.length);
    this.ledCurrentPeak = new Float64Array(this.ledItems.length);

    // Build wrapper around sim.step so every sub-step accumulates exact PWM-averaged LED current,
    // clamps output pins to the real main rail, and cuts out cleanly on brown-out.
    const self = this;
    const simProxy = {
      step(seconds: number) {
        self.stepAnalog(seconds);
        if (self.primaryMcuPower && self.mcuPowered) {
          const vRail = self.currentMainRailVolts();
          const offV = self.primaryMcuPower.spec.minV - 0.05;
          if (vRail < offV) {
            self.mcuPowered = false;
            if (self.runner) self.runner.paused = true;
            self.releaseAllMcuPins();
            self.ledCurrentSum.fill(0);
            self.ledCurrentPeak.fill(0);
            self.stepDtAccum = 0;
          } else if (Math.abs(vRail - self.lastRailV) > 0.05) {
            self.lastRailV = vRail;
            for (const [idx, req] of self.mcuPinRequests) {
              if (req.volts > 0 && req.ohms < 1e8) {
                rawSim.pin(idx, Math.max(0, Math.min(req.volts, vRail)), req.ohms);
              }
            }
          }
        }
      },
      pin(index: number, volts: number, ohms: number) {
        if (self.mcuPinIndices.has(index)) {
          if (!self.mcuPowered) {
            rawSim.pin(index, 0, 1e9);
            return;
          }
          self.mcuPinRequests.set(index, { volts, ohms });
          const vRail = self.currentMainRailVolts();
          rawSim.pin(index, Math.max(0, Math.min(volts, vRail)), ohms);
        } else {
          rawSim.pin(index, volts, ohms);
        }
      },
      volts() {
        return rawSim.volts();
      },
      currents(n: number) {
        return rawSim.currents(n);
      },
    };
    this.simProxy = simProxy;

    // Wire sensor callbacks + sonar callbacks
    for (const mcu of netlist.mcus) {
      for (const d of [...(mcu.i2c || []), ...(mcu.lines || []), ...(mcu.listeners || [])]) {
        d.see = (name: string) => this.sensorValues[`${d.ref}:${name}`];
      }
      for (const s of mcu.sonars || []) {
        s.cm = () => this.sensorValues[`${s.ref}:cm`] ?? 50;
      }
    }

    // Build hole -> sim node & pin -> sim node lookup maps for instant wire/pin coloring
    this.buildTopologyMaps(spec.board, spec.layout, translated, netlist);

    // Static faults (Perfwright limits + erc + cause + explain)
    this.staticFaults = staticSimFaults(spec.board, spec.layout, translated, translated.cat);
    this.latestFaults = this.staticFaults.slice();

    // Pre-compile program; runner is instantiated once the MCU main rail reaches operating voltage
    const onSerial = (b: number) => {
      const ch = this.decoder.decode(Uint8Array.of(b), { stream: true });
      if (this.serialAll.length < MAX_SERIAL_CHARS) this.serialAll += ch;
      this.serialPending += ch;
    };
    this.onSerialCb = onSerial;

    if (runMcu && netlist.mcu && mcuPart && spec.code) {
      if (check.kind === 'bin') {
        if (!this.espRuntime) {
          throw new Error('ESP32 emulator runtime is not loaded yet.');
        }
        const part = report.mcuPartId ? spec.board.parts[report.mcuPartId] : undefined;
        const boardInfo = espBoardInfoOf(part?.kind === 'onboard' ? part.source : undefined, mcuPart.id);
        const prepared = prepareEspFirmware(
          { name: spec.code.name, bytes: spec.code.bytes, files: spec.code.files },
          boardInfo?.chip ?? null,
        );
        this.compiledCode = { kind: 'bin', prepared, psramBytes: boardInfo?.psramBytes };
        report.mcuLanguage = 'firmware';
      } else if (check.kind === 'hex') {
        const { program } = readHex(spec.code.text ?? '');
        this.compiledCode = { kind: 'hex', program };
        report.mcuLanguage = 'firmware';
      } else if (check.kind === 'ino') {
        const program = compile(spec.code.text ?? '');
        this.compiledCode = { kind: 'ino', program };
        report.mcuLanguage = 'arduino';
      } else if (check.kind === 'py') {
        const lang = boardOf(mcuPart.id)?.language ?? 'micropython';
        const program = readPython(spec.code.text ?? '', lang);
        this.compiledCode = { kind: 'py', program };
        report.mcuLanguage = lang;
      }
    }
    this.runner = null;
  }

  private currentMainRailVolts(): number {
    if (!this.sim || !this.primaryMcuPower) return 5;
    const v = this.sim.volts();
    return Math.max(0, (v[this.primaryMcuPower.mainNode] ?? 0) - (v[this.primaryMcuPower.gndNode] ?? 0));
  }

  private releaseAllMcuPins(): void {
    if (!this.sim || !this.netlist?.mcu) return;
    for (const p of this.netlist.mcu.pins ?? []) this.sim.pin(p.index, 0, 1e9);
    for (const s of this.netlist.mcu.sonars ?? []) this.sim.pin(s.index, 0, 1e9);
    for (const l of this.netlist.mcu.lines ?? []) this.sim.pin(l.index, 0, 1e9);
    for (const d of [...(this.netlist.mcu.i2c ?? []), ...(this.netlist.mcu.listeners ?? [])]) {
      for (const idx of Object.values(d.drives ?? {})) this.sim.pin(idx as number, 0, 1e9);
    }
    this.mcuPinRequests.clear();
  }

  private createRunner(): void {
    if (!this.compiledCode || !this.simProxy || !this.netlist?.mcu || !this.onSerialCb) return;
    this.runner?.dispose?.();
    if (this.compiledCode.kind === 'bin') {
      if (!this.espRuntime) throw new Error('ESP32 emulator runtime is not loaded yet.');
      this.runner = new EspBoard(
        {
          chip: this.compiledCode.prepared.chip,
          flashImage: this.compiledCode.prepared.flashImage,
          psramBytes: this.compiledCode.psramBytes,
          runtime: this.espRuntime,
        },
        this.simProxy,
        this.netlist.mcu,
        this.onSerialCb,
      );
    } else if (this.compiledCode.kind === 'hex') {
      this.runner = new Nano(this.compiledCode.program, this.simProxy, this.netlist.mcu, this.onSerialCb);
    } else if (this.compiledCode.kind === 'ino') {
      this.runner = new Sketch(this.compiledCode.program, this.simProxy, this.netlist.mcu, this.onSerialCb);
    } else {
      this.runner = new Python(this.compiledCode.program, this.simProxy, this.netlist.mcu, this.onSerialCb);
    }
  }

  private stepAnalog(seconds: number): void {
    if (!this.sim || seconds <= 0) return;
    this.sim.step(seconds);
    if (this.ledItems.length > 0) {
      const cur = this.sim.currents(this.lineCount);
      for (let i = 0; i < this.ledItems.length; i++) {
        const idx = this.ledItems[i].index;
        if (idx >= 0 && idx < cur.length) {
          const amps = Math.max(0, cur[idx]);
          this.ledCurrentSum[i] += amps * seconds;
          if (amps > this.ledCurrentPeak[i]) this.ledCurrentPeak[i] = amps;
        }
      }
      this.stepDtAccum += seconds;
    }
  }

  private buildTopologyMaps(board: Board, layout: Layout, translated: ToSimDocResult, netlist: PwSimNetlist): void {
    this.holeNodeMap.clear();
    this.pinNodeMap.clear();
    this.pinCompMap.clear();
    this.pinJoinedMap.clear();
    this.pwPinToOur.clear();
    this.mcuCodeRefs.clear();

    const expanded = expandTrails(board, layout);
    const chk = check(board, layout);
    const nm = netMap(translated.doc);

    // Map each translated pinRef -> sim node (including pads_of parts via their owner's ref)
    const groupNode = new Map<string, number>();
    for (const [partId, rep] of Object.entries(translated.parts)) {
      const ownerId = padsOwner(board, partId);
      const ref = rep.ref ?? (ownerId ? translated.partIdToRef[ownerId] : null);
      if (!ref) continue;
      for (const [ourPin, pwNum] of Object.entries(rep.pinMap)) {
        const pwPin = `${ref}.${pwNum}`;
        const pwNet = nm.get(pwPin);
        const node = (pwNet !== undefined ? netlist.nodes[pwNet] : undefined) ?? netlist.holes[pwPin];
        if (node === undefined) continue;
        const pinRef = `${partId}.${ourPin}`;
        this.pinNodeMap.set(pinRef, node);
        const holeOrPost = chk.pinToNode.get(pinRef);
        if (holeOrPost) {
          groupNode.set(chk.find(holeOrPost), node);
          if (!holeOrPost.includes('.')) this.holeNodeMap.set(holeOrPost, node);
        }
      }
    }

    // Map all wire holes (including intermediate solder-trail pads) to their connected group's sim node
    for (const w of expanded.wires ?? []) {
      const root = chk.find(w.a);
      const node = groupNode.get(root);
      if (node === undefined) continue;
      for (const h of [w.a, ...(w.via ?? []), w.b]) {
        if (!h.includes('.')) this.holeNodeMap.set(h, node);
      }
    }

    // Map every physical pin (including unmatched/custom parts) to its component root and any shared sim node
    for (const [pinRef, holeOrPost] of chk.pinToNode) {
      const root = chk.find(holeOrPost);
      this.pinCompMap.set(pinRef, root);
      const node = groupNode.get(root);
      if (node !== undefined && !this.pinNodeMap.has(pinRef)) this.pinNodeMap.set(pinRef, node);
    }

    // Build human-readable "joined to" list per pinRef from all wired components
    const rootOwner = (id: string) => padsOwner(board, id) ?? id;
    for (const meta of chk.compMeta.values()) {
      const pinRefs: string[] = meta.pins ?? [];
      for (const pr of pinRefs) {
        const pid = pr.slice(0, pr.indexOf('.'));
        const others: string[] = [];
        for (const other of pinRefs) {
          if (other === pr) continue;
          const opid = other.slice(0, other.indexOf('.'));
          if (rootOwner(opid) === rootOwner(pid)) continue;
          const oLabel = board.parts[opid]?.label ?? opid;
          const opin = other.slice(other.indexOf('.') + 1);
          const tag = `${oLabel} ${opin}`;
          if (!others.includes(tag)) others.push(tag);
        }
        this.pinJoinedMap.set(pr, others);
      }
    }

    // Map controller code pin names (e.g. GP14) -> display pin name and all physical pinRefs (header + pads_of)
    const mcuId = this.report?.mcuPartId, mcuRep = mcuId ? translated.parts[mcuId] : undefined;
    const mcuDef = mcuRep?.matchedId ? translated.cat.get(mcuRep.matchedId) : undefined;
    if (mcuId && mcuRep?.matchedId && mcuDef) {
      for (const pid of [mcuId, ...Object.keys(translated.parts).filter(k => padsOwner(board, k) === mcuId)]) {
        for (const [ourPin, pwNum] of Object.entries(translated.parts[pid].pinMap)) {
          const q = mcuDef.pins.find(x => x.n === pwNum);
          if (!q) continue;
          for (const key of new Set([codeName(mcuRep.matchedId, q.name), q.name])) {
            if (!this.pwPinToOur.has(key)) this.pwPinToOur.set(key, ourPin);
            const list = this.mcuCodeRefs.get(key) ?? [], ref = `${pid}.${ourPin}`;
            if (!list.includes(ref)) list.push(ref);
            this.mcuCodeRefs.set(key, list);
          }
        }
      }
    }
  }

  start(): void {
    if (!this.sim || this.stopped) return;
    this.running = true;
    this.paused = false;
    // Settle initial operating point at t=0 (100 us charges decoupling caps through closed switches without shifting loop timing)
    if (this.simTime === 0 && this.primaryMcuPower && !this.mcuPowered) {
      this.sim.step(1e-4);
      const vRail = this.currentMainRailVolts();
      if (vRail >= this.primaryMcuPower.spec.minV + 0.05) {
        this.mcuPowered = true;
        this.lastRailV = vRail;
        if (this.compiledCode) this.createRunner();
      }
    }
  }

  pause(): void {
    this.paused = true;
  }

  setInput(controlId: string, value: number): void {
    this.inputState[controlId] = value;
    if (!this.sim || !this.netlist || !this.translated) return;

    const colon = controlId.indexOf(':');
    const partId = colon >= 0 ? controlId.slice(0, colon) : controlId;
    const sub = colon >= 0 ? controlId.slice(colon + 1) : null;
    const ref = this.translated.partIdToRef[partId];
    if (!ref) return;

    const rep = this.translated.parts[partId];
    const matchedId = rep?.matchedId ?? '';

    for (const item of this.netlist.items) {
      if (item.ref !== ref) continue;
      if (item.kind === 'button') {
        this.sim.setSwitch(item.index, Boolean(value));
      } else if (item.kind === 'spdt') {
        const side = value ? 1 : 0;
        this.sim.setSwitch(item.index, side === 0);
        this.sim.setSwitch(item.index + 1, side === 1);
      } else if (item.kind === 'dip' && sub !== null && String(item.way) === sub) {
        this.sim.setSwitch(item.index, Boolean(value));
      } else if (item.kind === 'pot') {
        const total = parseValue(rep?.value, 10000);
        const x = Math.min(0.999, Math.max(0.001, value));
        this.sim.setResistance(item.index, total * x);
        this.sim.setResistance(item.index + 1, total * (1 - x));
      } else if (item.kind === 'sensor' && /^(thermistor|ldr|gl5528|ntc)/.test(matchedId)) {
        this.sim.setResistance(item.index, Math.max(10, value));
      } else if (item.kind === 'thermometer' && typeof item.of === 'function') {
        this.sim.pin(item.index, item.of(value), 100);
      }
    }
    this.runner?.invalidateEdgeNets?.();
  }

  setSensor(partId: string, knob: string, value: number): void {
    const ref = this.translated?.partIdToRef[partId] ?? partId;
    this.sensorValues[`${ref}:${knob}`] = value;
  }

  sendSerial(text: string): void {
    if (this.runner && typeof this.runner.send === 'function') {
      this.runner.send(text);
    }
  }

  step(dtSeconds: number, deadlineMs = 24): SimStepResult {
    if (!this.sim || !this.board || !this.layout || !this.report || !this.translated || !this.netlist) {
      throw new Error('Simulation engine not loaded.');
    }

    const wall0 = performance.now();
    this.ledCurrentSum.fill(0);
    this.ledCurrentPeak.fill(0);
    this.stepDtAccum = 0;

    let doneSec = 0;
    if (this.running && !this.paused && !this.stopped) {
      try {
        const deadline = wall0 + Math.max(4, deadlineMs);
        let remaining = dtSeconds;
        while (remaining > 1e-6 && !this.stopped) {
          if (this.primaryMcuPower && this.compiledCode) {
            if (this.mcuPowered && this.runner) {
              const chunkDone = this.runner.run(remaining, deadline);
              doneSec += chunkDone;
              this.simTime += chunkDone;
              remaining -= chunkDone;
              if (!this.mcuPowered) {
                this.runner?.dispose?.();
                this.runner = null;
                this.releaseAllMcuPins();
                continue;
              }
              if (chunkDone <= 0 || performance.now() > deadline) break;
            } else {
              const chunk = Math.min(remaining, 0.001);
              this.stepAnalog(chunk);
              doneSec += chunk;
              this.simTime += chunk;
              remaining -= chunk;
              const vRail = this.currentMainRailVolts();
              const onV = this.primaryMcuPower.spec.minV + 0.05;
              if (vRail >= onV) {
                this.mcuPowered = true;
                this.lastRailV = vRail;
                this.createRunner();
              }
              if (performance.now() > deadline) break;
            }
          } else {
            const subSteps = Math.max(4, Math.min(20, Math.round(remaining / 1e-3)));
            const subDt = remaining / subSteps;
            for (let i = 0; i < subSteps; i++) this.stepAnalog(subDt);
            doneSec += remaining;
            this.simTime += remaining;
            remaining = 0;
            if (this.primaryMcuPower) {
              const vRail = this.currentMainRailVolts();
              this.mcuPowered = this.mcuPowered
                ? vRail >= this.primaryMcuPower.spec.minV - 0.05
                : vRail >= this.primaryMcuPower.spec.minV + 0.05;
            }
          }
        }
      } catch (err) {
        this.crashed = parseCodeError(err);
        this.stopped = true;
        this.running = false;
      }
    }

    const wallMs = Math.max(0.1, performance.now() - wall0);
    const speed = doneSec > 0 ? doneSec / (wallMs / 1000) : 1;

    const volts = this.sim.volts();
    const currents = this.sim.currents(this.lineCount);

    // Net, hole, and pin voltages
    const netVolts: Record<string, number> = {};
    for (const [name, node] of Object.entries(this.netlist.nodes)) {
      netVolts[name] = +(volts[node] ?? 0).toFixed(3);
    }
    const holeVolts: Record<string, number> = {};
    for (const [holeId, node] of this.holeNodeMap) {
      holeVolts[holeId] = +(volts[node] ?? 0).toFixed(3);
    }
    const pinVolts: Record<string, number> = {};
    for (const [pinRef, node] of this.pinNodeMap) {
      pinVolts[pinRef] = +(volts[node] ?? 0).toFixed(3);
    }

    // Build MCU "pins in use" list + per-pin current check
    const pinsOut: SimPinState[] = [];
    const mcuPinCurrentMa: Record<string, { codePin: string; mA: number; limitMa: number; highV: number }> = {};
    const mcuPartId = this.report.mcuPartId;
    if (mcuPartId && this.netlist.mcu) {
      const mcuRep = this.translated.parts[mcuPartId];
      const spec = mcuRep?.matchedId ? boardOf(mcuRep.matchedId) : undefined;
      const gndNode = this.netlist.mcu.gnd ?? 0;
      const gndV = volts[gndNode] ?? 0;

      for (const mp of this.netlist.mcu.pins ?? []) {
        if (mp.used === false) continue;
        const ourPin = this.pwPinToOur.get(mp.name) ?? mp.name;
        const v = +((volts[mp.node] ?? 0) - gndV).toFixed(2);
        const joinedTo = this.mcuJoined(mp.name);
        pinsOut.push({
          partId: mcuPartId,
          pinName: ourPin,
          codePin: mp.name,
          joinedTo,
          volts: v,
        });
        if (spec && mp.index >= 0 && mp.index < currents.length) {
          const mA = Math.abs(currents[mp.index]) * 1000;
          mcuPinCurrentMa[mp.name] = {
            codePin: mp.name,
            mA,
            limitMa: (spec as any).each ?? 20,
            highV: spec.high,
          };
        }
      }
    }
    this.latestPins = pinsOut;

    // Part states (LEDs with PWM average, buttons/switches, servos, motors, steppers, buzzers)
    const parts: Record<string, SimPartState> = {};
    const partCurrentMa: Record<string, number> = {};

    // LEDs
    for (let i = 0; i < this.ledItems.length; i++) {
      const item = this.ledItems[i];
      const avgAmps =
        this.stepDtAccum > 0
          ? this.ledCurrentSum[i] / this.stepDtAccum
          : item.index >= 0 && item.index < currents.length
            ? Math.max(0, currents[item.index])
            : 0;
      const peakAmps = Math.max(avgAmps, this.ledCurrentPeak[i]);
      const avgMa = avgAmps * 1000;
      const peakMa = peakAmps * 1000;
      partCurrentMa[item.partId] = Math.max(partCurrentMa[item.partId] ?? 0, peakMa);
      // 15 mA -> full brightness 1.0, perceptual curve so dim PWM is visible
      const linear = Math.max(0, Math.min(1, avgMa / 12));
      // A light dimmed by fast pulses to 1-2 % still glows on the bench: full-current pulses, tiny average.
      // Leakage (tiny average, tiny peak) stays dark.
      // Two steps running, so the one step in which a light switches off does not count as a pulse.
      const pulsing = peakMa > 1 && avgMa > 0.02 && linear <= 0.005, pulsed = pulsing && this.ledPulsedBefore[i] === true;
      this.ledPulsedBefore[i] = pulsing;
      const brightness = linear > 0.005 || pulsed ? Math.min(1, Math.max(pulsed ? 0.05 : 0, Math.pow(linear, 0.72))) : 0;
      parts[item.partId] = {
        ...parts[item.partId],
        led: {
          brightness: +brightness.toFixed(3),
          currentMa: +avgMa.toFixed(2),
          color: item.color,
          burned: this.burnedParts.has(item.partId),
        },
        burned: this.burnedParts.has(item.partId),
      };
    }

    // Buttons & switches
    for (const ctl of this.report.controls) {
      if (ctl.kind === 'button') {
        parts[ctl.partId] = { ...parts[ctl.partId], pressed: Boolean(this.inputState[ctl.id]) };
      } else if (ctl.kind === 'switch' && ctl.way === undefined) {
        parts[ctl.partId] = { ...parts[ctl.partId], switchPos: this.inputState[ctl.id] ? 1 : 0 };
      }
    }

    // Motors, buzzers from items
    for (const item of this.netlist.items) {
      const pid = this.translated.refToPartId[item.ref];
      if (!pid) continue;
      if (item.kind === 'motor' && item.index >= 0 && item.index < currents.length) {
        const mA = currents[item.index] * 1000;
        partCurrentMa[pid] = mA;
        parts[pid] = { ...parts[pid], motorSpeed: Math.max(-1, Math.min(1, mA / 250)) };
      } else if (item.kind === 'buzzer' && this.translated.parts[pid]?.matchedId === 'buzzer-active' && item.index >= 0 && item.index < currents.length) {
        const mA = currents[item.index] * 1000;
        partCurrentMa[pid] = mA;
        // ponytail: display threshold (0.9 V across the engine's 300 ohm stand-in), not a rating; replace with a per-part rated voltage once the engine catalog carries one.
        if (mA > 3) parts[pid] = { ...parts[pid], buzzerHz: 2300 };
      }
    }

    // Servos & steppers & displays & unpowered devices from runner
    const displays: SimDisplayFrame[] = [];
    const unpoweredDevices: { partId: string; reason: string }[] = [];
    const dispNotes: string[] = [];

    if (this.runner) {
      for (const s of this.runner.servos ?? []) {
        const pid = this.translated.refToPartId[s.ref];
        if (pid) parts[pid] = { ...parts[pid], servoAngle: s.angle ?? null };
      }
      for (const st of this.runner.steppers ?? []) {
        const pid = this.translated.refToPartId[st.ref];
        if (pid) parts[pid] = { ...parts[pid], stepperAngle: st.angle ?? 0 };
      }
      for (const t of this.runner.tones ?? []) {
        const pid = this.translated.refToPartId[t.ref];
        if (pid && typeof this.runner.pitch === 'function') {
          const hz = this.runner.pitch(t);
          if (hz > 0) parts[pid] = { ...parts[pid], buzzerHz: Math.round(hz) };
        }
      }

      const esp = this.runner instanceof EspBoard ? this.runner : null;
      const pinDriven = (fed: string[] | undefined): boolean => {
        if (!fed?.length) return false;
        if (this.runner.mode && this.runner.number) {
          return fed.some(p => { const k = this.runner.number[p]; return k !== undefined && (this.runner.mode[k] === 1 || Boolean(this.runner.waves?.has(k))); });
        }
        return true;
      };
      const anyMcuOut = esp ? esp.drivenGpios().length > 0 : Boolean(this.runner.mode && ((this.runner.mode as Uint8Array).some(m => m === 1) || (this.runner.waves?.size ?? 0) > 0));
      const allEntries = [
        ...(this.runner.devices ?? []).map((entry: any, idx: number) => ({ entry, isI2c: true, idx })),
        ...(this.runner.listeners ?? []).map((entry: any, idx: number) => ({ entry, isI2c: false, idx })),
      ];
      for (const { entry, isI2c, idx } of allEntries) {
        const pid = this.translated.refToPartId[entry.ref];
        if (!pid) continue;
        if (typeof entry.ready === 'function' && !entry.ready() && typeof entry.fault === 'function') {
          const reason = String(entry.fault() || '');
          if (reason.includes('no power')) unpoweredDevices.push({ partId: pid, reason });
        }
        const kind = entry.kind as SimDisplayFrame['kind'];
        if (!['oled', 'tft', 'lcd', 'dots', 'digits', 'strip'].includes(kind)) continue;
        const dev = entry.device, prev = this.displayVersions.get(pid), label = this.board.parts[pid]?.label ?? pid;
        let dispLive = true;
        if (isI2c) {
          const r = this.netlist.mcu?.i2c?.[idx];
          const pwr = r ? (r.vcc != null && r.gnd != null && (volts[r.vcc] ?? 0) - (volts[r.gnd] ?? 0) > 2.4) : Boolean(entry.ready?.());
          const talked = esp ? esp.talkedDisplay(entry.ref) : Boolean(this.runner.tried?.has(entry.address) && r && r.sda === this.runner.bus?.sda && r.scl === this.runner.bus?.scl);
          if (!pwr && talked) dispNotes.push(`${label} has no power.`);
          dispLive = pwr;
        } else {
          const r = this.netlist.mcu?.listeners?.[idx], m = r ? listenerModel(r.id) : null;
          const vcc = r && m ? r.pins?.[m.supply] : undefined, gnd = r && m ? r.pins?.[m.ground] : undefined;
          const pwr = vcc != null && gnd != null && (volts[vcc] ?? 0) - (volts[gnd] ?? 0) > 2.8;
          const req = !r ? [] : kind === 'dots' ? ['DIN', 'CLK', 'CS'] : kind === 'digits' ? ['CLK', 'DIO'] : kind === 'strip' ? ['DIN']
            : kind === 'tft' ? Object.keys(r.fedBy ?? {}).filter(k => /^(SCK|CLK|SCL|SCLK|MOSI|SDA|DIN|SDI|CS|TFTCS|SS|nCS|DC|A0)$/i.test(k)) : [];
          const talked = kind === 'digits' && Number(dev?.version ?? 0) > 0; // TM1637 lines idle as inputs (open drain), so a frame that arrived proves the wiring
          const miss = talked ? undefined : req.find(k => !pinDriven(r?.fedBy?.[k]));
          const someDrv = esp ? esp.talkedDisplay(entry.ref) : talked || req.some(k => pinDriven(r?.fedBy?.[k]));
          if (!pwr && (someDrv || anyMcuOut)) dispNotes.push(`${label} has no power.`);
          else if (pwr && miss && (someDrv || anyMcuOut)) dispNotes.push(`${label}: ${miss} is not wired to the code's pin.`);
          dispLive = pwr && !miss;
        }
        if (!dispLive) {
          const [dw, dh] = prev ? [prev.width, prev.height]
            : kind === 'oled' ? [128, 64] : kind === 'dots' ? [64, 64] : kind === 'digits' ? [96, 36]
            : kind === 'strip' ? [Math.max(1, (dev?.colours ?? dev?.leds ?? []).length || dev?.count || 8) * 8, 8]
            : kind === 'tft' ? [dev?.width ?? 128, dev?.height ?? 160] : [104, 26];
          if (!prev || !prev.dark) {
            const rgba = renderDarkRgba(kind, dw, dh), hash = hashBytes(rgba), version = ++this.displaySeq;
            this.displayVersions.set(pid, { version, rawVer: Number(dev?.version ?? 0), hash, width: dw, height: dh, kind, dark: true });
            displays.push({ partId: pid, kind, width: dw, height: dh, version, hash, rgba });
          } else {
            displays.push({ partId: pid, kind, width: prev.width, height: prev.height, version: prev.version, hash: prev.hash });
          }
          continue;
        }
        const rawVer = Number(dev?.version ?? 0);
        if (!prev || prev.dark || prev.rawVer !== rawVer) {
          let rendered: { width: number; height: number; rgba: Uint8ClampedArray } | null = null;
          if (kind === 'oled') rendered = renderOledRgba(dev);
          else if (kind === 'tft' && (typeof dev.frame === 'function' || typeof dev.picture === 'function')) {
            const f = typeof dev.frame === 'function' ? dev.frame() : dev.picture();
            rendered = { width: f.width, height: f.height, rgba: new Uint8ClampedArray(f.pixels) };
          } else if (kind === 'lcd') rendered = renderLcdRgba(dev);
          else if (kind === 'dots') rendered = renderDotsRgba(dev);
          else if (kind === 'digits') rendered = renderDigitsRgba(dev);
          else if (kind === 'strip') rendered = renderStripRgba(dev);
          if (rendered) {
            const hash = hashBytes(rendered.rgba);
            const version = ++this.displaySeq;
            this.displayVersions.set(pid, {
              version,
              rawVer,
              hash,
              width: rendered.width,
              height: rendered.height,
              kind,
              dark: false,
            });
            displays.push({
              partId: pid,
              kind,
              width: rendered.width,
              height: rendered.height,
              version,
              hash,
              rgba: rendered.rgba,
            });
          }
        } else {
          displays.push({
            partId: pid,
            kind,
            width: prev.width,
            height: prev.height,
            version: prev.version,
            hash: prev.hash,
          });
        }
      }
    } else if (this.displayVersions.size > 0) {
      // MCU has no power: previously lit screens go dark
      for (const [pid, prev] of this.displayVersions) {
        if (!prev.dark) {
          const rgba = renderDarkRgba(prev.kind, prev.width, prev.height);
          const hash = hashBytes(rgba);
          const version = ++this.displaySeq;
          this.displayVersions.set(pid, { ...prev, version, hash, dark: true });
          displays.push({
            partId: pid,
            kind: prev.kind,
            width: prev.width,
            height: prev.height,
            version,
            hash,
            rgba,
          });
        } else {
          displays.push({
            partId: pid,
            kind: prev.kind,
            width: prev.width,
            height: prev.height,
            version: prev.version,
            hash: prev.hash,
          });
        }
      }
    }

    const powered = this.primaryMcuPower ? this.mcuPowered : true;
    let mcuPowerFault: SimFault | null = null;
    if (this.primaryMcuPower && !powered) {
      const diag = diagnoseUnpoweredMcu(
        this.primaryMcuPower,
        this.simLines,
        this.netlist,
        this.translated,
        this.board,
        this.inputState,
        volts,
      );
      mcuPowerFault = {
        id: `no-power:${this.primaryMcuPower.partId}`,
        severity: 'warning',
        code: 'no-power',
        partId: this.primaryMcuPower.partId,
        partIds: [this.primaryMcuPower.partId],
        title: diag.title,
        detail: diag.detail,
        holes: [],
        pins: [],
        burned: false,
      };
    }

    // Combine static + live faults (mutates burnedParts so burned parts keep mark until restart)
    const faults = combineFaults(this.staticFaults, {
      board: this.board,
      layout: this.layout,
      translated: this.translated,
      cat: this.translated.cat,
      partCurrentMa,
      mcuPinCurrentMa,
      unpoweredDevices,
      mcuPowerFault,
      crashed: this.crashed,
      burnedParts: this.burnedParts,
    });
    this.latestFaults = faults;

    // Ensure burned flag is set on every burned part in `parts`
    for (const pid of this.burnedParts) {
      parts[pid] = {
        ...parts[pid],
        burned: true,
        ...(parts[pid]?.led ? { led: { ...parts[pid].led!, burned: true } } : {}),
      };
    }

    // Missing wire notes + runtime runner hints (e.g. unwired pin used in code)
    const missingSet = new Set<string>(this.report.missingNotes);
    const labelOfRef = (text: string) => text.replace(/\b([A-Z]+\d+)\b/g, (m) => {
      const pid = this.translated?.refToPartId[m];
      return pid ? (this.board?.parts[pid]?.label ?? pid) : m;
    });
    if (this.runner?.hints instanceof Map) {
      for (const hint of this.runner.hints.keys()) {
        if (typeof hint === 'string' && hint.trim()) missingSet.add(labelOfRef(hint.trim()));
      }
    }

    let audio: SimAudioChunk | undefined;
    if (this.runner instanceof EspBoard) {
      const i2s = this.runner.drainI2s();
      if (i2s.format && i2s.format.sampleRateHz > 0 && i2s.pcm.length > 0) {
        const res = this.checkAudioHeard(i2s.doutPin, i2s.bclkPin, i2s.wsPin, volts);
        this.audioNote = res.heard ? null : res.note;
        audio = { ...i2s.format, pcm: i2s.pcm, heard: res.heard };
      }
    }

    for (const c of this.codePins()) {
      if (c.pin && !c.joinedTo.length) missingSet.add(`The code drives ${c.pin}, but nothing is wired to it.`);
    }
    for (const n of dispNotes) missingSet.add(n);
    if (this.audioNote) missingSet.add(this.audioNote);

    const serialChunk = this.serialPending;
    this.serialPending = '';

    return {
      simTime: this.simTime,
      speed,
      running: this.running,
      paused: this.paused,
      stopped: this.stopped,
      powered,
      crashed: this.crashed,
      supplyMaxV: this.report.supplyMaxV,
      netVolts,
      holeVolts,
      pinVolts,
      parts,
      displays,
      ...(audio ? { audio } : {}),
      pins: pinsOut,
      serialChunk,
      faults,
      missingNotes: [...missingSet],
      readsSerial: this.readsSerial,
    };
  }

  private mcuJoined(codePin: string): string[] {
    return [...new Set((this.mcuCodeRefs.get(codePin) ?? []).flatMap(ref => this.pinJoinedMap.get(ref) ?? []))];
  }

  /** Check whether I2S audio (DIN, BCLK, LRC) reaches a powered I2S amplifier (and speaker if the amp has speaker pins). */
  private checkAudioHeard(doutPin: number | null, bclkPin: number | null, wsPin: number | null, volts: Float64Array): { heard: boolean; note: string | null } {
    const gpioLabel = (g: number | null) => g === null ? 'I2S' : (this.pwPinToOur.get(`GP${g}`) ?? `IO${g}`);
    const gpioOn = (g: number | null, ref: string | undefined) => {
      const c = g !== null && ref ? this.pinCompMap.get(ref) : undefined;
      return Boolean(c && (this.mcuCodeRefs.get(`GP${g}`) ?? []).some(r => this.pinCompMap.get(r) === c));
    };
    const pinNamesOf = (p: Board['parts'][string]) => (p.kind === 'onboard' ? p.pins.map(x => x[2]) : p.pins);
    const idOf = (pid: string, p: Board['parts'][string]) => `${p.kind === 'onboard' ? (p.source ?? '') : ''} ${this.translated?.parts[pid]?.matchedId ?? ''}`.toLowerCase();
    const allPinsOf = (ownerId: string) => [ownerId, ...Object.keys(this.board!.parts).filter(k => padsOwner(this.board!, k) === ownerId)]
      .flatMap(pid => pinNamesOf(this.board!.parts[pid]).map(name => ({ ref: `${pid}.${name}`, name, pad: pid !== ownerId })));
    let amp: { id: string; pins: { ref: string; name: string; pad: boolean }[]; bclk?: string; lrc?: string } | null = null;
    if (doutPin !== null && this.board) {
      for (const [pid, part] of Object.entries(this.board.parts)) {
        if (padsOwner(this.board, pid)) continue;
        const pins = allPinsOf(pid), byId = /max98357|pcm5102|uda1334/.test(idOf(pid, part));
        const din = pins.find(x => /^din$/i.test(x.name)) ?? (byId ? pins.find(x => /^(data_in|sdin)$/i.test(x.name)) : undefined);
        const bclk = pins.find(x => /^bclk$/i.test(x.name)), lrc = pins.find(x => /^(lrc|lrclk|ws)$/i.test(x.name));
        if (din && (byId || (bclk && lrc)) && gpioOn(doutPin, din.ref)) { amp = { id: pid, pins, bclk: bclk?.ref, lrc: lrc?.ref }; break; }
      }
    }
    if (!amp) return { heard: false, note: `The code plays sound on ${gpioLabel(doutPin)}, but no amplifier's DIN is wired to it.` };
    if (bclkPin !== null && !gpioOn(bclkPin, amp.bclk)) return { heard: false, note: `The amplifier's BCLK is not wired to ${gpioLabel(bclkPin)}.` };
    if (wsPin !== null && !gpioOn(wsPin, amp.lrc)) return { heard: false, note: `The amplifier's LRC is not wired to ${gpioLabel(wsPin)}.` };
    const vccPin = amp.pins.find(x => /^(vin|vcc|vdd|5v|3v3|3\.3v|v\+)$/i.test(x.name)), gndPin = amp.pins.find(x => /^gnd$/i.test(x.name));
    const vccNode = vccPin ? this.pinNodeMap.get(vccPin.ref) : undefined, gndNode = gndPin ? this.pinNodeMap.get(gndPin.ref) : undefined;
    if (vccNode === undefined || gndNode === undefined || (volts[vccNode] ?? 0) - (volts[gndNode] ?? 0) <= 2.5) return { heard: false, note: 'The amplifier has no power.' };
    const spkOut = amp.pins.filter(x => /^(spk|speaker|out)[+_ -]?[pn+-]$/i.test(x.name) || /^(out[lr]|spk[12])$/i.test(x.name) || (x.pad && /^[+-]$/.test(x.name)));
    if (spkOut.length >= 2 && this.board) {
      const cA = this.pinCompMap.get(spkOut[0].ref), cB = this.pinCompMap.get(spkOut[1].ref);
      const hasSpk = Boolean(cA && cB && cA !== cB && Object.entries(this.board.parts).some(([pid, part]) => {
        if (pid === amp!.id || padsOwner(this.board!, pid) === amp!.id || !/speaker/.test(`${idOf(pid, part)} ${part.label}`.toLowerCase())) return false;
        const sp = pinNamesOf(part);
        if (sp.length < 2) return false;
        const p0 = this.pinCompMap.get(`${pid}.${sp[0]}`), p1 = this.pinCompMap.get(`${pid}.${sp[1]}`);
        return (p0 === cA && p1 === cB) || (p0 === cB && p1 === cA);
      }));
      if (!hasSpk) return { heard: false, note: 'No speaker is wired to the amplifier.' };
    }
    return { heard: true, note: null };
  }

  /** Real firmware only: each chip pin the code drove as an output, the part pin it is (null when this board does not bring it out) and what that is wired to. */
  codePins(): { gpio: number; pin: string | null; joinedTo: string[] }[] {
    if (!(this.runner instanceof EspBoard) || !this.report?.mcuPartId) return [];
    return this.runner.drivenGpios().map(gpio => {
      const key = `GP${gpio}`, pin = this.pwPinToOur.get(key) ?? null;
      return { gpio, pin, joinedTo: pin ? this.mcuJoined(key) : [] };
    });
  }

  pins(): SimPinState[] {
    return this.latestPins;
  }

  serial(): string {
    return this.serialAll;
  }

  faults(): SimFault[] {
    return this.latestFaults;
  }

  dispose(): void {
    this.running = false;
    this.paused = false;
    this.stopped = false;
    this.runner?.dispose?.();
    this.runner = null;
    this.sim = null;
    this.netlist = null;
  }
}
