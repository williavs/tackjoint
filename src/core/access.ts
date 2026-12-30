// Bench analysis: the checks that stop a hobbyist ruining a board at the soldering iron. Pure; board must already have extras applied.
import { copperGroups as pwCopperGroups, segments as pwSegments } from "../third_party/perfwright/core/copper.mjs";
import { colIndexOf, holeIdAt, holeXY, nearestHole, parseHoleId, pinCoords, rowIndexOf } from "./board.ts";
import { checkLayout } from "./check.ts";
import { DEFAULTS, boardRectMm, bodyBoxMm, jointFace, padsOwner, partStandoffMm, partX, thickness, gluedBoxMm, gluedOf } from "./extras.ts";
import type { BodyBox } from "./extras.ts";
import type { Board, Layout, OnboardPart, Side, Wire } from "./types.ts";

const PAD_R = 0.9;        // mm, pad radius: a body covers a hole when the hole centre is inside the body rectangle grown by this
const MIN_WIRE_GAP = 1.0; // mm, least standoff that leaves room for a wire or a soldering tip
const TALL = 5;           // mm, bodies taller than this make their neighbours "tight"
const EPS = 1e-9;
const CROSS_GAP = 0.6;    // mm, two wires on one face closer than this anywhere away from a shared hole cross or lie on top of each other
const CROSS_STEP = 0.1;   // mm, sampling step along a wire when looking for crossings

export interface Joint { pinRef: string; partId: string; node: string; face: Side }
export interface CoverEntry { partId: string; standoff_mm: number }
export interface Refs { parts: string[]; wires: string[]; pins: string[]; holes: string[] }
export interface Problem { level: "error" | "warn"; code: string; at: string | null; items: string[]; refs: Refs; text: string; addNet?: { net: string | null; pins: string[] } }
export interface SolderStep { n: number; kind: "cut" | "part" | "wire" | "turn"; id: string; solderFace: Side; holes: string[]; title: string; detail: string; text: string }
export interface StripSegment { r: number; c0: number; c1: number }

export const isStripboard = (board: Board): boolean => board.board.strips === true;

const toCopperDoc = (board: Board, cuts?: readonly string[]) => {
  const mounts = (Array.isArray(board.board.mounts) ? board.board.mounts : []).map(m => (typeof m === "string" ? parseHoleId(board, m) : Array.isArray(m) && m.length === 2 ? [Number(m[0]), Number(m[1])] as [number, number] : null)).filter((m): m is [number, number] => m !== null);
  const pwCuts = (cuts ?? []).map(h => parseHoleId(board, h)).filter((rc): rc is [number, number] => rc !== null).map(([x, y]) => ({ x, y }));
  return { board: { cols: board.board.cols, rows: board.board.rows, ...(mounts.length ? { mounts } : {}) }, routes: { cuts: pwCuts } };
};
/** Unbroken horizontal copper strip segments from vendored Perfwright copper.mjs segments(). */
export const stripSegments = (board: Board, cuts?: readonly string[]): StripSegment[] =>
  isStripboard(board) ? pwSegments(toCopperDoc(board, cuts)).map(s => ({ r: s.y, c0: s.x0, c1: s.x1 })) : [];
const stripPinOwner = (board: Board, pinToNet: ReadonlyMap<string, string>) => {
  const par = new Map<string, string>(), pNet = new Map<string, string>();
  const findPeer = (ref: string): string => { let r = ref; while (par.has(r) && par.get(r) !== r) r = par.get(r)!; return r; };
  for (const [id, part] of Object.entries(board.parts))
    for (const [pa, pb] of part.joined ?? []) { const ra = findPeer(`${id}.${pa}`), rb = findPeer(`${id}.${pb}`); if (ra !== rb) par.set(ra, rb); }
  for (const [ref, net] of pinToNet) pNet.set(findPeer(ref), net);
  return { findPeer, netOf: (ref: string) => pinToNet.get(ref) ?? pNet.get(findPeer(ref)) };
};
export interface TestSheet {
  mustBeep: { net: string; from: string; to: string }[];
  mustNotBeep: { a: string; b: string; netA: string; netB: string }[];
  power: { a: string; b: string }[];
}
export interface CutItem { id: string; kind: string; from: string; to: string; length_mm: number | null; path_mm: number | null; note: string }
export interface Thread { hole: string; front: string; back: string }
export interface Airwire { net: string; a: string; b: string }

export interface Analysis {
  check: ReturnType<typeof check>;
  problems: Problem[];
  netStatus: NetState[];
  airwires: Airwire[];
  order: { steps: SolderStep[]; cycle: string[] | null };
  cutList: CutItem[];
  testSheet: TestSheet;
  unusableWires: Set<string>;
  threads: Thread[];
}

const pin1Hole = (board: Board, pl: Layout["placed"][string]) =>
  holeIdAt(board, colIndexOf(board, pl.col), rowIndexOf(board, pl.row));

interface Body { partId: string; box: BodyBox; standoff: number; height: number }
/** A wire named for people: "07Q to 08Q (front)", "03K via 06M to 03M (front)", "07P to 08P trail (front)". */
export const wireLabel = (w: Wire): string =>
  `${w.a}${w.via?.length ? " via " + w.via.join(", ") : ""} to ${w.b}${w.kind === "solder" ? " trail" : ""} (${w.side})`;
/** Name of a wire's net iff its connected component carries exactly one net, no unused pin, and the wire is usable. */
export function wireNetName(chk: ReturnType<typeof check>, unusableWires: Set<string>, w: Wire): string | null {
  if (unusableWires.has(w.id)) return null;
  const meta = chk.compMeta.get(chk.find(w.a));
  if (!meta || meta.nets.length !== 1 || meta.unusedPins.length !== 0) return null;
  return meta.nets[0];
}
type RefTag = ["p" | "w" | "n" | "h", string];
const buildRefs = (tags: RefTag[], at: string | null): { items: string[]; refs: Refs } => {
  const refs: Refs = { parts: [], wires: [], pins: [], holes: [] }, items: string[] = [];
  for (const [k, id] of tags) {
    items.push(id);
    (k === "p" ? refs.parts : k === "w" ? refs.wires : k === "n" ? refs.pins : refs.holes).push(id);
  }
  if (at && !refs.holes.includes(at)) refs.holes.push(at);
  return { items, refs };
};
const under = (b: Body, x: number, y: number, grow: number) =>
  Math.abs(x - b.box.cx) <= b.box.w / 2 + grow + EPS && Math.abs(y - b.box.cy) <= b.box.l / 2 + grow + EPS;
const onboardParts = (board: Board, layout: Layout) =>
  Object.entries(layout.placed).filter(([id]) => board.parts[id]?.kind === "onboard") as [string, Layout["placed"][string]][];
export const fittedParts = (board: Board, layout: Layout): string[] =>
  Object.keys(board.parts).filter(id => board.parts[id]?.kind === "onboard" && layout.placed[id]?.fitted === true);

function bodies(board: Board, layout: Layout): Record<Side, Body[]> {
  const out: Record<Side, Body[]> = { front: [], back: [] }, t = thickness(board), r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  for (const [id, pl] of onboardParts(board, layout)) {
    const box = bodyBoxMm(board, id, pl);
    out[pl.side].push({ partId: id, box, standoff: r6(pl.side === "front" ? box.z0 : -box.z1 - t), height: r6(box.z1 - box.z0) });
  }
  for (const id of Object.keys(board.parts)) {   // glued parts: a body on a face, no pins in holes
    const box = gluedBoxMm(board, id);
    if (box) out[box.side].push({ partId: id, box, standoff: r6(box.side === "front" ? box.z0 : -box.z1 - t), height: r6(box.z1 - box.z0) });
  }
  return out;
}

/** Gap under a glued body that sets it on top of every body under its footprint on its face: the tallest top + 0.5 mm. null when nothing is under it. */
export function glueLiftMm(board: Board, layout: Layout, partId: string): number | null {
  const me = gluedBoxMm(board, partId);
  const tops = me ? bodies(board, layout)[me.side].filter(b => b.partId !== partId
    && Math.abs(b.box.cx - me.cx) < (b.box.w + me.w) / 2 - EPS && Math.abs(b.box.cy - me.cy) < (b.box.l + me.l) / 2 - EPS).map(b => b.standoff + b.height) : [];
  return tops.length ? Math.max(...tops) + 0.5 : null;
}

/** Hole [col,row] of a board hole id; null for an off-board pin ("jack.TIP"); throws on anything else. */
function holeRC(board: Board, id: string): [number, number] | null {
  if (id.includes(".")) return null;
  const rc = parseHoleId(board, id);
  if (!rc) throw new Error(`access: "${id}" is neither a hole id nor an off-board pin`);
  return rc;
}

export function joints(board: Board, layout: Layout): Joint[] {
  const out: Joint[] = [];
  for (const [id, pl] of onboardParts(board, layout)) {
    const face = jointFace(board.parts[id] as OnboardPart, pl.side);
    for (const pc of pinCoords(board, id, pl)) if (pc.inBounds) out.push({ pinRef: pc.pinRef, partId: id, node: pc.node!, face });
  }
  return out;
}

function coverFrom(board: Board, bs: Body[]): Map<string, CoverEntry[]> {
  const out = new Map<string, CoverEntry[]>();
  for (let r = 0; r < board.board.rows; r++) for (let c = 0; c < board.board.cols; c++) {
    const [x, y] = holeXY(board, c, r);
    for (const b of bs) if (under(b, x, y, PAD_R)) {
      const id = holeIdAt(board, c, r)!;
      if (!out.has(id)) out.set(id, []);
      out.get(id)!.push({ partId: b.partId, standoff_mm: b.standoff });
    }
  }
  return out;
}

export const cover = (board: Board, layout: Layout, face: Side): Map<string, CoverEntry[]> =>
  coverFrom(board, bodies(board, layout)[face]);

/** Every hole a straight-segment solder trail a -> via... -> b lies over (centre within the pad radius of a segment), in order along the path; null when any point is off-board. */
function trailHoles(board: Board, w: Wire): string[] | null {
  const pts = [w.a, ...(w.via ?? []), w.b], rcs = pts.map(p => holeRC(board, p));
  if (rcs.some(r => !r)) return null;
  const out: string[] = [], { cols, rows, pitch_mm: pitch } = board.board;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [sx, sy] = holeXY(board, rcs[i]![0], rcs[i]![1]), [ex, ey] = holeXY(board, rcs[i + 1]![0], rcs[i + 1]![1]);
    const dx = ex - sx, dy = ey - sy, len2 = dx * dx + dy * dy, hits: { id: string; t: number }[] = [];
    const c0 = Math.max(0, Math.floor((Math.min(sx, ex) - PAD_R - EPS) / pitch) - 1);
    const c1 = Math.min(cols - 1, Math.ceil((Math.max(sx, ex) + PAD_R + EPS) / pitch) + 1);
    const r0 = Math.max(0, rows - 1 - Math.ceil((Math.max(sy, ey) + PAD_R + EPS) / pitch) - 1);
    const r1 = Math.min(rows - 1, rows - 1 - Math.floor((Math.min(sy, ey) - PAD_R - EPS) / pitch) + 1);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const [x, y] = holeXY(board, c, r), t = len2 ? Math.min(1, Math.max(0, ((x - sx) * dx + (y - sy) * dy) / len2)) : 0;
      if (Math.hypot(x - (sx + t * dx), y - (sy + t * dy)) <= PAD_R + EPS) hits.push({ id: holeIdAt(board, c, r)!, t });
    }
    hits.sort((a, b) => a.t - b.t);
    for (const h of hits) if (h.id !== out[out.length - 1]) out.push(h.id);
  }
  return out;
}
const isTrail = (w: Wire) => w.kind === "solder";
/** Holes where a wire touches the board: a trail's whole path, otherwise just the on-board ends. */
const touched = (board: Board, w: Wire): string[] =>
  (isTrail(w) ? trailHoles(board, w) : null) ?? [w.a, w.b].filter(h => holeRC(board, h));
/** Holes tested against bodies with the pad radius: a trail's path, otherwise ends and vias. */
const padded = (board: Board, w: Wire): string[] =>
  (isTrail(w) ? trailHoles(board, w) : null) ?? [w.a, ...(w.via ?? []), w.b].filter(h => holeRC(board, h));
type Seg = [[number, number], [number, number]];
/** Straight on-board segments of a wire's path in hole [col, row] coordinates; off-board ends are skipped. */
function rcSegsOf(board: Board, w: Wire): Seg[] {
  const pts = [w.a, ...(w.via ?? []), w.b], out: Seg[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const s = holeRC(board, pts[i]), e = holeRC(board, pts[i + 1]);
    if (s && e && (s[0] !== e[0] || s[1] !== e[1])) out.push([s, e]);
  }
  return out;
}
/** Collinear overlap of at least one hole pitch between two [col, row] segments; returns overlap length and start/end hole coords. */
function segOverlap(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): { len: number; p1: [number, number]; p2: [number, number] } | null {
  const abx = b[0] - a[0], aby = b[1] - a[1];
  if (abx * (c[1] - a[1]) - aby * (c[0] - a[0]) !== 0 || abx * (d[1] - a[1]) - aby * (d[0] - a[0]) !== 0) return null;
  const len = Math.hypot(abx, aby);
  if (len === 0) return null;
  const tc = ((c[0] - a[0]) * abx + (c[1] - a[1]) * aby) / len, td = ((d[0] - a[0]) * abx + (d[1] - a[1]) * aby) / len;
  const [cLo, pLo] = tc <= td ? [tc, c] : [td, d], [cHi, pHi] = tc <= td ? [td, d] : [tc, c];
  const [lo, sPt] = cLo > 0 ? [cLo, pLo] : [0, a], [hi, ePt] = cHi < len ? [cHi, pHi] : [len, b];
  return hi - lo >= 1 - EPS ? { len: hi - lo, p1: sPt, p2: ePt } : null;
}
/** Straight on-board segments of a wire's path a -> via... -> b; a segment with an off-board end is skipped. */
function segsOf(board: Board, w: Wire): Seg[] {
  return rcSegsOf(board, w).map(([s, e]) => [holeXY(board, s[0], s[1]), holeXY(board, e[0], e[1])]);
}
function distToSeg(x: number, y: number, [[sx, sy], [ex, ey]]: Seg): number {
  const dx = ex - sx, dy = ey - sy, len2 = dx * dx + dy * dy, t = len2 ? Math.min(1, Math.max(0, ((x - sx) * dx + (y - sy) * dy) / len2)) : 0;
  return Math.hypot(x - (sx + t * dx), y - (sy + t * dy));
}

/** Holes where a piece of wire can be pushed through to the other face: no pin in the hole, exactly two wires reference it (as end or via), both end there, one per face, neither a trail nor off-board, and neither in any other such pair. */
export function threads(board: Board, layout: Layout): Thread[] {
  const pinHoles = new Set(joints(board, layout).map(j => j.node)), at = new Map<string, Wire[]>(), cand: Thread[] = [], uses = new Map<string, number>();
  for (const w of layout.wires ?? []) for (const h of new Set([...touched(board, w), ...(w.via ?? [])])) at.set(h, [...(at.get(h) ?? []), w]);
  for (let r = 0; r < board.board.rows; r++) for (let c = 0; c < board.board.cols; c++) {
    const hole = holeIdAt(board, c, r)!, ws = at.get(hole);
    if (!ws || ws.length !== 2 || pinHoles.has(hole)) continue;
    const front = ws.find(w => w.side === "front"), back = ws.find(w => w.side === "back");
    if (!front || !back || ws.some(w => isTrail(w) || w.a.includes(".") || w.b.includes(".") || (w.a !== hole && w.b !== hole))) continue;
    cand.push({ hole, front: front.id, back: back.id });
    for (const id of [front.id, back.id]) uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  return cand.filter(t => uses.get(t.front) === 1 && uses.get(t.back) === 1);
}

/** Extreme points of a wire for dangling-end: a, b, and for a solder trail any via where the path turns back on itself. */
function trailTips(board: Board, w: Wire): string[] {
  const tips = new Set<string>([w.a, w.b]);
  if (!isTrail(w) || !w.via?.length) return [...tips];
  const pts: { id: string; rc: [number, number] }[] = [];
  for (const id of [w.a, ...w.via, w.b]) {
    const rc = holeRC(board, id);
    if (!rc) return [...tips];
    if (!pts.length || pts[pts.length - 1].id !== id) pts.push({ id, rc });
  }
  for (let i = 1; i + 1 < pts.length; i++) {
    const ux = pts[i].rc[0] - pts[i - 1].rc[0], uy = pts[i].rc[1] - pts[i - 1].rc[1];
    const vx = pts[i + 1].rc[0] - pts[i].rc[0], vy = pts[i + 1].rc[1] - pts[i].rc[1];
    if (ux * vy - uy * vx === 0 && ux * vx + uy * vy < 0) tips.add(pts[i].id);
  }
  return [...tips];
}

/** Where a wire passes under a body of its face: pad-radius test on ends and vias, plain rectangle test along the straight segments. */
function wireHits(board: Board, w: Wire, bs: Body[]): Map<string, { standoff: number; at: string | null }> {
  const hits = new Map<string, { standoff: number; at: string | null }>();
  if (!bs.length) return hits;
  const seq = [w.a, ...(w.via ?? []), w.b].map(id => { const rc = holeRC(board, id); return rc && { id, xy: holeXY(board, rc[0], rc[1]) }; });
  for (const id of padded(board, w)) { const [x, y] = holeXY(board, ...holeRC(board, id)!); for (const b of bs) if (!hits.has(b.partId) && under(b, x, y, PAD_R)) hits.set(b.partId, { standoff: b.standoff, at: id }); }
  for (let i = 0; i + 1 < seq.length; i++) {
    const s = seq[i], e = seq[i + 1];
    if (!s || !e) continue;
    const minX = Math.min(s.xy[0], e.xy[0]) - EPS, maxX = Math.max(s.xy[0], e.xy[0]) + EPS;
    const minY = Math.min(s.xy[1], e.xy[1]) - EPS, maxY = Math.max(s.xy[1], e.xy[1]) + EPS;
    const segBs = bs.filter(b => !hits.has(b.partId) && b.box.cx + b.box.w / 2 >= minX && b.box.cx - b.box.w / 2 <= maxX && b.box.cy + b.box.l / 2 >= minY && b.box.cy - b.box.l / 2 <= maxY);
    if (!segBs.length) continue;
    const len = Math.hypot(e.xy[0] - s.xy[0], e.xy[1] - s.xy[1]), n = Math.max(1, Math.ceil(len / 0.25));
    for (let k = 1; k < n; k++) {
      const x = s.xy[0] + (e.xy[0] - s.xy[0]) * k / n, y = s.xy[1] + (e.xy[1] - s.xy[1]) * k / n;
      for (const b of segBs) if (!hits.has(b.partId) && under(b, x, y, 0)) hits.set(b.partId, { standoff: b.standoff, at: nearestHole(board, x, y, Infinity)?.id ?? null });
    }
  }
  return hits;
}

/** checkLayout only joins a wire's a and b. A solder trail is molten solder along the pads: it joins every hole its straight segments pass over
 *  (centre within the pad radius), so it is split into consecutive two-hole trails over that ordered list. Trails ending off-board stay as they are. */
export function expandTrails(board: Board, layout: Layout): Layout {
  const wires = (layout.wires ?? []).flatMap((w): Wire[] => {
    const holes = isTrail(w) ? trailHoles(board, w) : null;
    if (!holes || holes.length < 2 || (!w.via?.length && holes.length === 2)) return [w];
    return holes.slice(1).map((b, i) => ({ id: `${w.id}#${i}`, a: holes[i], b, side: w.side, kind: "solder" as const, ...(w.color ? { color: w.color } : {}) }));
  });
  if (isStripboard(board)) {
    const find = pwCopperGroups({ traces: [], wires: [] }, pwSegments(toCopperDoc(board, layout.cuts)));
    for (let r = 0; r < board.board.rows; r++) for (let c = 0; c < board.board.cols; c++) {
      const root = find(`${c},${r}`);
      if (root !== `${c},${r}`) {
        const [rc, rr] = root.split(",").map(Number);
        wires.push({ id: `#strip:${r}:${c}`, a: holeIdAt(board, rc, rr)!, b: holeIdAt(board, c, r)!, side: "back", kind: "solder" });
      }
    }
  }
  return { ...layout, wires };
}
export const check = (board: Board, layout: Layout) => checkLayout(board, expandTrails(board, layout));

interface Relation { before: string; after: string }   // keys "p:<partId>" / "w:<wireId>": before must be soldered ahead of fitting after

function scan(board: Board, layout: Layout): { problems: Problem[]; relations: Relation[]; tightMeta: Map<Problem, { neighbour: string; subject: string }>; chk: ReturnType<typeof check>; bs: Record<Side, Body[]>; js: Joint[] } {
  const P: Problem[] = [], rel = new Map<string, Relation>(), tightMeta = new Map<Problem, { neighbour: string; subject: string }>();
  const wires = layout.wires ?? [];
  const add = (level: Problem["level"], code: string, at: string | null, tags: RefTag[], text: string): Problem => {
    const { items, refs } = buildRefs(tags, at);
    const p: Problem = { level, code, at, items, refs, text };
    P.push(p);
    return p;
  };
  const first = (key: string, before: string, after: string) => rel.set(key, { before, after });
  const bs = bodies(board, layout), js = joints(board, layout), chk = check(board, layout);
  const strips = isStripboard(board);
  const pads = strips ? "back" : (board.board.pads ?? DEFAULTS.pads), hasPad = (f: Side) => pads === "both" || pads === f;
  // plated-through holes: the pads of one hole are joined through the board, so a wire may be soldered on either face of a pin's hole
  const plated = !strips && pads === "both" && board.board.plated === true;
  const cutSet = new Set(strips ? (layout.cuts ?? []).filter(h => parseHoleId(board, h) !== null) : []);
  const cov: Record<Side, Map<string, CoverEntry[]>> = { front: coverFrom(board, bs.front), back: coverFrom(board, bs.back) };
  const isTht = (id: string) => (partX(board.parts[id] as OnboardPart).mount ?? DEFAULTS.mount) === "tht";
  const isFitted = (id: string) => layout.placed[id]?.fitted === true;

  // nets joined by wiring or overlapping pins: one error per pair, naming the wires in that component
  const segs = strips ? stripSegments(board, layout.cuts) : [], owner = strips ? stripPinOwner(board, chk.pinToNet) : null;
  const segPins = segs.map(() => [] as { pinRef: string; node: string; c: number; net: string | undefined; peer: string }[]);
  const stripWarnedPeers = new Set<string>();
  if (strips) {
    const segByHole = new Map<string, number>();
    segs.forEach((s, si) => { for (let c = s.c0; c <= s.c1; c++) segByHole.set(holeIdAt(board, c, s.r)!, si); });
    for (const [id, pl] of onboardParts(board, layout)) for (const pc of pinCoords(board, id, pl)) {
      const si = pc.inBounds && pc.node ? segByHole.get(pc.node) : undefined;
      if (si !== undefined) segPins[si].push({ pinRef: pc.pinRef, node: pc.node!, c: pc.c, net: owner!.netOf(pc.pinRef), peer: owner!.findPeer(pc.pinRef) });
    }
    if (board.project) segs.forEach((seg, si) => {
      const ps = segPins[si];
      if (ps.length < 2) return;
      const rowLbl = board.board.rowLabels[seg.r];
      const nets = [...new Set(ps.map(x => x.net).filter((n): n is string => Boolean(n)))].sort();
      const unused = ps.filter(x => !x.net).sort((a, b) => a.pinRef.localeCompare(b.pinRef));
      if (nets.length && unused.length) {
        for (const u of unused.filter((x, i, arr) => !i || x.pinRef !== arr[i - 1].pinRef)) {
          stripWarnedPeers.add(u.peer);
          const p = add("warn", "unplanned-pin", u.node, [["n", u.pinRef]], `${u.pinRef} shares strip row ${rowLbl} with ${nets.join(", ")} but is not in your connections. Cut the strip, or add it.`);
          if (nets.length === 1) p.addNet = { net: nets[0], pins: [u.pinRef] };
        }
      } else if (!nets.length && new Set(unused.map(u => u.peer)).size >= 2) {
        const pins = [...new Set(unused.map(u => u.pinRef))];
        unused.forEach(u => stripWarnedPeers.add(u.peer));
        const at = holeIdAt(board, (Math.min(...unused.map(u => u.c)) + Math.max(...unused.map(u => u.c))) >> 1, seg.r) ?? unused[0].node;
        const p = add("warn", "unplanned-pin", at, pins.map((pin): RefTag => ["n", pin]), `${joinList(pins)} share uncut strip row ${rowLbl} but are not in your connections. Cut the strip between them, or add a connection.`);
        p.addNet = { net: null, pins };
      }
    });
  }
  const sortWires = (ws: Wire[]) => ws.slice().sort((a, b) => wireLabel(a).localeCompare(wireLabel(b)) || a.id.localeCompare(b.id));
  let noStrip: ReturnType<typeof check> | null = null, noWire: ReturnType<typeof check> | null = null;
  const pairRoots = (c: ReturnType<typeof check>, a: string, b: string) => new Set([...c.compMeta].filter(([, m]) => m.nets.includes(a) && m.nets.includes(b)).map(([r]) => r));
  for (const [root, meta] of chk.compMeta) {
    if (meta.nets.length >= 2) {
      if (strips && !noStrip) { noWire = check(board, { ...layout, wires: [] }); noStrip = check({ ...board, board: { ...board.board, strips: false } }, layout); }
      const inComp = sortWires(wires.filter(w => chk.find(w.a) === root));
      for (let i = 0; i < meta.nets.length; i++) for (let k = i + 1; k < meta.nets.length; k++) {
        const a = meta.nets[i], b = meta.nets[k], nsRoots = strips ? pairRoots(noStrip!, a, b) : null;
        const nsWires = nsRoots?.size ? sortWires(wires.filter(w => nsRoots.has(noStrip!.find(w.a)))) : [];
        const byStrip = strips && pairRoots(noWire!, a, b).size > 0 && !(nsRoots!.size > 0 && !nsWires.length);
        if (byStrip) {
          const hits = segs.map((seg, si) => ({ seg, ps: segPins[si] }))
            .filter(({ seg, ps }) => chk.find(holeIdAt(board, seg.c0, seg.r)!) === root && ps.some(x => x.net === a) && ps.some(x => x.net === b));
          if (hits.length) {
            for (const { seg, ps } of hits) {
              const pa = ps.find(x => x.net === a)!, pb = ps.find(x => x.net === b)!;
              const at = holeIdAt(board, (pa.c + pb.c) >> 1, seg.r) ?? pa.node;
              add("error", "net-short", at, [["h", at]], `Nets ${a} and ${b} are joined by an uncut copper strip on row ${board.board.rowLabels[seg.r]}: cut the strip between them.`);
            }
            continue;
          }
        }
        const both = strips && !byStrip && nsRoots!.size === 0;
        const ws = byStrip ? [] : both ? inComp : nsRoots ? nsWires : inComp;
        const how = byStrip ? " by an uncut copper strip: cut the strip between them"
          : both ? " through a copper strip and a wire: cut the strip between them, or remove or move one of: " + ws.map(wireLabel).join(", ")
          : ws.length ? ": remove or move one of: " + ws.map(wireLabel).join(", ") : " by pins sharing a hole";
        add("error", "net-short", null, ws.map(w => ["w", w.id]), `Nets ${a} and ${b} are joined${how}.`);
      }
    }
    if (meta.nets.length >= 1 && meta.unusedPins.length >= 1) {
      const inComp = sortWires(wires.filter(w => chk.find(w.a) === root));
      if (board.project) {
        if (inComp.length > 0 && meta.nets.length === 1) {
          const net = meta.nets[0];
          for (const pin of meta.unusedPins) {
            if (owner && stripWarnedPeers.has(owner.findPeer(pin))) continue;
            const p = add("warn", "unplanned-pin", null, [...inComp.map((w): RefTag => ["w", w.id]), ["n", pin]],
              `${pin} is wired to ${net} but is not in your connections. Add it, or remove the wire.`);
            p.addNet = { net, pins: [pin] };
          }
        }
      } else {
        for (const net of meta.nets) for (const pin of meta.unusedPins)
          add("error", "unused-pin", null, [...inComp.map((w): RefTag => ["w", w.id]), ["n", pin]], `Net ${net} is joined to ${pin}, a pin that is in no net${inComp.length ? ": remove or move one of: " + inComp.map(wireLabel).join(", ") : " by pins sharing a hole"}.`);
      }
    }
    if (board.project && meta.nets.length === 0 && meta.unusedPins.length >= 2) {
      const inComp = sortWires(wires.filter(w => chk.find(w.a) === root));
      if (inComp.length > 0 && (!owner || meta.unusedPins.some((pin: string) => !stripWarnedPeers.has(owner.findPeer(pin))))) {
        const p = add("warn", "unplanned-pin", null, [...inComp.map((w): RefTag => ["w", w.id]), ...meta.unusedPins.map((pin: string): RefTag => ["n", pin])],
          `${joinList(meta.unusedPins)} are wired together but not in your connections.`);
        p.addNet = { net: null, pins: meta.unusedPins.slice() };
      }
    }
  }

  for (const j of js) {
    if (cutSet.has(j.node)) add("error", "cut-has-pin", j.node, [["n", j.pinRef], ["h", j.node]], `Track cut at ${j.node} breaks the copper strip where ${j.pinRef} sits: move the cut or the part.`);
    if (!hasPad(j.face)) add("error", "no-pad", j.node, [["n", j.pinRef]], `${j.pinRef} is soldered on the ${j.face} face at ${j.node}, but the board has no pads on the ${j.face} face.`);
    for (const e of cov[j.face].get(j.node) ?? []) {
      if (e.partId === j.partId) continue;
      if (e.standoff_mm < MIN_WIRE_GAP - EPS)
        add("error", "joint-covered", j.node, [["n", j.pinRef], ["p", e.partId]], `${j.pinRef} must be soldered on the ${j.face} face at ${j.node}, but ${e.partId} sits over it with ${e.standoff_mm} mm standoff: the joint cannot be reached.`);
      else if (isFitted(e.partId)) {
        if (!isFitted(j.partId))
          add("error", "blocked-by-fitted", j.node, [["n", j.pinRef], ["p", e.partId]], `${j.pinRef} (${j.face} face, ${j.node}) has to be soldered before ${e.partId} is fitted, but ${e.partId} is already soldered: move ${j.partId}, or untick "already soldered" on ${e.partId} if you can still get under it.`);
      } else if (!isFitted(j.partId)) {
        add("warn", "solder-first", j.node, [["n", j.pinRef], ["p", e.partId]], `Solder ${j.pinRef} (${j.face} face, ${j.node}) before fitting ${e.partId}, which covers it.`);
        first(`p:${j.partId}>p:${e.partId}`, "p:" + j.partId, "p:" + e.partId);
      }
      const prot = partX(board.parts[j.partId] as OnboardPart).protrude_mm ?? DEFAULTS.protrude_mm;
      if (isTht(j.partId) && e.standoff_mm < prot - EPS)
        add("error", "pin-hits-body", j.node, [["n", j.pinRef], ["p", e.partId]], `${j.pinRef} sticks out ${prot} mm on the ${j.face} face at ${j.node}, but ${e.partId} sits there with only ${e.standoff_mm} mm standoff.`);
    }
  }

  for (const [id, pl] of onboardParts(board, layout)) {
    for (const pc of pinCoords(board, id, pl)) if (!pc.inBounds)
      add("error", "pin-off-board", null, [["p", id], ["n", pc.pinRef]], `${id}: pin "${pc.pinName}" is off the board.`);
  }
  const bRect = boardRectMm(board);
  for (const face of ["front", "back"] as Side[]) {
    for (const b of bs[face]) {
      const over = Math.max(
        bRect.x0 - (b.box.cx - b.box.w / 2),
        (b.box.cx + b.box.w / 2) - bRect.x1,
        bRect.y0 - (b.box.cy - b.box.l / 2),
        (b.box.cy + b.box.l / 2) - bRect.y1,
      );
      if (over > 0.05 + EPS && !gluedOf(board.parts[b.partId]))   // a glued part may hang over the edge
        add("warn", "body-overhang", null, [["p", b.partId]], `${b.partId}: body extends ${over.toFixed(1)} mm past the board edge.`);
    }
  }

  for (const [node, pins] of chk.nodeToPins) if (pins.length >= 2 && !node.includes("."))
    add("error", "pin-clash", node, pins.slice().sort().map(p => ["n", p]), `${pins.slice().sort().join(" and ")} are in the same hole ${node}.`);

  for (const face of ["front", "back"] as Side[]) {
    const list = bs[face];
    for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
      const a = list[i].box, b = list[k].box;
      const ox = (a.w + b.w) / 2 - Math.abs(a.cx - b.cx), oy = (a.l + b.l) / 2 - Math.abs(a.cy - b.cy);
      if (ox > EPS && oy > EPS && a.z0 < b.z1 - EPS && b.z0 < a.z1 - EPS) {
        const cx = (Math.max(a.cx - a.w / 2, b.cx - b.w / 2) + Math.min(a.cx + a.w / 2, b.cx + b.w / 2)) / 2;
        const cy = (Math.max(a.cy - a.l / 2, b.cy - b.l / 2) + Math.min(a.cy + a.l / 2, b.cy + b.l / 2)) / 2;
        const ids = [list[i].partId, list[k].partId].sort();
        const at = nearestHole(board, cx, cy, Infinity)?.id ?? null;
        const depth = Math.min(ox, oy);
        const anyGuess = Boolean(partX(board.parts[ids[0]]).guess || partX(board.parts[ids[1]]).guess);
        if (depth < 0.5 - EPS && anyGuess)
          add("warn", "tight-fit", at, ids.map(id => ["p", id]), `${ids[0]} and ${ids[1]} overlap by ${depth.toFixed(1)} mm on the ${face} face, and at least one size is a guess: measure them.`);
        else
          add("error", "body-overlap", at, ids.map(id => ["p", id]), `${ids[0]} and ${ids[1]} bodies occupy the same space on the ${face} face.`);
      }
    }
  }

  const tight = (face: Side, hole: string, tag: RefTag, what: string, subject: string, own?: string) => {
    const rc = parseHoleId(board, hole)!;
    for (const b of bs[face]) {
      const top = Math.round((b.standoff + b.height) * 1e6) / 1e6;
      if (top <= TALL || b.partId === own) continue;
      const at = (c: number, r: number) => { const [x, y] = holeXY(board, c, r); return under(b, x, y, PAD_R); };
      if (at(rc[0], rc[1])) continue;
      if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dc, dr]) => holeIdAt(board, rc[0] + dc, rc[1] + dr) && at(rc[0] + dc, rc[1] + dr)))
        tightMeta.set(
          add("warn", "tight", hole, [tag, ["p", b.partId]], `${what} at ${hole} is one hole from ${b.partId} (${top} mm tall) on the ${face} face: little room for the iron.`),
          { neighbour: b.partId, subject },
        );
    }
  };
  for (const j of js) if (!isFitted(j.partId)) tight(j.face, j.node, ["n", j.pinRef], `Joint ${j.pinRef}`, "p:" + j.partId, j.partId);

  const pinsAt = new Map<string, Joint[]>();
  for (const j of js) pinsAt.set(j.node, [...(pinsAt.get(j.node) ?? []), j]);
  const wireTouchCount = new Map<string, number>();
  for (const w of wires) for (const h of new Set(touched(board, w))) wireTouchCount.set(h, (wireTouchCount.get(h) ?? 0) + 1);
  const dupGroups = new Map<string, Wire[]>();
  for (const w of wires) {
    if (isTrail(w) && !trailHoles(board, w)) add("error", "trail-offboard", null, [["w", w.id]], `Solder trail ${wireLabel(w)} runs to an off-board pin: a trail can only lie on board pads. Use a jumper or lead.`);
    const touchedHoles = touched(board, w);
    const oppositeFaces = new Set(touchedHoles.flatMap(h => (pinsAt.get(h) ?? []).map(p => p.face))).size > 1;
    const pushedJumper = strips && !isTrail(w) && w.side === "front" && !w.a.includes(".") && !w.b.includes(".");
    const solderFace: Side = pushedJumper ? "back" : w.side;
    for (const end of touchedHoles) {
      if (cutSet.has(end)) add("error", "cut-has-wire", end, [["w", w.id], ["h", end]], `Wire ${wireLabel(w)} lands on ${end}, where the copper strip is cut.`);
      if (!pushedJumper && !hasPad(w.side)) add("error", "no-pad", end, [["w", w.id]], `Wire ${wireLabel(w)} touches ${end} on the ${w.side} face, but the board has no pads on the ${w.side} face.`);
      for (const j of pinsAt.get(end) ?? []) if (j.face === solderFace) first(`p:${j.partId}>w:${w.id}`, "p:" + j.partId, "w:" + w.id);   // pin soldered in before a wire lands on its joint
      for (const j of pinsAt.get(end) ?? []) if (j.face !== solderFace && !plated) {
        const hint = !oppositeFaces ? ` Move the wire to the ${j.face} face.`
          : pads !== "both" ? " The pins this wire joins are soldered on opposite faces and this board has pads on one face only: move one of the parts to the other face."
          : " The pins this wire joins are soldered on opposite faces: split it at a spare hole, one piece on each face, pushed through that hole.";
        add("error", "wire-wrong-face", end, [["w", w.id], ["n", j.pinRef]], `Wire ${wireLabel(w)} touches ${j.pinRef} at ${end} on the ${w.side} face, but that pin is soldered on the ${j.face} face.${hint}`);
      }
      tight(solderFace, end, ["w", w.id], `Wire ${wireLabel(w)}`, "w:" + w.id);
    }
    for (const end of [w.a, w.b]) {
      const dot = end.indexOf("."), owner = dot > 0 ? padsOwner(board, end.slice(0, dot)) : null;
      if (owner) first(`p:${owner}>w:${w.id}`, "p:" + owner, "w:" + w.id);
    }
    for (const end of trailTips(board, w)) {
      const stripHasPin = strips && (chk.compMeta.get(chk.find(end))?.pins.length ?? 0) > 0;
      if (holeRC(board, end) && !pinsAt.has(end) && !stripHasPin && (wireTouchCount.get(end) ?? 0) < 2)
        add("warn", "dangling-end", end, [["w", w.id]], `Wire ${wireLabel(w)} ends at ${end}, where nothing else is connected.`);
    }
    const ends = [w.a, w.b].sort(), dk = `${w.side}\0${ends[0]}\0${ends[1]}`;
    if (!dupGroups.has(dk)) dupGroups.set(dk, []);
    dupGroups.get(dk)!.push(w);
    const ownParts = new Set<string>();
    for (const end of [w.a, w.b]) for (const j of pinsAt.get(end) ?? []) if (j.face === w.side) ownParts.add(j.partId);
    for (const [partId, h] of wireHits(board, w, bs[w.side].filter(b => !ownParts.has(b.partId)))) {
      if (h.standoff < MIN_WIRE_GAP - EPS)
        add("error", "wire-through-body", h.at, [["w", w.id], ["p", partId]], `Wire ${wireLabel(w)} on the ${w.side} face passes under ${partId}, which has only ${h.standoff} mm standoff: no room for a wire.`);
      else if (isFitted(partId))
        add("error", "blocked-by-fitted", h.at, [["w", w.id], ["p", partId]], `Wire ${wireLabel(w)} has to be laid before ${partId} is fitted, but ${partId} is already soldered: reroute it, move it to the other face, or untick "already soldered" on ${partId} if you can still get under it.`);
      else {
        add("warn", "solder-first", h.at, [["w", w.id], ["p", partId]], `Lay wire ${wireLabel(w)} before fitting ${partId}, which covers it.`);
        first(`w:${w.id}>p:${partId}`, "w:" + w.id, "p:" + partId);
      }
    }
  }
  for (const group of dupGroups.values()) {
    if (group.length < 2) continue;
    const sorted = sortWires(group), ends = [sorted[0].a, sorted[0].b].sort();
    add("warn", "duplicate-wire", null, sorted.map(w => ["w", w.id]), `Duplicate wires on the ${sorted[0].side} face join ${ends[0]} and ${ends[1]}: ${sorted.map(wireLabel).join(", ")}.`);
  }

  const emptyUnusable = new Set<string>(), wNet = new Map(wires.map(w => [w, wireNetName(chk, emptyUnusable, w)]));
  const sameNet = (x: Wire, y: Wire) => { const n = wNet.get(x) ?? null; return n !== null && n === (wNet.get(y) ?? null); };
  const reach = PAD_R + CROSS_GAP / 2, over = new Set<string>(), noCross = new Set<string>(), pairKey = (x: Wire, y: Wire) => [x.id, y.id].sort().join("|");
  const bare = (w: Wire) => wireLabel(w).replace(" trail", "");
  const rcSegs = wires.map(w => rcSegsOf(board, w));
  const wGeom = rcSegs.map(rs => {
    const segs: Seg[] = rs.map(([s, e]) => [holeXY(board, s[0], s[1]), holeXY(board, e[0], e[1])]);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, c0 = Infinity, c1 = -Infinity, r0 = Infinity, r1 = -Infinity;
    for (let m = 0; m < segs.length; m++) {
      const [[sx, sy], [ex, ey]] = segs[m], [s, e] = rs[m];
      if (sx < x0) x0 = sx; if (ex < x0) x0 = ex; if (sx > x1) x1 = sx; if (ex > x1) x1 = ex;
      if (sy < y0) y0 = sy; if (ey < y0) y0 = ey; if (sy > y1) y1 = sy; if (ey > y1) y1 = ey;
      if (s[0] < c0) c0 = s[0]; if (e[0] < c0) c0 = e[0]; if (s[0] > c1) c1 = s[0]; if (e[0] > c1) c1 = e[0];
      if (s[1] < r0) r0 = s[1]; if (e[1] < r0) r0 = e[1]; if (s[1] > r1) r1 = s[1]; if (e[1] > r1) r1 = e[1];
    }
    return { segs, x0, x1, y0, y1, c0, c1, r0, r1 };
  });
  for (let wi = 0; wi < wires.length; wi++) {
    const w = wires[wi], g = wGeom[wi];
    if (isTrail(w) || !g.segs.length) continue;
    const nearSeg = (hole: string) => {
      const rc = holeRC(board, hole);
      if (!rc) return false;
      const [x, y] = holeXY(board, rc[0], rc[1]);
      if (x < g.x0 - reach - EPS || x > g.x1 + reach + EPS || y < g.y0 - reach - EPS || y > g.y1 + reach + EPS) return false;
      return g.segs.some(sg => distToSeg(x, y, sg) <= reach + EPS);
    };
    for (const j of js) {
      if (isFitted(j.partId) || j.face !== w.side || j.node === w.a || j.node === w.b || chk.find(j.node) === chk.find(w.a) || !nearSeg(j.node)) continue;
      if (over.has(w.id + "|" + j.pinRef)) continue;
      over.add(w.id + "|" + j.pinRef);
      add("warn", "wire-over-joint", j.node, [["w", w.id], ["n", j.pinRef]], `Wire ${wireLabel(w)} passes over the ${j.pinRef} joint at ${j.node} on the ${w.side} face: route it around, the insulation melts when that joint is soldered.`);
    }
    const ends = new Map<string, Wire[]>();
    for (const o of wires) if (o.side === w.side && o !== w && chk.find(o.a) !== chk.find(w.a) && !sameNet(w, o))
      for (const h of new Set([o.a, o.b])) if (h !== w.a && h !== w.b && holeRC(board, h) && nearSeg(h)) ends.set(h, [...(ends.get(h) ?? []), o]);
    for (const [h, os] of ends) {
      const sorted = os.slice().sort((p, q) => wireLabel(p).localeCompare(wireLabel(q)) || p.id.localeCompare(q.id));
      for (const o of os) noCross.add(pairKey(w, o));
      if (js.some(j => !isFitted(j.partId) && j.node === h && j.face === w.side)) continue;   // the pin-joint warning at this hole already says it
      add("warn", "wire-over-joint", h, [["w", w.id], ["w", sorted[0].id]], `Wire ${wireLabel(w)} passes over the soldered end of wire ${wireLabel(sorted[0])} at ${h} on the ${w.side} face: route it around, the insulation melts when that joint is soldered.`);
    }
  }
  const overlapPairs = new Set<string>();
  for (let i = 0; i < wires.length; i++) for (let k = i + 1; k < wires.length; k++) {
    const wa = wires[i], wb = wires[k], ga = wGeom[i], gb = wGeom[k];
    if (wa.side !== wb.side || !rcSegs[i].length || !rcSegs[k].length || ga.c1 < gb.c0 || ga.c0 > gb.c1 || ga.r1 < gb.r0 || ga.r0 > gb.r1) continue;
    let best: { len: number; h1: string; h2: string } | null = null;
    for (const [a, b] of rcSegs[i]) for (const [c, d] of rcSegs[k]) {
      const ov = segOverlap(a, b, c, d);
      if (!ov) continue;
      const ha = holeIdAt(board, ov.p1[0], ov.p1[1])!, hb = holeIdAt(board, ov.p2[0], ov.p2[1])!;
      const ord = ov.p1[0] !== ov.p2[0] ? ov.p1[0] - ov.p2[0] : ha.length - hb.length || ha.localeCompare(hb);
      const [h1, h2] = ord <= 0 ? [ha, hb] : [hb, ha];
      if (!best || ov.len > best.len + EPS || (Math.abs(ov.len - best.len) <= EPS && (h1 < best.h1 || (h1 === best.h1 && h2 < best.h2))))
        best = { len: ov.len, h1, h2 };
    }
    if (!best) continue;
    overlapPairs.add(pairKey(wa, wb));
    const [first, second] = [wa, wb].sort((p, q) => wireLabel(p).localeCompare(wireLabel(q)) || p.id.localeCompare(q.id));
    add("warn", "wire-overlap", best.h1, [["w", first.id], ["w", second.id]], `Two wires lie on the same path from ${best.h1} to ${best.h2}.`);
  }
  for (let i = 0; i < wires.length; i++) for (let k = i + 1; k < wires.length; k++) {
    const wa = wires[i], wb = wires[k], ga = wGeom[i], gb = wGeom[k];
    if (wa.side !== wb.side || !ga.segs.length || !gb.segs.length || ga.x1 + CROSS_GAP + EPS < gb.x0 || ga.x0 - CROSS_GAP - EPS > gb.x1 || ga.y1 + CROSS_GAP + EPS < gb.y0 || ga.y0 - CROSS_GAP - EPS > gb.y1) continue;
    if (chk.find(wa.a) === chk.find(wb.a) || noCross.has(pairKey(wa, wb)) || sameNet(wa, wb)) continue;
    if (overlapPairs.has(pairKey(wa, wb)) && !(isTrail(wa) && isTrail(wb))) continue;
    let best: { d: number; x: number; y: number } | null = null;
    for (const [from, to] of [[ga.segs, gb.segs], [gb.segs, ga.segs]]) for (const [[sx, sy], [ex, ey]] of from) {
      const fx0 = Math.min(sx, ex) - CROSS_GAP - EPS, fx1 = Math.max(sx, ex) + CROSS_GAP + EPS;
      const fy0 = Math.min(sy, ey) - CROSS_GAP - EPS, fy1 = Math.max(sy, ey) + CROSS_GAP + EPS;
      const nearTo = to.filter(([[tx0, ty0], [tx1, ty1]]) => Math.max(tx0, tx1) >= fx0 && Math.min(tx0, tx1) <= fx1 && Math.max(ty0, ty1) >= fy0 && Math.min(ty0, ty1) <= fy1);
      if (!nearTo.length) continue;
      const n = Math.max(1, Math.ceil(Math.hypot(ex - sx, ey - sy) / CROSS_STEP));
      for (let t = 0; t <= n; t++) {
        const x = sx + (ex - sx) * t / n, y = sy + (ey - sy) * t / n;
        let d = Infinity;
        for (let m = 0; m < nearTo.length; m++) { const dm = distToSeg(x, y, nearTo[m]); if (dm < d) d = dm; }
        if (d < CROSS_GAP && (!best || d < best.d)) best = { d, x, y };
      }
    }
    if (!best) continue;
    const [first, second] = [wa, wb].sort((p, q) => wireLabel(p).localeCompare(wireLabel(q)) || p.id.localeCompare(q.id));
    const near = nearestHole(board, best.x, best.y, Infinity)!.id, tags: RefTag[] = [["w", first.id], ["w", second.id]];
    if (isTrail(wa) && isTrail(wb)) add("error", "trail-cross", near, tags, `Solder trails ${bare(first)} and ${bare(second)} cross on the ${wa.side} face near ${near}: bare solder joins them there. Reroute one.`);
    else if (isTrail(wa) || isTrail(wb)) {
      const [wr, tr] = isTrail(wa) ? [wb, wa] : [wa, wb];
      add("warn", "wire-cross", near, tags, `Wire ${wireLabel(wr)} crosses solder trail ${bare(tr)} on the ${wa.side} face near ${near}: route the wire around the trail.`);
    } else add("warn", "wire-cross", near, tags, `Wires ${wireLabel(first)} and ${wireLabel(second)} cross on the ${wa.side} face near ${near}: use insulated wire for both, or reroute one.`);
  }
  const threadHoles = new Set(threads(board, layout).map(t => t.hole)), endsAt = new Map<string, Wire[]>();
  for (const w of wires) for (const h of new Set(touched(board, w))) endsAt.set(h, [...(endsAt.get(h) ?? []), w]);
  for (const [h, ws] of endsAt) {
    if (plated || threadHoles.has(h) || pinsAt.has(h) || !ws.some(w => w.side === "front") || !ws.some(w => w.side === "back")) continue;
    const sorted = ws.slice().sort((p, q) => wireLabel(p).localeCompare(wireLabel(q)) || p.id.localeCompare(q.id));
    add("error", "plated-hole", h, sorted.map((w): RefTag => ["w", w.id]), `Wires ${sorted.map(wireLabel).join(", ")} meet at ${h} from opposite faces as separate pieces: that only connects if the hole is plated through. Check front and back pads of one hole with a meter, or redraw it as one front wire and one back wire.`);
  }

  const crowd = new Map<string, Wire[]>();
  for (const w of wires) for (const h of new Set([w.a, w.b])) if (holeRC(board, h)) crowd.set(w.side + "|" + h, [...(crowd.get(w.side + "|" + h) ?? []), w]);
  for (const [key, ws] of crowd) if (ws.length > 2) {
    const [face, hole] = key.split("|");
    add("warn", "crowded-joint", hole, ws.map((w): RefTag => ["w", w.id]), `${ws.length} wires end at ${hole} on the ${face} face: more than two rarely fit on one pad. Move one to a neighbouring pad and join the pads with a solder trail.`);
  }

  const guessed = Object.entries(board.parts).filter(([, p]) => p.kind === "onboard" && partX(p).guess).map(([id]) => id);
  if (guessed.length) add("warn", "guess", null, guessed.map(id => ["p", id]), `${guessed.length} ${guessed.length === 1 ? "part has a size that was" : "parts have sizes that were"} never measured (${guessed.join(", ")}): clearance results that involve ${guessed.length === 1 ? "it are" : "them are"} provisional.`);
  for (const [id, pl] of onboardParts(board, layout)) if (!pl.pin1_checked) {
    const h = pin1Hole(board, pl);
    const varies = board.parts[id]?.check ? " The pins of this part vary by seller." : "";
    add("warn", "pin1", h, [["p", id]], `${id}: pin 1 not checked against the real part${h ? " (pin 1 is at " + h + ")" : ""}.${varies}`);
  }
  return { problems: P.sort((a, b) => +(b.level === "error") - +(a.level === "error")), relations: [...rel.values()], tightMeta, chk, bs, js };
}

function solderOrderWith(board: Board, layout: Layout, bs: Record<Side, Body[]>, relations: Relation[], chk: ReturnType<typeof check>, unusableWires: Set<string>, ths: Thread[]): { steps: SolderStep[]; cycle: string[] | null; cycleKeys: string[] | null } {
  interface Item { key: string; kind: "cut" | "part" | "wire"; id: string; face: Side; height: number; offboard: boolean; holes: string[]; title: string; detail: string; text: string }
  const items = new Map<string, Item>();
  const strips = isStripboard(board);
  const validCuts = strips
    ? [...new Set((layout.cuts ?? []).filter(h => parseHoleId(board, h) !== null))].sort((a, b) => {
        const ra = parseHoleId(board, a)!, rb = parseHoleId(board, b)!;
        return ra[1] - rb[1] || rb[0] - ra[0]; // top-to-bottom, right-to-left as seen on the back face
      })
    : [];
  for (const h of validCuts) {
    items.set("c:" + h, {
      key: "c:" + h,
      kind: "cut",
      id: h,
      face: "back",
      height: -10,
      offboard: false,
      holes: [h],
      title: `Cut strip at ${h}`,
      detail: `Break the copper strip across ${h} on the back face with a 3.5 mm drill bit or track cutter. Check with a meter that the two sides do not beep.`,
      text: `Cut the copper strip at ${h} on the back face.`,
    });
  }
  const plain = /^pin \d+$/i;
  const wireNetTxt = (w: Wire) => { const n = wireNetName(chk, unusableWires, w); return n ? `, net ${n}` : ""; };
  for (const [id, pl] of onboardParts(board, layout)) {
    if (pl.fitted === true) continue;
    const face = jointFace(board.parts[id] as OnboardPart, pl.side), holes = pinCoords(board, id, pl).filter(p => p.inBounds).map(p => p.node!);
    const b = [...bs.front, ...bs.back].find(x => x.partId === id)!;
    const part = board.parts[id], pcs = pinCoords(board, id, pl).filter(p => p.inBounds), hole = pin1Hole(board, pl), so = partStandoffMm(part as OnboardPart);
    const pin1Note = plain.test(pinCoords(board, id, pl)[0].pinName) ? "" : ` (${pinCoords(board, id, pl)[0].pinName})`;
    const pinsTail = pcs.length >= 2 && pcs.length <= 4 && !pcs.every(p => plain.test(p.pinName)) ? ` Pins: ${pcs.map(p => `${p.pinName} in ${p.node}`).join(", ")}.` : "";
    const standoffTail = so > 0 ? ` Keep the body ${so} mm off the board (header strip or spacer).` : "";
    const text = `Fit ${part.label} (${id}) on the ${pl.side} face with pin 1${pin1Note}${hole ? ` in ${hole}` : ""}, then solder its ${holes.length} pin${holes.length === 1 ? "" : "s"} from the ${face} face.`
      + pinsTail + standoffTail;
    const title = `Fit ${part.label}`;
    const detailStandoff = so > 0 ? ` Keep the body ${so} mm off the board.` : "";
    const detailPins = pcs.length >= 2 && pcs.length <= 4 && !pcs.every(p => plain.test(p.pinName)) ? ` ${pcs.map(p => `${p.pinName} in ${p.node}`).join(", ")}.` : "";
    const detail = `Put it on the ${pl.side} face, pin 1${pin1Note}${hole ? ` in ${hole}` : ""}. Solder its ${holes.length} pin${holes.length === 1 ? "" : "s"} from the ${face}.`
      + detailStandoff + detailPins;
    items.set("p:" + id, { key: "p:" + id, kind: "part", id, face, height: b.height, offboard: false, holes, title, detail, text });
  }
  for (const [id, part] of Object.entries(board.parts)) {
    const g = gluedOf(part), b = g && [...bs.front, ...bs.back].find(x => x.partId === id);
    if (!g || !b) continue;
    const title = `Glue ${part.label}`, detail = `Stick it on the ${g.side} face, centred over ${g.at}. Solder everything under it first.`;
    items.set("p:" + id, { key: "p:" + id, kind: "part", id, face: g.side, height: b.height, offboard: false, holes: [], title, detail, text: `${title} (${id}) on the ${g.side} face, centred over ${g.at}, once everything under it is soldered.` });
  }
  for (const w of layout.wires ?? []) {
    const holes = touched(board, w);
    const offA = parseHoleId(board, w.a) === null, offB = parseHoleId(board, w.b) === null, offboard = offA || offB;
    const net = wireNetTxt(w);
    const leadViaList = w.via?.length ? (offA ? w.via.slice().reverse() : w.via) : [];
    const leadVia = leadViaList.length ? ` via ${leadViaList.join(", ")}` : "";
    const text = offA && offB ? `Join ${w.a} to ${w.b} at the parts, off the board${net}.`
      : offboard ? `Solder a lead from ${offA ? w.b : w.a}${leadVia} (${w.side}) to ${offA ? w.a : w.b}${net}: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.`
      : isTrail(w) ? `Run a solder trail ${wireLabel(w).replace(" trail", "")}${net}: ${holes.length === 2 ? "bridge the two pads with solder." : "lay a piece of bare wire along these pads and solder it to each one."}`
      : `Lay wire ${wireLabel(w)}${net ? net + "," : ""} and solder it.`;
    const title = offA && offB ? `Join ${w.a} to ${w.b}`
      : offboard ? `Lead ${offA ? w.b : w.a} to ${offA ? w.a : w.b}`
      : isTrail(w) ? `Solder trail ${w.a} to ${w.b}`
      : `Wire ${w.a} to ${w.b}`;
    const detail = offA && offB ? "Join them at the parts, off the board."
      : offboard ? `${leadViaList.length ? `Go via ${leadViaList.join(", ")}. ` : ""}Leave it long. You cut it to length in the case.`
      : isTrail(w) ? `${w.via?.length ? `Go via ${w.via.join(", ")}. ` : ""}${holes.length === 2 ? "Bridge the two pads with solder." : "Lay bare wire along these pads and solder it to each one."}`
      : w.via?.length ? `Go via ${w.via.join(", ")}.` : "";
    const pushedJumper = strips && !isTrail(w) && w.side === "front" && !offboard;
    const wireFace: Side = pushedJumper ? "back" : w.side;
    const wireDetail = pushedJumper
      ? `${w.via?.length ? `Go via ${w.via.join(", ")}. ` : ""}Put the wire on the front face, push both ends through and solder them to the strips on the back.`
      : detail;
    const wireText = pushedJumper
      ? `Lay jumper ${wireLabel(w)}${net ? net + "," : ""} on the front face, push both ends through and solder them to the strips on the back.`
      : text;
    items.set("w:" + w.id, { key: "w:" + w.id, kind: "wire", id: w.id, face: wireFace, height: 0, offboard, holes, title, detail: wireDetail, text: wireText });
  }
  const preds = new Map<string, Set<string>>(), succs = new Map<string, Set<string>>();
  for (const k of items.keys()) { preds.set(k, new Set()); succs.set(k, new Set()); }
  for (const h of validCuts) {
    const ck = "c:" + h;
    for (const k of items.keys()) {
      if (!k.startsWith("c:")) { preds.get(k)!.add(ck); succs.get(ck)!.add(k); }
    }
  }
  for (const r of relations) if (items.has(r.before) && items.has(r.after)) { preds.get(r.after)!.add(r.before); succs.get(r.before)!.add(r.after); }

  const greedy = (start: Side, stay: boolean): { steps: SolderStep[]; turns: number } | { cycle: string[]; cycleKeys: string[] } => {
  const steps: SolderStep[] = [], left = new Set(items.keys());
  let prev: Side | null = null, turns = 0, real = 0;
  while (left.size) {
    const pref: Side | null = prev ?? start;
    const ready = [...left].filter(k => [...preds.get(k)!].every(p => !left.has(p))).map(k => items.get(k)!);
    if (!ready.length) {
      // what remains is cycles plus whatever hangs off them: peel nodes with no remaining predecessor or successor
      const rest = new Set(left);
      for (let changed = true; changed;) {
        changed = false;
        for (const k of [...rest]) if (![...preds.get(k)!].some(p => rest.has(p)) || ![...succs.get(k)!].some(s => rest.has(s))) { rest.delete(k); changed = true; }
      }
      const cycleKeys = [...rest].sort((a, b) => items.get(a)!.id.localeCompare(items.get(b)!.id) || a.localeCompare(b));
      return { cycle: cycleKeys.map(k => items.get(k)!.id), cycleKeys };
    }
    const off = (a: Item, b: Item) => +a.offboard - +b.offboard, face = (a: Item, b: Item) => +(a.face !== pref) - +(b.face !== pref);
    ready.sort((a, b) => (stay ? face(a, b) || off(a, b) : off(a, b) || face(a, b)) || a.height - b.height || a.id.localeCompare(b.id));
    const it = ready[0];
    if (prev !== null && it.face !== prev) steps.push({ n: 0, kind: "turn", id: `turn-${++turns}`, solderFace: it.face, holes: [], title: "Turn the board over", detail: `The next joints are on the ${it.face}.`, text: `Turn the board over: the ${it.face} face is up for the next joints.` });
    steps.push({ n: ++real, kind: it.kind, id: it.id, solderFace: it.face, holes: it.holes, title: it.title, detail: it.detail, text: it.text });
    prev = it.face;
    left.delete(it.key);
  }
  return { steps, turns };
  };
  let best: { steps: SolderStep[]; turns: number } | null = null;
  for (const [start, stay] of [["front", false], ["back", false], ["front", true], ["back", true]] as [Side, boolean][]) {
    const r = greedy(start, stay);
    if ("cycle" in r) return { steps: [], cycle: r.cycle, cycleKeys: r.cycleKeys };
    if (!best || r.turns < best.turns) best = r;
  }
  const steps = best!.steps;
  const wById = new Map((layout.wires ?? []).map(w => [w.id, w]));
  for (const t of ths) {
    const f = steps.find(s => s.kind === "wire" && s.id === t.front), k = steps.find(s => s.kind === "wire" && s.id === t.back);
    if (!f || !k) continue;
    const [early, late] = f.n < k.n ? [f, k] : [k, f], we = wById.get(early.id)!, wl = wById.get(late.id)!;
    const farEnd = (w: Wire) => w.a === t.hole ? w.b : w.a;
    early.text = `One piece of wire does this step and step ${late.n} (see the cut list). Lay it ${wireLabel(we)}${wireNetTxt(we)}: solder it at ${farEnd(we)} and push the rest through ${t.hole} (strip it there if the insulation does not fit the hole).`;
    late.text = `Carry on with the piece pushed through ${t.hole} in step ${early.n}: lay it ${wireLabel(wl)}${wireNetTxt(wl)} and solder it at ${farEnd(wl)}.`;
    early.detail = `${we.via?.length ? `Go via ${we.via.join(", ")}. ` : ""}Leave enough wire for step ${late.n}: the same piece carries on there.`;
    late.detail = `${wl.via?.length ? `Go via ${wl.via.join(", ")}. ` : ""}Carry on with the wire you pushed through in step ${early.n}.`;
    early.holes = early.holes.filter(h => h !== t.hole);
    late.holes = late.holes.filter(h => h !== t.hole);
  }
  return { steps, cycle: null, cycleKeys: null };
}

function testSheetWith(board: Board, layout: Layout, chk: ReturnType<typeof check>, js: Joint[]): TestSheet {
  const mustBeep: TestSheet["mustBeep"] = [];
  for (const [net, pins] of Object.entries(board.nets)) {
    const s = pins.slice().sort();
    for (let i = 0; i + 1 < s.length; i++) mustBeep.push({ net, from: s[i], to: s[i + 1] });
  }
  const carry = new Set<string>(js.map(j => j.node));
  for (const w of layout.wires ?? []) for (const e of touched(board, w)) carry.add(e);
  // identity of a hole's net: its single named net, else its own connected component
  const who = (h: string) => {
    const nets = chk.compMeta.get(chk.find(h))?.nets ?? [];
    return nets.length === 1 ? { key: "n:" + nets[0], label: nets[0] } : { key: "c:" + chk.find(h), label: nets.length ? nets.join("+") : (chk.compMeta.get(chk.find(h))?.pins ?? []).join("+") || "free pad" };
  };
  const mustNotBeep: TestSheet["mustNotBeep"] = [];
  for (let r = 0; r < board.board.rows; r++) for (let c = 0; c < board.board.cols; c++) {
    const a = holeIdAt(board, c, r)!;
    if (!carry.has(a)) continue;
    for (const [nc, nr] of [[c + 1, r], [c, r + 1]]) {
      const b = holeIdAt(board, nc, nr);
      if (!b || !carry.has(b)) continue;
      const A = who(a), B = who(b);
      if (A.key !== B.key) mustNotBeep.push({ a, b, netA: A.label, netB: B.label });
    }
  }
  const names = Object.keys(board.nets);
  const pw = names.filter(n => /^(5V|3V3|VIN|VBUS|V\+)([_\-\s].*)?$/i.test(n)), gnd = names.filter(n => /^GND([_\-\s].*)?$/i.test(n));
  return { mustBeep, mustNotBeep, power: pw.flatMap(a => gnd.map(b => ({ a, b }))) };
}

export function cutList(board: Board, layout: Layout): CutItem[] {
  const out: CutItem[] = [];
  for (const w of layout.wires ?? []) {
    if (w.kind === "solder") continue;
    const seq = [w.a, ...(w.via ?? []), w.b], rcs = seq.map(h => holeRC(board, h)), kind = w.kind ?? "jumper";
    const off = seq.filter((_, i) => !rcs[i]);
    if (off.length) { out.push({ id: w.id, kind, from: w.a, to: w.b, length_mm: null, path_mm: null, note: `${off.join(", ")} is off-board: the length depends on where the case puts that part.` }); continue; }
    const xy = rcs.map(rc => holeXY(board, rc![0], rc![1]));
    let len = 0;
    for (let i = 0; i + 1 < xy.length; i++) len += Math.hypot(xy[i + 1][0] - xy[i][0], xy[i + 1][1] - xy[i][1]);
    out.push({ id: w.id, kind, from: w.a, to: w.b, length_mm: Math.ceil(len + 6 - EPS), path_mm: len, note: `${Math.round(len * 10) / 10} mm path + 6 mm stripped ends, rounded up.` });
  }
  return out;
}

/** What is on the board once the step at `stepIndex` (an index into solderOrder().steps; -1 = nothing yet) is done, and the face that step works on (a turn: the face it turns to). */
export function fittedAt(board: Board, layout: Layout, stepIndex: number): { parts: string[]; wires: string[]; cuts?: string[]; face: Side | null } {
  const { steps } = solderOrder(board, layout);
  if (stepIndex < -1 || stepIndex >= steps.length) throw new RangeError(`fittedAt: step ${stepIndex} is outside 0..${steps.length - 1}`);
  const done = steps.slice(0, stepIndex + 1);
  return {
    parts: [...fittedParts(board, layout), ...done.filter(s => s.kind === "part").map(s => s.id)],
    wires: done.filter(s => s.kind === "wire").map(s => s.id),
    ...(isStripboard(board) ? { cuts: done.filter(s => s.kind === "cut").map(s => s.id) } : {}),
    face: stepIndex < 0 ? null : steps[stepIndex].solderFace,
  };
}

export interface NetState { net: string; state: "ok" | "open" | "short"; pins: string[]; missing: string[]; shortedWith: string[] }

function netStatusWith(board: Board, allChk: ReturnType<typeof check>, usableChk: ReturnType<typeof check>): NetState[] {
  const order = { short: 0, open: 1, ok: 2 };
  const out: NetState[] = Object.entries(board.nets).map(([net, pins]) => {
    const placedAll = pins.filter(p => allChk.pinToNode.has(p)), allRoots = new Set(placedAll.map(p => allChk.find(allChk.pinToNode.get(p)!)));
    const shortedWith = [...new Set([...allRoots].flatMap(r => {
      const m = allChk.compMeta.get(r);
      return m ? [...m.nets, ...(board.project ? [] : m.unusedPins)] : [];
    }))].filter(n => n !== net).sort();
    const groups = new Map<string, { size: number; firstIdx: number; onboard: boolean }>();
    pins.forEach((p, idx) => {
      const node = usableChk.pinToNode.get(p);
      if (!node) return;
      const root = usableChk.find(node);
      const onboard = !node.includes("."), g = groups.get(root);
      if (g) { g.size++; g.onboard ||= onboard; } else groups.set(root, { size: 1, firstIdx: idx, onboard });
    });
    let home: string | null = null, bestSize = 0, bestIdx = Infinity, bestOn = false;
    for (const [root, g] of groups) {
      if (g.size > bestSize || (g.size === bestSize && (g.onboard > bestOn || (g.onboard === bestOn && g.firstIdx < bestIdx)))) {
        home = root; bestSize = g.size; bestIdx = g.firstIdx; bestOn = g.onboard;
      }
    }
    const missing = pins.filter(p => !usableChk.pinToNode.has(p) || usableChk.find(usableChk.pinToNode.get(p)!) !== home);
    return { net, state: shortedWith.length ? "short" : missing.length ? "open" : "ok", pins: pins.slice(), missing, shortedWith };
  });
  return out.sort((a, b) => order[a.state] - order[b.state] || a.net.localeCompare(b.net));
}

function airwiresWith(board: Board, nsList: NetState[], usableChk: ReturnType<typeof check>): Airwire[] {
  const out: Airwire[] = [];
  for (const ns of nsList) {
    if (ns.state === "ok") continue;
    const pins = ns.pins.flatMap((ref, idx) => {
      const node = usableChk.pinToNode.get(ref);
      if (!node) return [];
      const rc = parseHoleId(board, node);
      return [{ ref, idx, root: usableChk.find(node), xy: rc ? holeXY(board, rc[0], rc[1]) : null }];
    });
    const roots = new Set(pins.map(p => p.root));
    if (roots.size < 2) continue;
    const joined = new Set<string>([pins[0].root]);
    while (joined.size < roots.size) {
      let best: { a: string; b: string; cost: number; root: string } | null = null;
      for (const a of pins) if (joined.has(a.root)) {
        for (const b of pins) if (!joined.has(b.root)) {
          const cost = a.xy && b.xy ? Math.hypot(a.xy[0] - b.xy[0], a.xy[1] - b.xy[1])
            : 1000 + (a.xy ? b.idx : b.xy ? a.idx : Math.max(a.idx, b.idx));
          if (!best || cost < best.cost - EPS) best = { a: a.ref, b: b.ref, cost, root: b.root };
        }
      }
      if (!best) break;
      out.push({ net: ns.net, a: best.a, b: best.b });
      joined.add(best.root);
    }
  }
  return out;
}

const joinList = (xs: string[]) => xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

function joinedOffBoard(board: Board, layout: Layout, nsList: NetState[], usableChk: ReturnType<typeof check>, unusableWires: Set<string>): Problem[] {
  const usableWires = (layout.wires ?? []).filter(w => !unusableWires.has(w.id));
  const onBoardChk = check(board, { ...layout, wires: usableWires.filter(w => holeRC(board, w.a) !== null && holeRC(board, w.b) !== null) });
  const out: Problem[] = [];
  for (const ns of nsList) {
    if (ns.state !== "ok") continue;
    const obPins = ns.pins.filter(p => { const n = onBoardChk.pinToNode.get(p); return n !== undefined && !n.includes("."); }).sort();
    if (obPins.length < 2) continue;
    const groupMap = new Map<string, string[]>();
    for (const p of obPins) {
      const r = onBoardChk.find(onBoardChk.pinToNode.get(p)!);
      const g = groupMap.get(r);
      if (g) g.push(p); else groupMap.set(r, [p]);
    }
    if (groupMap.size < 2) continue;
    const groups = [...groupMap.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    const netRoot = usableChk.find(onBoardChk.pinToNode.get(obPins[0])!);
    const netWires = usableWires.filter(w => usableChk.find(w.a) === netRoot);
    const touchedOff = [...new Set(netWires.flatMap(w => [w.a, w.b]).filter(n => n.includes(".")))].sort();
    const countGroups = (chk: ReturnType<typeof check>) => new Set(obPins.map(p => chk.find(chk.pinToNode.get(p)!))).size;
    const baseGroups = countGroups(usableChk);
    const joining = touchedOff.filter(o => countGroups(check(board, { ...layout, wires: netWires.filter(w => w.a !== o && w.b !== o) })) > baseGroups);
    const offPins = joining.length ? joining : touchedOff;

    const at = onBoardChk.pinToNode.get(groups[0][0])!;
    const tags: RefTag[] = [...groups.flat().map((p): RefTag => ["n", p]), ...offPins.map((p): RefTag => ["n", p])];
    const { items, refs } = buildRefs(tags, at);
    const groupText = joinList(groups.map(g => g.map(p => `${p} (${onBoardChk.pinToNode.get(p)!})`).join(" + ")));
    out.push({
      level: "warn",
      code: "joined-off-board",
      at,
      items,
      refs,
      text: `Net ${ns.net}: ${groupText} are joined only through ${joinList(offPins)}, off the board. If that lead comes off they separate. Join them on the board if you can.`,
    });
  }
  return out;
}

/** One full bench analysis for (board, layout): every check, order, net state, airwire, cut list and test sheet computed once. */
export function analyze(board: Board, layout: Layout): Analysis {
  const { problems: scanProblems, relations, tightMeta, chk: allChk, bs, js } = scan(board, layout);
  const wires = layout.wires ?? [];
  const unusableWires = new Set<string>();
  for (const p of scanProblems) if (p.level === "error" && p.code !== "net-short" && p.code !== "unused-pin")
    for (const id of p.refs.wires) unusableWires.add(id);
  const usableChk = unusableWires.size
    ? check(board, { ...layout, wires: wires.filter(w => !unusableWires.has(w.id)) })
    : allChk;
  const ths = threads(board, layout);
  const { steps, cycle, cycleKeys } = solderOrderWith(board, layout, bs, relations, allChk, unusableWires, ths);
  const order = { steps, cycle };
  const stepOf = new Map<string, number>();
  if (!cycle) for (const s of steps) if (s.kind === "part" || s.kind === "wire") stepOf.set(`${s.kind === "part" ? "p" : "w"}:${s.id}`, s.n);
  let finalProblems = tightMeta.size
    ? scanProblems.filter(p => {
        const m = tightMeta.get(p);
        if (!m) return true;
        if (layout.placed[m.neighbour]?.fitted === true) return true;
        if (cycle) return false;
        const nb = stepOf.get("p:" + m.neighbour), subj = stepOf.get(m.subject);
        return nb === undefined || subj === undefined || nb < subj;
      })
    : scanProblems;
  if (cycle && cycleKeys) {
    const wireById = new Map(wires.map(w => [w.id, w]));
    const tags: RefTag[] = cycleKeys.map(k => [k.startsWith("w:") ? "w" : "p", k.slice(2)]);
    const { items, refs } = buildRefs(tags, null);
    const nameKey = (k: string) => (k.startsWith("w:") ? "wire " + wireLabel(wireById.get(k.slice(2))!) : k.slice(2));
    const text = cycleKeys.length === 2 && cycleKeys.every(k => k.startsWith("p:"))
      ? `${cycle[0]} and ${cycle[1]} block each other: whichever is fitted first covers joints of the other. Move one of them.`
      : `No soldering order works for: ${cycleKeys.map(nameKey).join(", ")}. Each one covers a joint another needs. Move one of them.`;
    finalProblems = [...finalProblems, { level: "error" as const, code: "solder-deadlock", at: null, items, refs, text }].sort((a, b) => +(b.level === "error") - +(a.level === "error"));
  }
  const ns = netStatusWith(board, allChk, usableChk);
  const offBoardWarnings = joinedOffBoard(board, layout, ns, usableChk, unusableWires);
  if (offBoardWarnings.length) finalProblems = [...finalProblems, ...offBoardWarnings];
  return {
    check: allChk,
    problems: finalProblems,
    netStatus: ns,
    airwires: airwiresWith(board, ns, usableChk),
    order,
    cutList: cutList(board, layout),
    testSheet: testSheetWith(board, layout, allChk, js),
    unusableWires,
    threads: ths,
  };
}

export const problems = (board: Board, layout: Layout): Problem[] => analyze(board, layout).problems;
export const solderOrder = (board: Board, layout: Layout): { steps: SolderStep[]; cycle: string[] | null } => analyze(board, layout).order;
export const testSheet = (board: Board, layout: Layout): TestSheet => analyze(board, layout).testSheet;
/** Wiring progress per net: shorts from all wires, completion/missing from usable wires. Shorts first, then open, then ok, then by name. */
export const netStatus = (board: Board, layout: Layout): NetState[] => analyze(board, layout).netStatus;
/** Rat's nest: minimum spanning tree of unjoined pin groups for every net that is not ok (using usable wires). */
export const airwires = (board: Board, layout: Layout): Airwire[] => analyze(board, layout).airwires;

/** Human-readable reasons a layout cannot be analysed; empty when it is usable. */
export function validateLayout(board: Board, layout: Layout): string[] {
  const errs: string[] = [], L = layout as any, { colLabels, rowLabels } = board.board;
  const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  const idx = (v: unknown, labels: string[]) => typeof v === "string" ? labels.includes(v) : Number.isInteger(v) && (v as number) >= 0 && (v as number) < labels.length;
  if (!isObj(L?.placed)) errs.push("layout.placed must be an object");
  else for (const [id, pl] of Object.entries<any>(L.placed)) {
    const q = `placed "${id}"`;
    if (board.parts[id]?.kind !== "onboard") { errs.push(`${q}: not an on-board part of this board`); continue; }
    if (!isObj(pl)) { errs.push(`${q}: placement must be an object`); continue; }
    const before = errs.length;
    if (pl.side !== "front" && pl.side !== "back") errs.push(`${q}: side ${JSON.stringify(pl.side)} must be "front" or "back"`);
    if (!idx(pl.col, colLabels)) errs.push(`${q}: col ${JSON.stringify(pl.col)} is not a column of this board`);
    if (!idx(pl.row, rowLabels)) errs.push(`${q}: row ${JSON.stringify(pl.row)} is not a row of this board`);
    if (pl.rot !== undefined && ![0, 90, 180, 270].includes(pl.rot)) errs.push(`${q}: rot ${JSON.stringify(pl.rot)} must be 0, 90, 180 or 270`);
    if (pl.fitted !== undefined && pl.fitted !== true) errs.push(`${q}: fitted ${JSON.stringify(pl.fitted)} must be true`);
    if (errs.length === before) {
      const bad = pinCoords(board, id, pl).find(p => !p.inBounds);
      if (bad) errs.push(`${q}: pin "${bad.pinName}" lands outside the board`);
    }
  }
  if (!Array.isArray(L?.wires)) errs.push("layout.wires must be an array");
  else {
    const seen = new Set<string>();
    L.wires.forEach((w: any, i: number) => {
      if (!isObj(w)) { errs.push(`wire #${i}: must be an object`); return; }
      if (typeof w.id !== "string" || !w.id) { errs.push(`wire #${i}: id must be a non-empty string`); return; }
      const q = `wire "${w.id}"`;
      if (Object.hasOwn(board.parts, w.id)) errs.push(`${q}: id collides with part "${w.id}" on this board`);
      if (seen.has(w.id)) errs.push(`${q}: id is used by more than one wire`);
      seen.add(w.id);
      if (w.side !== "front" && w.side !== "back") errs.push(`${q}: side ${JSON.stringify(w.side)} must be "front" or "back"`);
      for (const k of ["a", "b"]) {
        const e = w[k];
        if (typeof e !== "string") { errs.push(`${q}: end ${k} must be a string`); continue; }
        if (!e.includes(".")) { if (!parseHoleId(board, e)) errs.push(`${q}: end ${k} "${e}" is not a hole on this board`); continue; }
        const dot = e.indexOf("."), part = board.parts[e.slice(0, dot)];
        if (part?.kind !== "offboard" || !part.pins.includes(e.slice(dot + 1))) errs.push(`${q}: end ${k} "${e}" is not a pin of an off-board part on this board`);
      }
      if (w.a === w.b) errs.push(`${q}: ends a and b are the same ("${w.a}")`);
      if (w.kind !== undefined && !["jumper", "solder", "lead"].includes(w.kind)) errs.push(`${q}: kind ${JSON.stringify(w.kind)} must be jumper, solder or lead`);
      if (w.via !== undefined) {
        if (!Array.isArray(w.via)) errs.push(`${q}: via must be an array of holes`);
        else for (const v of w.via) if (typeof v !== "string" || v.includes(".") || !parseHoleId(board, v)) errs.push(`${q}: via "${v}" is not a hole on this board`);
      }
    });
  }
  if (L?.cuts !== undefined) {
    if (!Array.isArray(L.cuts)) errs.push("layout.cuts must be an array of holes");
    else {
      const seenCuts = new Set<string>();
      for (const h of L.cuts) {
        if (typeof h !== "string" || h.includes(".") || !parseHoleId(board, h)) errs.push(`cut "${String(h)}" is not a hole on this board`);
        else if (seenCuts.has(h)) errs.push(`cut "${h}" is listed more than once`);
        else seenCuts.add(h);
      }
    }
  }
  return errs;
}
