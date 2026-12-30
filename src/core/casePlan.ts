// Pure enclosure planner: turns a perfboard Board + Layout + CaseSettings into shellsmith Part[] & Params,
// plus exact real-part solids and opening probes for post-build proof. Zero runtime imports from shellsmith or manifold-3d.
import { holeXY, parseHoleId, pinCoords } from "./board.ts";
import { type BodyBox, DEFAULTS as BOARD_DEFAULTS, boardRectMm, bodyBoxMm, gluedBoxMm, jointFace, padsOwner, partX, thickness } from "./extras.ts";
import type { Board, Layout, Part, Side } from "./types.ts";

export type CaseLid = "screws" | "snap" | "press" | "slide";
export type CaseShape = "box" | "hug";
export type CaseUp = Side;
export type OffboardPlace = "left" | "right" | "near" | "far" | "top" | "inside";
export type OpeningKind = "none" | "window" | "hole" | "side";
export type PartCategory = "display" | "light" | "button" | "knob" | "jack" | "mcu-usb" | "other";

export interface PartCaseOverride {
  opening?: OpeningKind;
  w?: number;
  h?: number;
  place?: OffboardPlace;
}

export interface PartStem { cx: number; cy: number; w: number; l: number; lo: number; hi: number }
export interface PartGlass { rect?: [number, number, number, number]; zTop?: number; round?: true; stem?: PartStem; guess?: true }

export interface CaseSettings {
  lid: CaseLid;
  shape: CaseShape;
  up?: CaseUp;
  wall: number;
  room: number;
  cornerHoles: boolean;
  holeSize: number;
  holeInset: number;
  parts?: Record<string, PartCaseOverride>;
}

export const DEFAULT_CASE_SETTINGS: CaseSettings = {
  lid: "screws",
  shape: "box",
  wall: 2.0,
  room: 0.4,
  cornerHoles: false,
  holeSize: 2.2,
  holeInset: 2.0,
};

export const CASE_LIMITS = {
  wallMin: 1.2,
  wallMax: 4.0,
  roomMin: 0.2,
  roomMax: 1.5,
  holeSizeMin: 0.5,
  holeSizeMax: 10.0,
  holeSizeRefuseUnder: 1.95,
  holeInsetMin: 0.5,
  holeInsetMax: 20.0,
  openDimMin: 1.0,
  openDimMax: 300.0,
  maxPartOverrides: 250,
} as const;

export const OFFBOARD_DEFAULT_SIZE_MM: [number, number, number] = [15, 15, 10];

// Structural match to shellsmith/src/geom.ts Bit, Part, and Params (keeps casePlan.ts free of runtime shellsmith imports).
export type ShellsmithWall = -2 | -3 | -7 | -8;

export interface ShellsmithBit {
  kind: "button" | "socket" | "switch" | "light" | "mic" | "sensor" | "sound" | "card" | "window" | "shaft";
  plan: number[];
  lo: number;
  hi: number;
  wall?: ShellsmithWall;
  past?: number;
  down?: true;
  what?: string;
  on: boolean;
}

export interface ShellsmithPart {
  id: number;
  name: string;
  points: Float32Array;
  pieces?: Float32Array[];
  glass?: Float32Array;
  holes?: Float32Array;
  bits?: ShellsmithBit[];
  matrix: number[];
  port?: number;
  loose?: boolean;
  side?: number;
  mount?: number[];
  stem?: number;
  under?: number;
  low?: Float32Array;
}

export interface ShellsmithBoxParams {
  mode: "box";
  shape: CaseShape;
  lid: CaseLid;
  headroom: number;
  radius: number;
  tol: number;
  screw: "m2" | "m25" | "m3";
  wall: number;
  floor: number;
  lip: number;
  fit: number;
  cradle: number;
  screws: number;
  insert: number;
  grill: number;
  clips: number;
}

export interface Box3Mm {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
}

export interface RealSolidSpec {
  id: string;
  label: string;
  partIndex: number;
  boxes: Box3Mm[];
  cylinder?: {
    axis: "x" | "y" | "z";
    cx: number;
    cy: number;
    cz: number;
    r: number;
    len: number;
  };
}

export interface OpeningProbe {
  partId: string;
  label: string;
  kind: "top-rect" | "top-round" | "wall-rect" | "wall-round";
  wall?: "left" | "right" | "near" | "far";
  cx: number;
  cy: number;
  cz: number;
  w: number;
  h: number;
  fromEdge: number;
  partIndex: number;
  bitIndex?: number;
}

export interface OffboardPlacement3D {
  partId: string;
  label: string;
  partIndex: number;
  color: string;
  place: OffboardPlace;
  cx: number;
  cy: number;
  cz: number;
  w: number;
  l: number;
  h: number;
  opening: OpeningKind;
}

export interface PlannedPartRow {
  id: string;
  label: string;
  color: string;
  kind: "onboard" | "offboard";
  category: PartCategory;
  side?: Side;
  place: OffboardPlace | "top" | "left" | "right" | "near" | "far" | "glued";
  opening: OpeningKind;
  openingW: number;
  openingH: number;
  openingIsGuess: boolean;
  sizeIsGuess: boolean;
  sizeMm: [number, number, number];
  summary: string;
}

export interface CasePlan {
  empty: boolean;
  settings: CaseSettings;
  up: CaseUp;
  effectiveLid: CaseLid;
  effectiveShape: CaseShape;
  hasTopOpening: boolean;
  slidesDisabledReason: string | null;
  cornerHoleError: string | null;
  boardCenter: [number, number];
  boardSize: [number, number];
  boardSizeIsGuess: boolean;
  zBoard: number;
  parts: ShellsmithPart[];
  pieceLabels: string[];
  params: ShellsmithBoxParams;
  rows: PlannedPartRow[];
  realSolids: RealSolidSpec[];
  probes: OpeningProbe[];
  offboard3D: OffboardPlacement3D[];
  guesses: string[];
}

const VALID_LIDS = new Set<string>(["screws", "snap", "press", "slide"]);
const VALID_SHAPES = new Set<string>(["box", "hug"]);
const VALID_UPS = new Set<string>(["front", "back"]);
const VALID_PLACES = new Set<string>(["left", "right", "near", "far", "top", "inside"]);
const VALID_OPENINGS = new Set<string>(["none", "window", "hole", "side"]);
const CASE_TOP_KEYS = new Set<string>(["lid", "shape", "up", "wall", "room", "cornerHoles", "holeSize", "holeInset", "parts"]);
const PART_OVERRIDE_KEYS = new Set<string>(["opening", "w", "h", "place"]);
const PROTO_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const inRange = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

/** Validate saved or imported CaseSettings. Returns null when valid, or a short plain-language reason. */
export function validateCaseSettings(val: unknown): string | null {
  if (!isPlainObj(val)) return "Case settings must be an object.";
  for (const k of Object.keys(val)) {
    if (PROTO_KEYS.has(k) || !CASE_TOP_KEYS.has(k)) return `Unknown case setting "${k}".`;
  }
  if (val.lid !== undefined && (typeof val.lid !== "string" || !VALID_LIDS.has(val.lid))) {
    return "Case lid setting is invalid.";
  }
  if (val.shape !== undefined && (typeof val.shape !== "string" || !VALID_SHAPES.has(val.shape))) {
    return "Case shape setting is invalid.";
  }
  if (val.up !== undefined && (typeof val.up !== "string" || !VALID_UPS.has(val.up))) {
    return "Case side-up setting is invalid.";
  }
  if (val.wall !== undefined && !inRange(val.wall, CASE_LIMITS.wallMin, CASE_LIMITS.wallMax)) {
    return `Case wall must be between ${CASE_LIMITS.wallMin} and ${CASE_LIMITS.wallMax} mm.`;
  }
  if (val.room !== undefined && !inRange(val.room, CASE_LIMITS.roomMin, CASE_LIMITS.roomMax)) {
    return `Room around parts must be between ${CASE_LIMITS.roomMin} and ${CASE_LIMITS.roomMax} mm.`;
  }
  if (val.cornerHoles !== undefined && typeof val.cornerHoles !== "boolean") {
    return "Case corner holes setting must be true or false.";
  }
  if (val.holeSize !== undefined && !inRange(val.holeSize, CASE_LIMITS.holeSizeMin, CASE_LIMITS.holeSizeMax)) {
    return `Corner hole size must be between ${CASE_LIMITS.holeSizeMin} and ${CASE_LIMITS.holeSizeMax} mm.`;
  }
  if (val.holeInset !== undefined && !inRange(val.holeInset, CASE_LIMITS.holeInsetMin, CASE_LIMITS.holeInsetMax)) {
    return `Corner hole distance from edge must be between ${CASE_LIMITS.holeInsetMin} and ${CASE_LIMITS.holeInsetMax} mm.`;
  }
  if (val.parts !== undefined) {
    if (!isPlainObj(val.parts)) return "Case part settings must be an object.";
    const entries = Object.entries(val.parts);
    if (entries.length > CASE_LIMITS.maxPartOverrides) return "Too many case part settings.";
    for (const [pid, ov] of entries) {
      if (!pid || PROTO_KEYS.has(pid) || pid.length > 64) return `Case part id "${pid}" is invalid.`;
      if (!isPlainObj(ov)) return `Case setting for "${pid}" must be an object.`;
      for (const ok of Object.keys(ov)) {
        if (PROTO_KEYS.has(ok) || !PART_OVERRIDE_KEYS.has(ok)) return `Unknown case part setting "${ok}".`;
      }
      if (ov.opening !== undefined && (typeof ov.opening !== "string" || !VALID_OPENINGS.has(ov.opening))) {
        return `Opening for "${pid}" is invalid.`;
      }
      if (ov.w !== undefined && !inRange(ov.w, CASE_LIMITS.openDimMin, CASE_LIMITS.openDimMax)) {
        return `Opening size for "${pid}" is out of range.`;
      }
      if (ov.h !== undefined && !inRange(ov.h, CASE_LIMITS.openDimMin, CASE_LIMITS.openDimMax)) {
        return `Opening height for "${pid}" is out of range.`;
      }
      if (ov.place !== undefined && (typeof ov.place !== "string" || !VALID_PLACES.has(ov.place))) {
        return `Placement for "${pid}" is invalid.`;
      }
    }
  }
  return null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

export function normalizeCaseSettings(raw?: Partial<CaseSettings> | null): CaseSettings {
  const s = raw ?? {};
  const parts: Record<string, PartCaseOverride> = {};
  if (s.parts && isPlainObj(s.parts)) {
    for (const [pid, ov] of Object.entries(s.parts)) {
      if (!pid || PROTO_KEYS.has(pid) || !isPlainObj(ov)) continue;
      const clean: PartCaseOverride = {};
      if (typeof ov.opening === "string" && VALID_OPENINGS.has(ov.opening)) clean.opening = ov.opening as OpeningKind;
      if (inRange(ov.w, CASE_LIMITS.openDimMin, CASE_LIMITS.openDimMax)) clean.w = round1(ov.w);
      if (inRange(ov.h, CASE_LIMITS.openDimMin, CASE_LIMITS.openDimMax)) clean.h = round1(ov.h);
      if (typeof ov.place === "string" && VALID_PLACES.has(ov.place)) clean.place = ov.place as OffboardPlace;
      if (Object.keys(clean).length > 0) parts[pid] = clean;
    }
  }
  return {
    lid: typeof s.lid === "string" && VALID_LIDS.has(s.lid) ? (s.lid as CaseLid) : DEFAULT_CASE_SETTINGS.lid,
    shape: typeof s.shape === "string" && VALID_SHAPES.has(s.shape) ? (s.shape as CaseShape) : DEFAULT_CASE_SETTINGS.shape,
    ...(typeof s.up === "string" && VALID_UPS.has(s.up) ? { up: s.up as CaseUp } : {}),
    wall: typeof s.wall === "number" && Number.isFinite(s.wall)
      ? round1(clamp(s.wall, CASE_LIMITS.wallMin, CASE_LIMITS.wallMax))
      : DEFAULT_CASE_SETTINGS.wall,
    room: typeof s.room === "number" && Number.isFinite(s.room)
      ? round1(clamp(s.room, CASE_LIMITS.roomMin, CASE_LIMITS.roomMax))
      : DEFAULT_CASE_SETTINGS.room,
    cornerHoles: typeof s.cornerHoles === "boolean" ? s.cornerHoles : DEFAULT_CASE_SETTINGS.cornerHoles,
    holeSize: typeof s.holeSize === "number" && Number.isFinite(s.holeSize)
      ? round1(clamp(s.holeSize, CASE_LIMITS.holeSizeMin, CASE_LIMITS.holeSizeMax))
      : DEFAULT_CASE_SETTINGS.holeSize,
    holeInset: typeof s.holeInset === "number" && Number.isFinite(s.holeInset)
      ? round1(clamp(s.holeInset, CASE_LIMITS.holeInsetMin, CASE_LIMITS.holeInsetMax))
      : DEFAULT_CASE_SETTINGS.holeInset,
    ...(Object.keys(parts).length > 0 ? { parts } : {}),
  };
}

const DISPLAY_RE = /\b(display|screen|tft|oled|lcd|st77\d+|ssd13\d+|ili9\d+|e-?ink|epaper|7-?seg|matrix|max7219|bar\s*graph)\b/i;
const LIGHT_RE = /\b(led|light|lamp|neopixel|ws2812|indicator)\b/i;
const KNOB_RE = /\b(encoder|rotary|pot|potentiometer|knob|trim|joystick|thumbstick|ky-?040|ec11)\b/i;
const BUTTON_RE = /\b(button|btn|tact|tactile|push|bnext|bprev)\b/i;
const NO_CAP_SWITCH_RE = /slide|toggle|sw[-_]?dip|dip[-_ ]?sw|dip\s+switch|tilt|reed|pb86|dm1-?16|sh-?7010|eg1224|eg2219|ss-?12d\d*|angled|right[- ]?angle/i;
const JACK_RE = /\b(jack|trs|trrs|headphone|barrel|dc\s*in|usb|type-?c|micro-?usb|socket|plug|connector|rca|xlr|rj45|ethernet|hdmi|sd\s*card|microsd|din|midi|sma|antenna)\b/i;
const USB_RE = /\b(usb|type-?c|micro-?usb)\b/i;
const MCU_USB_RE = /\b(esp32|esp8266|supermini|arduino|nano|uno|mega|pico|rp2040|feather|qt\s*py|xiao|pro\s*micro|teensy|nodemcu|d1\s*mini|wemos|kb2040|itsybitsy)\b/i;

export function classifyPart(id: string, part: Part): {
  category: PartCategory;
  needsReaching: boolean;
  defaultOpening: OpeningKind;
  defaultOffboardPlace: OffboardPlace;
} {
  const text = `${id} ${part.label} ${part.source ?? ""}`;
  if (DISPLAY_RE.test(text)) {
    return { category: "display", needsReaching: true, defaultOpening: "window", defaultOffboardPlace: "top" };
  }
  if (LIGHT_RE.test(text)) {
    return { category: "light", needsReaching: true, defaultOpening: "hole", defaultOffboardPlace: "top" };
  }
  if (KNOB_RE.test(text)) {
    return { category: "knob", needsReaching: true, defaultOpening: "hole", defaultOffboardPlace: "top" };
  }
  if (BUTTON_RE.test(text) && !NO_CAP_SWITCH_RE.test(text)) {
    return { category: "button", needsReaching: true, defaultOpening: "hole", defaultOffboardPlace: "top" };
  }
  if (JACK_RE.test(text)) {
    if (part.kind === "onboard" && USB_RE.test(text)) {
      return { category: "jack", needsReaching: false, defaultOpening: "side", defaultOffboardPlace: "right" };
    }
    return { category: "jack", needsReaching: false, defaultOpening: "hole", defaultOffboardPlace: "right" };
  }
  if (part.kind === "onboard" && MCU_USB_RE.test(text)) {
    return { category: "mcu-usb", needsReaching: false, defaultOpening: "side", defaultOffboardPlace: "inside" };
  }
  return { category: "other", needsReaching: false, defaultOpening: "none", defaultOffboardPlace: "inside" };
}

/** Default 'Which side is up': face with the most placed parts that need reaching (display, light, button, knob), else front. */
export function defaultUpSide(board: Board, layout: Layout): CaseUp {
  let front = 0, back = 0;
  for (const [id, pl] of Object.entries(layout.placed)) {
    const part = board.parts[id];
    if (!part || part.kind !== "onboard") continue;
    if (!classifyPart(id, part).needsReaching) continue;
    if (pl.side === "back") back++;
    else front++;
  }
  return back > front ? "back" : "front";
}

function defaultOpeningSize(
  category: PartCategory,
  opening: OpeningKind,
  label: string,
  bodyW: number,
  bodyL: number,
  sizeIsGuess: boolean,
): [number, number] {
  if (opening === "side") return [12, 7];
  if (opening === "window") {
    return [round1(Math.max(2, bodyW - 4)), round1(Math.max(2, bodyL - 4))];
  }
  if (opening === "hole") {
    if (category === "light") {
      const mm = label.match(/\b(\d+(?:\.\d+)?)\s*mm\b/i);
      if (mm) {
        const d = Number(mm[1]);
        if (Number.isFinite(d) && d >= 1 && d <= 20) return [round1(d + 0.4), round1(d + 0.4)];
      }
      const d = sizeIsGuess ? 5.0 : Math.min(bodyW, bodyL);
      return [round1(Math.max(2, d + 0.4)), round1(Math.max(2, d + 0.4))];
    }
    if (category === "knob") return [7.5, 7.5];
    if (category === "jack") {
      if (/\b3\.5\s*mm\b/i.test(label)) return [6.5, 6.5];
      if (/\b6\.35\s*mm\b|\b1\/4/i.test(label)) return [10, 10];
      return [8.0, 8.0];
    }
    if (category === "button") {
      const d = sizeIsGuess ? 6.0 : clamp(Math.min(bodyW, bodyL) * 0.65, 3.5, 10);
      return [round1(d), round1(d)];
    }
    const d = clamp(Math.min(bodyW, bodyL) * 0.6, 3, 12);
    return [round1(d), round1(d)];
  }
  return [0, 0];
}

const boxCorners = (b: Box3Mm): number[] =>
  [b.x0, b.x1].flatMap(x => [b.y0, b.y1].flatMap(y => [b.z0, b.z1].flatMap(z => [x, y, z])));

const matTranslate = (tx: number, ty: number, tz: number): number[] => [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  tx, ty, tz, 1,
];

function rectPoly(cx: number, cy: number, w: number, h: number): number[] {
  const hw = w / 2, hh = h / 2;
  return [cx - hw, cy - hh, cx + hw, cy - hh, cx + hw, cy + hh, cx - hw, cy + hh];
}

function circlePoly(cx: number, cy: number, rx: number, segs = 24, ry = rx): number[] {
  const out: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i * 2 * Math.PI) / segs;
    out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return out;
}

/** Match shellsmith openings.ts line 52: onX = (code > -4) === (spanX > spanY); s = (code === -2 || code === -7) ? 1 : -1. */
export function wallCodeFor(spanX: number, spanY: number, dir: "left" | "right" | "near" | "far"): ShellsmithWall {
  const wideX = spanX > spanY;
  if (dir === "right") return wideX ? -2 : -7;
  if (dir === "left") return wideX ? -3 : -8;
  if (dir === "far") return wideX ? -7 : -2;
  return wideX ? -8 : -3;
}

function expandBoxXY(b: Box3Mm, extra: number): Box3Mm {
  if (Math.abs(extra) < 1e-6) return b;
  const hw = (b.x1 - b.x0) / 2, hl = (b.y1 - b.y0) / 2;
  const dx = extra < 0 ? Math.max(extra, -(hw - 0.5)) : extra;
  const dy = extra < 0 ? Math.max(extra, -(hl - 0.5)) : extra;
  return { x0: b.x0 - dx, x1: b.x1 + dx, y0: b.y0 - dy, y1: b.y1 + dy, z0: b.z0, z1: b.z1 };
}

function toShellFrame(b: Box3Mm, bCx: number, bCy: number, up: CaseUp): Box3Mm {
  if (up === "front") {
    return { x0: b.x0 - bCx, x1: b.x1 - bCx, y0: b.y0 - bCy, y1: b.y1 - bCy, z0: b.z0, z1: b.z1 };
  }
  // Rotate 180 deg around Y through (bCx, bCy, 0): (x, y, z) -> (-(x - bCx), y - bCy, -z)
  return { x0: -(b.x1 - bCx), x1: -(b.x0 - bCx), y0: b.y0 - bCy, y1: b.y1 - bCy, z0: -b.z1, z1: -b.z0 };
}

function nearestWall(b: Box3Mm, x0: number, x1: number, y0: number, y1: number): "left" | "right" | "near" | "far" {
  const dists: ["left" | "right" | "near" | "far", number][] = [
    ["left", Math.abs(b.x0 - x0)],
    ["right", Math.abs(x1 - b.x1)],
    ["near", Math.abs(b.y0 - y0)],
    ["far", Math.abs(y1 - b.y1)],
  ];
  dists.sort((a, c) => a[1] - c[1]);
  return dists[0][0];
}

function openingSummary(opening: OpeningKind, where: string, kind: "onboard" | "offboard"): string {
  if (opening === "none") return kind === "offboard" && where !== "inside" ? `none, ${where}` : where === "inside" ? "inside" : "none";
  if (opening === "side") return `side, ${where}`;
  return `${opening}, ${where}`;
}

const CAP_BLOCKERS: Record<string, string> = {
  "another opening": "Cap blocked by another opening",
  "another cap": "Cap blocked: two buttons too close",
  "the bottom plate lip": "Cap blocked by the bottom lip",
  "the sliding lid": "Cap blocked: sliding lid cannot take caps",
  "the roof": "Cap blocked: too close to the roof",
};

/** Map shellsmith's `by` blocker text into short plain words (sentence case). */
export function plainCapBlocker(by: string, pieceLabels?: string[], piece?: number): string {
  if (piece !== undefined) return `Cap blocked by ${pieceLabels?.[piece] ?? "a nearby part"}`;
  const b = by.trim(), pm = b.match(/^piece (\d+) of .+$/);
  if (pm) return `Cap blocked by ${pieceLabels?.[Number(pm[1])] ?? "a nearby part"}`;
  if (/^a shaft of /.test(b)) return "Cap blocked by a knob shaft";
  return CAP_BLOCKERS[b] ?? `Cap blocked by ${b}`;
}

/** Translate shellsmith warnings into short plain words (sentence case, no jargon). */
export function plainCaseWarning(raw: string, pieceLabels?: string[]): string {
  const s = raw.trim();
  let m = s.match(/^(.+?) ends [\d.]+ mm under the top,.*\(cap blocked by (.+?)\)\.?$/);
  if (m) {
    const who = m[1].match(/\(([^()]+)\)$/)?.[1] ?? m[1], reason = plainCapBlocker(m[2], pieceLabels);
    return `${who}: ${reason[0].toLowerCase()}${reason.slice(1)}.`;
  }
  m = s.match(/^Only (\d+) of (\d+) screws found room\./);
  if (m) return `Only ${m[1]} of ${m[2]} screws fit. Add room around parts or pick Snaps.`;
  if (s.includes("sliding lid needs straight walls")) {
    return "A sliding lid needs straight walls, so the shape is a rounded box.";
  }
  if (s.includes("Too low inside for the screw bosses")) {
    return "The case is too shallow for screw posts. Add room around parts or pick Snaps.";
  }
  m = s.match(/^The (case|bottom plate|lid) came out as (\d+) pieces\./);
  if (m) return `The ${m[1]} split into ${m[2]} pieces. Try a thicker wall or smaller openings.`;
  m = s.match(/^(.+?) stands up through the sliding lid/);
  if (m) return `${m[1]} sticks into the sliding lid. Pick another way to close the case.`;
  if (s.includes("no room for a standoff under")) {
    return "Corner standoffs did not fit under the holes, so the board sits on seats instead.";
  }
  m = s.match(/^(.+?) has no room for a post under it/);
  if (m) return `${m[1]} has no room underneath for a support post.`;
  m = s.match(/^(.+?) ends ([\d.]+) mm under the top/);
  if (m) return `${m[1]} sits ${m[2]} mm below the top. Make the wall thinner or use a taller part.`;
  m = s.match(/^(.+?) is below the floor/);
  if (m) return `${m[1]} extends below the bottom of the case.`;
  return s;
}

/** Space items evenly along a 1D span, keeping at least gap between neighbours and avoiding an optional blocked interval. */
function spaceAlong(spans: number[], gap: number, targetSpan: number, avoid?: [number, number]): number[] {
  if (spans.length === 0) return [];
  const totalParts = spans.reduce((a, b) => a + b, 0);
  const minTotal = totalParts + gap * Math.max(0, spans.length - 1);
  const run = Math.max(targetSpan, minTotal);
  const stepGap = spans.length > 1 ? Math.max(gap, (run - totalParts) / (spans.length + 1)) : 0;
  let cursor = spans.length === 1 ? -spans[0] / 2 : -run / 2 + stepGap;
  const centers: number[] = [];
  for (let i = 0; i < spans.length; i++) {
    centers.push(cursor + spans[i] / 2);
    cursor += spans[i] + stepGap;
  }
  if (!avoid) return centers;
  // If any part overlaps the avoided beam (e.g. an on-board USB cutout on the same wall), shift it past the beam cleanly.
  const [a0, a1] = avoid;
  const shifted = [...centers];
  const anyHit = shifted.some((c, i) => c + spans[i] / 2 > a0 && c - spans[i] / 2 < a1);
  if (!anyHit) return shifted;
  // Pack items on the side of the beam with more space, or split around it.
  const midAvoid = (a0 + a1) / 2;
  const leftIdx: number[] = [], rightIdx: number[] = [];
  shifted.forEach((c, i) => { (c <= midAvoid ? leftIdx : rightIdx).push(i); });
  let lx = a0 - gap;
  for (let k = leftIdx.length - 1; k >= 0; k--) {
    const i = leftIdx[k];
    shifted[i] = lx - spans[i] / 2;
    lx -= spans[i] + gap;
  }
  let rx = a1 + gap;
  for (const i of rightIdx) {
    shifted[i] = rx + spans[i] / 2;
    rx += spans[i] + gap;
  }
  return shifted;
}

interface FixedBoardBody { id: string; part: Part; box: BodyBox; pl?: Layout["placed"][string] }

/** All bodies fixed to the board: placed on-board parts plus hot-glued off-board parts. */
function fixedBoardBodies(board: Board, layout: Layout): FixedBoardBody[] {
  const out: FixedBoardBody[] = [];
  for (const [id, pl] of Object.entries(layout.placed)) {
    const part = board.parts[id];
    if (part?.kind === "onboard") out.push({ id, part, box: bodyBoxMm(board, id, pl), pl });
  }
  for (const [id, part] of Object.entries(board.parts)) {
    if (part.kind !== "offboard") continue;
    const box = gluedBoxMm(board, id);
    if (box) out.push({ id, part, box });
  }
  return out;
}

export function validGlassRect(g: PartGlass | undefined, ownW: number, ownL: number): { rect: [number, number, number, number]; zTop: number; round?: true } | null {
  if (!g?.rect) return null;
  const [rx0, ry0, rw, rh] = g.rect;
  if (![rx0, ry0, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0 || ownW <= 0 || ownL <= 0) return null;
  const bx0 = -ownW / 2, bx1 = ownW / 2, by0 = -ownL / 2, by1 = ownL / 2;
  if (rx0 < bx0 - 0.7 || rx0 + rw > bx1 + 0.7 || ry0 < by0 - 0.7 || ry0 + rh > by1 + 0.7) return null;
  const cx0 = Math.max(bx0, rx0), cy0 = Math.max(by0, ry0), cw = Math.min(bx1, rx0 + rw) - cx0, ch = Math.min(by1, ry0 + rh) - cy0;
  const ratio = (cw * ch) / (ownW * ownL);
  return cw > 0 && ch > 0 && ratio >= 0.1 && ratio <= 1.0001
    ? { rect: [cx0, cy0, cw, ch], zTop: Number.isFinite(g.zTop) ? g.zTop! : 0, ...(g.round ? { round: true as const } : {}) }
    : null;
}

export function validStem(g: PartGlass | undefined, ownW: number, ownL: number, bodyH: number, isKnob: boolean): PartStem | null {
  const s = g?.stem;
  if (!s || ![s.cx, s.cy, s.w, s.l, s.lo, s.hi].every(Number.isFinite) || s.w <= 0.4 || s.l <= 0.4 || s.hi <= s.lo || s.lo < -0.05 || s.hi > bodyH + 0.5) return null;
  if (s.cx - s.w / 2 < -ownW / 2 - 0.5 || s.cx + s.w / 2 > ownW / 2 + 0.5 || s.cy - s.l / 2 < -ownL / 2 - 0.5 || s.cy + s.l / 2 > ownL / 2 + 0.5) return null;
  if (isKnob && (s.lo < 1.0 || s.hi - s.lo < 2.5)) return null;
  return { ...s, lo: Math.max(0, s.lo), hi: Math.min(bodyH, s.hi) };
}

// Same formula as shellsmith/src/mount.ts capClear(w, tol) for callers that do not inject shellsmith.
const defaultCapClear = (w: number, tol = 0) => {
  const d = Math.max(3, w + 1.5);
  return Math.max((d + 3) / 2, d / 2 + Math.max(0, 0.3 + tol) + 1.2) + 0.4 + Math.max(0, 0.15 + tol) + Math.SQRT2 * 0.4;
};

/** Split box b around [cx-r, cx+r] x [cy-r, cy+r] for z > zCut, keeping axis-aligned boxes. */
function cutBoxAroundColumn(b: Box3Mm, cx: number, cy: number, r: number, zCut: number): Box3Mm[] {
  const kx0 = cx - r, kx1 = cx + r, ky0 = cy - r, ky1 = cy + r;
  if (b.z1 <= zCut + 1e-4 || b.x1 <= kx0 || b.x0 >= kx1 || b.y1 <= ky0 || b.y0 >= ky1) return [b];
  const out: Box3Mm[] = b.z0 < zCut - 0.05 ? [{ ...b, z1: zCut }] : [], uz0 = Math.max(b.z0, zCut), uz1 = b.z1;
  if (uz1 - uz0 < 0.05) return out;
  const ix0 = Math.max(b.x0, kx0), ix1 = Math.min(b.x1, kx1);
  if (kx0 > b.x0 + 0.05) out.push({ x0: b.x0, x1: kx0, y0: b.y0, y1: b.y1, z0: uz0, z1: uz1 });
  if (b.x1 > kx1 + 0.05) out.push({ x0: kx1, x1: b.x1, y0: b.y0, y1: b.y1, z0: uz0, z1: uz1 });
  if (ix1 > ix0 + 0.05 && ky0 > b.y0 + 0.05) out.push({ x0: ix0, x1: ix1, y0: b.y0, y1: ky0, z0: uz0, z1: uz1 });
  if (ix1 > ix0 + 0.05 && b.y1 > ky1 + 0.05) out.push({ x0: ix0, x1: ix1, y0: ky1, y1: b.y1, z0: uz0, z1: uz1 });
  return out;
}

export function casePlan(board: Board, layout: Layout, rawSettings?: Partial<CaseSettings>, partGlass?: Record<string, PartGlass>, capClearFn: (w: number, tol?: number) => number = defaultCapClear): CasePlan {
  const settings = normalizeCaseSettings(rawSettings);
  const bRect = boardRectMm(board);
  const bThick = thickness(board);
  const bCx = (bRect.x0 + bRect.x1) / 2;
  const bCy = (bRect.y0 + bRect.y1) / 2;
  const bW = bRect.x1 - bRect.x0;
  const bL = bRect.y1 - bRect.y0;
  const boardSizeIsGuess = !board.board.size_mm;
  const up: CaseUp = settings.up ?? defaultUpSide(board, layout);

  const fixedBodies = fixedBoardBodies(board, layout);
  const gluedIds = new Set(fixedBodies.filter(f => !f.pl).map(f => f.id));
  const offboardEntries = Object.entries(board.parts).filter(([id, p]) => p.kind === "offboard" && !gluedIds.has(id) && !padsOwner(board, id));

  const baseParams = (lid: CaseLid, shape: CaseShape): ShellsmithBoxParams => ({
    mode: "box",
    shape,
    lid,
    headroom: round1(Math.max(0, settings.room - 0.4)),
    radius: 4,
    tol: 0,
    screw: "m3",
    wall: settings.wall,
    floor: round1(Math.max(2.0, Math.min(3.0, settings.wall))),
    lip: 2,
    fit: 0.25,
    cradle: 1,
    screws: 4,
    insert: 0,
    grill: 2,
    clips: 0,
  });

  if (fixedBodies.length === 0) {
    return {
      empty: true,
      settings,
      up,
      effectiveLid: settings.lid,
      effectiveShape: settings.shape,
      hasTopOpening: false,
      slidesDisabledReason: null,
      cornerHoleError: null,
      boardCenter: [bCx, bCy],
      boardSize: [bW, bL],
      boardSizeIsGuess,
      zBoard: 0,
      parts: [],
      pieceLabels: [],
      params: baseParams(settings.lid, settings.shape),
      rows: [],
      realSolids: [],
      probes: [],
      offboard3D: [],
      guesses: [],
    };
  }

  // 1. Build board assembly boxes in board frame, then transform to shellsmith frame (pre-zBoard).
  const pcbBoard: Box3Mm = { x0: bRect.x0, x1: bRect.x1, y0: bRect.y0, y1: bRect.y1, z0: -bThick, z1: 0 };
  const pcbShell = toShellFrame(pcbBoard, bCx, bCy, up);

  const boardShellEntries: { box: Box3Mm; label: string; isWireUp?: boolean }[] = [
    { box: pcbShell, label: "the board" },
  ];
  const boardRealSolids: RealSolidSpec[] = [
    { id: "__board__", label: board.name || "Board", partIndex: 0, boxes: [pcbShell] },
  ];

  const placedShellMap = new Map<string, { box: Box3Mm; part: Part; side: Side; glued: boolean; glass?: Box3Mm; glassRound?: boolean; stem?: PartStem }>();
  const padR = 0.95;

  for (const { id, part, box: bb, pl } of fixedBodies) {
    const bodyBoard: Box3Mm = {
      x0: bb.cx - bb.w / 2, x1: bb.cx + bb.w / 2,
      y0: bb.cy - bb.l / 2, y1: bb.cy + bb.l / 2,
      z0: bb.z0, z1: bb.z1,
    };
    const bodyShell = toShellFrame(bodyBoard, bCx, bCy, up);
    const rot = (((pl?.rot ?? 0) % 360) + 360) % 360, turned = rot === 90 || rot === 270;
    const ownW = turned ? bb.l : bb.w, ownL = turned ? bb.w : bb.l, bodyH = bb.z1 - bb.z0;
    const cls = classifyPart(id, part);
    const ov = settings.parts?.[id];
    const openKind: OpeningKind = ov?.opening ?? (!pl ? "none" : cls.defaultOpening);
    const vg = validGlassRect(partGlass?.[id], ownW, ownL);
    let glassShell: Box3Mm | undefined;
    if (vg) {
      const [gx0, gy0, gw, gh] = vg.rect, ocx = gx0 + gw / 2, ocy = gy0 + gh / 2;
      const dx = (rot === 90 ? ocy : rot === 180 ? -ocx : rot === 270 ? -ocy : ocx) * (bb.side === "back" ? -1 : 1);
      const dy = rot === 90 ? -ocx : rot === 180 ? -ocy : rot === 270 ? ocx : ocy;
      const rw = turned ? gh : gw, rh = turned ? gw : gh, gTop = Math.min(Math.max(0.2, vg.zTop || bodyH), bodyH);
      glassShell = toShellFrame({
        x0: bb.cx + dx - rw / 2, x1: bb.cx + dx + rw / 2, y0: bb.cy + dy - rh / 2, y1: bb.cy + dy + rh / 2,
        ...(bb.side === "front" ? { z0: bb.z0, z1: bb.z0 + gTop } : { z0: bb.z1 - gTop, z1: bb.z1 }),
      }, bCx, bCy, up);
    }
    let stemShell: PartStem | undefined;
    if (bb.side === up && openKind === "hole" && (cls.category === "button" || cls.category === "knob")) {
      const vs = validStem(partGlass?.[id], ownW, ownL, bodyH, cls.category === "knob");
      if (vs) {
        const dx = (rot === 90 ? vs.cy : rot === 180 ? -vs.cx : rot === 270 ? -vs.cy : vs.cx) * (bb.side === "back" ? -1 : 1);
        const dy = rot === 90 ? -vs.cx : rot === 180 ? -vs.cy : rot === 270 ? vs.cx : vs.cy;
        const rw = turned ? vs.l : vs.w, rh = turned ? vs.w : vs.l;
        const sb = toShellFrame({
          x0: bb.cx + dx - rw / 2, x1: bb.cx + dx + rw / 2, y0: bb.cy + dy - rh / 2, y1: bb.cy + dy + rh / 2,
          ...(bb.side === "front" ? { z0: bb.z0 + vs.lo, z1: bb.z0 + vs.hi } : { z0: bb.z1 - vs.hi, z1: bb.z1 - vs.lo }),
        }, bCx, bCy, up);
        stemShell = { cx: (sb.x0 + sb.x1) / 2, cy: (sb.y0 + sb.y1) / 2, w: sb.x1 - sb.x0, l: sb.y1 - sb.y0, lo: sb.z0, hi: sb.z1 };
      }
    }
    const isShaft = cls.category === "knob" && Boolean(stemShell);
    const bodyPiece: Box3Mm = isShaft ? { ...bodyShell, z1: stemShell!.lo } : bodyShell;
    placedShellMap.set(id, { box: bodyShell, part, side: bb.side, glued: !pl, glass: glassShell, glassRound: Boolean(vg?.round), stem: stemShell });
    boardShellEntries.push({ box: bodyPiece, label: part.label });

    const partBoxes: Box3Mm[] = [bodyPiece];
    // 2 mm of solder tails below through-hole pins on jointFace
    if (pl && part.kind === "onboard" && (partX(part).mount ?? BOARD_DEFAULTS.mount) !== "smd") {
      const pcs = pinCoords(board, id, pl).filter(p => p.inBounds);
      if (pcs.length > 0) {
        let px0 = Infinity, px1 = -Infinity, py0 = Infinity, py1 = -Infinity;
        for (const pc of pcs) {
          const [hx, hy] = holeXY(board, pc.c, pc.r);
          px0 = Math.min(px0, hx - padR); px1 = Math.max(px1, hx + padR);
          py0 = Math.min(py0, hy - padR); py1 = Math.max(py1, hy + padR);
        }
        const jf = jointFace(part, pl.side);
        const tailBoard: Box3Mm = jf === "back"
          ? { x0: px0, x1: px1, y0: py0, y1: py1, z0: -bThick - 2.0, z1: -bThick }
          : { x0: px0, x1: px1, y0: py0, y1: py1, z0: 0, z1: 2.0 };
        const tailShell = toShellFrame(tailBoard, bCx, bCy, up);
        boardShellEntries.push({ box: tailShell, label: `${part.label} pins` });
        partBoxes.push(tailShell);
      }
    }
    boardRealSolids.push({
      id, label: part.label, partIndex: 0, boxes: partBoxes,
      ...(isShaft ? { cylinder: { axis: "z" as const, cx: stemShell!.cx, cy: stemShell!.cy, cz: (stemShell!.lo + stemShell!.hi) / 2, r: Math.max(stemShell!.w, stemShell!.l) / 2, len: stemShell!.hi - stemShell!.lo } } : {}),
    });
  }

  // Wires as air on the faces that have them: 2 mm for a wire lying flat, 4.5 mm for a lead to a part off the board, which has to bend as it
  // leaves its joint (ponytail: a fixed bend for thin hook-up wire; make it a setting if someone uses thick wire) (bounded to wire holes so board corners stay clear for standoffs).
  const [gridX0, gridY1] = holeXY(board, 0, 0);
  const [gridX1, gridY0] = holeXY(board, board.board.cols - 1, board.board.rows - 1);
  for (const face of ["front", "back"] as Side[]) {
    const faceWires = (layout.wires ?? []).filter(w => w.side === face);
    if (faceWires.length === 0) continue;
    const air = faceWires.some(w => (parseHoleId(board, w.a) === null) !== (parseHoleId(board, w.b) === null)) ? 4.5 : 2;
    let wx0 = Infinity, wx1 = -Infinity, wy0 = Infinity, wy1 = -Infinity;
    for (const w of faceWires) {
      for (const end of [w.a, w.b, ...(w.via ?? [])]) {
        const cr = parseHoleId(board, end);
        if (!cr) continue;
        const [hx, hy] = holeXY(board, cr[0], cr[1]);
        wx0 = Math.min(wx0, hx - 1.0); wx1 = Math.max(wx1, hx + 1.0);
        wy0 = Math.min(wy0, hy - 1.0); wy1 = Math.max(wy1, hy + 1.0);
      }
    }
    if (!Number.isFinite(wx0)) {
      wx0 = gridX0 - padR; wx1 = gridX1 + padR; wy0 = gridY0 - padR; wy1 = gridY1 + padR;
    } else {
      wx0 = Math.max(wx0, gridX0 - padR); wx1 = Math.min(wx1, gridX1 + padR);
      wy0 = Math.max(wy0, gridY0 - padR); wy1 = Math.min(wy1, gridY1 + padR);
    }
    const wireBoard: Box3Mm = face === "front"
      ? { x0: wx0, x1: wx1, y0: wy0, y1: wy1, z0: 0, z1: air }
      : { x0: wx0, x1: wx1, y0: wy0, y1: wy1, z0: -bThick - air, z1: -bThick };
    const wireShell = toShellFrame(wireBoard, bCx, bCy, up);
    boardShellEntries.push({ box: wireShell, label: `${face} wires`, isWireUp: face === up });
    boardRealSolids.push({ id: `__wires_${face}__`, label: `${face} wires`, partIndex: 0, boxes: [wireShell] });
  }

  // 2. Corner holes check
  let cornerHoleError: string | null = null;
  let cornerHolesArr: Float32Array | undefined;
  if (settings.cornerHoles) {
    if (settings.holeSize < CASE_LIMITS.holeSizeRefuseUnder) {
      cornerHoleError = `Corner holes under ${CASE_LIMITS.holeSizeRefuseUnder} mm are too small for screws. Use 2 mm or larger, or turn corner holes off.`;
    } else {
      const hx = bW / 2 - settings.holeInset;
      const hy = bL / 2 - settings.holeInset;
      if (hx <= 2 || hy <= 2) {
        cornerHoleError = "Corner holes are too far from the edge for this board. Lower From the edge.";
      } else {
        const z0 = pcbShell.z0, z1 = pcbShell.z1, d = settings.holeSize;
        cornerHolesArr = new Float32Array([
          -hx, -hy, d, z0, z1,
           hx, -hy, d, z0, z1,
           hx,  hy, d, z0, z1,
          -hx,  hy, d, z0, z1,
        ]);
      }
    }
  }

  // 3. Plan openings for on-board parts + determine zBoard (accounting for floor air, standoffs, and side-opening clearance)
  const extraRoom = settings.room - 0.4; // shellsmith CLEAR = 0.4
  const boardShellBoxes = boardShellEntries.map(e => e.box);
  const boardHullBoxes = boardShellBoxes.map(b => expandBoxXY(b, extraRoom));
  const boardMinX = Math.min(...boardHullBoxes.map(b => b.x0));
  const boardMaxX = Math.max(...boardHullBoxes.map(b => b.x1));
  const boardMinY = Math.min(...boardHullBoxes.map(b => b.y0));
  const boardMaxY = Math.max(...boardHullBoxes.map(b => b.y1));
  const boardMinZ = Math.min(...boardShellBoxes.map(b => b.z0));
  const boardMaxZ = Math.max(...boardShellBoxes.map(b => b.z1));
  const boardSpanX = boardMaxX - boardMinX;
  const boardSpanY = boardMaxY - boardMinY;

  let zBoard = -boardMinZ + Math.max(0.4, settings.room);
  if (cornerHolesArr && pcbShell.z0 + zBoard < 2.0) {
    zBoard = 2.0 - pcbShell.z0;
  }

  const rows: PlannedPartRow[] = [];
  const guesses: string[] = [];
  if (boardSizeIsGuess) guesses.push(`Board outside size (${round1(bW)} x ${round1(bL)} mm)`);

  const boardBits: ShellsmithBit[] = [];
  const probes: OpeningProbe[] = [];
  const capColumns: { cx: number; cy: number; r: number; zCut: number }[] = [];
  const sideBeams: Record<"left" | "right" | "near" | "far", [number, number][]> = {
    left: [], right: [], near: [], far: [],
  };

  let hasTopOpening = false;

  // Pre-collect on-board openings so any side opening needing floor clearance can raise zBoard before building bits
  interface PendingOnboardOpen {
    id: string;
    part: Part;
    box: Box3Mm;
    side: Side;
    glued: boolean;
    category: PartCategory;
    opening: OpeningKind;
    w: number;
    h: number;
    userSized: boolean;
    openingIsGuess: boolean;
    sizeIsGuess: boolean;
    wall?: "left" | "right" | "near" | "far";
    glass?: Box3Mm;
    glassWin?: Box3Mm;
    glassRound?: boolean;
    stem?: PartStem;
  }
  const pendingOnboard: PendingOnboardOpen[] = [];

  for (const [id, info] of placedShellMap) {
    const { box: b, part, side, glued, glass, glassRound, stem } = info;
    const cls = classifyPart(id, part);
    const ov = settings.parts?.[id];
    const opening: OpeningKind = ov?.opening ?? (glued ? "none" : cls.defaultOpening);
    const bw = b.x1 - b.x0, bl = b.y1 - b.y0;
    const sizeIsGuess = Boolean(partX(part).guess) || !partX(part).size_mm;
    const userSized = ov?.w !== undefined || ov?.h !== undefined, glassWin = opening === "window" && !userSized ? glass : undefined;
    const stemD = stem ? (cls.category === "knob" ? Math.max(stem.w, stem.l) : (stem.w + stem.l) / 2) : 0;
    const [defW, defH] = glassWin
      ? [round1(Math.max(2, glassWin.x1 - glassWin.x0 - 0.8)), round1(Math.max(2, glassWin.y1 - glassWin.y0 - 0.8))]
      : stem && opening === "hole" && !userSized
        ? [round1(stemD + 0.8), round1(stemD + 0.8)]
        : defaultOpeningSize(cls.category, opening, part.label, bw, bl, sizeIsGuess);
    const w = ov?.w ?? defW;
    const h = opening === "hole" ? w : (ov?.h ?? defH);
    const openingIsGuess = opening !== "none" && (glassWin || (stem && opening === "hole" && !userSized)
      ? Boolean(partGlass?.[id]?.guess)
      : ov?.w === undefined && (opening === "hole" || ov?.h === undefined));
    const wall = opening === "side"
      ? (glued ? nearestWall(b, boardMinX, boardMaxX, boardMinY, boardMaxY) : nearestWall(b, -bW / 2, bW / 2, -bL / 2, bL / 2))
      : undefined;
    pendingOnboard.push({ id, part, box: b, side, glued, category: cls.category, opening, w, h, userSized, openingIsGuess, sizeIsGuess, wall, glass, glassWin, glassRound, stem });
    if (sizeIsGuess) guesses.push(`${part.label} body size`);
    if (openingIsGuess) guesses.push(`${part.label} opening size`);
    if (opening === "side") {
      const zSpan = Math.max(0.6, h - 3.0);
      const midZ = (b.z0 + b.z1) / 2;
      const lo = midZ - zSpan / 2;
      // cutBit offsets by 2.2 mm downward, so keep zBoard + lo >= 2.6 to clear floor/bottom plate cleanly.
      if (zBoard + lo < 2.6) zBoard = Math.max(zBoard, 2.6 - lo);
    }
  }

  for (const item of pendingOnboard) {
    const { id, part, box: b, side, glued, category, opening, w, h, userSized, openingIsGuess, sizeIsGuess, wall, glass, glassWin, glassRound, stem } = item;
    const bw = round1(b.x1 - b.x0), bl = round1(b.y1 - b.y0), bh = round1(b.z1 - b.z0);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;

    if (opening === "window") {
      hasTopOpening = true;
      const wcx = glassWin ? (glassWin.x0 + glassWin.x1) / 2 : cx, wcy = glassWin ? (glassWin.y0 + glassWin.y1) / 2 : cy;
      const pw = Math.max(0.4, w - 0.8), ph = Math.max(0.4, h - 0.8), hi = (glassWin ?? b).z1, lo = Math.max(pcbShell.z1, hi - 0.2);
      const roundWin = Boolean(glassWin && glassRound);
      const plan = roundWin ? circlePoly(wcx, wcy, pw / 2, 48, ph / 2) : rectPoly(wcx, wcy, pw, ph);
      const bitIndex = boardBits.push({ kind: "window", plan, lo, hi, on: true }) - 1;
      probes.push({ partId: id, label: part.label, kind: roundWin ? "top-round" : "top-rect", cx: wcx, cy: wcy, cz: zBoard + (glass ?? b).z1, w, h, fromEdge: 0, partIndex: 0, bitIndex });
    } else if (opening === "hole") {
      hasTopOpening = true;
      if (category === "knob" && stem) {
        const d = Math.max(stem.w, stem.l), r = userSized ? Math.max(0.2, w / 2 - 0.4) : d / 2;
        const bitIndex = boardBits.push({ kind: "shaft", plan: circlePoly(stem.cx, stem.cy, r, 24), lo: stem.lo, hi: stem.hi, what: part.label, on: true }) - 1;
        probes.push({ partId: id, label: part.label, kind: "top-round", cx: stem.cx, cy: stem.cy, cz: zBoard + stem.hi, w, h: w, fromEdge: 0, partIndex: 0, bitIndex });
      } else if (category === "button" && side === up) {
        const pcx = stem && !userSized ? stem.cx : cx, pcy = stem && !userSized ? stem.cy : cy;
        const d = stem && !userSized ? (stem.w + stem.l) / 2 : Math.max(0.4, w - 0.8);
        const hi = stem ? stem.hi : b.z1, lo = Math.max(pcbShell.z1, stem ? Math.min(stem.lo, hi - 0.2) : hi - 0.2);
        const bitIndex = boardBits.push({ kind: "button", plan: circlePoly(pcx, pcy, d / 2, 24), lo, hi, what: part.label, on: true }) - 1;
        capColumns.push({ cx: pcx, cy: pcy, r: capClearFn(d, 0), zCut: hi });
        probes.push({ partId: id, label: part.label, kind: "top-round", cx: pcx, cy: pcy, cz: zBoard + hi, w, h: w, fromEdge: 0, partIndex: 0, bitIndex });
      } else {
        const r = Math.max(0.2, w / 2 - 0.4), hi = b.z1, lo = Math.max(pcbShell.z1, hi - 0.2);
        const bitIndex = boardBits.push({ kind: "window", plan: circlePoly(cx, cy, r, 24), lo, hi, on: true }) - 1;
        probes.push({ partId: id, label: part.label, kind: "top-round", cx, cy, cz: zBoard + hi, w, h: w, fromEdge: 0, partIndex: 0, bitIndex });
      }
    } else if (opening === "side" && wall) {
      const planSpan = Math.max(0.6, w - 3.0);
      const zSpan = Math.max(0.6, h - 3.0);
      const midZ = (b.z0 + b.z1) / 2;
      const lo = Math.max(midZ - zSpan / 2, 2.5 - zBoard);
      const hi = lo + zSpan;
      const wallCode = wallCodeFor(boardSpanX, boardSpanY, wall);
      let plan: number[];
      let fromEdge: number;
      if (wall === "far") {
        const yEdge = boardMaxY;
        plan = [cx - planSpan / 2, Math.min(cy, yEdge - 2), cx + planSpan / 2, Math.min(cy, yEdge - 2), cx + planSpan / 2, yEdge, cx - planSpan / 2, yEdge];
        fromEdge = yEdge;
        sideBeams.far.push([cx - w / 2 - 2, cx + w / 2 + 2]);
      } else if (wall === "near") {
        const yEdge = boardMinY;
        plan = [cx - planSpan / 2, yEdge, cx + planSpan / 2, yEdge, cx + planSpan / 2, Math.max(cy, yEdge + 2), cx - planSpan / 2, Math.max(cy, yEdge + 2)];
        fromEdge = yEdge;
        sideBeams.near.push([cx - w / 2 - 2, cx + w / 2 + 2]);
      } else if (wall === "right") {
        const xEdge = boardMaxX;
        plan = [Math.min(cx, xEdge - 2), cy - planSpan / 2, xEdge, cy - planSpan / 2, xEdge, cy + planSpan / 2, Math.min(cx, xEdge - 2), cy + planSpan / 2];
        fromEdge = xEdge;
        sideBeams.right.push([cy - w / 2 - 2, cy + w / 2 + 2]);
      } else {
        const xEdge = boardMinX;
        plan = [xEdge, cy - planSpan / 2, Math.max(cx, xEdge + 2), cy - planSpan / 2, Math.max(cx, xEdge + 2), cy + planSpan / 2, xEdge, cy + planSpan / 2];
        fromEdge = xEdge;
        sideBeams.left.push([cy - w / 2 - 2, cy + w / 2 + 2]);
      }
      boardBits.push({ kind: "socket", plan, lo, hi, wall: wallCode, past: 0, on: true });
      probes.push({
        partId: id, label: part.label, kind: "wall-rect", wall,
        cx, cy, cz: zBoard + (lo + hi) / 2, w, h, fromEdge, partIndex: 0,
      });
    }

    const kind = glued ? "offboard" : "onboard";
    const placeLabel = glued ? "glued" : (opening === "side" && wall ? wall : "top");
    rows.push({
      id, label: part.label, color: part.kind === "onboard" ? (part.color ?? "#505a64") : "#3d4650",
      kind, category, side,
      place: placeLabel, opening, openingW: round1(w), openingH: round1(h),
      openingIsGuess, sizeIsGuess, sizeMm: [bw, bl, bh],
      summary: openingSummary(opening, glued && opening === "side" && wall ? wall : placeLabel, kind),
    });
  }

  // Cut cappable button columns out of the up-face wire-air slab so wire room never blocks a printed cap
  const cutWireBoxes = (boxes: Box3Mm[]) => capColumns.reduce((bs, c) => bs.flatMap(bx => cutBoxAroundColumn(bx, c.cx, c.cy, c.r, c.zCut)), boxes);
  const finalHullEntries = boardShellEntries.flatMap((e, i) =>
    (e.isWireUp && capColumns.length ? cutWireBoxes([boardHullBoxes[i]]) : [boardHullBoxes[i]]).map(box => ({ label: e.label, box })),
  );

  // Shift board real solids by zBoard into world shellsmith coordinates (cutting up-face wire slab to match)
  const realSolids: RealSolidSpec[] = boardRealSolids.map(s => ({
    ...s,
    boxes: (capColumns.length && s.id === `__wires_${up}__` ? cutWireBoxes(s.boxes) : s.boxes).map(b => ({ ...b, z0: b.z0 + zBoard, z1: b.z1 + zBoard })),
    ...(s.cylinder ? { cylinder: { ...s.cylinder, cz: s.cylinder.cz + zBoard } } : {}),
  }));

  const pieceLabels = finalHullEntries.map(e => e.label);
  const boardPart: ShellsmithPart = {
    id: 1,
    name: board.name || "perfboard",
    points: new Float32Array(finalHullEntries.flatMap(e => boxCorners(e.box))),
    pieces: finalHullEntries.map(e => new Float32Array(boxCorners(e.box))),
    matrix: matTranslate(0, 0, zBoard),
    ...(boardBits.length > 0 ? { bits: boardBits } : {}),
    ...(cornerHolesArr ? { holes: cornerHolesArr } : {}),
  };

  // 4. Plan off-board parts
  const GAP = Math.max(4.5, settings.room + 3.2);
  let coreX0 = boardMinX, coreX1 = boardMaxX, coreY0 = boardMinY, coreY1 = boardMaxY;

  interface OffItem {
    id: string;
    part: Part;
    category: PartCategory;
    place: OffboardPlace;
    opening: OpeningKind;
    sizeMm: [number, number, number];
    sizeIsGuess: boolean;
    w: number;
    h: number;
    openingIsGuess: boolean;
  }

  const offGroups: Record<OffboardPlace, OffItem[]> = {
    inside: [], top: [], left: [], right: [], near: [], far: [],
  };

  for (const [id, part] of offboardEntries) {
    const cls = classifyPart(id, part);
    const ov = settings.parts?.[id];
    const place: OffboardPlace = ov?.place ?? cls.defaultOffboardPlace;
    const rawSize = partX(part).size_mm;
    const sizeMm: [number, number, number] = rawSize ? [rawSize[0], rawSize[1], rawSize[2]] : [...OFFBOARD_DEFAULT_SIZE_MM];
    const sizeIsGuess = !rawSize || Boolean(partX(part).guess);
    const defaultOpen: OpeningKind = place === "inside" ? "none" : cls.defaultOpening;
    let opening: OpeningKind = ov?.opening ?? defaultOpen;
    if (opening === "side") opening = "window"; // off-board wall openings are hole or window
    const [defW, defH] = defaultOpeningSize(cls.category, opening, part.label, sizeMm[0], sizeMm[1], sizeIsGuess);
    const w = ov?.w ?? defW;
    const h = opening === "hole" ? w : (ov?.h ?? defH);
    const openingIsGuess = opening !== "none" && (ov?.w === undefined && (opening === "hole" || ov?.h === undefined));
    if (sizeIsGuess) guesses.push(`${part.label} size (${sizeMm.join(" x ")} mm)`);
    if (openingIsGuess) guesses.push(`${part.label} opening size`);
    if (place === "top" && opening !== "none") hasTopOpening = true;
    offGroups[place].push({ id, part, category: cls.category, place, opening, sizeMm, sizeIsGuess, w, h, openingIsGuess });
  }

  const shellParts: ShellsmithPart[] = [boardPart];
  const offboard3D: OffboardPlacement3D[] = [];
  let nextPartId = 2;

  const boardTopZ = zBoard + boardMaxZ;

  // Helper to append one off-board part
  const addOffboard = (
    item: OffItem,
    cx: number,
    cy: number,
    cz: number,
    bodyW: number,
    bodyL: number,
    bodyH: number,
    wallDir?: "left" | "right" | "near" | "far",
  ) => {
    const partIndex = shellParts.length;
    const hw = bodyW / 2, hl = bodyL / 2, hh = bodyH / 2;
    const realBox: Box3Mm = { x0: cx - hw, x1: cx + hw, y0: cy - hl, y1: cy + hl, z0: cz - hh, z1: cz + hh };
    const localBody: Box3Mm = expandBoxXY({ x0: -hw, x1: hw, y0: -hl, y1: hl, z0: -hh, z1: hh }, extraRoom);
    const sp: ShellsmithPart = {
      id: nextPartId++,
      name: item.part.label,
      points: new Float32Array(boxCorners(localBody)),
      matrix: matTranslate(cx, cy, cz),
    };
    const solidSpec: RealSolidSpec = { id: item.id, label: item.part.label, partIndex, boxes: [realBox] };

    if (wallDir && item.opening === "hole") {
      // shellsmith's box.ts adds noses (including rod(q, mount[1]+0.5)) to the bottom plate without clipping to outer.
      // Setting mount[1] = 1.3 mm (SKIN 1.2 + 0.1 mm clean cut past outer; minus 0.15 mm snug fit on plate) keeps the
      // plate's filler tab flush inside the outer wall while port(q) still cuts a full 60 mm hole for the real barrel.
      const noseLen = 1.3;
      const realNoseLen = 3.0;
      const d = item.w;
      const nr = Math.min(d / 2, Math.min(bodyH / 2, (wallDir === "left" || wallDir === "right" ? bodyL : bodyW) / 2));
      const noseBox: Box3Mm =
        wallDir === "right" ? { x0: localBody.x1, x1: localBody.x1 + noseLen, y0: -nr, y1: nr, z0: -nr, z1: nr }
        : wallDir === "left" ? { x0: localBody.x0 - noseLen, x1: localBody.x0, y0: -nr, y1: nr, z0: -nr, z1: nr }
        : wallDir === "far" ? { x0: -nr, x1: nr, y0: localBody.y1, y1: localBody.y1 + noseLen, z0: -nr, z1: nr }
        : { x0: -nr, x1: nr, y0: localBody.y0 - noseLen, y1: localBody.y0, z0: -nr, z1: nr };
      const totSpanX = Math.max(localBody.x1, noseBox.x1) - Math.min(localBody.x0, noseBox.x0);
      const totSpanY = Math.max(localBody.y1, noseBox.y1) - Math.min(localBody.y0, noseBox.y0);
      sp.points = new Float32Array([...boxCorners(localBody), ...boxCorners(noseBox)]);
      sp.pieces = [new Float32Array(boxCorners(localBody)), new Float32Array(boxCorners(noseBox))];
      sp.port = wallCodeFor(totSpanX, totSpanY, wallDir);
      sp.mount = [d, noseLen];
      solidSpec.cylinder = {
        axis: wallDir === "left" || wallDir === "right" ? "x" : "y",
        cx: wallDir === "right" ? cx + hw + realNoseLen / 2 : wallDir === "left" ? cx - hw - realNoseLen / 2 : cx,
        cy: wallDir === "far" ? cy + hl + realNoseLen / 2 : wallDir === "near" ? cy - hl - realNoseLen / 2 : cy,
        cz,
        r: Math.max(0.5, nr - 0.1),
        len: realNoseLen,
      };
      const fromEdge = wallDir === "right" ? cx + hw : wallDir === "left" ? cx - hw : wallDir === "far" ? cy + hl : cy - hl;
      probes.push({ partId: item.id, label: item.part.label, kind: "wall-round", wall: wallDir, cx, cy, cz, w: d, h: d, fromEdge, partIndex });
    } else if (wallDir && item.opening === "window") {
      const planSpan = Math.max(0.6, item.w - 3.0);
      const zSpan = Math.max(0.6, item.h - 3.0);
      const wallCode = wallCodeFor(localBody.x1 - localBody.x0, localBody.y1 - localBody.y0, wallDir);
      const lo = -zSpan / 2, hi = zSpan / 2;
      let plan: number[];
      let fromEdge: number;
      if (wallDir === "right") {
        plan = [0, -planSpan / 2, localBody.x1, -planSpan / 2, localBody.x1, planSpan / 2, 0, planSpan / 2];
        fromEdge = cx + hw;
      } else if (wallDir === "left") {
        plan = [localBody.x0, -planSpan / 2, 0, -planSpan / 2, 0, planSpan / 2, localBody.x0, planSpan / 2];
        fromEdge = cx - hw;
      } else if (wallDir === "far") {
        plan = [-planSpan / 2, 0, planSpan / 2, 0, planSpan / 2, localBody.y1, -planSpan / 2, localBody.y1];
        fromEdge = cy + hl;
      } else {
        plan = [-planSpan / 2, localBody.y0, planSpan / 2, localBody.y0, planSpan / 2, 0, -planSpan / 2, 0];
        fromEdge = cy - hl;
      }
      sp.bits = [{ kind: "socket", plan, lo, hi, wall: wallCode, past: 0, on: true }];
      probes.push({ partId: item.id, label: item.part.label, kind: "wall-rect", wall: wallDir, cx, cy, cz, w: item.w, h: item.h, fromEdge, partIndex });
    } else if (item.place === "top" && item.opening === "hole") {
      // Hangs from ceiling automatically via faceUp(port > 0)
      sp.port = item.w;
      probes.push({ partId: item.id, label: item.part.label, kind: "top-round", cx, cy, cz: cz + hh, w: item.w, h: item.w, fromEdge: 0, partIndex });
    } else if (item.place === "top" && item.opening === "window") {
      const pw = Math.max(0.4, item.w - 0.8), ph = Math.max(0.4, item.h - 0.8);
      sp.bits = [{ kind: "window", plan: rectPoly(0, 0, pw, ph), lo: hh - 0.2, hi: hh, on: true }];
      probes.push({ partId: item.id, label: item.part.label, kind: "top-rect", cx, cy, cz: cz + hh, w: item.w, h: item.h, fromEdge: 0, partIndex });
    } else if (item.place === "inside" && item.opening === "hole") {
      hasTopOpening = true;
      sp.port = item.w;
      probes.push({ partId: item.id, label: item.part.label, kind: "top-round", cx, cy, cz: cz + hh, w: item.w, h: item.w, fromEdge: 0, partIndex });
    } else if (item.place === "inside" && item.opening === "window") {
      hasTopOpening = true;
      const pw = Math.max(0.4, item.w - 0.8), ph = Math.max(0.4, item.h - 0.8);
      sp.bits = [{ kind: "window", plan: rectPoly(0, 0, pw, ph), lo: hh - 0.2, hi: hh, on: true }];
      probes.push({ partId: item.id, label: item.part.label, kind: "top-rect", cx, cy, cz: cz + hh, w: item.w, h: item.h, fromEdge: 0, partIndex });
    }

    shellParts.push(sp);
    realSolids.push(solidSpec);
    offboard3D.push({
      partId: item.id, label: item.part.label, partIndex, color: "#3d4650",
      place: item.place, cx, cy, cz, w: bodyW, l: bodyL, h: bodyH, opening: item.opening,
    });
    rows.push({
      id: item.id, label: item.part.label, color: "#3d4650", kind: "offboard", category: item.category,
      place: item.place, opening: item.opening, openingW: round1(item.w), openingH: round1(item.h),
      openingIsGuess: item.openingIsGuess, sizeIsGuess: item.sizeIsGuess, sizeMm: item.sizeMm,
      summary: openingSummary(item.opening, item.place, "offboard"),
    });
  };

  // 4a. Place 'inside' parts along the -Y (near) side of the board, expanding core.
  if (offGroups.inside.length > 0) {
    const items = offGroups.inside;
    const maxL = Math.max(...items.map(i => i.sizeMm[1]));
    const xs = spaceAlong(items.map(i => i.sizeMm[0]), GAP, coreX1 - coreX0);
    const cy = coreY0 - GAP - maxL / 2;
    items.forEach((it, idx) => {
      const [w, l, h] = it.sizeMm;
      const cz = Math.max(0.5, settings.room) + h / 2;
      addOffboard(it, xs[idx], cy, cz, w, l, h);
      coreX0 = Math.min(coreX0, xs[idx] - w / 2 - Math.max(0, extraRoom));
      coreX1 = Math.max(coreX1, xs[idx] + w / 2 + Math.max(0, extraRoom));
      coreY0 = Math.min(coreY0, cy - l / 2 - Math.max(0, extraRoom));
    });
  }

  // 4b. Place 'top' parts in a clean strip beside core (prefer free side so wall parts stay on the outer wall).
  if (offGroups.top.length > 0) {
    const items = offGroups.top;
    const sideChoice: "left" | "right" | "near" | "far" =
      offGroups.left.length === 0 && sideBeams.left.length === 0 ? "left"
      : offGroups.right.length === 0 && sideBeams.right.length === 0 ? "right"
      : offGroups.near.length === 0 && sideBeams.near.length === 0 ? "near"
      : "left";
    if (sideChoice === "left" || sideChoice === "right") {
      const maxW = Math.max(...items.map(i => i.sizeMm[0]));
      const ys = spaceAlong(items.map(i => i.sizeMm[1]), GAP, coreY1 - coreY0);
      const cx = sideChoice === "left" ? coreX0 - GAP - maxW / 2 : coreX1 + GAP + maxW / 2;
      items.forEach((it, idx) => {
        const [w, l, h] = it.sizeMm;
        const cz = Math.max(Math.max(0.5, settings.room) + h / 2, boardTopZ - h / 2);
        addOffboard(it, cx, ys[idx], cz, w, l, h);
        coreX0 = Math.min(coreX0, cx - w / 2 - Math.max(0, extraRoom));
        coreX1 = Math.max(coreX1, cx + w / 2 + Math.max(0, extraRoom));
        coreY0 = Math.min(coreY0, ys[idx] - l / 2 - Math.max(0, extraRoom));
        coreY1 = Math.max(coreY1, ys[idx] + l / 2 + Math.max(0, extraRoom));
      });
    } else {
      const maxL = Math.max(...items.map(i => i.sizeMm[1]));
      const xs = spaceAlong(items.map(i => i.sizeMm[0]), GAP, coreX1 - coreX0);
      const cy = coreY0 - GAP - maxL / 2;
      items.forEach((it, idx) => {
        const [w, l, h] = it.sizeMm;
        const cz = Math.max(Math.max(0.5, settings.room) + h / 2, boardTopZ - h / 2);
        addOffboard(it, xs[idx], cy, cz, w, l, h);
        coreX0 = Math.min(coreX0, xs[idx] - w / 2 - Math.max(0, extraRoom));
        coreX1 = Math.max(coreX1, xs[idx] + w / 2 + Math.max(0, extraRoom));
        coreY0 = Math.min(coreY0, cy - l / 2 - Math.max(0, extraRoom));
      });
    }
  }

  // 4c. Place wall parts ('left', 'right', 'near', 'far') evenly outside core, clear of any on-board side-opening beam.
  const placeWall = (dir: "left" | "right" | "near" | "far") => {
    const items = offGroups[dir];
    if (items.length === 0) return;
    const isX = dir === "left" || dir === "right";
    const spans = items.map(i => (isX ? i.sizeMm[1] : i.sizeMm[0]));
    const depths = items.map(i => (isX ? i.sizeMm[0] : i.sizeMm[1]));
    const maxDepth = Math.max(...depths);
    const beam = sideBeams[dir][0];
    const targetSpan = isX ? coreY1 - coreY0 : coreX1 - coreX0;
    const coords = spaceAlong(spans, GAP, targetSpan, beam);
    items.forEach((it, idx) => {
      const [w, l, h] = it.sizeMm;
      const bodyW = isX ? w : w;
      const bodyL = isX ? l : l;
      const minCz = Math.max(
        Math.max(0.5, settings.room) + h / 2,
        it.opening === "hole" ? it.w / 2 + 2.5 : it.opening === "window" ? it.h / 2 + 2.5 : 0,
      );
      const cz = Math.max(minCz, Math.min(boardTopZ - h / 2, minCz + 2));
      if (dir === "right") {
        const cx = coreX1 + GAP + maxDepth - bodyW / 2;
        addOffboard(it, cx, coords[idx], cz, bodyW, bodyL, h, dir);
      } else if (dir === "left") {
        const cx = coreX0 - GAP - maxDepth + bodyW / 2;
        addOffboard(it, cx, coords[idx], cz, bodyW, bodyL, h, dir);
      } else if (dir === "far") {
        const cy = coreY1 + GAP + maxDepth - bodyL / 2;
        addOffboard(it, coords[idx], cy, cz, bodyW, bodyL, h, dir);
      } else {
        const cy = coreY0 - GAP - maxDepth + bodyL / 2;
        addOffboard(it, coords[idx], cy, cz, bodyW, bodyL, h, dir);
      }
    });
  };
  placeWall("right");
  placeWall("left");
  placeWall("far");
  placeWall("near");

  const slidesDisabledReason = hasTopOpening
    ? "Slides is off because an opening goes through the top."
    : null;
  const effectiveLid: CaseLid = hasTopOpening && settings.lid === "slide" ? "screws" : settings.lid;
  const effectiveShape: CaseShape = effectiveLid === "slide" ? "box" : settings.shape;

  return {
    empty: false,
    settings,
    up,
    effectiveLid,
    effectiveShape,
    hasTopOpening,
    slidesDisabledReason,
    cornerHoleError,
    boardCenter: [bCx, bCy],
    boardSize: [bW, bL],
    boardSizeIsGuess,
    zBoard,
    parts: shellParts,
    pieceLabels,
    params: baseParams(effectiveLid, settings.shape),
    rows,
    realSolids,
    probes,
    offboard3D,
    guesses,
  };
}
