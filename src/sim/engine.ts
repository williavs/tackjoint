// Engine-agnostic simulation interface and shared types.
// Designed so a future ESP32 firmware (.bin) emulator plugs in behind the same SimEngine contract.
import type { Board, Layout } from '../core/types.ts';
import type { NeedsValueItem, PowerOption } from './doc.ts';
import type { EspChipId } from './espFirmware.ts';

export type SimCodeKind = 'ino' | 'py' | 'hex' | 'bin' | 'none';

export const ESP32_BIN_MESSAGE = 'ESP32 firmware files come soon. For now use a sketch (.ino) or MicroPython (.py).';

export interface SimCodeFile {
  name: string;
  bytes: Uint8Array;
}

export interface SimCodeInput {
  name: string;
  text?: string;
  bytes?: Uint8Array;
  files?: readonly SimCodeFile[];
}

export interface SimLoadSpec {
  board: Board;
  layout: Layout;
  code?: SimCodeInput | null;
  power?: string;
  supplyVolts?: number;
  values?: Record<string, string>;
}

export interface SimPinState {
  partId: string;
  pinName: string;
  codePin: string;
  joinedTo: string[];
  volts: number;
}

export type SimFaultSeverity = 'critical' | 'error' | 'warning';

export interface SimFault {
  id: string;
  severity: SimFaultSeverity;
  code: string;
  partId: string | null;
  partIds: string[];
  title: string;
  detail: string;
  holes: string[];
  pins: string[];
  burned?: boolean;
  line?: number;
}

export interface SimDisplayFrame {
  partId: string;
  kind: 'oled' | 'tft' | 'lcd' | 'dots' | 'digits' | 'strip';
  width: number;
  height: number;
  version: number;
  hash: string;
  /** RGBA pixels (width * height * 4) — sent only when version changes. */
  rgba?: Uint8ClampedArray;
}

export interface SimLedState {
  brightness: number; // 0..1 (averaged over step, handles PWM)
  currentMa: number;
  color: string; // CSS hex color
  rgb?: [number, number, number]; // for RGB LEDs
  burned?: boolean;
}

export interface SimPartState {
  led?: SimLedState;
  pressed?: boolean;
  switchPos?: number; // 0 or 1
  servoAngle?: number | null; // degrees 0..180
  motorSpeed?: number; // -1..1
  stepperAngle?: number; // degrees
  buzzerHz?: number;
  burned?: boolean;
}

export interface SimAudioChunk {
  sampleRateHz: number; channels: number; bits: number; pcm: Uint8Array; heard: boolean;
}

export interface SimStepResult {
  simTime: number;
  speed: number;
  running: boolean;
  paused: boolean;
  stopped: boolean;
  powered: boolean;
  crashed?: { message: string; line?: number };
  supplyMaxV: number;
  netVolts: Record<string, number>;
  holeVolts: Record<string, number>;
  pinVolts: Record<string, number>; // "partId.pinName" -> V
  parts: Record<string, SimPartState>;
  displays: SimDisplayFrame[];
  audio?: SimAudioChunk;
  pins: SimPinState[];
  serialChunk: string;
  faults: SimFault[];
  missingNotes: string[];
  readsSerial: boolean;
}

export type SimControlKind = 'button' | 'switch' | 'pot' | 'sensor';

export interface SimControl {
  id: string; // unique key, e.g. "sw1" or "bme:temperature"
  partId: string;
  label: string;
  color: string;
  kind: SimControlKind;
  knob?: string;
  min?: number;
  max?: number;
  step?: number;
  value: number;
  unit?: string;
  way?: number; // for DIP switch ways
  labels?: [string, string]; // [pos0, pos1] button text (e.g. ["Off", "On"] or ["Down", "Up"])
  contacts?: [string, string]; // [pos0, pos1] closed contact pair tooltip (e.g. ["1-COM", "COM-3"])
}

export type SimPartRole = 'runs code' | 'lights up' | 'you press it' | 'shows a picture' | 'works' | 'not simulated';

export interface SimPartSummary {
  partId: string;
  label: string;
  color: string;
  role: SimPartRole;
  matchedId: string | null;
  note?: string;
}

export interface SimBoardReport {
  hasMcu: boolean;
  mcuPartId: string | null;
  mcuLabel: string | null;
  mcuSpecName: string | null;
  mcuLanguage: 'arduino' | 'micropython' | 'python' | 'firmware' | null;
  mcuIsEsp: boolean;
  mcuChip?: EspChipId | null;
  acceptsHex: boolean;
  supplyMaxV: number;
  parts: SimPartSummary[];
  needsValue: NeedsValueItem[];
  powerOptions: PowerOption[];
  selectedPower: string | null;
  controls: SimControl[];
  missingNotes: string[];
}

export interface SimCodeCheck {
  ok: boolean;
  kind: SimCodeKind;
  error?: string;
  line?: number;
}

/**
 * Simulation engine interface implemented by PerfwrightSimEngine, which runs
 * Perfwright's circuit/MCU engine and delegates ESP32 (.bin) firmware to Espressif's esp-emulator.
 */
export interface SimEngine {
  load(spec: SimLoadSpec): void;
  start(): void;
  pause(): void;
  step(dtSeconds: number, deadlineMs?: number): SimStepResult;
  pins(): SimPinState[];
  serial(): string;
  faults(): SimFault[];
  setInput(controlId: string, value: number): void;
  setSensor(partId: string, knob: string, value: number): void;
  sendSerial(text: string): void;
  dispose(): void;
}

/** Classify a code file by name and content. */
export function detectCodeKind(name: string, text = ''): SimCodeKind {
  const low = name.trim().toLowerCase();
  if (low.endsWith('.bin')) return 'bin';
  if (low.endsWith('.hex')) return 'hex';
  if (low.endsWith('.py')) return 'py';
  if (low.endsWith('.ino') || low.endsWith('.cpp') || low.endsWith('.c')) return 'ino';
  const trimmed = text.trim();
  if (!trimmed) return 'none';
  if (/^:[0-9a-f]{10,}/im.test(trimmed)) return 'hex';
  if (/^\s*(#include|void\s+(setup|loop)\s*\()/m.test(trimmed)) return 'ino';
  if (/^(from\s+[\w.]+\s+import\s|import\s+\w|def\s+\w+\(|while\s.*:|print\()/m.test(trimmed)) return 'py';
  return 'ino';
}

// 4-stop voltage gradient matching the Try-it legend in src/styles/try.css:
// linear-gradient(90deg, #3a4a7a, #4ecdc4 45%, #e8b53a 70%, #d8453a)
const VOLT_STOPS: readonly [number, number, number, number][] = [
  [0.0, 0x3a, 0x4a, 0x7a],
  [0.45, 0x4e, 0xcd, 0xc4],
  [0.7, 0xe8, 0xb5, 0x3a],
  [1.0, 0xd8, 0x45, 0x3a],
];

/** Map voltage (0 .. maxV) to CSS #rrggbb matching the legend gradient. */
export function voltageColor(volts: number, maxV = 5): string {
  const span = maxV > 0.1 ? maxV : 5;
  const t = Math.max(0, Math.min(1, volts / span));
  let a = VOLT_STOPS[0];
  let b = VOLT_STOPS[VOLT_STOPS.length - 1];
  for (let i = 0; i < VOLT_STOPS.length - 1; i++) {
    if (t >= VOLT_STOPS[i][0] && t <= VOLT_STOPS[i + 1][0]) {
      a = VOLT_STOPS[i];
      b = VOLT_STOPS[i + 1];
      break;
    }
  }
  const f = b[0] === a[0] ? 0 : (t - a[0]) / (b[0] - a[0]);
  const r = Math.round(a[1] + (b[1] - a[1]) * f);
  const g = Math.round(a[2] + (b[2] - a[2]) * f);
  const bl = Math.round(a[3] + (b[3] - a[3]) * f);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`;
}

/** Deterministic FNV-1a 32-bit hex hash of a byte buffer (for display picture identity). */
export function hashBytes(buf: Uint8Array | Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Parse a compiler/runtime error to extract a plain message and optional 1-based line number. */
export function parseCodeError(err: unknown): { message: string; line?: number } {
  if (err && typeof err === 'object') {
    const anyErr = err as { message?: unknown; line?: unknown };
    const rawMsg = typeof anyErr.message === 'string' ? anyErr.message : String(err);
    let line = typeof anyErr.line === 'number' && anyErr.line > 0 ? Math.floor(anyErr.line) : undefined;
    if (line === undefined) {
      const m = /\bline\s+(\d+)\b/i.exec(rawMsg);
      if (m) line = Number(m[1]);
    }
    const clean = rawMsg
      .replace(/^Error:\s*/i, '')
      .replace(/\s*\(line \d+\)\s*$/i, '')
      .trim();
    return { message: clean || 'The code could not run.', ...(line !== undefined ? { line } : {}) };
  }
  return { message: String(err || 'The code could not run.') };
}

/** Guess a CSS display color for an LED from its value / label. */
export function ledColorHex(text: string): string {
  const low = text.toLowerCase();
  if (/\bblue\b/.test(low)) return '#3b82f6';
  if (/\bgreen\b/.test(low)) return '#22c55e';
  if (/\byellow\b|\bamber\b/.test(low)) return '#eab308';
  if (/\borange\b/.test(low)) return '#f97316';
  if (/\bwhite\b|\bwarm\b|\bcool\b/.test(low)) return '#f8fafc';
  if (/\bpurple\b|\bviolet\b|\buv\b/.test(low)) return '#a855f7';
  if (/\bpink\b/.test(low)) return '#ec4899';
  if (/\bcyan\b/.test(low)) return '#06b6d4';
  return '#ef4444';
}
