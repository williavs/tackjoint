import { validateLayout } from "./access.ts";
import { makeLayout, parseHoleId, pinCoords } from "./board.ts";
import { type CaseSettings, validateCaseSettings } from "./casePlan.ts";
import { DEFAULTS, partStandoffMm, partX } from "./extras.ts";
import { MAX_PBM_BYTES, MAX_PBM_TRIANGLES, base64DecodedLength, base64ToBytes, bytesToBase64, pbmHeader } from "./pbm.ts";
import type { Board, BoardGeom, Layout, OffboardPart, OnboardPart, Part, Pin } from "./types.ts";

export type ProjectFirmwarePart = string | { name: string; data: string };

export interface ProjectFirmwareMeta {
  chip: string;
  size: number;
  parts: ProjectFirmwarePart[];
}

export interface ProjectCode {
  name: string;
  text: string;
  firmware?: ProjectFirmwareMeta;
}

export function cloneProjectCode(code: ProjectCode): ProjectCode {
  return {
    name: code.name,
    text: code.text,
    ...(code.firmware !== undefined
      ? {
          firmware: {
            chip: code.firmware.chip,
            size: code.firmware.size,
            parts: code.firmware.parts.map(p => (typeof p === "string" ? p : { name: p.name, data: p.data })),
          },
        }
      : {}),
  };
}

export interface Project {
  format: "perfboard-project";
  v: 1;
  id: string;
  name: string;
  board: BoardGeom;
  parts: Record<string, Part>;
  nets: Record<string, string[]>;
  layout: Layout;
  case?: CaseSettings;
  code?: ProjectCode;
  codePrev?: ProjectCode;
  updated: string;
}

export interface BoardPreset {
  key: string;
  label: string;
  cols: number;
  rows: number;
  size_mm: [number, number];
}

export const BOARD_PRESETS: readonly BoardPreset[] = [
  { key: "4x6", label: "4 x 6 cm", cols: 14, rows: 20, size_mm: [40, 60] },
  { key: "3x7", label: "3 x 7 cm", cols: 10, rows: 24, size_mm: [30, 70] },
  { key: "5x7", label: "5 x 7 cm", cols: 18, rows: 24, size_mm: [50, 70] },
  { key: "2x8", label: "2 x 8 cm", cols: 6, rows: 28, size_mm: [20, 80] },
  { key: "7x9", label: "7 x 9 cm", cols: 26, rows: 31, size_mm: [70, 90] },
];

export const PART_COLORS = [
  "#1b1f24",
  "#26204a",
  "#1d3b53",
  "#4a2535",
  "#3d2b1f",
  "#263d36",
  "#3b3a28",
  "#2c333d",
] as const;

export const MIN_BOARD_HOLES = 3;
export const MAX_BOARD_HOLES = 80;
export const MAX_PROJECT_PARTS = 200;
export const MAX_PROJECT_WIRES = 2000;
export const MAX_PROJECT_NETS = 500;
export const MAX_PART_PINS = 200;
export const MAX_SHORT_STR = 64;
export const MAX_NAME_STR = 120;
export const MAX_NOTE_STR = 500;
export const MAX_CODE_BYTES = 200 * 1024;
export const MAX_FIRMWARE_BYTES = 16 * 1024 * 1024;
export const MAX_FIRMWARE_PARTS = 12;

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HOLE_ID_RE = /^\d{2}[A-Z]{1,2}$/i;

export function makeColLabels(cols: number): string[] {
  return Array.from({ length: cols }, (_, i) => String(i + 1).padStart(2, "0"));
}

/** 0-based from bottom: 0 -> "A", 25 -> "Z", 26 -> "AA", 27 -> "AB", ... */
export function rowLabelAt(indexFromBottom: number): string {
  let n = indexFromBottom;
  let out = "";
  while (true) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return out;
}

/** Top-to-bottom row labels, with "A" at the bottom upwards, "AA" after "Z". */
export function makeRowLabels(rows: number): string[] {
  const out: string[] = [];
  for (let i = rows - 1; i >= 0; i--) out.push(rowLabelAt(i));
  return out;
}

export function makeBoardGeom(cols: number, rows: number, sizeMm?: [number, number]): BoardGeom {
  const pitch_mm = 2.54;
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const size_mm: [number, number] = sizeMm
    ? [sizeMm[0], sizeMm[1]]
    : [round2(cols * pitch_mm + 4), round2(rows * pitch_mm + 4)];
  return {
    cols,
    rows,
    pitch_mm,
    colLabels: makeColLabels(cols),
    rowLabels: makeRowLabels(rows),
    size_mm,
    thickness_mm: 1.6,
    pads: "both",
    silkscreen: "both",
    flip: "page",
  };
}

export function nextBoardName(existingNames: Iterable<string>): string {
  const used = new Set<string>();
  for (const n of existingNames) used.add(n.trim().toLowerCase());
  for (let i = 1; ; i++) {
    const cand = `Board ${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
}

export function createProject(opts: {
  id: string;
  name: string;
  board: BoardGeom;
  parts?: Record<string, Part>;
  nets?: Record<string, string[]>;
  layout?: Layout;
  case?: CaseSettings;
  code?: ProjectCode;
  codePrev?: ProjectCode;
  updated?: string;
}): Project {
  return {
    format: "perfboard-project",
    v: 1,
    id: opts.id,
    name: opts.name.trim() || "Board 1",
    board: structuredClone(opts.board),
    parts: structuredClone(opts.parts ?? {}),
    nets: structuredClone(opts.nets ?? {}),
    layout: structuredClone(opts.layout ?? { placed: {}, wires: [] }),
    ...(opts.case !== undefined ? { case: structuredClone(opts.case) } : {}),
    ...(opts.code !== undefined ? { code: cloneProjectCode(opts.code) } : {}),
    ...(opts.codePrev !== undefined ? { codePrev: cloneProjectCode(opts.codePrev) } : {}),
    updated: opts.updated ?? new Date().toISOString(),
  };
}

export function toBoard(project: Project): Board {
  return {
    name: project.name,
    board: structuredClone(project.board),
    parts: structuredClone(project.parts),
    nets: structuredClone(project.nets),
    project: true,
  };
}

export function boardToProject(board: Board, layout: Layout, opts: { id: string; name?: string; case?: CaseSettings; code?: ProjectCode; codePrev?: ProjectCode; updated?: string }): Project {
  return {
    format: "perfboard-project",
    v: 1,
    id: opts.id,
    name: (opts.name ?? board.name).trim() || "Board 1",
    board: structuredClone(board.board),
    parts: structuredClone(board.parts),
    nets: structuredClone(board.nets),
    layout: makeLayout(structuredClone(layout.placed), structuredClone(layout.wires), layout.cuts),
    ...(opts.case !== undefined ? { case: structuredClone(opts.case) } : {}),
    ...(opts.code !== undefined ? { code: cloneProjectCode(opts.code) } : {}),
    ...(opts.codePrev !== undefined ? { codePrev: cloneProjectCode(opts.codePrev) } : {}),
    updated: opts.updated ?? new Date().toISOString(),
  };
}

export function exportProject(project: Project, firmwareFiles?: readonly { name: string; bytes: Uint8Array }[] | null): Project {
  const base = project.codePrev?.firmware ? (({ codePrev: _, ...rest }) => rest)(project) : project;
  const total = firmwareFiles?.reduce((s, f) => s + f.bytes.byteLength, 0) ?? 0;
  if (!base.code?.firmware || !firmwareFiles?.length || !total || total > MAX_FIRMWARE_BYTES) return base;
  return { ...base, code: { ...base.code, firmware: { ...base.code.firmware, parts: firmwareFiles.map(f => ({ name: f.name.slice(0, MAX_NAME_STR), data: bytesToBase64(f.bytes) })) } } };
}

/** Extract embedded firmware bytes from an imported project and strip them so localStorage stays small. */
export function stripEmbeddedFirmware(project: Project): { project: Project; files: Array<{ name: string; bytes: Uint8Array }> | null } {
  const fw = project.code?.firmware;
  if (!fw || !fw.parts.some(p => typeof p !== "string")) return { project, files: null };
  const files: Array<{ name: string; bytes: Uint8Array }> = [], names: string[] = [];
  for (let total = 0, i = 0; i < fw.parts.length; i++) {
    const part = fw.parts[i];
    if (typeof part === "string") return { project, files: null };
    const bytes = base64ToBytes(part.data, MAX_FIRMWARE_BYTES - total);
    if (!bytes) return { project, files: null };
    total += bytes.byteLength; files.push({ name: part.name, bytes }); names.push(part.name);
  }
  return { project: { ...project, code: { ...project.code!, firmware: { ...fw, parts: names } } }, files };
}

export function pickPartColor(parts: Record<string, Part>): string {
  const used = new Set<string>();
  let onboardCount = 0;
  for (const p of Object.values(parts)) {
    if (p.kind === "onboard") {
      onboardCount++;
      if (p.color) used.add(p.color.toLowerCase());
    }
  }
  for (const c of PART_COLORS) {
    if (!used.has(c.toLowerCase())) return c;
  }
  return PART_COLORS[onboardCount % PART_COLORS.length];
}

function isHoleIdOnGeom(geom: BoardGeom | undefined, candidate: string): boolean {
  if (HOLE_ID_RE.test(candidate)) return true;
  if (!geom) return false;
  const fakeBoard = { name: "", board: geom, parts: {}, nets: {} } as Board;
  return parseHoleId(fakeBoard, candidate) !== null || parseHoleId(fakeBoard, candidate.toUpperCase()) !== null;
}

export const MAX_STEP_URL_LEN = 300;
const ALLOWED_STEP_HOSTS = new Set(["gitlab.com", "raw.githubusercontent.com"]);

/** Strictly validate a STEP file URL: https only, gitlab.com or raw.githubusercontent.com only, <= 300 chars. */
export function isAllowedStepUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_STEP_URL_LEN || /\s/.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === "https:" && ALLOWED_STEP_HOSTS.has(u.hostname) && !u.username && !u.password && !u.port;
}

const KIND_ID_PREFIX: Record<string, string> = {
  resistor: "r",
  potentiometer: "r",
  capacitor: "c",
  led: "led",
  diode: "d",
  transistor: "q",
  connector: "j",
  terminal: "j",
  socket: "j",
  switch: "sw",
  buzzer: "bz",
  crystal: "y",
  fuse: "f",
  relay: "k",
  battery: "bt",
  motor: "m",
};

/** Short unique refdes id by shelf kind (r1, r2, c1, led1, d1, q1, j1, u1, ...). */
export function makeShelfPartId(kind: string, existingIds: Iterable<string>, geom?: BoardGeom): string {
  const taken = new Set<string>();
  for (const id of existingIds) taken.add(id.toLowerCase());
  const prefix = KIND_ID_PREFIX[kind.toLowerCase()] ?? "u";
  for (let n = 1; ; n++) {
    const cand = `${prefix}${n}`;
    if (!PROTO_KEYS.has(cand) && !taken.has(cand) && !isHoleIdOnGeom(geom, cand)) return cand;
  }
}

/** Unique display label: "Resistor 1/4 W", then "Resistor 1/4 W 2", "Resistor 1/4 W 3", ... */
export function nextPartLabel(baseRaw: string, existingLabels: Iterable<string>): string {
  const base = baseRaw.trim().slice(0, MAX_NAME_STR) || "Part";
  const taken = new Set<string>();
  for (const l of existingLabels) taken.add(l.trim().toLowerCase());
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const stem = base.slice(0, MAX_NAME_STR - suffix.length).trimEnd();
    const cand = `${stem || "Part"}${suffix}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
}

/** Short lowercase unique id made from a part name; never contains a dot, never a hole id, never a prototype key. */
export function makePartId(name: string, existingIds: Iterable<string>, geom?: BoardGeom): string {
  const taken = new Set<string>();
  for (const id of existingIds) taken.add(id.toLowerCase());

  const tokens = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let base = "";
  const trimmedLower = name.trim().toLowerCase();
  const alphaToken = PROTO_KEYS.has(trimmedLower) ? undefined : tokens.find(t => /^[a-z]/.test(t) && !PROTO_KEYS.has(t));
  if (alphaToken) {
    const m = /^([a-z]+)(\d*)$/.exec(alphaToken);
    if (m && m[1].length >= 3 && m[2].length > 0) base = m[1].slice(0, 6);
    else base = alphaToken.slice(0, 6);
  } else if (!PROTO_KEYS.has(trimmedLower) && tokens.length > 0) {
    const safeTok = tokens.find(t => !PROTO_KEYS.has(t));
    if (safeTok) base = ("p" + safeTok).slice(0, 6);
  }
  if (!base || PROTO_KEYS.has(base)) base = "part";
  if (!/^[a-z]/.test(base) || isHoleIdOnGeom(geom, base)) base = "p" + base;

  const usable = (cand: string) =>
    cand.length > 0 &&
    !cand.includes(".") &&
    !PROTO_KEYS.has(cand) &&
    !taken.has(cand) &&
    !isHoleIdOnGeom(geom, cand);

  if (usable(base)) return base;

  const numMatch = /^([a-z]+)(\d+)$/.exec(base);
  if (numMatch) {
    const prefix = numMatch[1];
    let n = Number(numMatch[2]) + 1;
    while (!usable(`${prefix}${n}`)) n++;
    return `${prefix}${n}`;
  }
  let n = 2;
  while (!usable(`${base}${n}`)) n++;
  return `${base}${n}`;
}

/** Unique pin names in order; blanks become their 1-based pin number, repeats get " 2", " 3", ... */
export function dedupePinNames(names: string[], fallbackNumbers?: number[]): string[] {
  const used = new Set<string>();
  return names.map((raw, i) => {
    const trimmed = raw.trim().slice(0, MAX_SHORT_STR);
    const base = trimmed || String(fallbackNumbers ? fallbackNumbers[i] : i + 1);
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    let n = 2;
    let cand = `${base} ${n}`;
    while (used.has(cand)) {
      n++;
      cand = `${base} ${n}`;
    }
    used.add(cand);
    return cand;
  });
}

export interface PinSlot {
  pinNum: number; // 1-based logical pin order
  dx: number;
  dy: number;
  sideCol: 0 | 1; // 0 = left (or single row), 1 = right
  row: number; // 0..pinsPerRow-1 top to bottom
}

/** Returns slots in logical pin order (pin 1 first). DIP goes down the left, up the right. */
export function onboardPinSlots(pinsPerRow: number, twoRows: boolean, rowsApart: number, bothDown: boolean): PinSlot[] {
  const slots: PinSlot[] = [];
  for (let r = 0; r < pinsPerRow; r++) {
    slots.push({ pinNum: r + 1, dx: 0, dy: r, sideCol: 0, row: r });
  }
  if (twoRows) {
    if (bothDown) {
      for (let r = 0; r < pinsPerRow; r++) {
        slots.push({ pinNum: pinsPerRow + r + 1, dx: rowsApart, dy: r, sideCol: 1, row: r });
      }
    } else {
      for (let r = pinsPerRow - 1; r >= 0; r--) {
        slots.push({ pinNum: pinsPerRow + (pinsPerRow - r), dx: rowsApart, dy: r, sideCol: 1, row: r });
      }
    }
  }
  return slots;
}

/** Visual table order: top-to-bottom rows, each row is [leftSlot] or [leftSlot, rightSlot]. */
export function onboardPinTableRows(pinsPerRow: number, twoRows: boolean, rowsApart: number, bothDown: boolean): PinSlot[][] {
  const slots = onboardPinSlots(pinsPerRow, twoRows, rowsApart, bothDown);
  const left = slots.filter(s => s.sideCol === 0);
  const right = slots.filter(s => s.sideCol === 1);
  const rightByRow = new Map(right.map(s => [s.row, s]));
  const rows: PinSlot[][] = [];
  for (let r = 0; r < pinsPerRow; r++) {
    rows.push(twoRows ? [left[r], rightByRow.get(r)!] : [left[r]]);
  }
  return rows;
}

export interface CustomPartSpec {
  name: string;
  where: "onboard" | "offboard";
  twoRows: boolean;
  pinsPerRow: number;
  rowsApart: number;
  bothDown: boolean;
  /** Pin names in logical pin order (1..N). */
  pinNames: string[];
  lengthMm: number | null; // along pin rows (y)
  widthMm: number | null;  // across pin rows (x)
  heightMm: number | null; // off the board (z)
  onHeader: boolean;
  color?: string;
}

export function buildCustomPart(spec: CustomPartSpec): Part {
  const label = spec.name.trim().slice(0, MAX_NAME_STR) || "Part";
  if (spec.where === "offboard") {
    const n = Math.max(1, Math.min(40, Math.round(spec.pinsPerRow)));
    const raw = Array.from({ length: n }, (_, i) => spec.pinNames[i] ?? String(i + 1));
    const pins = dedupePinNames(raw);
    const out: OffboardPart = { label, kind: "offboard", pins };
    return out;
  }
  const n = Math.max(1, Math.min(40, Math.round(spec.pinsPerRow)));
  const apart = spec.twoRows ? Math.max(1, Math.min(20, Math.round(spec.rowsApart))) : 0;
  const slots = onboardPinSlots(n, spec.twoRows, apart, spec.bothDown);
  const raw = slots.map((s, i) => spec.pinNames[i] ?? String(s.pinNum));
  const deduped = dedupePinNames(raw, slots.map(s => s.pinNum));
  const pins: Pin[] = slots.map((s, i) => [s.dx, s.dy, deduped[i]]);
  const w = spec.twoRows ? apart + 1 : 1;
  const h = n;
  const p = 2.54;
  const hasW = spec.widthMm !== null && Number.isFinite(spec.widthMm) && spec.widthMm > 0;
  const hasL = spec.lengthMm !== null && Number.isFinite(spec.lengthMm) && spec.lengthMm > 0;
  const hasH = spec.heightMm !== null && Number.isFinite(spec.heightMm) && spec.heightMm > 0;
  const allMeasured = hasW && hasL && hasH;
  const anyMeasured = hasW || hasL || hasH;
  const part: OnboardPart = {
    label,
    kind: "onboard",
    w,
    h,
    color: spec.color ?? PART_COLORS[0],
    pins,
    standoff_mm: spec.onHeader ? 2.5 : 0,
  };
  if (anyMeasured) {
    partX(part).size_mm = [
      hasW ? spec.widthMm! : Math.round(w * p * 100) / 100,
      hasL ? spec.lengthMm! : Math.round(h * p * 100) / 100,
      hasH ? spec.heightMm! : DEFAULTS.height_mm,
    ];
  }
  if (!allMeasured) partX(part).guess = true;
  return part;
}

export function parsePartForForm(part: Part): CustomPartSpec {
  if (part.kind === "offboard") {
    return {
      name: part.label,
      where: "offboard",
      twoRows: false,
      pinsPerRow: Math.max(1, part.pins.length),
      rowsApart: 3,
      bothDown: false,
      pinNames: [...part.pins],
      lengthMm: null,
      widthMm: null,
      heightMm: null,
      onHeader: false,
    };
  }
  const xs = [...new Set(part.pins.map(([dx]) => dx))].sort((a, b) => a - b);
  const ys = [...new Set(part.pins.map(([, dy]) => dy))].sort((a, b) => a - b);
  const isHorizontalSingleRow = xs.length > 1 && ys.length === 1;
  const twoRows = !isHorizontalSingleRow && xs.length === 2;
  const rowsApart = twoRows ? Math.max(1, xs[1] - xs[0]) : 3;
  const pinsPerRow = isHorizontalSingleRow ? xs.length : Math.max(1, ys.length);
  let bothDown = false;
  if (twoRows) {
    const rightPins = part.pins.filter(([dx]) => dx === xs[1]);
    if (rightPins.length >= 2 && rightPins[0][1] < rightPins[rightPins.length - 1][1]) {
      bothDown = true;
    }
  }
  const slots = onboardPinSlots(pinsPerRow, twoRows, rowsApart, bothDown);
  const pinNames = slots.map((slot, i) => {
    if (isHorizontalSingleRow) return part.pins[i]?.[2] ?? String(slot.pinNum);
    const match = part.pins.find(([dx, dy]) => dx === slot.dx && dy === slot.dy);
    return match ? match[2] : (part.pins[i]?.[2] ?? String(slot.pinNum));
  });
  const x = partX(part);
  const measured = x.size_mm && !x.guess;
  const standoff = partStandoffMm(part);
  return {
    name: part.label,
    where: "onboard",
    twoRows,
    pinsPerRow,
    rowsApart,
    bothDown,
    pinNames,
    widthMm: measured ? x.size_mm![0] : (x.size_mm && x.size_mm[0] !== Math.round(part.w * 2.54 * 100) / 100 ? x.size_mm[0] : null),
    lengthMm: measured ? x.size_mm![1] : (x.size_mm && x.size_mm[1] !== Math.round(part.h * 2.54 * 100) / 100 ? x.size_mm[1] : null),
    heightMm: measured ? x.size_mm![2] : (x.size_mm && x.size_mm[2] !== DEFAULTS.height_mm ? x.size_mm[2] : null),
    onHeader: standoff >= 1.5,
    color: part.color,
  };
}

export interface PartEditImpact {
  removedPins: string[];
  deletedWireIds: string[];
  affectedNets: string[];
  unplacedBecauseOob: boolean;
}

export function editPartImpact(project: Project, partId: string, nextPart: Part): PartEditImpact {
  const oldPart = project.parts[partId];
  if (!oldPart) return { removedPins: [], deletedWireIds: [], affectedNets: [], unplacedBecauseOob: false };

  const oldPinNames = oldPart.kind === "onboard" ? oldPart.pins.map(p => p[2]) : oldPart.pins;
  const newPinSet = new Set(nextPart.kind === "onboard" ? nextPart.pins.map(p => p[2]) : nextPart.pins);
  const removedPins = oldPinNames.filter(p => !newPinSet.has(p));
  const removedSet = new Set(removedPins);

  const affectedNets: string[] = [];
  for (const [net, refs] of Object.entries(project.nets)) {
    if (refs.some(r => r.startsWith(`${partId}.`) && removedSet.has(r.slice(partId.length + 1)))) {
      affectedNets.push(net);
    }
  }

  const deletedWireIds: string[] = [];
  let unplacedBecauseOob = false;
  const pl = project.layout.placed[partId];

  if (oldPart.kind === "offboard") {
    const switchingToOnboard = nextPart.kind === "onboard";
    for (const w of project.layout.wires) {
      const checkEnd = (end: string) =>
        end.startsWith(`${partId}.`) && (switchingToOnboard || removedSet.has(end.slice(partId.length + 1)));
      if (checkEnd(w.a) || checkEnd(w.b)) deletedWireIds.push(w.id);
    }
  } else if (pl) {
    const oldBoard = toBoard(project);
    const oldCoords = pinCoords(oldBoard, partId, pl);
    if (nextPart.kind === "offboard") {
      unplacedBecauseOob = true;
    } else {
      const nextBoard = toBoard({ ...project, parts: { ...project.parts, [partId]: nextPart } });
      const nextCoords = pinCoords(nextBoard, partId, pl);
      if (nextCoords.some(p => !p.inBounds)) unplacedBecauseOob = true;
      const newHoles = new Set(nextCoords.filter(p => p.inBounds && p.node).map(p => p.node!));
      // Holes occupied by other placed parts
      const otherPinHoles = new Set<string>();
      for (const [oid, opl] of Object.entries(project.layout.placed)) {
        if (oid === partId) continue;
        for (const pc of pinCoords(oldBoard, oid, opl)) if (pc.inBounds && pc.node) otherPinHoles.add(pc.node);
      }
      const lostHoles = new Set<string>();
      for (const pc of oldCoords) {
        if (!pc.inBounds || !pc.node) continue;
        if (!newHoles.has(pc.node) && !otherPinHoles.has(pc.node)) {
          lostHoles.add(pc.node);
        }
      }
      if (lostHoles.size > 0) {
        for (const w of project.layout.wires) {
          if (lostHoles.has(w.a) || lostHoles.has(w.b)) deletedWireIds.push(w.id);
        }
      }
    }
  }

  return { removedPins, deletedWireIds, affectedNets, unplacedBecauseOob };
}

export function applyPartEdit(
  project: Project,
  partId: string,
  nextPart: Part,
): { parts: Record<string, Part>; nets: Record<string, string[]>; layout: Layout } {
  const impact = editPartImpact(project, partId, nextPart);
  const parts = structuredClone(project.parts);
  parts[partId] = structuredClone(nextPart);

  const removedSet = new Set(impact.removedPins);
  const nets: Record<string, string[]> = {};
  for (const [net, refs] of Object.entries(project.nets)) {
    const kept = refs.filter(r => !(r.startsWith(`${partId}.`) && removedSet.has(r.slice(partId.length + 1))));
    if (kept.length >= 2) nets[net] = kept;
  }

  const placed = structuredClone(project.layout.placed);
  if (nextPart.kind === "offboard" || impact.unplacedBecauseOob) {
    delete placed[partId];
  }
  const delSet = new Set(impact.deletedWireIds);
  const wires = structuredClone(project.layout.wires).filter(w => !delSet.has(w.id));
  return { parts, nets, layout: makeLayout(placed, wires, project.layout.cuts) };
}

export function applyPartRemove(
  project: Project,
  partId: string,
): { parts: Record<string, Part>; nets: Record<string, string[]>; layout: Layout } {
  const oldPart = project.parts[partId];
  const parts = structuredClone(project.parts);
  delete parts[partId];

  const nets: Record<string, string[]> = {};
  for (const [net, refs] of Object.entries(project.nets)) {
    const kept = refs.filter(r => !r.startsWith(`${partId}.`));
    if (kept.length >= 2) nets[net] = kept;
  }

  const placed = structuredClone(project.layout.placed);
  delete placed[partId];

  const wires = structuredClone(project.layout.wires).filter(w => {
    if (oldPart?.kind === "offboard") {
      return !w.a.startsWith(`${partId}.`) && !w.b.startsWith(`${partId}.`);
    }
    return true;
  });

  return { parts, nets, layout: makeLayout(placed, wires, project.layout.cuts) };
}

export function setBoardPlated(geom: BoardGeom, on: boolean): BoardGeom {
  const next = structuredClone(geom);
  if (on) { delete next.strips; next.pads = "both"; next.plated = true; }
  else delete next.plated;
  return next;
}

export function setBoardStrips(geom: BoardGeom, on: boolean): BoardGeom {
  const next = structuredClone(geom);
  if (on) { next.strips = true; next.pads = "back"; delete next.plated; }
  else { delete next.strips; if (next.pads === "back") next.pads = "both"; }
  return next;
}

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

function isPosFinite(v: unknown, max = 10000): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= max;
}

function isNonNegFinite(v: unknown, max = 10000): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
}

/** Validate an imported or stored project. Returns null when valid, or a short plain-language reason. */
export function validateProject(val: unknown): string | null {
  if (!isPlainObj(val)) return "That file is not a board project.";
  if (hasBadProtoKey(val)) return "That file contains an unsafe key.";
  if (val.format !== "perfboard-project") return "That file is not a board project.";
  if (val.v !== 1) return "This app cannot read that project version.";

  if (typeof val.id !== "string" || !val.id.trim() || val.id.length > MAX_SHORT_STR || /[\s.]/.test(val.id)) {
    return "Project id is missing or invalid.";
  }
  if (typeof val.name !== "string" || !val.name.trim() || val.name.length > MAX_NAME_STR) {
    return "Project name is missing or too long.";
  }
  if (typeof val.updated !== "string" || val.updated.length > MAX_SHORT_STR || Number.isNaN(Date.parse(val.updated))) {
    return "Project date is missing or invalid.";
  }

  // Board geometry
  const g = val.board;
  if (!isPlainObj(g)) return "Board size is missing.";
  if (!Number.isInteger(g.cols) || (g.cols as number) < MIN_BOARD_HOLES || (g.cols as number) > MAX_BOARD_HOLES) {
    return `Board columns must be a whole number from ${MIN_BOARD_HOLES} to ${MAX_BOARD_HOLES}.`;
  }
  if (!Number.isInteger(g.rows) || (g.rows as number) < MIN_BOARD_HOLES || (g.rows as number) > MAX_BOARD_HOLES) {
    return `Board rows must be a whole number from ${MIN_BOARD_HOLES} to ${MAX_BOARD_HOLES}.`;
  }
  if (!isPosFinite(g.pitch_mm, 50)) return "Board hole spacing must be a positive number.";
  if (!Array.isArray(g.colLabels) || g.colLabels.length !== g.cols) return "Column labels do not match board columns.";
  if (!Array.isArray(g.rowLabels) || g.rowLabels.length !== g.rows) return "Row labels do not match board rows.";

  const colSet = new Set<string>();
  for (const lbl of g.colLabels) {
    if (typeof lbl !== "string" || !lbl.trim() || lbl.length > 16 || lbl.includes(".") || colSet.has(lbl)) {
      return "Column labels must be unique short strings.";
    }
    colSet.add(lbl);
  }
  const rowSet = new Set<string>();
  for (const lbl of g.rowLabels) {
    if (typeof lbl !== "string" || !lbl.trim() || lbl.length > 16 || lbl.includes(".") || rowSet.has(lbl)) {
      return "Row labels must be unique short strings.";
    }
    rowSet.add(lbl);
  }
  const holeSet = new Set<string>();
  for (const c of g.colLabels as string[]) {
    for (const r of g.rowLabels as string[]) {
      const hid = c + r;
      if (holeSet.has(hid)) return "Board labels produce duplicate hole names.";
      holeSet.add(hid);
    }
  }
  if (g.size_mm !== undefined) {
    if (!Array.isArray(g.size_mm) || g.size_mm.length !== 2 || !isPosFinite(g.size_mm[0], 2000) || !isPosFinite(g.size_mm[1], 2000)) {
      return "Board size in mm must be two positive numbers.";
    }
  }
  if (g.thickness_mm !== undefined && !isPosFinite(g.thickness_mm, 50)) return "Board thickness must be a positive number.";
  if (g.pads !== undefined && g.pads !== "both" && g.pads !== "front" && g.pads !== "back") return "Board pads setting is invalid.";
  if (g.plated !== undefined && typeof g.plated !== "boolean") return "Board plated setting is invalid.";
  if (g.strips !== undefined && typeof g.strips !== "boolean") return "Board strips setting is invalid.";
  if (g.silkscreen !== undefined && g.silkscreen !== "both" && g.silkscreen !== "front" && g.silkscreen !== "back" && g.silkscreen !== "none") {
    return "Board silkscreen setting is invalid.";
  }
  if (g.flip !== undefined && g.flip !== "page" && g.flip !== "end") return "Board flip setting is invalid.";

  // Parts
  if (!isPlainObj(val.parts)) return "Parts list is missing.";
  const partEntries = Object.entries(val.parts);
  if (partEntries.length > MAX_PROJECT_PARTS) return `Too many parts (at most ${MAX_PROJECT_PARTS}).`;
  const validPinRefs = new Set<string>();

  for (const [id, rawPart] of partEntries) {
    if (!id || id.length > MAX_SHORT_STR || id.includes(".") || /\s/.test(id) || PROTO_KEYS.has(id)) {
      return `Part id "${id}" is invalid.`;
    }
    if (holeSet.has(id) || holeSet.has(id.toUpperCase())) {
      return `Part id "${id}" cannot be a hole name.`;
    }
    if (!isPlainObj(rawPart)) return `Part "${id}" must be an object.`;
    if (typeof rawPart.label !== "string" || !rawPart.label.trim() || rawPart.label.length > MAX_NAME_STR) {
      return `Part "${id}" needs a short name.`;
    }
    if (rawPart.kind !== "onboard" && rawPart.kind !== "offboard") {
      return `Part "${id}" has an unknown kind.`;
    }
    if (rawPart.kind === "offboard") {
      if (!Array.isArray(rawPart.pins) || rawPart.pins.length === 0 || rawPart.pins.length > MAX_PART_PINS) {
        return `Part "${id}" needs between 1 and ${MAX_PART_PINS} leads.`;
      }
      const seenPins = new Set<string>();
      for (const pin of rawPart.pins) {
        if (typeof pin !== "string" || !pin.trim() || pin.length > MAX_SHORT_STR || seenPins.has(pin)) {
          return `Part "${id}" has invalid or duplicate lead names.`;
        }
        seenPins.add(pin);
        validPinRefs.add(`${id}.${pin}`);
      }
      if (rawPart.glued !== undefined) {
        const g = rawPart.glued as { side?: unknown; at?: unknown; rot?: unknown; lift_mm?: unknown } | null;
        if (!g || typeof g !== "object" || (g.side !== "front" && g.side !== "back") || typeof g.at !== "string" || g.at.length > MAX_SHORT_STR
          || (g.rot !== undefined && ![0, 90, 180, 270].includes(g.rot as number))
          || (g.lift_mm !== undefined && !(typeof g.lift_mm === "number" && g.lift_mm >= 0 && g.lift_mm <= 100))) {
          return `Part "${id}" has an invalid glued position.`;
        }
      }
      if (rawPart.pads_of !== undefined) {
        const ownerId = rawPart.pads_of;
        if (typeof ownerId !== "string" || !ownerId.trim() || ownerId.length > MAX_SHORT_STR || ownerId === id || !Object.hasOwn(val.parts, ownerId))
          return `Part "${id}" pads_of must name another existing part.`;
        const ownerPart = (val.parts as Record<string, unknown>)[ownerId];
        if (isPlainObj(ownerPart) && ownerPart.pads_of !== undefined)
          return `Part "${id}" pads_of cannot point to another pads part ("${ownerId}").`;
      }
      if (rawPart.size_mm !== undefined) {
        if (
          !Array.isArray(rawPart.size_mm) ||
          rawPart.size_mm.length !== 3 ||
          !isPosFinite(rawPart.size_mm[0], 1000) ||
          !isPosFinite(rawPart.size_mm[1], 1000) ||
          !isPosFinite(rawPart.size_mm[2], 1000)
        ) {
          return `Part "${id}" body size in mm must be three positive numbers.`;
        }
      }
    } else {
      if (rawPart.pads_of !== undefined) return `Part "${id}" pads_of is only valid on an off-board part.`;
      if (!Number.isInteger(rawPart.w) || (rawPart.w as number) < 1 || (rawPart.w as number) > MAX_BOARD_HOLES) {
        return `Part "${id}" width in holes is invalid.`;
      }
      if (!Number.isInteger(rawPart.h) || (rawPart.h as number) < 1 || (rawPart.h as number) > MAX_BOARD_HOLES) {
        return `Part "${id}" length in holes is invalid.`;
      }
      if (rawPart.body !== undefined) {
        if (!isPlainObj(rawPart.body) || !isPosFinite(rawPart.body.w, MAX_BOARD_HOLES * 2) || !isPosFinite(rawPart.body.h, MAX_BOARD_HOLES * 2)) {
          return `Part "${id}" body hole size is invalid.`;
        }
      }
      if (!Array.isArray(rawPart.pins) || rawPart.pins.length === 0 || rawPart.pins.length > MAX_PART_PINS) {
        return `Part "${id}" needs between 1 and ${MAX_PART_PINS} pins.`;
      }
      const seenPins = new Set<string>();
      const seenXY = new Set<string>();
      for (const pin of rawPart.pins) {
        if (!Array.isArray(pin) || pin.length !== 3) return `Part "${id}" has a malformed pin.`;
        const [dx, dy, pname] = pin;
        if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > MAX_BOARD_HOLES || Math.abs(dy) > MAX_BOARD_HOLES) {
          return `Part "${id}" has a pin coordinate out of range.`;
        }
        if (typeof pname !== "string" || !pname.trim() || pname.length > MAX_SHORT_STR || seenPins.has(pname)) {
          return `Part "${id}" has invalid or duplicate pin names.`;
        }
        const xyKey = `${dx},${dy}`;
        if (seenXY.has(xyKey)) return `Part "${id}" has two pins at the same spot.`;
        seenPins.add(pname);
        seenXY.add(xyKey);
        validPinRefs.add(`${id}.${pname}`);
      }
      if (rawPart.size_mm !== undefined) {
        if (
          !Array.isArray(rawPart.size_mm) ||
          rawPart.size_mm.length !== 3 ||
          !isPosFinite(rawPart.size_mm[0], 1000) ||
          !isPosFinite(rawPart.size_mm[1], 1000) ||
          !isPosFinite(rawPart.size_mm[2], 1000)
        ) {
          return `Part "${id}" body size in mm must be three positive numbers.`;
        }
      }
      if (rawPart.pin1_at_mm !== undefined) {
        if (
          !Array.isArray(rawPart.pin1_at_mm) ||
          rawPart.pin1_at_mm.length !== 2 ||
          typeof rawPart.pin1_at_mm[0] !== "number" ||
          !Number.isFinite(rawPart.pin1_at_mm[0]) ||
          typeof rawPart.pin1_at_mm[1] !== "number" ||
          !Number.isFinite(rawPart.pin1_at_mm[1])
        ) {
          return `Part "${id}" pin 1 offset is invalid.`;
        }
      }
      if (rawPart.standoff_mm !== undefined && !isNonNegFinite(rawPart.standoff_mm, 100)) {
        return `Part "${id}" standoff must be zero or positive.`;
      }
      if (rawPart.height_mm !== undefined && !isPosFinite(rawPart.height_mm, 1000)) {
        return `Part "${id}" height must be positive.`;
      }
      if (rawPart.protrude_mm !== undefined && !isNonNegFinite(rawPart.protrude_mm, 100)) {
        return `Part "${id}" pin length must be zero or positive.`;
      }
      if (rawPart.mount !== undefined && rawPart.mount !== "tht" && rawPart.mount !== "smd") {
        return `Part "${id}" mount type is invalid.`;
      }
      if (rawPart.guess !== undefined && typeof rawPart.guess !== "boolean") {
        return `Part "${id}" guess flag must be true or false.`;
      }
      if (rawPart.stripOnly !== undefined && rawPart.stripOnly !== true) {
        return `Part "${id}" stripOnly flag must be true when set.`;
      }
      if (rawPart.color !== undefined && (typeof rawPart.color !== "string" || rawPart.color.length > 32)) {
        return `Part "${id}" colour is invalid.`;
      }
      if (rawPart.note !== undefined && (typeof rawPart.note !== "string" || rawPart.note.length > MAX_NOTE_STR)) {
        return `Part "${id}" note is too long.`;
      }
      if (rawPart.value !== undefined && (typeof rawPart.value !== "string" || rawPart.value.length > MAX_SHORT_STR)) {
        return `Part "${id}" value is invalid.`;
      }
      if (rawPart.step !== undefined) {
        if (!isPlainObj(rawPart.step)) return `Part "${id}" step must be an object.`;
        if (!isAllowedStepUrl(rawPart.step.url)) {
          return `Part "${id}" step URL must be https on gitlab.com or raw.githubusercontent.com (at most ${MAX_STEP_URL_LEN} characters).`;
        }
        const okVec = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === "number" && Number.isFinite(n));
        if (!okVec(rawPart.step.offset) || !okVec(rawPart.step.rotate)) {
          return `Part "${id}" step offset and rotate must be three numbers.`;
        }
      }
      if (rawPart.spread !== undefined) {
        if (
          !Array.isArray(rawPart.spread) ||
          rawPart.spread.length !== 2 ||
          !Number.isInteger(rawPart.spread[0]) ||
          !Number.isInteger(rawPart.spread[1]) ||
          rawPart.spread[0] < 1 ||
          rawPart.spread[1] > 20 ||
          rawPart.spread[0] >= rawPart.spread[1]
        ) {
          return `Part "${id}" spread must be [min, max] holes.`;
        }
        if (rawPart.pins.length !== 2) return `Part "${id}" spread is only valid on two-pin parts.`;
        const p0 = rawPart.pins[0] as Pin, p1 = rawPart.pins[1] as Pin;
        const span = Math.max(Math.abs(p1[0] - p0[0]), Math.abs(p1[1] - p0[1]));
        if (span < rawPart.spread[0] || span > rawPart.spread[1]) {
          return `Part "${id}" leg spacing is outside its spread range.`;
        }
      }
      if (rawPart.bend_mm !== undefined && (!isPosFinite(rawPart.bend_mm, 1.3 + 1e-6))) {
        return `Part "${id}" bend distance is invalid.`;
      }
    }
    if (rawPart.model !== undefined) {
      const m = rawPart.model, okVec = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === "number" && Number.isFinite(n));
      if (!isPlainObj(m) || Object.keys(m).some(k => !["name", "pbm", "offset", "rotate", "fit", "was"].includes(k))) return `Part "${id}" 3D model is invalid.`;
      if (typeof m.name !== "string" || !m.name.trim() || m.name.length > MAX_NAME_STR) return `Part "${id}" 3D model needs a short name.`;
      const pbmLen = typeof m.pbm === "string" ? base64DecodedLength(m.pbm) : -1;
      if (pbmLen < 40 || pbmLen > MAX_PBM_BYTES) return `Part "${id}" 3D model data is invalid or too large.`;
      const pbmBytes = base64ToBytes(m.pbm as string, MAX_PBM_BYTES);
      if (!pbmBytes || !pbmHeader(pbmBytes, MAX_PBM_TRIANGLES)) return `Part "${id}" 3D model is not a valid model file.`;
      if (!okVec(m.offset) || !okVec(m.rotate)) return `Part "${id}" 3D model offset and rotate must be three numbers.`;
      if (m.fit !== undefined && m.fit !== "origin" && m.fit !== "centre") return `Part "${id}" 3D model fit must be origin or centre.`;
      if (m.was !== undefined) {
        const w = m.was;
        if (!isPlainObj(w) || Object.keys(w).some(k => !["size_mm", "pin1_at_mm", "guess", "stripOnly"].includes(k))
          || (w.size_mm !== undefined && !okVec(w.size_mm))
          || (w.pin1_at_mm !== undefined && !(Array.isArray(w.pin1_at_mm) && w.pin1_at_mm.length === 2 && w.pin1_at_mm.every(n => typeof n === "number" && Number.isFinite(n))))
          || (w.guess !== undefined && typeof w.guess !== "boolean")
          || (w.stripOnly !== undefined && w.stripOnly !== true)) return `Part "${id}" 3D model restore data is invalid.`;
      }
    }
    if (rawPart.credit !== undefined) {
      if (
        !isPlainObj(rawPart.credit) ||
        typeof rawPart.credit.name !== "string" || !rawPart.credit.name.trim() || rawPart.credit.name.length > 160 ||
        typeof rawPart.credit.licence !== "string" || !rawPart.credit.licence.trim() || rawPart.credit.licence.length > 160
      ) {
        return `Part "${id}" credit must have a name and licence.`;
      }
    }
    if (rawPart.joined !== undefined) {
      const pNames = new Set<string>(
        rawPart.kind === "offboard"
          ? (rawPart.pins as string[])
          : (rawPart.pins as Pin[]).map(p => p[2]),
      );
      if (!Array.isArray(rawPart.joined) || rawPart.joined.length === 0) {
        return `Part "${id}" joined pins must be a non-empty list of pairs.`;
      }
      for (const pair of rawPart.joined) {
        if (
          !Array.isArray(pair) || pair.length !== 2 ||
          typeof pair[0] !== "string" || typeof pair[1] !== "string" ||
          pair[0] === pair[1] || !pNames.has(pair[0]) || !pNames.has(pair[1])
        ) {
          return `Part "${id}" joined pair references unknown or identical pins.`;
        }
      }
    }
    if (rawPart.source !== undefined && (typeof rawPart.source !== "string" || rawPart.source.length > MAX_SHORT_STR)) {
      return `Part "${id}" source is invalid.`;
    }
    if (rawPart.check !== undefined && rawPart.check !== true) {
      return `Part "${id}" check flag is invalid.`;
    }
  }

  // Nets
  if (!isPlainObj(val.nets)) return "Connections list is missing.";
  const netEntries = Object.entries(val.nets);
  if (netEntries.length > MAX_PROJECT_NETS) return `Too many connections (at most ${MAX_PROJECT_NETS}).`;
  const pinOwner = new Map<string, string>();
  for (const [netName, pins] of netEntries) {
    if (!netName.trim() || netName.length > MAX_NAME_STR || PROTO_KEYS.has(netName)) {
      return `Connection name "${netName}" is invalid.`;
    }
    if (!Array.isArray(pins) || pins.length > MAX_PROJECT_NETS) {
      return `Connection "${netName}" must list pins.`;
    }
    const seenInNet = new Set<string>();
    for (const ref of pins) {
      if (typeof ref !== "string" || !validPinRefs.has(ref)) {
        return `Connection "${netName}" refers to unknown pin "${String(ref)}".`;
      }
      if (seenInNet.has(ref)) {
        return `Pin "${ref}" is listed twice in "${netName}".`;
      }
      seenInNet.add(ref);
      const prevNet = pinOwner.get(ref);
      if (prevNet !== undefined) {
        return `Pin "${ref}" is in both "${prevNet}" and "${netName}".`;
      }
      pinOwner.set(ref, netName);
    }
  }

  // Layout
  if (!isPlainObj(val.layout)) return "Layout is missing.";
  if (!isPlainObj(val.layout.placed) || !Array.isArray(val.layout.wires)) {
    return "Layout must have placed parts and wires.";
  }
  if (val.layout.wires.length > MAX_PROJECT_WIRES) {
    return `Too many wires (at most ${MAX_PROJECT_WIRES}).`;
  }
  if (val.layout.cuts !== undefined && (!Array.isArray(val.layout.cuts) || val.layout.cuts.length > (g.cols as number) * (g.rows as number))) {
    return "Layout track cuts list is invalid.";
  }
  for (const [pid, pl] of Object.entries(val.layout.placed)) {
    if (isPlainObj(pl) && pl.pin1_checked !== undefined && (typeof pl.pin1_checked !== "string" || pl.pin1_checked.length > MAX_SHORT_STR)) {
      return `Placement for "${pid}" has an invalid pin 1 date.`;
    }
  }
  for (const w of val.layout.wires) {
    if (isPlainObj(w)) {
      if (typeof w.id === "string" && w.id.length > MAX_SHORT_STR) return "A wire id is too long.";
      if (w.color !== undefined && (typeof w.color !== "string" || w.color.length > 32)) return "A wire colour is invalid.";
      if (Array.isArray(w.via) && w.via.length > 64) return "A wire has too many bends.";
    }
  }

  const layoutErrs = validateLayout(toBoard(val as unknown as Project), val.layout as unknown as Layout);
  if (layoutErrs.length > 0) return layoutErrs[0];

  if (val.case !== undefined) {
    const caseErr = validateCaseSettings(val.case);
    if (caseErr) return caseErr;
  }
  if (val.code !== undefined) {
    const codeErr = validateProjectCode(val.code);
    if (codeErr) return codeErr;
  }
  if (val.codePrev !== undefined) {
    const prevErr = validateProjectCode(val.codePrev);
    if (prevErr) return prevErr;
  }

  return null;
}

export function validateProjectCode(val: unknown): string | null {
  if (!isPlainObj(val) || Object.keys(val).some(k => k !== "name" && k !== "text" && k !== "firmware")) return "Invalid saved code.";
  if (typeof val.name !== "string" || !val.name.trim() || val.name.length > MAX_NAME_STR || typeof val.text !== "string") return "Invalid code name or text.";
  if (val.firmware !== undefined) {
    if (val.text !== "") return "Firmware metadata must not store code text.";
    const fw = val.firmware;
    if (!isPlainObj(fw) || Object.keys(fw).some(k => k !== "chip" && k !== "size" && k !== "parts")) return "Invalid firmware metadata.";
    if (typeof fw.chip !== "string" || !/^[a-z0-9_-]{2,24}$/.test(fw.chip)) return "Invalid firmware chip.";
    if (typeof fw.size !== "number" || !Number.isInteger(fw.size) || fw.size < 1 || fw.size > MAX_FIRMWARE_BYTES) return "Invalid firmware size.";
    if (!Array.isArray(fw.parts) || fw.parts.length < 1 || fw.parts.length > MAX_FIRMWARE_PARTS) return "Invalid firmware file list.";
    let embeddedBytes = 0, sawStr = false, sawObj = false;
    for (const part of fw.parts) {
      if (typeof part === "string") {
        sawStr = true;
        if (!part.trim() || part.length > MAX_NAME_STR) return "Invalid firmware file name.";
      } else if (isPlainObj(part) && !Object.keys(part).some(k => k !== "name" && k !== "data")) {
        sawObj = true;
        if (typeof part.name !== "string" || !part.name.trim() || part.name.length > MAX_NAME_STR) return "Invalid firmware file name.";
        const len = typeof part.data === "string" ? base64DecodedLength(part.data) : -1;
        if (len < 1) return "Invalid firmware file data.";
        embeddedBytes += len;
        if (embeddedBytes > MAX_FIRMWARE_BYTES) return "Firmware file is too large.";
      } else {
        return "Invalid firmware file entry.";
      }
    }
    if (sawStr && sawObj) return "Invalid firmware file list.";
    return null;
  }
  const bytes = new TextEncoder().encode(val.text).length;
  return bytes > MAX_CODE_BYTES ? `Code is too large (${Math.ceil(bytes / 1024)} KB, limit is 200 KB).` : null;
}

export interface MergedConnections {
  kept: string;
  absorbed: string[];
}

/**
 * Repair a saved project whose only validation problem is a pin appearing in more than one connection
 * (or repeated inside one). Merges overlapping connections into the first-named one and validates the result.
 * Returns null if no repair was needed or if the project has other validation errors.
 */
export function repairDuplicateNetPins(
  val: unknown,
): { project: Project; merged: MergedConnections[]; notice: string } | null {
  if (!isPlainObj(val) || !isPlainObj(val.nets)) return null;
  const rawNets = val.nets as Record<string, unknown>;
  const netNames = Object.keys(rawNets);
  if (netNames.length === 0) return null;

  for (const name of netNames) {
    if (PROTO_KEYS.has(name) || !Array.isArray(rawNets[name])) return null;
    for (const ref of rawNets[name] as unknown[]) {
      if (typeof ref !== "string") return null;
    }
  }

  // Union-find over net indices, keeping the smallest (first-seen) index as root
  const parent = netNames.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };

  let hadDup = false;
  const firstNetForPin = new Map<string, number>();
  for (let i = 0; i < netNames.length; i++) {
    const pins = rawNets[netNames[i]] as string[];
    const seen = new Set<string>();
    for (const ref of pins) {
      if (seen.has(ref)) hadDup = true;
      seen.add(ref);
      const prev = firstNetForPin.get(ref);
      if (prev !== undefined && prev !== i) {
        hadDup = true;
        unite(prev, i);
      } else if (prev === undefined) {
        firstNetForPin.set(ref, i);
      }
    }
  }
  if (!hadDup) return null;

  const groups = new Map<number, number[]>();
  for (let i = 0; i < netNames.length; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r)!.push(i);
  }

  const nextNets: Record<string, string[]> = {};
  const merged: MergedConnections[] = [];
  for (const [root, idxs] of groups) {
    const kept = netNames[root];
    const pins: string[] = [];
    const seen = new Set<string>();
    for (const idx of idxs) {
      for (const ref of rawNets[netNames[idx]] as string[]) {
        if (!seen.has(ref)) {
          seen.add(ref);
          pins.push(ref);
        }
      }
    }
    nextNets[kept] = pins;
    if (idxs.length > 1) {
      merged.push({ kept, absorbed: idxs.slice(1).map(i => netNames[i]) });
    }
  }

  const repaired = { ...structuredClone(val), nets: nextNets };
  if (validateProject(repaired) !== null) return null;

  let notice: string;
  if (merged.length === 1) {
    const m = merged[0];
    const names = [m.kept, ...m.absorbed];
    const list = names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    notice = `Merged ${list} into ${m.kept} because they shared a pin.`;
  } else if (merged.length > 1) {
    notice = `Merged ${merged.length} overlapping connections that shared pins.`;
  } else {
    notice = "Removed a duplicate pin from a connection.";
  }

  return { project: repaired as unknown as Project, merged, notice };
}

export type LaunchStage = "place" | "wire" | "check" | "try" | "build" | "case";
export interface LaunchParams { p: string | null; board: string | null; example: string | null; stage: LaunchStage | null; run: boolean }
const LAUNCH_STAGES = new Set<string>(["place", "wire", "check", "try", "build", "case"]);
/** Parse one-shot start-up query parameters (?p, ?board, ?example, &stage, &run=1). */
export function parseLaunchParams(search: string): LaunchParams {
  const q = new URLSearchParams(search), str = (k: string) => q.get(k)?.trim() || null, st = (q.get("stage") ?? "").trim().toLowerCase();
  return { p: str("p"), board: str("board"), example: str("example"), stage: LAUNCH_STAGES.has(st) ? st as LaunchStage : null, run: q.get("run") === "1" || q.get("run") === "true" };
}
