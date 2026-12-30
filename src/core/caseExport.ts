// Case-generator flat TOML writer for enclosure export.
import { parseHoleId, pinCoords } from "./board.ts";
import { DEFAULTS, partStandoffMm, partX } from "./extras.ts";
import type { Board, Layout, OnboardPart } from "./types.ts";

const GRIDS: Record<string, string> = { "6x28": "2x8", "10x24": "3x7", "14x20": "4x6", "18x24": "5x7", "26x31": "7x9" };

const num = (n: number, where?: string) => {
  if (!Number.isFinite(n)) throw new Error(`caseToml: ${where ? `${where}: ` : ""}non-finite number (${n})`);
  return String(+n.toFixed(3));
};
function val(v: unknown, where?: string): string {
  if (typeof v === "number") return num(v, where);
  if (typeof v === "boolean") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(x => val(x, where)).join(", ") + "]";
  throw new Error(`caseToml: ${where ? `${where}: ` : ""}unsupported value (${v === null ? "null" : typeof v})`);
}

const has = (c: Record<string, unknown> | undefined, k: string) => c != null && c[k] !== undefined && c[k] !== null;
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isNumVec = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every(x => typeof x === "number" && Number.isFinite(x));
const isValidOut = (v: unknown) => isNonEmptyStr(v) || (Array.isArray(v) && v.length > 0 && v.every(isNonEmptyStr));
const offboardReady = (c?: Record<string, unknown>) =>
  c != null
  && (isNumVec(c.size, 3) || isNonEmptyStr(c.step))
  && isValidOut(c.out)
  && (isNumVec(c.at, 2) || (isNonEmptyStr(c.pin1) && isNumVec(c.pin1_at, 2)));

export function caseToml(board: Board, layout: Layout): string {
  const { cols, rows, pitch_mm: p } = board.board, size = GRIDS[`${cols}x${rows}`];
  if (!size) throw new Error(`caseToml: no case board for a ${cols}x${rows} hole grid`);
  const unplaced = Object.entries(board.parts)
    .filter(([id, part]) => part.kind === "onboard" ? !(id in layout.placed) : !offboardReady(partX(part).case))
    .map(([id]) => id);
  const out = [
    ...(unplaced.length ? [`# not placed, left out of the case: ${unplaced.join(", ")}`] : []),
    `board = ${val(size)}`, `cols = ${cols}`, `rows = ${rows}`, `unplaced = ${val(unplaced)}`,
  ];
  for (const [id, pl] of Object.entries(layout.placed)) {
    const part = board.parts[id];
    if (!part || part.kind !== "onboard") continue;
    const x = partX(part as OnboardPart), holes = (part as OnboardPart).body ?? { w: (part as OnboardPart).w, h: (part as OnboardPart).h };
    const pcs = pinCoords(board, id, pl);
    const pin1 = pcs[0];
    if (!pin1) throw new Error(`caseToml: ${id} has no pins`);
    const oob = pcs.find(pc => !pc.inBounds);
    if (oob) throw new Error(`caseToml: pin "${oob.pinName}" of ${id} is off the board`);
    const [c, r] = parseHoleId(board, pin1.node!)!;
    let pin1_at = x.pin1_at_mm;
    if (!pin1_at) {
      const first = (part as OnboardPart).pins[0];
      if (first[0] !== 0 || first[1] !== 0) throw new Error(`caseToml: ${id} has no pin1_at_mm and its first pin is not at [0,0]`);
      pin1_at = [-(holes.w - 1) / 2 * p, (holes.h - 1) / 2 * p];   // own frame +y up
    }
    const rot = ((pl.rot ?? 0) % 360 + 360) % 360;
    const kv = new Map<string, unknown>([["name", id]]);
    if (!has(x.case, "step")) kv.set("size", x.size_mm ?? [holes.w * p, holes.h * p, (part as OnboardPart).height_mm ?? DEFAULTS.height_mm]);
    kv.set("pin1", board.board.rowLabels[r] + board.board.colLabels[c]);
    kv.set("pin1_at", pin1_at);
    kv.set("rot", pl.side === "front" ? (360 - rot) % 360 : rot);
    kv.set("side", pl.side === "front" ? "top" : "bottom");
    kv.set("z", partStandoffMm(part as OnboardPart));
    if (x.guess) kv.set("guess", true);
    for (const [k, v] of Object.entries(x.case ?? {})) {
      if (v === undefined || v === null) continue;
      if (kv.has(k) || k === "size" || k === "guess") continue;
      kv.set(k, v);
    }
    out.push("", "[[part]]", ...[...kv].map(([k, v]) => `${k} = ${val(v, `${id}.${k}`)}`));
  }
  for (const [id, part] of Object.entries(board.parts)) {
    if (part.kind !== "offboard") continue;
    const x = partX(part), c = x.case;
    if (!offboardReady(c)) continue;
    const kv = new Map<string, unknown>([["name", id], ["offboard", true]]);
    for (const [k, v] of Object.entries(c!)) {
      if (v === undefined || v === null) continue;
      if (k === "name" || k === "offboard") continue;
      kv.set(k, k === "guess" && (v === true || x.guess === true) ? true : v);
    }
    if (x.guess === true && !kv.has("guess")) kv.set("guess", true);
    out.push("", "[[part]]", ...[...kv].map(([k, v]) => `${k} = ${val(v, `${id}.${k}`)}`));
  }
  return out.join("\n") + "\n";
}
