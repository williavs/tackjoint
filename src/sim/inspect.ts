// Pure board inspection, starter code generation, control discovery, and missing-wire hints.
import { rotateLocal } from '../core/board.ts';
import { checkLayout } from '../core/check.ts';
import type { Board, Layout, Part, Placement } from '../core/types.ts';
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import { type PwCatalog, type PwPartDef, netMap } from '../third_party/perfwright/core/doc.mjs';
import { i2cModel } from '../third_party/perfwright/core/i2c.mjs';
import { listenerModel } from '../third_party/perfwright/core/listeners.mjs';
import { compile, readHex, readPython } from '../third_party/perfwright/core/mcu.mjs';
import { wireModel } from '../third_party/perfwright/core/onewire.mjs';
import { exportPython } from '../third_party/perfwright/core/pystarter.mjs';
import { exportSketch } from '../third_party/perfwright/core/sketch.mjs';
import { isSimulated } from '../third_party/perfwright/core/sim.mjs';
import { type ToSimDocOptions, type ToSimDocResult, matchPerfwrightPart, toSimDoc, useSimTest } from './doc.ts';
import {
  ESP32_BIN_MESSAGE,
  type SimBoardReport,
  type SimCodeCheck,
  type SimCodeInput,
  type SimControl,
  type SimPartRole,
  type SimPartSummary,
  detectCodeKind,
  parseCodeError,
} from './engine.ts';
import { type EspChipId, espBoardInfoOf, prepareEspFirmware } from './espFirmware.ts';
import { DISPLAY_ID_RE, LIGHT_ID_RE, PRESS_ID_RE, classifyPartRole, partSimRole } from './role.ts';
export { partSimRole };

useSimTest(isSimulated);

const AVR_HEX_IDS = new Set(['arduino-nano', 'arduino-uno', 'atmega328p', 'pro-mini', 'sparkfun-pro-mini']);
const POT_ID_RE = /^(pot-|rv09-pot|bourns-3296w)/;
const ANALOG_SENSOR_ID_RE = /^(thermistor|ldr|gl5528|ntc)/;
const SONAR_ID_RE = /^(hc-sr04|jsn-sr04t)$/;

export type SimControlAction = 'press' | 'turn' | 'slide';
export interface SimCapability { simulated: boolean; simNote?: 'sound-only'; controls?: SimControlAction[] }
/** Interactive control actions the simulator offers for a matched Perfwright part id. */
export function partSimControls(id: string): SimControlAction[] {
  if (/^tact-/.test(id)) return ['press'];
  if (POT_ID_RE.test(id)) return ['turn'];
  if (/^(slide-spdt|toggle-spdt|ss-12d00|dipsw-)/.test(id) || ANALOG_SENSOR_ID_RE.test(id) || SONAR_ID_RE.test(id)) return ['slide'];
  return (i2cModel(id)?.knobs ?? wireModel(id)?.knobs ?? listenerModel(id)?.knobs)?.length ? ['slide'] : [];
}
/** Honest simulation capability (I2S amps -> sound-only; uncontrolled switches/encoders -> false). */
export function partSimCapability(part: { label: string; source?: string; pins: string[]; kind?: string }, cat: PwCatalog): SimCapability {
  const { matchedId, status } = matchPerfwrightPart(part, cat);
  const i2sPins = part.pins.some(p => /^din$/i.test(p)) && part.pins.some(p => /^bclk$/i.test(p)) && part.pins.some(p => /^(lrc|lrclk|ws)$/i.test(p));
  if (/max98357|pcm5102|uda1334/i.test(`${part.source ?? ''} ${matchedId ?? ''} ${part.label}`) || i2sPins) return { simulated: true, simNote: 'sound-only' };
  if (status !== 'simulated' || !matchedId) return { simulated: false };
  const controls = partSimControls(matchedId);
  if (!controls.length && (cat.get(matchedId)?.cat === 'switch' || /encoder|joystick|keypad/.test(matchedId))) return { simulated: false };
  return controls.length ? { simulated: true, controls } : { simulated: true };
}



function unitForKnob(name: string, label: string): string {
  const s = `${name} ${label}`.toLowerCase();
  if (/temp|°c|\bc\b/.test(s)) return '°C';
  if (/humid|%/.test(s)) return '%';
  if (/press|hpa/.test(s)) return 'hPa';
  if (/lux|light/.test(s)) return 'lux';
  if (/dist|cm/.test(s)) return 'cm';
  if (/volt|\bv\b/.test(s)) return 'V';
  if (/amp|ma|curr/.test(s)) return 'mA';
  if (/ohm/.test(s)) return 'ohm';
  if (/accel|\bg\b/.test(s)) return 'g';
  if (/deg|angle|°/.test(s)) return 'deg';
  return '';
}

function shortPartSubject(part: Part, _matchedId: string): string {
  return part.label;
}

const SIGNAL_PIN_RE =
  /^(SDA|SCL|SDI|SCK|SCLK|MOSI|MISO|CS|nCS|SS|DC|A0|RST|RESET|RES|DIN|DOUT|DATA|DAT|DIO|CLK|TRIG|ECHO|TX|RX|TXD|RXD|RS|E|EN|SIG|PWM|OUT|IN\d*|DIR|STEP|SW|DT)$/i;

/**
 * Quiet notes for simulated parts with a signal pin that reaches nothing on the board.
 */
export function collectMissingSignalNotes(board: Board, layout: Layout, translated: ToSimDocResult, cat: PwCatalog): string[] {
  const notes: string[] = [];
  const chk = checkLayout(board, layout);
  const nm = netMap(translated.doc);

  for (const [partId, rep] of Object.entries(translated.parts)) {
    if (rep.status !== 'simulated' || !rep.matchedId || !rep.ref) continue;
    if (boardOf(rep.matchedId)) continue; // MCU unused GPIO pins are normal
    const def = cat.get(rep.matchedId);
    if (!def || def.pins.length <= 2) continue;
    if (def.cat === 'connector' || def.cat === 'switch' || POT_ID_RE.test(rep.matchedId)) continue;
    const part = board.parts[partId];
    if (!part) continue;
    // Skip unplaced onboard parts
    if (part.kind === 'onboard' && !layout.placed[partId]) continue;

    // Only warn if the part has at least one wire (or is a display/sensor/driver on the board)
    const subject = shortPartSubject(part, rep.matchedId);
    const seenPins = new Set<string>();
    for (const [ourPin, pwNum] of Object.entries(rep.pinMap)) {
      const pwDef = def.pins.find(q => q.n === pwNum);
      const pinLabel = pwDef?.name ?? ourPin;
      if (pwDef && (pwDef.role === 'power' || pwDef.role === 'ground' || pwDef.role === 'nc')) continue;
      if (!SIGNAL_PIN_RE.test(pinLabel) && !SIGNAL_PIN_RE.test(ourPin)) continue;
      // Optional pins like CS/RST/MISO/SDO/CSB/INT/DRDY/AD0/BL/LED/RW on modules: skip unless essential
      if (/^(INT|DRDY|AD0|CSB|SDO|BL|LED|RW|R_W|RESET|RST|RES|MISO|DOUT|NC)$/i.test(pinLabel)) continue;

      const netName = nm.get(`${rep.ref}.${pwNum}`);
      const pinRef = `${partId}.${ourPin}`;
      const node = chk.pinToNode.get(pinRef);
      const group = node ? chk.compMeta.get(chk.find(node)) : undefined;
      const connectedOther = Boolean(group && group.pins.some((p: string) => !p.startsWith(partId + '.')));
      if (!netName && !connectedOther && !seenPins.has(pinLabel)) {
        seenPins.add(pinLabel);
        notes.push(`${subject}'s ${pinLabel} pin is not wired to anything.`);
      }
    }
  }
  return notes;
}

/** Plain-word position labels for a two-position switch matching its 3D nub motion in the default view. */
export function switchPositionLabels(
  part: Part,
  placement?: Pick<Placement, 'side' | 'rot'> | null,
): [string, string] {
  if (part.kind === 'offboard') return ['Down', 'Up'];
  if (!placement || part.pins.length < 2) return ['Position 1', 'Position 2'];
  const rot = (((placement.rot ?? 0) % 360) + 360) % 360;
  if (rot !== 0 && rot !== 90 && rot !== 180 && rot !== 270) return ['Position 1', 'Position 2'];
  const [x0, y0] = part.pins[0];
  const [x1, y1] = part.pins[part.pins.length - 1];
  let [rx, ry] = rotateLocal(x1 - x0, y1 - y0, rot);
  if (placement.side === 'back') rx = -rx;
  const wx = rx, wy = -ry; // world +x = Right, +y = Up in default view
  if (Math.abs(wx) === Math.abs(wy)) return ['Position 1', 'Position 2'];
  return Math.abs(wx) > Math.abs(wy) ? (wx > 0 ? ['Left', 'Right'] : ['Right', 'Left']) : (wy > 0 ? ['Down', 'Up'] : ['Up', 'Down']);
}

export function switchPositionLabel(
  part: Part,
  placement: Pick<Placement, 'side' | 'rot'> | null | undefined,
  state: 0 | 1,
): string {
  return switchPositionLabels(part, placement)[state ? 1 : 0];
}

/** Collect interactive controls (`Touch these`) for all buttons, switches, pots, and sensors on the board. */
export function collectControls(
  board: Board,
  layout: Layout,
  translated: ToSimDocResult,
  cat: PwCatalog,
  supplyMaxV: number,
): SimControl[] {
  const controls: SimControl[] = [];

  for (const [partId, rep] of Object.entries(translated.parts)) {
    if (rep.status !== 'simulated' || !rep.matchedId) continue;
    const part = board.parts[partId];
    if (!part) continue;
    if (part.kind === 'onboard' && !layout.placed[partId]) continue;

    const id = rep.matchedId;
    const color = part.kind === 'onboard' && part.color ? part.color : '#2c333d';
    const def: PwPartDef | undefined = cat.get(id);

    if (/^tact-/.test(id)) {
      controls.push({
        id: partId,
        partId,
        label: part.label,
        color,
        kind: 'button',
        value: 0,
      });
    } else if (/^(slide-spdt|toggle-spdt|ss-12d00)$/.test(id)) {
      const partPins = part.kind === 'onboard' ? part.pins.map(([, , n]) => n) : part.pins;
      let labels: [string, string] = ['Off', 'On'];
      let contacts: [string, string] | undefined;
      if (partPins.length === 3 && def && def.pins.length >= 3) {
        const ourForPw = (pwNum: number) => Object.entries(rep.pinMap).find(([, n]) => n === pwNum)?.[0];
        const p1 = ourForPw(def.pins[0].n) ?? partPins[0];
        const pCom = ourForPw(def.pins[1].n) ?? partPins[1];
        const p3 = ourForPw(def.pins[2].n) ?? partPins[2];
        contacts = [`${p1}-${pCom}`, `${pCom}-${p3}`];
        labels = switchPositionLabels(part, layout.placed[partId]);
      }
      controls.push({
        id: partId,
        partId,
        label: part.label,
        color,
        kind: 'switch',
        value: 0,
        labels,
        ...(contacts ? { contacts } : {}),
      });
    } else if (/^dipsw-/.test(id) && def) {
      const half = Math.floor(def.pins.length / 2);
      for (let k = 0; k < half; k++) {
        controls.push({
          id: `${partId}:${k}`,
          partId,
          label: `${part.label} ${k + 1}`,
          color,
          kind: 'switch',
          way: k,
          value: 0,
        });
      }
    } else if (POT_ID_RE.test(id)) {
      controls.push({
        id: partId,
        partId,
        label: part.label,
        color,
        kind: 'pot',
        min: 0,
        max: 100,
        step: 1,
        value: 50,
        unit: `${supplyMaxV} V`,
      });
    } else if (ANALOG_SENSOR_ID_RE.test(id)) {
      controls.push({
        id: partId,
        partId,
        label: part.label,
        color,
        kind: 'sensor',
        min: 100,
        max: 100000,
        step: 100,
        value: 10000,
        unit: 'ohm',
      });
    } else if (SONAR_ID_RE.test(id)) {
      controls.push({
        id: `${partId}:cm`,
        partId,
        label: `${part.label} distance`,
        color,
        kind: 'sensor',
        knob: 'cm',
        min: 2,
        max: 400,
        step: 1,
        value: 50,
        unit: 'cm',
      });
    } else {
      const i2c = i2cModel(id);
      const ow = wireModel(id);
      const li = listenerModel(id);
      const knobs = i2c?.knobs ?? ow?.knobs ?? li?.knobs ?? [];
      for (const k of knobs) {
        controls.push({
          id: `${partId}:${k.name}`,
          partId,
          label: knobs.length > 1 ? `${part.label} ${k.label.toLowerCase()}` : part.label,
          color,
          kind: 'sensor',
          knob: k.name,
          min: k.min,
          max: k.max,
          step: k.step,
          value: k.usual,
          unit: unitForKnob(k.name, k.label),
        });
      }
    }
  }

  return controls;
}

export function inspectBoardForSim(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  opts: ToSimDocOptions = {},
): { report: SimBoardReport; translated: ToSimDocResult } {
  const translated = toSimDoc(board, layout, cat, opts);

  let mcuPartId: string | null = null;
  let mcuLabel: string | null = null;
  let mcuSpecName: string | null = null;
  let mcuLanguage: 'arduino' | 'micropython' | 'python' | null = null;
  let mcuIsEsp = false;
  let mcuChip: EspChipId | null = null;
  let acceptsHex = false;
  let supplyMaxV = opts.supplyVolts ?? 5;

  const parts: SimPartSummary[] = [];

  for (const [partId, rep] of Object.entries(translated.parts)) {
    const part = board.parts[partId];
    if (!part) continue;
    const color = part.kind === 'onboard' && part.color ? part.color : '#4b5563';
    const role = classifyPartRole(rep.matchedId, rep.status, cat);
    const spec = rep.matchedId ? boardOf(rep.matchedId) : undefined;
    if (spec && !mcuPartId) {
      mcuPartId = partId;
      mcuLabel = part.label;
      mcuSpecName = spec.name;
      mcuLanguage = spec.language;
      mcuIsEsp = Boolean(spec.esp);
      mcuChip = espBoardInfoOf(part.kind === 'onboard' ? part.source : undefined, rep.matchedId)?.chip ?? null;
      acceptsHex = AVR_HEX_IDS.has(rep.matchedId!);
      supplyMaxV = spec.high;
    }
    const note =
      role === 'not simulated'
        ? 'Its pins do nothing here.'
        : spec?.esp
          ? 'Wi-Fi and Bluetooth are not connected here.'
          : undefined;
    parts.push({
      partId,
      label: part.label,
      color,
      role,
      matchedId: rep.matchedId,
      ...(note ? { note } : {}),
    });
  }

  if (!mcuPartId) {
    const sel = translated.powerOptions.find(o => o.id === translated.selectedPower) ?? translated.powerOptions[0];
    supplyMaxV = sel?.volts ?? opts.supplyVolts ?? 5;
  }

  const controls = collectControls(board, layout, translated, cat, supplyMaxV);
  const missingNotes = collectMissingSignalNotes(board, layout, translated, cat);

  return {
    translated,
    report: {
      hasMcu: mcuPartId !== null,
      mcuPartId,
      mcuLabel,
      mcuSpecName,
      mcuLanguage,
      mcuIsEsp,
      mcuChip,
      acceptsHex,
      supplyMaxV,
      parts,
      needsValue: translated.needsValue,
      powerOptions: translated.powerOptions,
      selectedPower: translated.selectedPower,
      controls,
      missingNotes,
    },
  };
}

/** Generate a starter test program from the board's real wiring using Perfwright's sketch.mjs / pystarter.mjs. */
export function generateStarterCode(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  opts: ToSimDocOptions = {},
): { name: string; text: string } | { error: string } {
  const { report, translated } = inspectBoardForSim(board, layout, cat, opts);
  if (!report.hasMcu || !report.mcuPartId) {
    return { error: 'This board has no controller chip to write code for.' };
  }
  const refMap = new Map<string, string>(), used = new Set<string>();
  for (const p of translated.doc.parts) {
    const raw = (translated.refToPartId[p.ref] ?? p.ref).replace(/[^A-Za-z0-9_]/g, '_');
    let id = /^[A-Za-z_]/.test(raw) ? raw : `p_${raw}`;
    for (let i = 2; used.has(id); i++) id = `${raw}_${i}`;
    used.add(id); refMap.set(p.ref, id);
  }
  const mapRef = (r: string) => refMap.get(r) ?? r;
  const doc = {
    ...translated.doc,
    parts: translated.doc.parts.map(p => ({ ...p, ref: mapRef(p.ref) })),
    nets: translated.doc.nets.map(n => ({ ...n, pins: n.pins.map(pin => { const i = pin.indexOf('.'); return mapRef(pin.slice(0, i)) + pin.slice(i); }) })),
  };
  const isArd = report.mcuLanguage === 'arduino';
  const res = (isArd ? exportSketch : exportPython)(doc, cat, board.name || 'board', mapRef(translated.partIdToRef[report.mcuPartId]));
  if (res.error || !res.text) return { error: res.error || 'Could not write a test program for this wiring yet.' };
  const mcuLabel = report.mcuLabel ?? report.mcuSpecName ?? report.mcuPartId;
  let text = res.text.replace(/^((?:#|\/\/) [^\n]*: pins for [^\n,]+, )[^\n]+/, `$1${mcuLabel}`);
  if (isArd) {
    const btnRe = /^  if \(digitalRead\((?:button|switch)\w+\) == (?:LOW|HIGH)\) Serial\.println\([^\n]+\);\n/gm;
    const btns = text.match(btnRe);
    if (btns?.length) {
      const poll = ['  if (millis() - lastPoll >= 50) {', '    lastPoll = millis();', ...btns.map(b => '  ' + b.trimEnd()), '  }'].join('\n');
      text = text.replace(btnRe, '').replace('unsigned long lastStep = 0;', 'unsigned long lastStep = 0, lastPoll = 0;').replace('  if (millis() - lastStep < 500) return;', `${poll}\n  if (millis() - lastStep < 500) return;`);
    }
  } else {
    text = text.replace(/^# The real Pico /m, `# The real ${mcuLabel} `);
    const btnRe = /^    if (?:button|switch)\w+\.(?:value\(\) == [01]|is_pressed):\n        print\([^\n]+\)\n/gm;
    const btns = text.match(btnRe);
    if (btns?.length) {
      const poll = ['    for _ in range(10):', ...btns.flatMap(b => b.trimEnd().split('\n').map(l => '    ' + l)), '        time.sleep(0.05)'].join('\n');
      text = text.replace(btnRe, '').replace(/^    time\.sleep\(0\.5\)$/m, poll);
    }
  }
  return { name: res.name || (isArd ? 'test.ino' : 'main.py'), text };
}

/**
 * Validate whether a code file can run on this board and pre-compile it to surface syntax errors with line numbers.
 */
export function checkCodeForBoard(
  report: SimBoardReport,
  code: SimCodeInput | null | undefined,
): SimCodeCheck {
  if (!report.hasMcu) return { ok: true, kind: 'none' };
  const hasBinPayload = Boolean((code?.bytes && code.bytes.length > 0) || (code?.files && code.files.length > 0));
  const text = code?.text ?? '';
  if (!code || (!hasBinPayload && !text.trim())) {
    return { ok: false, kind: 'none', error: 'Add code first, or write a test for this board.' };
  }

  const kind = hasBinPayload ? 'bin' : detectCodeKind(code.name, text);
  const boardLabel = report.mcuLabel ?? report.mcuSpecName ?? 'this board';

  if (kind === 'bin') {
    if (!hasBinPayload) {
      return { ok: false, kind: 'bin', error: ESP32_BIN_MESSAGE };
    }
    if (!report.mcuIsEsp) {
      return {
        ok: false,
        kind: 'bin',
        error: `ESP32 firmware (.bin) only runs on ESP32 boards. ${boardLabel} uses ${report.mcuLanguage === 'arduino' ? 'a sketch (.ino) or .hex file' : 'MicroPython (.py)'}.`,
      };
    }
    try {
      prepareEspFirmware({ name: code.name, bytes: code.bytes, files: code.files }, report.mcuChip ?? null);
      return { ok: true, kind: 'bin' };
    } catch (err) {
      const parsed = parseCodeError(err);
      return { ok: false, kind: 'bin', error: parsed.message };
    }
  }

  if (kind === 'hex') {
    if (!report.acceptsHex) {
      return {
        ok: false,
        kind: 'hex',
        error: `.hex files only run on AVR Arduino boards (like Arduino Nano). ${boardLabel} uses ${report.mcuLanguage === 'arduino' ? 'a sketch (.ino)' : 'MicroPython (.py)'}.`,
      };
    }
    try {
      readHex(text);
      return { ok: true, kind: 'hex' };
    } catch (err) {
      return { ok: false, kind: 'hex', ...parseCodeError(err) };
    }
  }

  if (kind === 'ino') {
    if (report.mcuLanguage !== 'arduino') {
      if (report.mcuIsEsp) {
        return {
          ok: false,
          kind: 'ino',
          error: `${boardLabel} runs compiled ESP32 firmware (.bin) or MicroPython (.py) here. In PlatformIO, drop the .pio/build/<name> folder. In Arduino IDE, use Sketch > Export Compiled Binary, then drop the .merged.bin file.`,
        };
      }
      return {
        ok: false,
        kind: 'ino',
        error: `${boardLabel} runs ${report.mcuLanguage === 'python' ? 'Python' : 'MicroPython'} (.py) here. Arduino sketches (.ino) only run on Arduino boards.`,
      };
    }
    try {
      compile(text);
      return { ok: true, kind: 'ino' };
    } catch (err) {
      return { ok: false, kind: 'ino', ...parseCodeError(err) };
    }
  }

  if (kind === 'py') {
    if (report.mcuLanguage === 'arduino') {
      return {
        ok: false,
        kind: 'py',
        error: `${boardLabel} runs Arduino sketches (.ino) or .hex files here, not Python.`,
      };
    }
    try {
      readPython(text, report.mcuLanguage ?? 'micropython');
      return { ok: true, kind: 'py' };
    } catch (err) {
      return { ok: false, kind: 'py', ...parseCodeError(err) };
    }
  }

  return { ok: false, kind: 'none', error: 'Use a .ino, .py or .hex file.' };
}
