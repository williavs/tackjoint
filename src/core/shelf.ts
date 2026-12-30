import { isAllowedStepUrl, makeShelfPartId, MAX_BOARD_HOLES, MAX_NAME_STR, MAX_PART_PINS, MAX_SHORT_STR, type Project } from "./project.ts";
import type { OffboardPart, OnboardPart, Part, PartCredit, Pin } from "./types.ts";

export const SEARCH_SYNONYMS: Record<string, readonly string[]> = {
  cap: ["cap", "capacitor"],
  caps: ["cap", "capacitor"],
  pot: ["pot", "potentiometer", "trimmer"],
  pots: ["pot", "potentiometer", "trimmer"],
  screen: ["screen", "display", "oled", "tft", "lcd", "e-ink", "epaper"],
  amp: ["amp", "amplifier"],
  button: ["button", "push button", "tactile", "switch"],
  knob: ["knob", "potentiometer", "rotary", "encoder"],
  mic: ["mic", "microphone"],
  esp: ["esp", "esp32", "esp8266"],
  neopixel: ["neopixel", "ws2812", "dotstar"],
};

/** Normalize sizes and punctuation so "5 mm" == "5mm", "6 × 6" == "6x6". */
export function normQuery(s: string): string {
  return s
    .toLowerCase()
    .replace(/(\d)\s*mm\b/g, "$1mm")
    .replace(/(\d)\s*[x×]\s*(?=\d)/g, "$1x")
    .replace(/(\d)\s*in\b/g, "$1in");
}

export interface ShelfCredit {
  name: string;
  licence: string;
  url: string;
}

export interface ShelfBody {
  w: number;
  l: number;
  h: number;
}

export interface ShelfStep {
  url: string;
  offset: [number, number, number];
  rotate: [number, number, number];
}

export interface ShelfMissing {
  name: string;
  why: string;
}

export interface ShelfEntry {
  id: string;
  name: string;
  kind: string;
  pins: Pin[];
  body: ShelfBody;
  at: [number, number];
  standoff?: number;
  bend?: number;
  spread?: [number, number];
  joined?: [string, string][];
  guess?: true;
  check?: true;
  stripOnly?: true;
  verified?: string;
  roles?: string[];
  common?: number | true;
  off?: true;
  step?: ShelfStep;
  look?: string;
  from: number;
  page?: string;
}

export interface ShelfFile {
  made: string;
  credits: ShelfCredit[];
  parts: ShelfEntry[];
  missing: ShelfMissing[];
}

const PITCH_MM = 2.54;
const MIN_BODY_MM = 1;
const MAX_BODY_MM = 200;
const MAX_PIN_TO_BODY_MM = 6;
const MAX_BEND_MM = 1.3;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOP_KEYS = new Set(["made", "credits", "parts", "missing"]);
const CREDIT_KEYS = new Set(["name", "licence", "url"]);
const ENTRY_KEYS = new Set([
  "id",
  "name",
  "kind",
  "pins",
  "body",
  "at",
  "standoff",
  "bend",
  "spread",
  "joined",
  "guess",
  "check",
  "stripOnly",
  "verified",
  "roles",
  "common",
  "off",
  "step",
  "look",
  "from",
  "page",
]);
const BODY_KEYS = new Set(["w", "l", "h"]);
const STEP_KEYS = new Set(["url", "offset", "rotate"]);
const MISSING_KEYS = new Set(["name", "why"]);

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function hasBadProtoKey(v: unknown, depth = 0): boolean {
  if (depth > 20 || !v || typeof v !== "object") return false;
  if (Array.isArray(v)) {
    for (const item of v) if (hasBadProtoKey(item, depth + 1)) return true;
    return false;
  }
  for (const key of Object.keys(v as Record<string, unknown>)) {
    if (PROTO_KEYS.has(key)) return true;
    if (hasBadProtoKey((v as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function unknownKey(obj: Record<string, unknown>, allowed: Set<string>): string | null {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return k;
  }
  return null;
}

function isHttpsUrl(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("https://") && v.length <= 512 && !/\s/.test(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNumTuple(v: unknown, len: number): v is number[] {
  return Array.isArray(v) && v.length === len && v.every(isFiniteNum);
}

/** Distance from point (px, py) to axis-aligned rectangle [x0, x1] x [y0, y1] (0 if inside or on edge). */
function distToRect(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

/** Strictly validate a parsed shelf JSON object. Returns null when valid, or a short plain-language reason. */
export function validateShelf(val: unknown): string | null {
  if (!isPlainObj(val)) return "Shelf must be a JSON object.";
  if (hasBadProtoKey(val)) return "Shelf contains an unsafe key.";
  const badTop = unknownKey(val, TOP_KEYS);
  if (badTop) return `Shelf has unknown top-level key "${badTop}".`;

  if (typeof val.made !== "string" || !DATE_RE.test(val.made) || Number.isNaN(Date.parse(val.made))) {
    return "Shelf made date must be YYYY-MM-DD.";
  }

  // Credits
  if (!Array.isArray(val.credits) || val.credits.length === 0) {
    return "Shelf credits must be a non-empty array.";
  }
  for (let i = 0; i < val.credits.length; i++) {
    const cr = val.credits[i];
    if (!isPlainObj(cr)) return `Credit #${i} must be an object.`;
    const badK = unknownKey(cr, CREDIT_KEYS);
    if (badK) return `Credit #${i} has unknown key "${badK}".`;
    if (typeof cr.name !== "string" || !cr.name.trim() || cr.name.length > 160) {
      return `Credit #${i} needs a valid name.`;
    }
    if (typeof cr.licence !== "string" || !cr.licence.trim() || cr.licence.length > 160) {
      return `Credit #${i} needs a valid licence.`;
    }
    if (!isHttpsUrl(cr.url)) return `Credit #${i} needs a valid https URL.`;
  }

  // Parts
  if (!Array.isArray(val.parts) || val.parts.length === 0) {
    return "Shelf parts must be a non-empty array.";
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenCommonRanks = new Set<number>();

  for (let i = 0; i < val.parts.length; i++) {
    const p = val.parts[i];
    if (!isPlainObj(p)) return `Part #${i} must be an object.`;
    const badK = unknownKey(p, ENTRY_KEYS);
    if (badK) return `Part #${i} has unknown key "${badK}".`;

    if (
      typeof p.id !== "string" ||
      !p.id.trim() ||
      p.id.length > MAX_SHORT_STR ||
      /[\s.]/.test(p.id) ||
      PROTO_KEYS.has(p.id)
    ) {
      return `Part #${i} has invalid id.`;
    }
    if (seenIds.has(p.id)) return `Duplicate part id "${p.id}".`;
    seenIds.add(p.id);

    const tag = `Part "${p.id}"`;
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > MAX_NAME_STR) {
      return `${tag} needs a valid name.`;
    }
    const nameKey = p.name.trim().toLowerCase();
    if (seenNames.has(nameKey)) return `${tag} has duplicate name "${p.name}".`;
    seenNames.add(nameKey);

    if (typeof p.kind !== "string" || !p.kind.trim() || p.kind.length > 40) {
      return `${tag} needs a valid kind.`;
    }

    if (!Number.isInteger(p.from) || (p.from as number) < 0 || (p.from as number) >= val.credits.length) {
      return `${tag} has invalid credit index.`;
    }

    if (p.page !== undefined && !isHttpsUrl(p.page)) {
      return `${tag} has invalid page URL.`;
    }

    // Body
    if (!isPlainObj(p.body)) return `${tag} needs a body object.`;
    const badB = unknownKey(p.body, BODY_KEYS);
    if (badB) return `${tag} body has unknown key "${badB}".`;
    const bw = p.body.w;
    const bl = p.body.l;
    const bh = p.body.h;
    if (
      !isFiniteNum(bw) || bw < MIN_BODY_MM || bw > MAX_BODY_MM ||
      !isFiniteNum(bl) || bl < MIN_BODY_MM || bl > MAX_BODY_MM ||
      !isFiniteNum(bh) || bh < MIN_BODY_MM || bh > MAX_BODY_MM
    ) {
      return `${tag} body dimensions must be between ${MIN_BODY_MM} and ${MAX_BODY_MM} mm.`;
    }

    // Body centre relative to pin 1 (+y down)
    if (!isNumTuple(p.at, 2)) return `${tag} at must be [x, y] in mm.`;
    const [ax, ay] = p.at;
    const x0 = ax - bw / 2;
    const x1 = ax + bw / 2;
    const y0 = ay - bl / 2;
    const y1 = ay + bl / 2;

    // Pins
    if (!Array.isArray(p.pins) || p.pins.length === 0 || p.pins.length > MAX_PART_PINS) {
      return `${tag} needs between 1 and ${MAX_PART_PINS} pins.`;
    }
    const seenPinNames = new Set<string>();
    const seenXY = new Set<string>();
    for (let j = 0; j < p.pins.length; j++) {
      const pin = p.pins[j];
      if (!Array.isArray(pin) || pin.length !== 3) return `${tag} pin #${j} is malformed.`;
      const [dx, dy, pname] = pin;
      if (
        !Number.isInteger(dx) || !Number.isInteger(dy) ||
        Math.abs(dx) > MAX_BOARD_HOLES || Math.abs(dy) > MAX_BOARD_HOLES
      ) {
        return `${tag} pin #${j} coordinates must be integers within ${MAX_BOARD_HOLES} holes.`;
      }
      if (j === 0 && (dx !== 0 || dy !== 0)) {
        return `${tag} first pin must be at [0, 0].`;
      }
      if (typeof pname !== "string" || !pname.trim() || pname.length > MAX_SHORT_STR) {
        return `${tag} pin #${j} needs a valid name.`;
      }
      if (seenPinNames.has(pname)) return `${tag} has duplicate pin name "${pname}".`;
      const xyKey = `${dx},${dy}`;
      if (seenXY.has(xyKey)) return `${tag} has two pins at hole (${dx}, ${dy}).`;
      seenPinNames.add(pname);
      seenXY.add(xyKey);

      const d = distToRect(dx * PITCH_MM, dy * PITCH_MM, x0, y0, x1, y1);
      if (d > MAX_PIN_TO_BODY_MM + 1e-6) {
        return `${tag} pin "${pname}" is ${d.toFixed(2)} mm outside body (max ${MAX_PIN_TO_BODY_MM} mm).`;
      }
    }

    // Optional fields
    if (p.standoff !== undefined && (!isFiniteNum(p.standoff) || p.standoff < 0 || p.standoff > 50)) {
      return `${tag} standoff must be between 0 and 50 mm.`;
    }
    if (p.bend !== undefined && (!isFiniteNum(p.bend) || p.bend <= 0 || p.bend > MAX_BEND_MM + 1e-6)) {
      return `${tag} bend must be in (0, ${MAX_BEND_MM}] mm.`;
    }
    if (p.spread !== undefined) {
      if (
        !Array.isArray(p.spread) || p.spread.length !== 2 ||
        !Number.isInteger(p.spread[0]) || !Number.isInteger(p.spread[1]) ||
        p.spread[0] < 1 || p.spread[1] > 20 || p.spread[0] >= p.spread[1]
      ) {
        return `${tag} spread must be [min, max] integer holes.`;
      }
      if (p.pins.length !== 2) return `${tag} spread is only valid on two-pin parts.`;
      const p0 = p.pins[0] as Pin, p1 = p.pins[1] as Pin;
      const span = Math.max(Math.abs(p1[0] - p0[0]), Math.abs(p1[1] - p0[1]));
      if (span < p.spread[0] || span > p.spread[1]) {
        return `${tag} default pin span (${span}) is outside spread [${p.spread[0]}, ${p.spread[1]}].`;
      }
    }
    if (p.joined !== undefined) {
      if (!Array.isArray(p.joined) || p.joined.length === 0) return `${tag} joined must be a non-empty array of pairs.`;
      for (const pair of p.joined) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          return `${tag} has malformed joined pair.`;
        }
        if (pair[0] === pair[1] || !seenPinNames.has(pair[0]) || !seenPinNames.has(pair[1])) {
          return `${tag} joined pair [${pair[0]}, ${pair[1]}] references unknown or identical pin.`;
        }
      }
    }
    if (p.guess !== undefined && p.guess !== true) return `${tag} guess must be true when set.`;
    if (p.check !== undefined && p.check !== true) return `${tag} check must be true when set.`;
    if (p.stripOnly !== undefined && p.stripOnly !== true) return `${tag} stripOnly must be true when set.`;
    if (p.verified !== undefined && (typeof p.verified !== "string" || !p.verified.trim() || p.verified.length > 64)) {
      return `${tag} verified must be a short string when set.`;
    }
    if (p.roles !== undefined) {
      if (!Array.isArray(p.roles) || p.roles.length !== p.pins.length || !p.roles.every((r: unknown) => typeof r === "string" && r.length <= 32)) {
        return `${tag} roles must be a string array matching pins length.`;
      }
    }
    if (p.off !== undefined && p.off !== true) return `${tag} off must be true when set.`;
    if (p.common !== undefined) {
      if (p.common !== true) {
        if (!Number.isInteger(p.common) || (p.common as number) < 1) {
          return `${tag} common must be true or a positive integer.`;
        }
        if (seenCommonRanks.has(p.common as number)) {
          return `${tag} has duplicate common rank ${p.common}.`;
        }
        seenCommonRanks.add(p.common as number);
      }
    }
    if (p.step !== undefined) {
      if (!isPlainObj(p.step)) return `${tag} step must be an object.`;
      const badS = unknownKey(p.step, STEP_KEYS);
      if (badS) return `${tag} step has unknown key "${badS}".`;
      if (!isAllowedStepUrl(p.step.url)) return `${tag} step.url must be an allowed https URL.`;
      if (!isNumTuple(p.step.offset, 3)) return `${tag} step.offset must be [x, y, z].`;
      if (!isNumTuple(p.step.rotate, 3)) return `${tag} step.rotate must be [rx, ry, rz].`;
    }
    if (p.look !== undefined && !isAllowedStepUrl(p.look)) {
      return `${tag} look must be an allowed https URL.`;
    }
  }

  // Missing
  if (!Array.isArray(val.missing)) return "Shelf missing must be an array.";
  const seenMissing = new Set<string>();
  for (let i = 0; i < val.missing.length; i++) {
    const m = val.missing[i];
    if (!isPlainObj(m)) return `Missing #${i} must be an object.`;
    const badM = unknownKey(m, MISSING_KEYS);
    if (badM) return `Missing #${i} has unknown key "${badM}".`;
    if (typeof m.name !== "string" || !m.name.trim() || m.name.length > MAX_NAME_STR) {
      return `Missing #${i} needs a valid name.`;
    }
    if (typeof m.why !== "string" || !m.why.trim() || m.why.length > 240) {
      return `Missing #${i} needs a valid why.`;
    }
    const mk = m.name.trim().toLowerCase();
    if (seenMissing.has(mk)) return `Duplicate missing name "${m.name}".`;
    seenMissing.add(mk);
  }

  return null;
}

export const VALUE_KINDS = new Set(["resistor", "capacitor", "crystal"]);

/** Build a part label incorporating an optional user-supplied Value (e.g. "330" -> "Resistor 330"). */
export function valueLabel(entryName: string, kind: string, rawValue?: string): string {
  const val = (rawValue ?? "").trim().replace(/\s+/g, " ");
  if (!val) return entryName;
  const k = kind.toLowerCase();
  let out: string;
  if (k === "resistor") {
    out = /^resistor\b/i.test(entryName) ? `Resistor ${val}` : `${entryName} ${val}`;
  } else if (k === "capacitor") {
    const m = /^(electrolytic|ceramic|film)\s+capacitor\b/i.exec(entryName);
    out = m ? `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} capacitor ${val}` : `Capacitor ${val}`;
  } else if (k === "crystal") {
    out = `Crystal ${val}`;
  } else {
    out = `${entryName} ${val}`;
  }
  return out.slice(0, MAX_NAME_STR);
}

/** Current hole span of a two-pin spreadable onboard part, or null if not spreadable. */
export function partSpreadSpan(part: Part): number | null {
  if (part.kind !== "onboard" || !part.spread || part.pins.length !== 2) return null;
  const [x0, y0] = part.pins[0];
  const [x1, y1] = part.pins[1];
  return Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
}

/** Return a copy of a spreadable two-pin onboard part with its leg spacing set to `holesApart`. */
export function applyPartSpread(part: OnboardPart, holesApart: number): OnboardPart {
  if (!part.spread || part.pins.length !== 2) return structuredClone(part);
  const [minS, maxS] = part.spread;
  const target = Math.max(minS, Math.min(maxS, Math.round(holesApart)));
  const out = structuredClone(part);
  const [x0, y0] = out.pins[0];
  const [x1, y1, name1] = out.pins[1];
  const dx = x1 - x0, dy = y1 - y0;
  const alongX = Math.abs(dx) >= Math.abs(dy);
  const oldSpan = alongX ? Math.abs(dx) : Math.abs(dy);
  if (target === oldSpan) return out;
  const sign = alongX ? (dx >= 0 ? 1 : -1) : (dy >= 0 ? 1 : -1);
  const nx1 = alongX ? x0 + sign * target : x1;
  const ny1 = alongX ? y1 : y0 + sign * target;
  out.pins[1] = [nx1, ny1, name1];

  const xs = [out.pins[0][0], out.pins[1][0]];
  const ys = [out.pins[0][1], out.pins[1][1]];
  out.w = Math.max(1, Math.max(...xs) - Math.min(...xs) + 1);
  out.h = Math.max(1, Math.max(...ys) - Math.min(...ys) + 1);

  const deltaMm = (target - oldSpan) * PITCH_MM * sign;
  const pin1At = out.pin1_at_mm as [number, number] | undefined;
  const sizeMm = out.size_mm as [number, number, number] | undefined;

  if (pin1At) {
    const atX = -pin1At[0], atY = pin1At[1];
    const midOld = (oldSpan * PITCH_MM * sign) / 2;
    const isSymmetric = alongX ? Math.abs(atX - midOld) < 1.0 : Math.abs(atY - midOld) < 1.0;
    if (isSymmetric) {
      const shift = Math.round((deltaMm / 2) * 1000) / 1000;
      if (alongX) {
        out.pin1_at_mm = [Math.round((pin1At[0] - shift) * 1000) / 1000, pin1At[1]];
        if (out.step) out.step.offset[0] = Math.round((out.step.offset[0] + shift) * 1000) / 1000;
      } else {
        out.pin1_at_mm = [pin1At[0], Math.round((pin1At[1] + shift) * 1000) / 1000];
        if (out.step) out.step.offset[1] = Math.round((out.step.offset[1] - shift) * 1000) / 1000;
      }
    }
  }
  if (sizeMm && target < oldSpan) {
    const oldMm = oldSpan * PITCH_MM;
    const newMm = target * PITCH_MM;
    if (alongX && Math.abs(sizeMm[0] - oldMm) < 0.25) {
      sizeMm[0] = Math.round(newMm * 100) / 100;
    } else if (!alongX && Math.abs(sizeMm[1] - oldMm) < 0.25) {
      sizeMm[1] = Math.round(newMm * 100) / 100;
    }
  }
  return out;
}

export interface ShelfToPartOptions {
  credit?: ShelfCredit | PartCredit;
  asOffboard?: boolean;
  spread?: number;
  label?: string;
  value?: string;
  color?: string;
}

export const HEADER_BAR_MM = 2.5;
const HEADER_MODULE_KINDS = new Set(["display", "module", "board", "sensor", "wireless", "audio", "driver", "power"]);
const OWN_PACKAGE_RE = /\b(?:panel meter|inductor|ferrite|thermistor|ldr\b|photoresistor|reed switch|trimpot|potentiometer|bnc|icsp|bc9vpc|barrel jack|screw terminal|pin header|on (?:two|three|four) wires)\b|\((?:wires|pads)\)|^(?:rotary|shaft) encoder$/i;
const BARE_7SEG_RE = /\b7-?seg(?:ment)?\b/i;
const PW_MODULE_HINT_RE = /\b(?:module|breakout|board|carrier|devkit|mini|micro|xiao|pico|uno|esp|hc-|gy-|rc522|rfid|gps|rtc|sdcard|sd card|oled|tft|lcd|display|matrix|epaper|e-?ink|backpack|feather|shield|player|converter|expander|driver|buck|boost|joystick|touch|soil|sound|obstacle|gas|air quality|heart|pulse|amp|radio|wifi|bluetooth|lora|reader|cam|adafruit|sparkfun|pololu|seeed|sr04)\b/i;

/** Default seat height (mm) for an onboard shelf part: explicit shelf standoff wins; KiCad 3D models and bare packages stay on the board; pin-header PCB modules sit on a 2.5 mm header bar. */
export function defaultShelfStandoff(entry: Pick<ShelfEntry, "id" | "name" | "kind" | "standoff" | "off" | "step">): number | undefined {
  if (entry.standoff !== undefined) return entry.standoff;
  if (entry.off || entry.step || entry.id.startsWith("kc-")) return undefined;
  if (/\bon a header\b/i.test(entry.name)) return HEADER_BAR_MM;
  if (!HEADER_MODULE_KINDS.has(entry.kind)) return undefined;
  if (OWN_PACKAGE_RE.test(entry.name) || (BARE_7SEG_RE.test(entry.name) && !/\bbackpack\b/i.test(entry.name))) return undefined;
  if (entry.id.startsWith("pw-") && entry.kind !== "board" && entry.kind !== "display" && !PW_MODULE_HINT_RE.test(entry.name)) return undefined;
  return HEADER_BAR_MM;
}

/** Convert a validated ShelfEntry into a self-contained OnboardPart or OffboardPart for a perfboard project. */
/** Adds a shelf part, unplaced, under `id` or a fresh one; the agent's add verb and the hook-up plan both use it. */
export function addShelfPart(p: Pick<Project, "parts" | "board">, shelf: ShelfFile, entry: ShelfEntry, opts: Omit<ShelfToPartOptions, "credit"> & { id?: string } = {}): string {
  const id = opts.id ?? makeShelfPartId(entry.kind, Object.keys(p.parts), p.board);
  p.parts[id] = shelfToPart(entry, { ...opts, credit: shelf.credits[entry.from] });
  return id;
}

export function shelfToPart(entry: ShelfEntry, opts?: ShelfToPartOptions): Part {
  const label = (opts?.label ?? entry.name).trim().slice(0, MAX_NAME_STR) || entry.name;
  const val = opts?.value?.trim().replace(/\s+/g, " ").slice(0, MAX_SHORT_STR) || undefined;
  const credit: PartCredit | undefined = opts?.credit
    ? { name: opts.credit.name, licence: opts.credit.licence }
    : undefined;

  if (opts?.asOffboard ?? entry.off) {
    const out: OffboardPart = {
      label,
      kind: "offboard",
      pins: entry.pins.map(([, , name]) => name),
      size_mm: [entry.body.w, entry.body.l, entry.body.h],
      ...(entry.guess ? { guess: true } : {}),
      ...(entry.check ? { check: true } : {}),
      ...(entry.joined ? { joined: entry.joined.map(([a, b]) => [a, b] as [string, string]) } : {}),
      ...(credit ? { credit } : {}),
      ...(val ? { value: val } : {}),
      source: entry.id,
      // what the part looks like, kept so it can be drawn as itself once it is glued to the board
      shape: {
        pins: entry.pins.map(([dx, dy, name]) => [dx, dy, name]), pin1_at_mm: [-entry.at[0], entry.at[1]],
        ...(entry.step ? { step: { url: entry.step.url, offset: [...entry.step.offset], rotate: [...entry.step.rotate] } } : {}),
      },
    };
    return out;
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [dx, dy] of entry.pins) {
    if (dx < minX) minX = dx;
    if (dx > maxX) maxX = dx;
    if (dy < minY) minY = dy;
    if (dy > maxY) maxY = dy;
  }
  const w = Math.max(1, maxX - minX + 1);
  const h = Math.max(1, maxY - minY + 1);

  const standoff = defaultShelfStandoff(entry);
  const part: OnboardPart = {
    label,
    kind: "onboard",
    w,
    h,
    ...(opts?.color ? { color: opts.color } : {}),
    pins: entry.pins.map(([dx, dy, name]) => [dx, dy, name]),
    size_mm: [entry.body.w, entry.body.l, entry.body.h],
    // extras.ts convention: pin1_at_mm is pin 1 from body centre in own frame with +y UP;
    // entry.at is body centre from pin 1 in own frame with +y DOWN -> pin1_at_mm = [-at[0], at[1]].
    pin1_at_mm: [-entry.at[0], entry.at[1]],
    ...(standoff !== undefined ? { standoff_mm: standoff } : {}),
    ...(entry.guess ? { guess: true } : {}),
    ...(entry.check ? { check: true } : {}),
    ...(entry.stripOnly ? { stripOnly: true } : {}),
    ...(entry.step
      ? {
          step: {
            url: entry.step.url,
            offset: [...entry.step.offset] as [number, number, number],
            rotate: [...entry.step.rotate] as [number, number, number],
          },
        }
      : {}),
    ...(entry.spread ? { spread: [entry.spread[0], entry.spread[1]] as [number, number] } : {}),
    ...(entry.joined ? { joined: entry.joined.map(([a, b]) => [a, b] as [string, string]) } : {}),
    ...(entry.bend !== undefined ? { bend_mm: entry.bend } : {}),
    ...(credit ? { credit } : {}),
    ...(val ? { value: val } : {}),
    source: entry.id,
  };
  return opts?.spread !== undefined && part.spread ? applyPartSpread(part, opts.spread) : part;
}
