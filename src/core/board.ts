import type { Board, BodyRect, Layout, PinCoord, Placement } from "./types.ts";

export function loadBoard(src: string): Board {
  let b: any;
  const t = src.trim();
  if (t.startsWith("{")) {
    b = JSON.parse(t);
  } else {
    const win: any = {};
    new Function("window", src)(win);
    b = win.BOARD;
  }
  if (!b || typeof b !== "object") throw new Error("loadBoard: no BOARD produced by source");
  if (typeof b.name !== "string") throw new Error("loadBoard: missing name");
  const g = b.board;
  if (!g || typeof g !== "object") throw new Error("loadBoard: missing board geometry");
  for (const k of ["cols", "rows", "pitch_mm"]) {
    if (typeof g[k] !== "number") throw new Error(`loadBoard: board.${k} missing or not a number`);
  }
  if (!Array.isArray(g.colLabels) || g.colLabels.length !== g.cols) throw new Error("loadBoard: board.colLabels missing or length != cols");
  if (!Array.isArray(g.rowLabels) || g.rowLabels.length !== g.rows) throw new Error("loadBoard: board.rowLabels missing or length != rows");
  const colSeen = new Set<string>();
  for (const lbl of g.colLabels) {
    if (typeof lbl !== "string" || !lbl) throw new Error("loadBoard: board.colLabels entries must be non-empty strings");
    if (colSeen.has(lbl)) throw new Error(`loadBoard: duplicate column label "${lbl}"`);
    colSeen.add(lbl);
  }
  const rowSeen = new Set<string>();
  for (const lbl of g.rowLabels) {
    if (typeof lbl !== "string" || !lbl) throw new Error("loadBoard: board.rowLabels entries must be non-empty strings");
    if (rowSeen.has(lbl)) throw new Error(`loadBoard: duplicate row label "${lbl}"`);
    rowSeen.add(lbl);
  }
  const holeSeen = new Set<string>();
  for (const c of g.colLabels) {
    for (const r of g.rowLabels) {
      const hid = c + r;
      if (holeSeen.has(hid)) throw new Error(`loadBoard: duplicate hole name "${hid}"`);
      holeSeen.add(hid);
    }
  }
  if (!b.parts || typeof b.parts !== "object") throw new Error("loadBoard: missing parts");
  if (!b.nets || typeof b.nets !== "object") throw new Error("loadBoard: missing nets");
  if (b.wires !== undefined) {
    if (!Array.isArray(b.wires)) throw new Error("loadBoard: wires must be an array");
    b.wires.forEach((w: any, i: number) => {
      if (!w || typeof w !== "object" || Array.isArray(w)) throw new Error(`loadBoard: wires[${i}] must be an object`);
      if (typeof w.id !== "string" || !w.id) throw new Error(`loadBoard: wires[${i}].id must be a non-empty string`);
      if (typeof w.a !== "string" || !w.a) throw new Error(`loadBoard: wires[${i}].a must be a non-empty string`);
      if (typeof w.b !== "string" || !w.b) throw new Error(`loadBoard: wires[${i}].b must be a non-empty string`);
      if (w.side !== "front" && w.side !== "back") throw new Error(`loadBoard: wires[${i}].side must be "front" or "back"`);
    });
  }
  return b as Board;
}

export function rotateLocal(dx: number, dy: number, rot: number): [number, number] {
  const r = ((rot % 360) + 360) % 360;
  return r === 90 ? [-dy, dx] : r === 180 ? [-dx, -dy] : r === 270 ? [dy, -dx] : [dx, dy];
}

interface GeomIndex {
  cols: number; rows: number;
  colMap: Map<string, number>; rowMap: Map<string, number>; holeMap: Map<string, readonly [number, number]>;
}
const geomCache = new WeakMap<Board["board"], GeomIndex>();
function geomIndex(b: Board): GeomIndex {
  const g = b.board;
  let idx = geomCache.get(g);
  if (idx && idx.cols === g.colLabels.length && idx.rows === g.rowLabels.length) return idx;
  const colMap = new Map<string, number>(), rowMap = new Map<string, number>(), holeMap = new Map<string, readonly [number, number]>();
  for (let c = 0; c < g.colLabels.length; c++) colMap.set(g.colLabels[c], c);
  for (let r = 0; r < g.rowLabels.length; r++) rowMap.set(g.rowLabels[r], r);
  for (let c = 0; c < g.colLabels.length; c++) {
    const cl = g.colLabels[c];
    for (let r = 0; r < g.rowLabels.length; r++) holeMap.set(cl + g.rowLabels[r], [c, r]);
  }
  idx = { cols: g.colLabels.length, rows: g.rowLabels.length, colMap, rowMap, holeMap };
  geomCache.set(g, idx);
  return idx;
}

export function colIndexOf(b: Board, col: string | number): number {
  if (typeof col === "number") return col;
  const s = String(col), i = geomIndex(b).colMap.get(s);
  return i !== undefined && b.board.colLabels[i] === s ? i : b.board.colLabels.indexOf(s);
}
export function rowIndexOf(b: Board, row: string | number): number {
  if (typeof row === "number") return row;
  const s = String(row), i = geomIndex(b).rowMap.get(s);
  return i !== undefined && b.board.rowLabels[i] === s ? i : b.board.rowLabels.indexOf(s);
}
export const holeIdAt = (b: Board, c: number, r: number): string | null =>
  (c >= 0 && r >= 0 && c < b.board.cols && r < b.board.rows) ? b.board.colLabels[c] + b.board.rowLabels[r] : null;

export function parseHoleId(b: Board, id: string): [number, number] | null {
  if (!id || id.includes(".")) return null;
  const { colLabels, rowLabels } = b.board;
  const hit = geomIndex(b).holeMap.get(id);
  if (hit && colLabels[hit[0]] + rowLabels[hit[1]] === id) return [hit[0], hit[1]];
  for (let c = 0; c < colLabels.length; c++) {
    if (!id.startsWith(colLabels[c])) continue;
    const r = rowLabels.indexOf(id.slice(colLabels[c].length));
    if (r >= 0) return [c, r];
  }
  return null;
}

export function pinCoordsAt(board: Board, partId: string, ac: number, ar: number, side: Placement["side"], rot: number): PinCoord[] {
  const part = board.parts[partId];
  if (!part || part.kind !== "onboard") return [];
  const isBack = side === "back";
  return part.pins.map(([dx, dy, name]) => {
    let [rx, ry] = rotateLocal(dx, dy, rot);
    if (isBack) rx = -rx;
    const c = ac + rx, r = ar + ry, inBounds = c >= 0 && r >= 0 && c < board.board.cols && r < board.board.rows;
    return { partId, pinName: name, pinRef: partId + "." + name, c, r, node: inBounds ? holeIdAt(board, c, r) : null, inBounds };
  });
}

export function pinCoords(board: Board, partId: string, pl: Placement): PinCoord[] {
  if (!pl) return [];
  return pinCoordsAt(board, partId, colIndexOf(board, pl.col), rowIndexOf(board, pl.row), pl.side, pl.rot || 0);
}

// Board frame: origin at hole 01/A centre, +x toward last column, +y toward row index 0 (top row), front face z = 0.
export function holeXY(board: Board, c: number, r: number): [number, number] {
  const p = board.board.pitch_mm;
  return [c * p, (board.board.rows - 1 - r) * p];
}

// Part body bounding rect in hole coordinates: corners are (0,0)..(w-1,h-1) from the pin-1 anchor
// (body = part.body if set, else {w,h}), rotateLocal(...,rot), then rx = -rx if side==="back"; no drawing pad is added.
export function bodyRect(board: Board, partId: string, pl: Placement): BodyRect {
  const part = board.parts[partId];
  if (!part || part.kind !== "onboard") throw new Error(`bodyRect: ${partId} is not an onboard part`);
  const dims = part.body ?? { w: part.w, h: part.h };
  const ac = colIndexOf(board, pl.col), ar = rowIndexOf(board, pl.row), rot = pl.rot || 0, isBack = pl.side === "back";
  let c0 = Infinity, c1 = -Infinity, r0 = Infinity, r1 = -Infinity;
  for (const [lx, ly] of [[0, 0], [dims.w - 1, 0], [dims.w - 1, dims.h - 1], [0, dims.h - 1]]) {
    let [rx, ry] = rotateLocal(lx, ly, rot);
    if (isBack) rx = -rx;
    c0 = Math.min(c0, ac + rx); c1 = Math.max(c1, ac + rx);
    r0 = Math.min(r0, ar + ry); r1 = Math.max(r1, ar + ry);
  }
  return { c0, r0, c1, r1 };
}

export const makeLayout = (placed: Layout["placed"], wires: Layout["wires"], cuts?: readonly string[]): Layout =>
  cuts?.length ? { placed, wires, cuts: [...cuts] } : { placed, wires };

export function defaultLayout(board: Board): Layout {
  return makeLayout(structuredClone(board.placed ?? {}), structuredClone(board.wires ?? []), board.cuts);
}

/** The hole nearest a point of the board frame (mm), or null when none is within maxDist (default: half a pitch). */
export function nearestHole(board: Board, x: number, y: number, maxDist = board.board.pitch_mm / 2): { c: number; r: number; id: string } | null {
  const p = board.board.pitch_mm, c = Math.round(x / p), r = board.board.rows - 1 - Math.round(y / p), id = holeIdAt(board, c, r);
  if (!id) return null;
  const [hx, hy] = holeXY(board, c, r);
  return Math.hypot(hx - x, hy - y) <= maxDist ? { c, r, id } : null;
}
