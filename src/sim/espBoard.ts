// Espressif esp-emulator v1.6.0 wired into Perfwright's Board / circuit simulator.
// Drives WasmEmulator directly in the same thread (no MessageChannel, no part workers),
// speaking esp_cosim.proto as the single consumer bridging the chip to perfsim.wasm and Perfwright's part models.
import { Board, HZ } from '../third_party/perfwright/core/board.mjs';
import type { WasmEmulator } from '../third_party/esp_emulator/esp_emu.js';
import type espCosimPb from '../third_party/esp_emulator/esp_cosim_pb.js';
import { CHIP_REGS, type ChipRegLayout, type SupportedEspChip } from './espFirmware.ts';

export interface EspEmuRuntime {
  WasmEmulator: typeof WasmEmulator;
  pb: typeof espCosimPb;
}

export interface EspBoardOptions {
  chip: SupportedEspChip;
  flashImage: Uint8Array;
  psramBytes?: number;
  runtime: EspEmuRuntime;
}

function parseGpNumber(name: string): number | null {
  const m = /^GP(\d+)$/.exec(name);
  return m ? Number(m[1]) : null;
}

function toBigInt64(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (v == null) return 0n;
  return BigInt(String(v));
}

function toNum64(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (v == null) return 0;
  return Number(String(v));
}

interface I2cBinding {
  raw: any; // wiring.i2c entry
  dev: any; // Board.devices entry
  sdaPin: number;
  sclPin: number;
}

interface SpiBinding {
  listener: any; // Board.listeners entry
  raw: any; // wiring.listeners entry
  csPin: number;
  csPinName: string;
  clkPin: number;
  clkPinName: string;
  mosiPin?: number;
  mosiPinName?: string;
  misoPin?: number;
  misoPinName?: string;
  dcPin?: number;
  dcPinName?: string;
  dcNode?: number;
  rstPin?: number;
  rstPinName?: string;
}

interface EdgeBinding {
  listener: any;
  pinName: string;
  pin: number;
  dinNode: number | undefined;
  gndNode: number;
  netOk: boolean | null;
}

interface PwmInfo {
  periodNs: number;
  highNs: number;
  duty: number;
}

export interface EspI2sFormat { sampleRateHz: number; channels: number; bits: number; }

export interface EspProfileStats {
  runUntilMs: number;
  cosimDrainMs: number;
  cosimDecodeCount: number;
  clockSkipCount: number;
  regReadMs: number;
  simStepMs: number;
  settleMs: number;
  busI2cCount: number;
  busSpiCount: number;
  batches: number;
}

const COSIM_PEER = 'board';
const MAX_REBOOTS_IN_WINDOW = 5;
const REBOOT_WINDOW_US = 2_000_000;

export class EspBoard extends Board {
  readonly chip: SupportedEspChip;
  private readonly emu: WasmEmulator;
  private readonly v1: any;
  private readonly regs: ChipRegLayout;
  private readonly onSerial: (b: number) => void;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private disposed = false;

  // Monotonic emulated time across chip resets (16 MHz ticks = us * 16)
  private usOffset = 0;
  private lastEmuUs = 0;

  // Pin lookup maps
  private readonly pinNumByName = new Map<string, number>();
  private readonly wiringPinByNum = new Map<number, { name: string; node: number; index: number; used?: boolean }>();
  private readonly pinNumByNode = new Map<number, number>();
  private readonly wiredPinNums: number[] = [];
  private readonly wiredPinSet = new Set<number>();
  /** Pins driven by the chip for SPI/RMT output (must never be clamped via gpio_set_input). */
  private readonly chipDrivenPins = new Set<number>();

  // Cached hardware register state
  private gpioState: Uint32Array<ArrayBufferLike> = new Uint32Array(4); // [out_lo, out_hi, enable_lo, enable_hi]
  private everOut = 0n; // every pin the firmware has switched to output in this run
  private openDrainMask = 0n;
  private pullUpMask = 0n;
  private pullDownMask = 0n;
  private regsDirty = true;
  private lastRegReadUs = -1000;

  // Input tracking (hysteresis + change detection)
  private readonly digitalInputLevel = new Map<number, boolean>();
  private readonly analogPins = new Set<number>();
  private readonly lastAnalogMv = new Map<number, number>();

  // PWM, I2C, SPI, and RMT/Edge bindings
  private readonly pwms = new Map<number, PwmInfo>();
  private readonly i2cBindings: I2cBinding[] = [];
  private readonly spiBindings: SpiBinding[] = [];
  private readonly edgeBindings = new Map<number, EdgeBinding[]>();
  private readonly rstBindings = new Map<number, { listener: any; pinName: string }[]>();
  private readonly talkedRefs = new Set<string>();
  private i2sDoutPin: number | null = null; private i2sBclkPin: number | null = null; private i2sWsPin: number | null = null;
  private readonly i2sClaimedPins = new Set<number>();
  private i2sFormat: EspI2sFormat | null = null;
  private i2sChunks: Uint8Array[] = [];

  // Console tail, USB Serial/JTAG auto-switch, dual UART0 capture, and reboot-loop guard
  private tailBuf = '';
  private recentRestartsUs: number[] = [];
  private lastPinChangeUs = 0;
  private usbJtagConsoleActive = false;
  private uart0Bound = false;
  public paused = false;
  public readonly hints = new Map<string, number>();
  public readonly profile: EspProfileStats = {
    runUntilMs: 0,
    cosimDrainMs: 0,
    cosimDecodeCount: 0,
    clockSkipCount: 0,
    regReadMs: 0,
    simStepMs: 0,
    settleMs: 0,
    busI2cCount: 0,
    busSpiCount: 0,
    batches: 0,
  };

  constructor(opts: EspBoardOptions, sim: any, wiring: any, onSerial: (b: number) => void = () => {}) {
    super(sim, wiring);
    this.chip = opts.chip;
    this.v1 = opts.runtime.pb.esp_cosim.v1;
    this.regs = CHIP_REGS[opts.chip];
    this.onSerial = onSerial;

    // Index all board pins
    for (const p of wiring.pins ?? []) {
      const num = parseGpNumber(p.name);
      if (num === null) continue;
      if (num < 0 || num >= this.regs.pinCount || this.regs.missingGpios.has(num)) continue;
      this.pinNumByName.set(p.name, num);
      this.wiringPinByNum.set(num, p);
      if (p.used !== false) {
        this.wiredPinNums.push(num);
        this.wiredPinSet.add(num);
        if (!this.pinNumByNode.has(p.node)) this.pinNumByNode.set(p.node, num);
      }
    }

    const emu = new opts.runtime.WasmEmulator(opts.chip);
    this.emu = emu;

    try {
      if (opts.psramBytes !== undefined && emu.psram_size() !== opts.psramBytes) {
        try {
          emu.set_psram_size(opts.psramBytes);
        } catch {
          // Some chips or sizes are rejected; keep emulator default rather than crashing boot
        }
      }
      emu.load_default_rom();
      emu.load_firmware(opts.flashImage);
      emu.set_console('auto');
      // 4 ms heartbeat quantum minimizes ClockSync overhead while still keeping RMT/PWM flushes timely
      emu.cosim_attach(4000);
      this.registerCosim();
      this.refreshPinRegs(true);
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  get cycles(): number {
    return Math.round((this.usOffset + this.lastEmuUs) * 16);
  }

  private resolvePinFromWiring(node: number | undefined, fedNames?: string[]): number | undefined {
    if (node !== undefined) {
      const direct = this.pinNumByNode.get(node);
      if (direct !== undefined) return direct;
    }
    if (fedNames && fedNames.length > 0) {
      for (const name of fedNames) {
        const num = this.pinNumByName.get(name);
        if (num !== undefined) return num;
      }
    }
    return undefined;
  }

  private registerCosim(): void {
    const claims: any[] = [];
    let validMask = 0n;
    let edgeMask = 0n;
    let watchMask = 0n;

    for (const num of this.wiredPinNums) {
      validMask |= 1n << BigInt(num);
    }

    // 1. Identify strip/edge listeners (e.g. WS2812B) so their DIN pin receives GpioEdges
    const rawListeners: any[] = this.wiring.listeners ?? [];
    for (let i = 0; i < this.listeners.length; i++) {
      const listener = this.listeners[i];
      const raw = rawListeners[i];
      if (!raw) continue;
      if (listener.kind === 'strip') {
        const dinNode = raw.pins?.DIN ?? raw.pins?.DATA ?? raw.pins?.DI;
        const dinPin = this.resolvePinFromWiring(dinNode, raw.fedBy?.DIN);
        if (dinPin !== undefined) {
          edgeMask |= 1n << BigInt(dinPin);
          this.chipDrivenPins.add(dinPin);
          const list = this.edgeBindings.get(dinPin) ?? [];
          list.push({
            listener,
            pinName: 'DIN',
            pin: dinPin,
            dinNode,
            gndNode: listener.ground ?? this.wiring.gnd ?? 0,
            netOk: null,
          });
          this.edgeBindings.set(dinPin, list);
        }
      }
    }

    // 2. Identify SPI listeners strictly from their wired pins (never by part name)
    const claimedSpiCs = new Set<number>();
    for (let i = 0; i < this.listeners.length; i++) {
      const listener = this.listeners[i];
      const raw = rawListeners[i];
      if (!raw || listener.kind === 'strip') continue;
      const pins: Record<string, number> = raw.pins ?? {};
      const fedBy: Record<string, string[]> = raw.fedBy ?? {};
      const findPin = (re: RegExp): [string, number | undefined, number | undefined] | null => {
        for (const [k, node] of Object.entries(pins)) {
          if (re.test(k)) return [k, this.resolvePinFromWiring(node, fedBy[k]), node];
        }
        return null;
      };
      const cs = findPin(/^(CS|TFTCS|LOAD|SS|nCS)$/i);
      const clk = findPin(/^(SCK|CLK|SCL|SCLK)$/i);
      const mosi = findPin(/^(MOSI|SDA|DIN|SDI|SI)$/i);
      const miso = findPin(/^(MISO|DOUT|SO|DO)$/i);
      const dc = findPin(/^(DC|A0|D\/C)$/i);
      const rst = findPin(/^(RST|RES|RESET)$/i);

      if (cs && cs[1] !== undefined && clk && clk[1] !== undefined) {
        const csPin = cs[1];
        const clkPin = clk[1];
        const binding: SpiBinding = {
          listener,
          raw,
          csPin,
          csPinName: cs[0],
          clkPin,
          clkPinName: clk[0],
          mosiPin: mosi?.[1],
          mosiPinName: mosi?.[0],
          misoPin: miso?.[1],
          misoPinName: miso?.[0],
          dcPin: dc?.[1],
          dcPinName: dc?.[0],
          dcNode: dc?.[2],
          rstPin: rst?.[1],
          rstPinName: rst?.[0],
        };
        this.spiBindings.push(binding);
        this.chipDrivenPins.add(csPin);
        this.chipDrivenPins.add(clkPin);
        if (mosi?.[1] !== undefined) this.chipDrivenPins.add(mosi[1]);
        if (dc?.[1] !== undefined) this.chipDrivenPins.add(dc[1]);
        if (rst?.[1] !== undefined) this.chipDrivenPins.add(rst[1]);
        if (rst && rst[1] !== undefined) {
          watchMask |= 1n << BigInt(rst[1]);
          const rlist = this.rstBindings.get(rst[1]) ?? [];
          rlist.push({ listener, pinName: rst[0] });
          this.rstBindings.set(rst[1], rlist);
        }
        if (dc && dc[1] !== undefined) {
          watchMask |= 1n << BigInt(dc[1]);
        }
        if (!claimedSpiCs.has(csPin)) {
          claimedSpiCs.add(csPin);
          const spiClaim: Record<string, number> = { csPin, clkPin };
          if (mosi?.[1] !== undefined) spiClaim.mosiPin = mosi[1];
          if (miso?.[1] !== undefined) spiClaim.misoPin = miso[1];
          claims.push({ spi: spiClaim });
        }
      }
    }

    // 3. Identify I2C devices wired to MCU pads
    const rawI2c: any[] = this.wiring.i2c ?? [];
    const claimedI2c = new Set<string>();
    for (let i = 0; i < this.devices.length; i++) {
      const dev = this.devices[i];
      const raw = rawI2c[i];
      if (!raw) continue;
      const sdaPin = this.pinNumByNode.get(raw.sda);
      const sclPin = this.pinNumByNode.get(raw.scl);
      if (sdaPin === undefined || sclPin === undefined || sdaPin === sclPin) continue;
      this.i2cBindings.push({ raw, dev, sdaPin, sclPin });
      const addr = dev.address;
      const key = `${addr}:${sdaPin}:${sclPin}`;
      if (!claimedI2c.has(key)) {
        claimedI2c.add(key);
        claims.push({ i2c: { addr, sclPin, sdaPin } });
      }
    }

    // 4. Analog claims for wired ADC-capable pads
    for (const num of this.wiredPinNums) {
      if (this.regs.validAdc.has(num)) {
        this.analogPins.add(num);
        claims.push({ analog: { pin: num } });
      }
    }

    // 4b. UART0 claim on chips with USB Serial/JTAG so firmware printing on both UART0 and USB shows both.
    // While set_console('auto') owns UART0, esp-emulator keeps UART0 on the console with no duplication;
    // once set_console('usb-jtag') activates, esp-emulator promotes this claim and streams UART0 via uartTx.
    if (this.regs.uart0Pins) {
      claims.push({ uart: { txPin: this.regs.uart0Pins[0], rxPin: this.regs.uart0Pins[1] } });
    }

    // 5. GPIO claim: drive + pwm on wired pins (except edge pins), edges on WS2812/strip pins
    const pwmMask = validMask & ~edgeMask;
    const gpioWatch = (validMask & ~edgeMask) | (watchMask & ~edgeMask);
    claims.unshift({
      gpio: {
        drivePins: validMask.toString(),
        watchPins: gpioWatch.toString(),
        pwmPins: pwmMask.toString(),
        edgePins: edgeMask.toString(),
      },
    });

    const regBytes = this.v1.EmulatorMessage.encode(
      this.v1.EmulatorMessage.create({
        simTimeNs: 0,
        register: {
          protoVersion: this.v1.ProtoVersion.PROTO_VERSION_CURRENT,
          name: 'perfboard-studio',
          claims,
        },
      }),
    ).finish();

    this.emu.cosim_push_inbound(COSIM_PEER, regBytes);
    this.emu.cosim_service();

    let ack: any = null;
    for (;;) {
      const frame = this.emu.cosim_take_outbound();
      if (!frame || frame.length === 0) break;
      const topicLen = frame[0] | (frame[1] << 8);
      const msg = this.v1.EmulatorMessage.decode(frame.subarray(2 + topicLen));
      if (msg.registerAck) ack = msg.registerAck;
    }
    if (!ack || !ack.accepted) {
      throw new Error(`ESP32 emulator refused board wiring: ${ack?.rejectReason || 'registration failed'}.`);
    }
  }

  /** Refresh gpio_state() and bulk-read IO_MUX / GPIO_PINx open-drain & pull registers. */
  private refreshPinRegs(force = false): void {
    const t0 = performance.now();
    const gs = this.emu.gpio_state();
    const changed =
      force ||
      gs[0] !== this.gpioState[0] ||
      gs[1] !== this.gpioState[1] ||
      gs[2] !== this.gpioState[2] ||
      gs[3] !== this.gpioState[3];
    if (changed) {
      this.gpioState = gs;
      this.everOut |= (BigInt(gs[3]) << 32n) | BigInt(gs[2]);
      this.regsDirty = true;
      this.changed = true;
      this.lastPinChangeUs = this.usOffset + this.lastEmuUs;
    }

    // Read IO_MUX and GPIO_PINx when dirty or periodically (pulls can change while gpio_state stays 0)
    const nowUs = this.usOffset + this.lastEmuUs;
    const pollGap = nowUs > 500_000 ? 50_000 : 10_000;
    if (this.regs.gpioPin0Addr !== 0 && (this.regsDirty || nowUs - this.lastRegReadUs >= pollGap)) {
      this.regsDirty = false;
      this.lastRegReadUs = nowUs;

      let od = 0n;
      let wpu = 0n;
      let wpd = 0n;

      // Bulk-read GPIO_PIN0..GPIO_PINn (bit 2 = PAD_DRIVER open drain)
      const gpinBytes = this.emu.read_memory(this.regs.gpioPin0Addr, this.regs.pinCount * 4);
      const gpinView = new DataView(gpinBytes.buffer, gpinBytes.byteOffset, gpinBytes.byteLength);

      if (this.regs.ioMuxOffsets) {
        // Classic ESP32 non-sequential IO_MUX layout: read 0x00..0x90 in one call
        const muxBytes = this.emu.read_memory(this.regs.ioMuxBase, 0x94);
        const muxView = new DataView(muxBytes.buffer, muxBytes.byteOffset, muxBytes.byteLength);
        for (const num of this.wiringPinByNum.keys()) {
          if (num * 4 + 4 <= gpinView.byteLength) {
            if ((gpinView.getUint32(num * 4, true) >> 2) & 1) od |= 1n << BigInt(num);
          }
          const off = this.regs.ioMuxOffsets[num];
          if (off !== undefined && off + 4 <= muxView.byteLength) {
            const mux = muxView.getUint32(off, true);
            if ((mux >> 8) & 1) wpu |= 1n << BigInt(num);
            if ((mux >> 7) & 1) wpd |= 1n << BigInt(num);
          }
        }
      } else if (this.regs.ioMuxBase !== 0) {
        // Sequential IO_MUX_GPIO0..GPIOn (C3, S3, C5, C6, H2, P4)
        const muxBytes = this.emu.read_memory(this.regs.ioMuxBase, this.regs.pinCount * 4);
        const muxView = new DataView(muxBytes.buffer, muxBytes.byteOffset, muxBytes.byteLength);
        for (const num of this.wiringPinByNum.keys()) {
          const byteOff = num * 4;
          if (byteOff + 4 <= gpinView.byteLength) {
            if ((gpinView.getUint32(byteOff, true) >> 2) & 1) od |= 1n << BigInt(num);
          }
          if (byteOff + 4 <= muxView.byteLength) {
            const mux = muxView.getUint32(byteOff, true);
            if ((mux >> 8) & 1) wpu |= 1n << BigInt(num);
            if ((mux >> 7) & 1) wpd |= 1n << BigInt(num);
          }
        }
      }

      if (od !== this.openDrainMask || wpu !== this.pullUpMask || wpd !== this.pullDownMask) {
        this.openDrainMask = od;
        this.pullUpMask = wpu;
        this.pullDownMask = wpd;
        this.changed = true;
      }
      this.scanI2sOutPins();
    }
    this.profile.regReadMs += performance.now() - t0;
  }

  /** Scan GPIO_FUNCn_OUT_SEL_CFG_REG for firmware I2S TX routing and claim the pad once. */
  private scanI2sOutPins(): void {
    if (!this.regs.funcOutBase || !this.regs.i2sOutSignals.length) return;
    const bytes = this.emu.read_memory(this.regs.funcOutBase, this.regs.pinCount * 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const [doutSig, bclkSig, wsSig] of this.regs.i2sOutSignals) {
      let dout: number | undefined, bclk: number | undefined, ws: number | undefined;
      for (let n = 0; n < this.regs.pinCount; n++) {
        const s = view.getUint32(n * 4, true) & this.regs.funcOutMask;
        if (s === doutSig) dout = n; else if (s === bclkSig) bclk = n; else if (s === wsSig) ws = n;
      }
      if (dout === undefined) continue;
      this.i2sDoutPin = dout; this.i2sBclkPin = bclk ?? null; this.i2sWsPin = ws ?? null;
      if (!this.i2sClaimedPins.has(dout)) {
        this.i2sClaimedPins.add(dout);
        for (const p of [dout, bclk, ws]) if (p !== undefined) this.chipDrivenPins.add(p);
        this.claimI2s(dout, bclk, ws);
      }
      return;
    }
  }

  /** Chip pin numbers the firmware has switched to output at some point in this run. */
  drivenGpios(): number[] {
    const out: number[] = [];
    for (let n = 0; n < this.regs.pinCount; n++) if ((this.everOut >> BigInt(n)) & 1n) out.push(n);
    return out;
  }

  talkedDisplay(ref: string): boolean {
    return this.talkedRefs.has(ref) || this.spiBindings.some(b => b.listener.ref === ref && ((this.everOut >> BigInt(b.csPin)) & 1n) !== 0n);
  }

  /** Read the firmware's active I2C SCL and SDA pad numbers from the chip's GPIO matrix registers. */
  private readI2cBusPins(bus: number): { sclPin: number; sdaPin: number } | null {
    if (this.regs.funcInBase === 0 || bus < 0 || bus >= this.regs.i2cSignals.length) return null;
    const [sclSig, sdaSig] = this.regs.i2cSignals[bus];
    const sclBytes = this.emu.read_memory(this.regs.funcInBase + sclSig * 4, 4);
    const sdaBytes = this.emu.read_memory(this.regs.funcInBase + sdaSig * 4, 4);
    const sclReg = new DataView(sclBytes.buffer, sclBytes.byteOffset, 4).getUint32(0, true);
    const sdaReg = new DataView(sdaBytes.buffer, sdaBytes.byteOffset, 4).getUint32(0, true);
    // On ESP32-C3/S3/etc., check valid pin number (note: C3 Arduino Wire sets bit 6 = 0x40; S3 sets bit 7 = 0x80)
    const sclPin = sclReg & this.regs.funcInPinMask;
    const sdaPin = sdaReg & this.regs.funcInPinMask;
    if (sclPin >= this.regs.pinCount || sdaPin >= this.regs.pinCount) return null;
    return { sclPin, sdaPin };
  }

  private sendBusReply(correlationId: unknown, op: number, ack: boolean, data?: Uint8Array): void {
    const payload: Record<string, unknown> = { correlationId, ack, op };
    if (data && data.length > 0) payload.data = data;
    const bytes = this.v1.EmulatorMessage.encode(
      this.v1.EmulatorMessage.create({
        simTimeNs: Math.round(this.lastEmuUs * 1000),
        busReply: payload,
      }),
    ).finish();
    this.emu.cosim_push_inbound(COSIM_PEER, bytes);
    this.emu.cosim_service();
  }

  private handleI2cRequest(correlationId: unknown, tx: any): void {
    this.profile.busI2cCount++;
    const bus = Number(tx.bus ?? 0);
    const addr = Number(tx.addr ?? 0);
    const writeBytes: Uint8Array = tx.write instanceof Uint8Array ? tx.write : new Uint8Array(tx.write ?? []);
    const readLen = Number(tx.readLen ?? 0);
    const continues = Boolean(tx.continues);

    const busPins = this.readI2cBusPins(bus);
    if (busPins) {
      this.useBus({ SDA: `GP${busPins.sdaPin}`, SCL: `GP${busPins.sclPin}` });
    }

    const v = this.sim.volts();
    const mcuGnd = v[this.wiring.gnd] ?? 0;

    // Check bus lines are not shorted to ground (when pins are known and wired)
    let busHealthy = true;
    if (busPins) {
      const sdaWp = this.wiringPinByNum.get(busPins.sdaPin);
      const sclWp = this.wiringPinByNum.get(busPins.sclPin);
      if (sdaWp && sclWp) {
        // Refresh pull/OD state once if bus looks low before failing, in case Wire.begin() just configured the pads
        const sdaV = (v[sdaWp.node] ?? 0) - mcuGnd;
        const sclV = (v[sclWp.node] ?? 0) - mcuGnd;
        if (sdaV < 0.8 || sclV < 0.8) {
          this.refreshPinRegs(true);
          this.drive();
          this.sim.step(1e-5);
          const v2 = this.sim.volts();
          const g2 = v2[this.wiring.gnd] ?? 0;
          if ((v2[sdaWp.node] ?? 0) - g2 < 0.8 || (v2[sclWp.node] ?? 0) - g2 < 0.8) {
            busHealthy = false;
          }
        }
      }
    }

    const vNow = this.sim.volts();
    const matches: any[] = [];
    if (busHealthy) {
      for (const b of this.i2cBindings) {
        if (b.dev.address !== addr) continue;
        // Exact pad match against firmware's hardware GPIO matrix routing (catches swapped SDA/SCL!)
        if (busPins) {
          if (b.sdaPin !== busPins.sdaPin || b.sclPin !== busPins.sclPin) continue;
        }
        this.talkedRefs.add(b.dev.ref);
        // Check real supply voltage on the device (vcc - gnd > 2.4 V)
        const vcc = b.raw.vcc != null ? (vNow[b.raw.vcc] ?? 0) : 0;
        const gnd = b.raw.gnd != null ? (vNow[b.raw.gnd] ?? 0) : 0;
        if (vcc - gnd <= 2.4) continue;
        matches.push(b.dev);
      }
    }

    if (matches.length === 0) {
      this.sendBusReply(correlationId, this.v1.BusOp.BUS_OP_I2C, false);
      return;
    }

    let readOut: Uint8Array | undefined;
    for (const entry of matches) {
      const device = entry.device;
      if (writeBytes.length > 0 || (readLen === 0 && !continues)) {
        device.start?.(true);
        for (let i = 0; i < writeBytes.length; i++) device.write(writeBytes[i]);
        if (readLen === 0) device.stop?.();
      }
      if (readLen > 0) {
        if (!continues) device.start?.(false);
        const buf = new Uint8Array(readLen);
        for (let i = 0; i < readLen; i++) buf[i] = device.read() & 0xff;
        if (!readOut) readOut = buf;
      }
    }

    this.sendBusReply(correlationId, this.v1.BusOp.BUS_OP_I2C, true, readOut);
  }

  private handleSpiRequest(correlationId: unknown, spi: any): void {
    this.profile.busSpiCount++;
    const rxLen = Number(spi.rxLen ?? 0);
    const pinLevels = toBigInt64(spi.pinLevels);
    const linePins: number[] = Array.isArray(spi.linePins) ? spi.linePins.map(Number) : [];
    const mosiPad = linePins.length > 0 && linePins[0] !== 0xffffffff ? linePins[0] : undefined;
    const misoPad = linePins.length > 1 && linePins[1] !== 0xffffffff ? linePins[1] : undefined;

    // Collect full byte stream in wire order: cmd -> addr -> tx
    const chunks: Uint8Array[] = [];
    if (spi.cmd?.data?.length) chunks.push(new Uint8Array(spi.cmd.data));
    if (spi.addr?.data?.length) chunks.push(new Uint8Array(spi.addr.data));
    if (spi.tx?.length) chunks.push(spi.tx instanceof Uint8Array ? spi.tx : new Uint8Array(spi.tx));
    let totalBytes = 0;
    for (const c of chunks) totalBytes += c.length;
    const txBytes = new Uint8Array(totalBytes);
    let pos = 0;
    for (const c of chunks) {
      txBytes.set(c, pos);
      pos += c.length;
    }

    // Match SPI listener(s) through the real wiring (CS active in pinLevels, or MOSI/MISO pad match)
    let selected = this.spiBindings.filter(b => ((pinLevels >> BigInt(b.csPin)) & 1n) === 0n);
    if (selected.length === 0 && this.spiBindings.length > 0) {
      // Hardware CS controlled by GPSPI peripheral may not reflect as low in pinLevels; match by bus pads
      selected = this.spiBindings.filter(b => {
        if (mosiPad !== undefined && b.mosiPin !== undefined && b.mosiPin !== mosiPad) return false;
        if (misoPad !== undefined && b.misoPin !== undefined && b.misoPin !== misoPad) return false;
        return true;
      });
    } else if (mosiPad !== undefined) {
      // Verify MOSI wiring matches the pad the firmware actually clocked data out on
      selected = selected.filter(b => b.mosiPin === undefined || b.mosiPin === mosiPad);
    }

    const v = this.sim.volts();
    const mcuGnd = v[this.wiring.gnd] ?? 0;
    const rxOut = rxLen > 0 ? new Uint8Array(rxLen).fill(0xff) : undefined;

    for (const b of selected) {
      this.talkedRefs.add(b.listener.ref);
      if (!b.listener.ready()) continue;
      const dev = b.listener.device;

      // Exact DC level at the moment THIS transfer was clocked (preserves command vs data ordering!)
      const dcHigh =
        b.dcPin !== undefined
          ? ((pinLevels >> BigInt(b.dcPin)) & 1n) !== 0n
          : b.dcNode !== undefined
            ? (v[b.dcNode] ?? 0) - mcuGnd > 2
            : false;

      if (typeof dev.take === 'function' && b.dcPinName) {
        // TFT display listener (ST7789, ST7735, ILI9341): direct byte delivery with exact DC state
        for (let i = 0; i < txBytes.length; i++) {
          dev.take(txBytes[i], dcHigh);
        }
      } else if (typeof dev.edge === 'function') {
        // Generic SPI listener (MAX7219, MCP3008, MAX6675, 25LC256, etc.): clock bytes through edge()
        const origLevel = dev.level;
        let curMosi = false;
        let curCs = false;
        const lsbFirst = Boolean(spi.lsbFirst);
        dev.level = (pinName: string) => {
          if (pinName === b.csPinName) return curCs ? 3.3 : 0;
          if (pinName === b.mosiPinName) return curMosi ? 3.3 : 0;
          if (pinName === b.dcPinName) return dcHigh ? 3.3 : 0;
          return origLevel ? origLevel(pinName) : 0;
        };
        try {
          const clockLen = Math.max(txBytes.length, rxLen);
          dev.edge(b.csPinName, false, this.cycles / HZ);
          for (let i = 0; i < clockLen; i++) {
            const outByte = i < txBytes.length ? txBytes[i] : 0;
            let inByte = 0;
            for (let k = 0; k < 8; k++) {
              const bitIdx = lsbFirst ? k : 7 - k;
              curMosi = Boolean((outByte >> bitIdx) & 1);
              dev.edge(b.clkPinName, true, this.cycles / HZ);
              if (rxOut && b.misoPinName && b.raw.drives?.[b.misoPinName] !== undefined) {
                const misoNode = b.raw.pins[b.misoPinName];
                if (misoNode !== undefined && (this.sim.volts()[misoNode] ?? 0) - mcuGnd > 1.65) {
                  inByte |= 1 << bitIdx;
                }
              }
              dev.edge(b.clkPinName, false, this.cycles / HZ);
            }
            if (rxOut && i < rxLen) rxOut[i] = inByte;
          }
          if (!spi.csKeepActive) {
            curCs = true;
            dev.edge(b.csPinName, true, this.cycles / HZ);
          }
        } finally {
          dev.level = origLevel;
        }
      }
    }

    // Per esp_cosim.proto: rx_len == 0 is fire-and-forget; ONLY answer when rx_len > 0!
    if (rxLen > 0) {
      this.sendBusReply(correlationId, this.v1.BusOp.BUS_OP_SPI, true, rxOut);
    }
  }

  /** Clear cached DIN-net circuit probes (call when switches or analog inputs change). */
  invalidateEdgeNets(): void {
    for (const list of this.edgeBindings.values()) {
      for (const b of list) b.netOk = null;
    }
  }

  /** Probe perfsim to confirm the MCU pin can genuinely swing the strip's DIN node across logic thresholds. */
  private verifyEdgeNet(b: EdgeBinding): boolean {
    if (b.netOk !== null) return b.netOk;
    if (b.dinNode === undefined || b.dinNode === b.gndNode) {
      b.netOk = false;
      return false;
    }
    const wp = this.wiringPinByNum.get(b.pin);
    if (!wp) {
      b.netOk = false;
      return false;
    }
    const { UP, DOWN } = this.levels;
    this.sim.pin(wp.index, UP[0], UP[1]);
    this.sim.step(1e-7);
    const vHi = this.sim.volts();
    const highV = (vHi[b.dinNode] ?? 0) - (vHi[b.gndNode] ?? 0);

    this.sim.pin(wp.index, DOWN[0], DOWN[1]);
    this.sim.step(1e-7);
    const vLo = this.sim.volts();
    const lowV = (vLo[b.dinNode] ?? 0) - (vLo[b.gndNode] ?? 0);

    const prev = this.output(wp.name);
    if (prev) this.sim.pin(wp.index, prev[0], prev[1]);
    b.netOk = highV > 2.2 && lowV < 0.8;
    return b.netOk;
  }

  private handleGpioEdges(simTimeNs: bigint, edges: any): void {
    const pin = Number(edges.pin);
    const bindings = this.edgeBindings.get(pin);
    if (!bindings || bindings.length === 0) return;

    const widths: number[] = Array.isArray(edges.widthsNs) ? edges.widthsNs : [];
    const baseSec = this.usOffset / 1e6;
    const tNs = Number(simTimeNs);
    const level = Boolean(edges.firstLevel);

    for (const b of bindings) {
      this.talkedRefs.add(b.listener.ref);
      if (!b.listener.ready() || !this.verifyEdgeNet(b)) continue;
      let curNs = tNs;
      let curLvl = level;
      b.listener.device.edge(b.pinName, curLvl, baseSec + curNs / 1e9);
      for (let i = 0; i < widths.length; i++) {
        curNs += widths[i];
        curLvl = !curLvl;
        b.listener.device.edge(b.pinName, curLvl, baseSec + curNs / 1e9);
      }
    }
  }

  private drainCosim(): boolean {
    const t0 = performance.now();
    let handledBus = false;
    for (;;) {
      const frame = this.emu.cosim_take_outbound();
      if (!frame || frame.length === 0) break;

      const topicLen = frame[0] | (frame[1] << 8);
      // Fast-path skip SIM/CLOCK broadcasts without decoding protobuf (saves significant CPU)
      if (topicLen === 9 && frame[2] === 0x53 && frame[6] === 0x43 && frame[7] === 0x4c) {
        this.profile.clockSkipCount++;
        continue;
      }

      this.profile.cosimDecodeCount++;
      const msg = this.v1.EmulatorMessage.decode(frame.subarray(2 + topicLen));

      if (msg.busRequest) {
        const req = msg.busRequest;
        if (req.i2c) {
          this.handleI2cRequest(req.correlationId, req.i2c);
          handledBus = true;
        } else if (req.spi) {
          this.handleSpiRequest(req.correlationId, req.spi);
          handledBus = true;
        } else if (req.sdio) {
          this.sendBusReply(req.correlationId, this.v1.BusOp.BUS_OP_SDIO, false);
          handledBus = true;
        }
      } else if (msg.pwmState) {
        const pin = Number(msg.pwmState.pin);
        const periodNs = toNum64(msg.pwmState.periodNs);
        const highNs = toNum64(msg.pwmState.highNs);
        if (periodNs <= 0) {
          if (this.pwms.delete(pin)) this.changed = true;
        } else {
          const duty = Math.max(0, Math.min(1, highNs / periodNs));
          this.pwms.set(pin, { periodNs, highNs, duty });
          this.changed = true;
        }
      } else if (msg.uartTx) {
        this.uart0Bound = true;
        const data: Uint8Array = msg.uartTx.data instanceof Uint8Array ? msg.uartTx.data : new Uint8Array(msg.uartTx.data ?? []);
        if (data.length > 0) this.emitConsoleText(this.decoder.decode(data, { stream: true }));
      } else if (msg.gpioEdges) {
        this.handleGpioEdges(toBigInt64(msg.simTimeNs), msg.gpioEdges);
      } else if (msg.gpioLevel) {
        const pin = Number(msg.gpioLevel.pin);
        const level = Boolean(msg.gpioLevel.level);
        const rsts = this.rstBindings.get(pin);
        if (rsts) {
          const nowSec = (this.usOffset + toNum64(msg.simTimeNs) / 1000) / 1e6;
          for (const r of rsts) {
            if (r.listener.ready()) r.listener.device.edge(r.pinName, level, nowSec);
          }
        }
        this.changed = true;
      } else if (msg.registerAck && !msg.registerAck.accepted) {
        throw new Error(`Cosim claim rejected: ${msg.registerAck.rejectReason || 'unknown'}`);
      } else if (msg.i2sFormat && !msg.i2sFormat.receive) {
        this.i2sFormat = { sampleRateHz: Number(msg.i2sFormat.sampleRateHz ?? 0), channels: Number(msg.i2sFormat.channels ?? 0), bits: Number(msg.i2sFormat.bits ?? 0) };
      } else if (msg.i2sOut?.pcm?.length) {
        this.i2sChunks.push(new Uint8Array(msg.i2sOut.pcm));
      }
    }
    this.profile.cosimDrainMs += performance.now() - t0;
    return handledBus;
  }

  /** Register a dedicated I2S cosim peer for TX audio capture on doutPin. */
  claimI2s(doutPin: number, bclkPin?: number, wsPin?: number): void {
    const peer = `i2s-${doutPin}`;
    const i2s: Record<string, number> = { doutPin, ...(bclkPin !== undefined ? { bclkPin } : {}), ...(wsPin !== undefined ? { wsPin } : {}) };
    const bytes = this.v1.EmulatorMessage.encode(this.v1.EmulatorMessage.create({
      simTimeNs: Math.round(this.lastEmuUs * 1000),
      register: { protoVersion: this.v1.ProtoVersion.PROTO_VERSION_CURRENT, name: peer, claims: [{ i2s }] },
    })).finish();
    this.emu.cosim_push_inbound(peer, bytes);
    this.emu.cosim_service();
    this.drainCosim();
  }

  /** Drain captured I2S TX PCM buffers and return active dout/bclk/ws GPIOs, stream format, and concatenated PCM. */
  drainI2s(): { doutPin: number | null; bclkPin: number | null; wsPin: number | null; format: EspI2sFormat | null; pcm: Uint8Array } {
    const chunks = this.i2sChunks; this.i2sChunks = [];
    const pcm = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    for (let off = 0, i = 0; i < chunks.length; off += chunks[i++].length) pcm.set(chunks[i], off);
    return { doutPin: this.i2sDoutPin, bclkPin: this.i2sBclkPin, wsPin: this.i2sWsPin, format: this.i2sFormat, pcm };
  }

  private emitConsoleText(text: string): void {
    if (!text) return;
    const bytes = this.encoder.encode(text);
    for (let i = 0; i < bytes.length; i++) this.onSerial(bytes[i]);
    this.tailBuf += text;
    if (this.tailBuf.length > 2048) this.tailBuf = this.tailBuf.slice(-2048);
  }

  private classifyRestartReason(): string {
    const t = this.tailBuf;
    if (/Guru Meditation|abort\(\)|assert failed|panic|Backtrace:/i.test(t)) {
      return 'Chip restarted after a firmware crash (panic).';
    }
    if (/Task watchdog|Interrupt wdt|TWDT|IWDT|watchdog/i.test(t)) {
      return 'Chip restarted because the watchdog timer tripped.';
    }
    if (/Brownout/i.test(t)) {
      return 'Chip restarted due to brownout.';
    }
    return 'Chip restarted (software reset).';
  }

  private handleRestartOrFault(): void {
    if (this.emu.faulted()) {
      const report = this.emu.fault_report() || 'CPU fault stopped the chip.';
      this.emitConsoleText(`\n[fault] ${report}\n`);
      throw new Error(report.split('\n')[0] || 'CPU fault stopped the chip.');
    }
    if (this.emu.needs_restart()) {
      const nowTotalUs = this.usOffset + this.lastEmuUs;
      this.recentRestartsUs = this.recentRestartsUs.filter(t => nowTotalUs - t < REBOOT_WINDOW_US);
      this.recentRestartsUs.push(nowTotalUs);
      const reason = this.classifyRestartReason();
      if (this.recentRestartsUs.length >= MAX_REBOOTS_IN_WINDOW) {
        const msg = 'The chip is stuck in a reboot loop. Check the serial log for the cause.';
        this.emitConsoleText(`\n[reset] ${msg}\n`);
        throw new Error(msg);
      }
      this.emitConsoleText(`\n[reset] ${reason}\n`);
      this.usOffset += this.lastEmuUs;
      this.lastEmuUs = 0;
      this.pwms.clear();
      this.i2sFormat = null; this.i2sChunks = [];
      this.tailBuf = '';
      this.usbJtagConsoleActive = false;
      this.uart0Bound = false;
      this.invalidateEdgeNets();
      this.emu.set_console('auto');
      this.emu.restart();
      this.regsDirty = true;
      this.reapplyInputsAfterReset();
      this.changed = true;
    }
  }

  private reapplyInputsAfterReset(): void {
    for (const [pin, high] of this.digitalInputLevel) {
      this.emu.gpio_set_input(pin, high);
    }
    for (const [pin, mv] of this.lastAnalogMv) {
      this.sendAnalogDrive(pin, mv);
    }
  }

  private sendAnalogDrive(pin: number, millivolts: number): void {
    const bytes = this.v1.EmulatorMessage.encode(
      this.v1.EmulatorMessage.create({
        simTimeNs: Math.round(this.lastEmuUs * 1000),
        analogDrive: { pin, millivolts },
      }),
    ).finish();
    this.emu.cosim_push_inbound(COSIM_PEER, bytes);
    this.emu.cosim_service();
  }

  /** Step the circuit across dtSec, splitting into exact HIGH/LOW phases for any active PWM pin (0 < duty < 1). */
  private stepCircuit(dtSec: number): void {
    if (dtSec <= 0) return;
    const t0 = performance.now();

    // Find wired PWM pins with fractional duty (0 < duty < 1)
    const active: { index: number; duty: number }[] = [];
    for (const [pin, info] of this.pwms) {
      if (info.duty > 0.001 && info.duty < 0.999) {
        const wp = this.wiringPinByNum.get(pin);
        if (wp) active.push({ index: wp.index, duty: info.duty });
      }
    }

    if (active.length === 0) {
      this.sim.step(dtSec);
      this.profile.simStepMs += performance.now() - t0;
      return;
    }

    // Sort unique duty breakpoints in (0, 1) and step each sub-interval with exact HIGH/LOW pin voltages
    active.sort((a, b) => a.duty - b.duty);
    const { UP, DOWN } = this.levels;
    let prev = 0;
    for (let i = 0; i <= active.length; i++) {
      const next = i < active.length ? active[i].duty : 1;
      const frac = next - prev;
      if (frac > 1e-6) {
        for (const a of active) {
          const lvl = prev < a.duty ? UP : DOWN;
          this.set(a.index, lvl[0], lvl[1]);
        }
        this.sim.step(dtSec * frac);
      }
      prev = next;
    }
    this.profile.simStepMs += performance.now() - t0;
  }

  exec(stop: number): void {
    if (this.disposed) return;
    const targetTotalUs = stop / 16;
    let guard = 0;

    while (!this.paused && !this.disposed && guard++ < 64) {
      const curTotalUs = this.usOffset + this.lastEmuUs;
      const remUs = targetTotalUs - curTotalUs;
      if (remUs <= 0.5) break;

      const cPerUs = Math.max(1, this.emu.cycles_per_us());
      const reqCycles = Math.max(1, Math.round(remUs * cPerUs));

      const t0 = performance.now();
      const out = this.emu.run_until(reqCycles);
      this.profile.runUntilMs += performance.now() - t0;
      this.profile.batches++;

      this.lastEmuUs = this.emu.emulated_us();
      if (out) this.emitConsoleText(out);

      // Auto-switch console to USB Serial/JTAG when firmware enables USB_SERIAL_JTAG_INT_ENA_REG
      // (set_console("auto") in esp-emulator v1.6.0 covers UART0 + USB-CDC, not USB Serial/JTAG).
      if (!this.usbJtagConsoleActive && this.regs.usbJtagIntEnaAddr !== 0) {
        const b = this.emu.read_memory(this.regs.usbJtagIntEnaAddr, 4);
        const intEna = new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
        if ((intEna & 0x3ff) !== 0) {
          this.usbJtagConsoleActive = true;
          this.emu.set_console('usb-jtag');
        }
      }

      const hadBus = this.drainCosim();
      this.handleRestartOrFault();
      this.refreshPinRegs(false);

      if (this.changed && !hadBus) break;
      // If run_until stopped only because of a bus request we just answered, continue the slice
      if (!hadBus && this.usOffset + this.lastEmuUs <= curTotalUs) break;
    }
  }

  /**
   * Override Board.run() to use adaptive circuit step sizes (up to 2 ms while pins are quiet,
   * dropping immediately whenever a pin, PWM, or peripheral deadline changes) so real-time speed stays >= 1x.
   */
  run(seconds: number, deadline = Infinity): number {
    if (this.disposed) return 0;
    const start = this.cycles;
    const end = start + Math.round(seconds * HZ);
    let loops = 0;

    while (this.cycles < end && !this.paused && !this.disposed) {
      const from = this.cycles;
      const quietUs = this.usOffset + this.lastEmuUs - this.lastPinChangeUs;
      // Adaptive slice: 0.5 ms right after pin transitions, 4 ms while steady/idle (matches 4 ms cosim quantum)
      const sliceTicks = this.lines.length > 0 ? 1600 : quietUs > 5000 ? 64000 : 8000;
      let stop = Math.min(end, from + sliceTicks);
      stop = this.due(from, stop);
      this.changed = false;

      this.exec(stop);
      if (this.paused && this.cycles === from) break;

      const dtSec = Math.max(1, this.cycles - from) / HZ;
      this.stepCircuit(dtSec);

      const ts0 = performance.now();
      this.settle();
      this.profile.settleMs += performance.now() - ts0;

      if (!(++loops & 3) && performance.now() > deadline) break;
    }
    return (this.cycles - start) / HZ;
  }

  after(): void {
    if (this.disposed) return;
    if (this.inbox.length > 0) {
      const bytes = new Uint8Array(this.inbox);
      this.inbox.length = 0;
      this.emu.uart_input(bytes);
      if (this.uart0Bound) {
        const msg = this.v1.EmulatorMessage.encode(
          this.v1.EmulatorMessage.create({
            simTimeNs: Math.round(this.lastEmuUs * 1000),
            uartRx: { data: bytes },
          }),
        ).finish();
        this.emu.cosim_push_inbound(COSIM_PEER, msg);
        this.emu.cosim_service();
      }
    }
  }

  pulseOf(node: number): number | null {
    const num = this.pinNumByNode.get(node);
    if (num === undefined) return null;
    const pwm = this.pwms.get(num);
    return pwm && pwm.periodNs > 0 ? pwm.highNs / 1000 : null;
  }

  periodOf(node: number): number | null {
    const num = this.pinNumByNode.get(node);
    if (num === undefined) return null;
    const pwm = this.pwms.get(num);
    return pwm && pwm.periodNs > 0 ? pwm.periodNs / 1e9 : null;
  }

  output(name: string): number[] | null {
    const num = this.pinNumByName.get(name);
    if (num === undefined) return null;
    const { UP, DOWN, PULL, SINK, OPEN } = this.levels;

    // Active PWM overrides raw gpio_state (fractional duties are driven via stepCircuit)
    const pwm = this.pwms.get(num);
    if (pwm) {
      if (pwm.duty <= 0.001) return DOWN;
      if (pwm.duty >= 0.999) return UP;
      return UP; // fractional duty is split into UP/DOWN sub-steps inside stepCircuit()
    }

    const word = num < 32 ? 0 : 1;
    const bit = 1 << (num & 31);
    const en = (this.gpioState[2 + word] & bit) !== 0;
    const out = (this.gpioState[word] & bit) !== 0;
    const mask = 1n << BigInt(num);
    const openDrain = (this.openDrainMask & mask) !== 0n;
    const wpu = (this.pullUpMask & mask) !== 0n;
    const wpd = (this.pullDownMask & mask) !== 0n;

    if (en) {
      if (openDrain) {
        if (!out) return DOWN;
        return wpu ? PULL : wpd ? SINK : OPEN;
      }
      return out ? UP : DOWN;
    }
    return wpu ? PULL : wpd ? SINK : OPEN;
  }

  input(name: string, volts: number): void {
    const num = this.pinNumByName.get(name);
    if (num === undefined || this.disposed) return;

    // 1. Digital input with 3.3 V hysteresis thresholds from boards.mjs (above=2.475 V, below=0.825 V).
    // Never call gpio_set_input on push-pull outputs, SPI/RMT output pads, PWM pads, or unwired pins:
    // in esp-emulator v1.6.0, gpio_set_input clamps the pad level and overrides firmware digitalWrite/CS/DC.
    const word = num < 32 ? 0 : 1;
    const bit = 1 << (num & 31);
    const en = (this.gpioState[2 + word] & bit) !== 0;
    const openDrain = (this.openDrainMask & (1n << BigInt(num))) !== 0n;
    const canDriveInput =
      this.wiredPinSet.has(num) &&
      (!en || openDrain) &&
      !this.chipDrivenPins.has(num) &&
      !this.pwms.has(num);

    if (canDriveInput) {
      const { above, below } = this.board;
      if (volts > above || volts < below) {
        const high = volts > above;
        if (this.digitalInputLevel.get(num) !== high) {
          this.digitalInputLevel.set(num, high);
          this.emu.gpio_set_input(num, high);
        }
      }
    }

    // 2. Analog input (ADC pad) via AnalogDrive in millivolts
    if (this.analogPins.has(num)) {
      const mv = Math.max(0, Math.min(3300, Math.round(volts * 1000)));
      const prev = this.lastAnalogMv.get(num);
      if (prev === undefined || Math.abs(mv - prev) >= 2) {
        this.lastAnalogMv.set(num, mv);
        this.sendAnalogDrive(num, mv);
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.paused = true;
    try {
      this.emu.free();
    } catch {
      // ignore double free
    }
  }
}
