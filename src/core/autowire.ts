// Deterministic perfboard autowire engine.
// Generates diverse candidate plans (straight trees, Perfwright solder trails, mixed),
// enforces all two-face / body-standoff / fitted / joined-pin / pad rules,
// runs fast pre-filtered local improvement judged by our own checker, and diagnoses unjoined nets with tested moves.
import { type Analysis, type Joint, analyze, check, isStripboard, joints, stripSegments, wireNetName } from "./access.ts";
import { holeIdAt, holeXY, makeLayout, parseHoleId, pinCoords } from "./board.ts";
import { DEFAULTS, type BodyBox, bodyBoxMm, thickness } from "./extras.ts";
import type { Board, Layout, OnboardPart, Placement, Side, Wire } from "./types.ts";
import { type PerfwrightProfile, runPerfwrightRouter } from "../third_party/perfwright/index.ts";

const PAD_R = 0.9;
const MIN_WIRE_GAP = 1.0;
const TALL = 5;
const CROSS_GAP = 0.6;
const JOINT_REACH = PAD_R + CROSS_GAP / 2;
const EPS = 1e-9;

/**
 * Weighted warning penalties used to rank candidate plans after joined count,
 * checker errors, and board turns. Higher means worse at the soldering bench.
 */
export const WARNING_WEIGHTS: Record<string, number> = {
  "plated-hole": 40,     // relies on plated-through holes; avoidable with a single threaded wire
  "wire-overlap": 35,    // two wires lying on the same path on one face
  "crowded-joint": 25,   // 3+ wires ending on one pad rarely fit cleanly
  "wire-over-joint": 16, // insulation melts when that joint is soldered
  "wire-cross": 12,      // wires crossing on the same face
  "solder-first": 6,     // wire lies under a part, forcing build order
  "tight": 4,            // joint one hole from a tall body, little room for the iron
  // Hygiene warnings autowire should never introduce:
  "dangling-end": 50,
  "duplicate-wire": 50,
  "joined-off-board": 35,
  "unplanned-pin": 50,
};

/**
 * Bench-work cost (tie-breaker after warnings):
 * - Insulated wire / lead: PIECE_BENCH_COST per cut piece (a threaded front+back pair is 1 piece) + path_mm.
 * - Solder trail: TRAIL_PAD_BENCH_COST per touched pad (no wire piece to cut, but slow to bridge pad by pad).
 * At 6 pads (5 steps = 12.7 mm): trail = 27.0 <= wire = 15 + 12.7 = 27.7 (trail wins).
 * At 7 pads (6 steps = 15.24 mm): trail = 31.5 > wire = 15 + 15.24 = 30.24 (wire wins).
 * Every trail of more than 6 pads loses against an equal-length wire.
 */
export const MAX_SOLDER_TRAIL_PADS = 6;
export const PIECE_BENCH_COST = 15;
export const TRAIL_PAD_BENCH_COST = 4.5;

const LOCAL_IMPROVE_CANDIDATES = 3;
const MAX_MOVE_TRIES = 60;

export interface PlanScore {
  joined: number;
  joinedPairs: number;
  newErrors: number;
  turns: number;
  warningScore: number;
  benchCost: number;
}

export interface Plan {
  wires: Wire[];
  added: Wire[];
  cuts?: string[];
  addedCuts?: string[];
  joined: number;
  total: number;
  crossings: number;
  pieces: number;
  length: number;
  turns: number;
  warnings: Record<string, number>;
  strategy: string;
  score: PlanScore;
}

export interface UnjoinedInfo {
  net: string;
  pins: string[];
  reason: string;
}

export interface SuggestedMove {
  partId: string;
  label: string;
  placement: Placement;
  targetHole: string;
  moved: boolean;
  rotated: boolean;
  text: string;
  plan: Plan;
}

export interface AutowireProgress {
  done: number;
  total: number;
  label: string;
}

export interface AutowireOptions {
  onProgress?: (p: AutowireProgress) => void;
  /** Internal: fast mode used when testing candidate part moves. */
  fast?: boolean;
  /** Internal: skip move search (used recursively when testing a move). */
  skipMoveSearch?: boolean;
}

export interface AutowireResult {
  plans: Plan[];
  unplacedParts: string[];
  unjoined: UnjoinedInfo[];
  suggestedMove: SuggestedMove | null;
}

interface BodyInfo {
  partId: string;
  box: BodyBox;
  standoff: number;
  height: number;
  fitted: boolean;
  hard: boolean;
}

type Seg2 = [[number, number], [number, number]];

interface BoardCtx {
  board: Board;
  layout: Layout;
  existingWires: Wire[];
  baseline: Analysis;
  baselineErrorCounts: Map<string, number>;
  pads: "both" | "front" | "back";
  plated: boolean;
  hasPad: (face: Side) => boolean;
  bodies: Record<Side, BodyInfo[]>;
  hardBlocked: Record<Side, Set<string>>;
  softCovered: Record<Side, Set<string>>;
  tightHoles: Record<Side, Set<string>>;
  holeFace: Map<string, Side>;
  jointsByHole: Map<string, Joint[]>;
  allPinHoles: Set<string>;
  pinToNet: Map<string, string>;
  holeNet: Map<string, string>;
  usableChk: ReturnType<typeof check>;
  existingPadEnds: Map<string, number>;
  existingNonPinHoles: Set<string>;
  existingTrailHoles: Record<Side, Set<string>>;
  unplacedParts: string[];
  usedWireIds: Set<string>;
}

const errorSig = (p: { code: string; at: string | null; items: string[] }) =>
  `${p.code}|${p.at ?? ""}|${p.items.join(",")}`;

function underBox(b: BodyBox, x: number, y: number, grow: number): boolean {
  return Math.abs(x - b.cx) <= b.w / 2 + grow + EPS && Math.abs(y - b.cy) <= b.l / 2 + grow + EPS;
}

function segHitsBox(b: BodyBox, x0: number, y0: number, x1: number, y1: number): boolean {
  const minX = b.cx - b.w / 2 - EPS, maxX = b.cx + b.w / 2 + EPS;
  const minY = b.cy - b.l / 2 - EPS, maxY = b.cy + b.l / 2 + EPS;
  const dx = x1 - x0, dy = y1 - y0;
  let t0 = 0, t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < EPS) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, x0 - minX) && clip(dx, maxX - x0) && clip(-dy, y0 - minY) && clip(dy, maxY - y0) && t0 <= t1;
}

function distPtSeg(x: number, y: number, [[sx, sy], [ex, ey]]: Seg2): number {
  const dx = ex - sx, dy = ey - sy, len2 = dx * dx + dy * dy;
  const t = len2 ? Math.min(1, Math.max(0, ((x - sx) * dx + (y - sy) * dy) / len2)) : 0;
  return Math.hypot(x - (sx + t * dx), y - (sy + t * dy));
}

function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** Exact Euclidean distance between two 2D segments (O(1)). */
function distSegSeg(s1: Seg2, s2: Seg2): number {
  const [[ax, ay], [bx, by]] = s1;
  const [[cx, cy], [dx, dy]] = s2;
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return 0;
  return Math.min(
    distPtSeg(ax, ay, s2),
    distPtSeg(bx, by, s2),
    distPtSeg(cx, cy, s1),
    distPtSeg(dx, dy, s1),
  );
}

function segsShareRun([[ax, ay], [bx, by]]: Seg2, [[cx, cy], [dx, dy]]: Seg2, pitch: number): boolean {
  const abx = bx - ax, aby = by - ay;
  if (Math.abs(abx * (cy - ay) - aby * (cx - ax)) > 1e-4 || Math.abs(abx * (dy - ay) - aby * (dx - ax)) > 1e-4) return false;
  const len = Math.hypot(abx, aby);
  if (len < EPS) return false;
  const tc = ((cx - ax) * abx + (cy - ay) * aby) / len, td = ((dx - ax) * abx + (dy - ay) * aby) / len;
  return Math.min(len, Math.max(tc, td)) - Math.max(0, Math.min(tc, td)) >= pitch - 1e-4;
}

function anySegSharesRun(segs: Seg2[], existing: { segs: Seg2[] }[], pitch: number): boolean {
  for (const s1 of segs) for (const o of existing) for (const s2 of o.segs) if (segsShareRun(s1, s2, pitch)) return true;
  return false;
}

function ptsToSegs(board: Board, pts: string[]): Seg2[] {
  const out: Seg2[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = parseHoleId(board, pts[i]), b = parseHoleId(board, pts[i + 1]);
    if (a && b) out.push([holeXY(board, a[0], a[1]), holeXY(board, b[0], b[1])]);
  }
  return out;
}

function trailPads(board: Board, pts: string[]): string[] | null {
  const rcs = pts.map(p => parseHoleId(board, p));
  if (rcs.some(r => !r)) return null;
  const out: string[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = rcs[i]!, b = rcs[i + 1]!;
    if (a[0] === b[0] || a[1] === b[1]) {
      let c = a[0], r = a[1];
      const first = holeIdAt(board, c, r)!;
      if (!out.length || out[out.length - 1] !== first) out.push(first);
      const dc = Math.sign(b[0] - c), dr = Math.sign(b[1] - r);
      while (c !== b[0] || r !== b[1]) {
        c += dc;
        r += dr;
        out.push(holeIdAt(board, c, r)!);
      }
      continue;
    }
    const [sx, sy] = holeXY(board, a[0], a[1]), [ex, ey] = holeXY(board, b[0], b[1]);
    const dx = ex - sx, dy = ey - sy, len2 = dx * dx + dy * dy, { cols, rows, pitch_mm: pitch } = board.board;
    const hits: { id: string; t: number }[] = [];
    const c0 = Math.max(0, Math.floor((Math.min(sx, ex) - PAD_R - EPS) / pitch) - 1);
    const c1 = Math.min(cols - 1, Math.ceil((Math.max(sx, ex) + PAD_R + EPS) / pitch) + 1);
    const r0 = Math.max(0, rows - 1 - Math.ceil((Math.max(sy, ey) + PAD_R + EPS) / pitch) - 1);
    const r1 = Math.min(rows - 1, rows - 1 - Math.floor((Math.min(sy, ey) - PAD_R - EPS) / pitch) + 1);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const [x, y] = holeXY(board, c, r);
        const t = len2 ? Math.min(1, Math.max(0, ((x - sx) * dx + (y - sy) * dy) / len2)) : 0;
        if (Math.hypot(x - (sx + t * dx), y - (sy + t * dy)) <= PAD_R + EPS) {
          hits.push({ id: holeIdAt(board, c, r)!, t });
        }
      }
    }
    hits.sort((u, v) => u.t - v.t);
    for (const h of hits) if (h.id !== out[out.length - 1]) out.push(h.id);
  }
  return out;
}

function isOrthogonalStepSeq(board: Board, pts: string[]): boolean {
  if (pts.length < 2) return false;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = parseHoleId(board, pts[i]), b = parseHoleId(board, pts[i + 1]);
    if (!a || !b) return false;
    if (a[0] !== b[0] && a[1] !== b[1]) return false;
    if (a[0] === b[0] && a[1] === b[1]) return false;
  }
  return true;
}

function simplifyCollinear(board: Board, pts: string[]): string[] {
  if (pts.length <= 2) return pts.slice();
  const out = [pts[0]];
  for (let i = 1; i + 1 < pts.length; i++) {
    const a = parseHoleId(board, out[out.length - 1]);
    const b = parseHoleId(board, pts[i]);
    const c = parseHoleId(board, pts[i + 1]);
    if (!a || !b || !c) {
      out.push(pts[i]);
      continue;
    }
    const dx1 = b[0] - a[0], dy1 = b[1] - a[1];
    const dx2 = c[0] - b[0], dy2 = c[1] - b[1];
    const collinear = dx1 * dy2 === dy1 * dx2 && dx1 * dx2 + dy1 * dy2 > 0;
    if (!collinear) out.push(pts[i]);
  }
  if (pts[pts.length - 1] !== out[out.length - 1]) out.push(pts[pts.length - 1]);
  return out;
}

function buildCtx(board: Board, layout: Layout): BoardCtx {
  const existingWires = (layout.wires ?? []).map(w => ({ ...w, ...(w.via ? { via: w.via.slice() } : {}) }));
  const cleanLayout: Layout = makeLayout(layout.placed, existingWires, layout.cuts);
  const baseline = analyze(board, cleanLayout);
  const baselineErrorCounts = new Map<string, number>();
  for (const p of baseline.problems) {
    if (p.level !== "error") continue;
    const k = errorSig(p);
    baselineErrorCounts.set(k, (baselineErrorCounts.get(k) ?? 0) + 1);
  }

  const pads = (board.board.pads ?? DEFAULTS.pads) as "both" | "front" | "back";
  const plated = pads === "both" && board.board.plated === true;
  const hasPad = (face: Side) => pads === "both" || pads === face;

  const t = thickness(board);
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
  const bodies: Record<Side, BodyInfo[]> = { front: [], back: [] };
  for (const [id, pl] of Object.entries(layout.placed)) {
    const part = board.parts[id];
    if (!part || part.kind !== "onboard") continue;
    const box = bodyBoxMm(board, id, pl);
    const standoff = r6(pl.side === "front" ? box.z0 : -box.z1 - t);
    const height = r6(box.z1 - box.z0);
    const fitted = pl.fitted === true;
    bodies[pl.side].push({
      partId: id,
      box,
      standoff,
      height,
      fitted,
      hard: fitted || standoff < MIN_WIRE_GAP - EPS,
    });
  }

  const hardBlocked: Record<Side, Set<string>> = { front: new Set(), back: new Set() };
  const softCovered: Record<Side, Set<string>> = { front: new Set(), back: new Set() };
  const tightHoles: Record<Side, Set<string>> = { front: new Set(), back: new Set() };

  for (const face of ["front", "back"] as Side[]) {
    const tallCovered = new Set<string>();
    for (let r = 0; r < board.board.rows; r++) {
      for (let c = 0; c < board.board.cols; c++) {
        const [x, y] = holeXY(board, c, r);
        const id = holeIdAt(board, c, r)!;
        for (const b of bodies[face]) {
          if (underBox(b.box, x, y, PAD_R)) {
            if (b.hard) hardBlocked[face].add(id);
            else softCovered[face].add(id);
            if (r6(b.standoff + b.height) > TALL) tallCovered.add(id);
          }
        }
      }
    }
    for (let r = 0; r < board.board.rows; r++) {
      for (let c = 0; c < board.board.cols; c++) {
        const id = holeIdAt(board, c, r)!;
        if (tallCovered.has(id)) continue;
        for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nid = holeIdAt(board, c + dc, r + dr);
          if (nid && tallCovered.has(nid)) {
            tightHoles[face].add(id);
            break;
          }
        }
      }
    }
  }

  const js = joints(board, cleanLayout);
  const jointsByHole = new Map<string, Joint[]>();
  const allPinHoles = new Set<string>();
  for (const j of js) {
    allPinHoles.add(j.node);
    const list = jointsByHole.get(j.node);
    if (list) list.push(j);
    else jointsByHole.set(j.node, [j]);
  }
  const holeFace = new Map<string, Side>();
  for (const [node, list] of jointsByHole) {
    const faces = new Set(list.map(j => j.face));
    if (faces.size === 1) holeFace.set(node, list[0].face);
  }

  const pinToNet = new Map<string, string>();
  for (const [netName, pins] of Object.entries(board.nets)) {
    for (const p of pins) pinToNet.set(p, netName);
  }

  const usableWires = existingWires.filter(w => !baseline.unusableWires.has(w.id));
  const usableChk = baseline.unusableWires.size
    ? check(board, { ...cleanLayout, wires: usableWires })
    : baseline.check;

  const holeNet = new Map<string, string>();
  for (const node of allPinHoles) {
    const meta = usableChk.compMeta.get(usableChk.find(node));
    if (meta && meta.nets.length === 1 && meta.unusedPins.length === 0) holeNet.set(node, meta.nets[0]);
    else holeNet.set(node, "#");
  }

  const existingPadEnds = new Map<string, number>();
  const existingNonPinHoles = new Set<string>();
  const existingTrailHoles: Record<Side, Set<string>> = { front: new Set(), back: new Set() };
  for (const w of existingWires) {
    for (const end of new Set([w.a, w.b])) {
      if (parseHoleId(board, end)) {
        const k = `${w.side}|${end}`;
        existingPadEnds.set(k, (existingPadEnds.get(k) ?? 0) + 1);
        if (!allPinHoles.has(end)) existingNonPinHoles.add(end);
      }
    }
    for (const v of w.via ?? []) {
      if (!allPinHoles.has(v)) existingNonPinHoles.add(v);
    }
    const touched = w.kind === "solder"
      ? (trailPads(board, [w.a, ...(w.via ?? []), w.b]) ?? [])
      : [w.a, w.b].filter(h => parseHoleId(board, h) !== null);
    for (const h of touched) {
      if (w.kind === "solder") existingTrailHoles[w.side].add(h);
      if (!allPinHoles.has(h)) existingNonPinHoles.add(h);
      if (!holeNet.has(h)) {
        const meta = usableChk.compMeta.get(usableChk.find(h));
        if (meta && meta.nets.length === 1 && meta.unusedPins.length === 0) holeNet.set(h, meta.nets[0]);
        else holeNet.set(h, "#");
      }
    }
  }

  const referencedParts = new Set<string>();
  for (const pins of Object.values(board.nets)) {
    for (const p of pins) {
      const dot = p.indexOf(".");
      if (dot > 0) referencedParts.add(p.slice(0, dot));
    }
  }
  const unplacedParts = Object.entries(board.parts)
    .filter(([id, part]) => part.kind === "onboard" && !layout.placed[id] && referencedParts.has(id))
    .map(([id]) => id);

  const usedWireIds = new Set<string>([
    ...Object.keys(board.parts),
    ...existingWires.map(w => w.id),
  ]);

  return {
    board,
    layout: cleanLayout,
    existingWires,
    baseline,
    baselineErrorCounts,
    pads,
    plated,
    hasPad,
    bodies,
    hardBlocked,
    softCovered,
    tightHoles,
    holeFace,
    jointsByHole,
    allPinHoles,
    pinToNet,
    holeNet,
    usableChk,
    existingPadEnds,
    existingNonPinHoles,
    existingTrailHoles,
    unplacedParts,
    usedWireIds,
  };
}

function ownPartsAtEnds(ctx: BoardCtx, face: Side, a: string, b: string): Set<string> {
  const own = new Set<string>();
  for (const end of [a, b]) {
    for (const j of ctx.jointsByHole.get(end) ?? []) {
      if (j.face === face) own.add(j.partId);
    }
  }
  return own;
}

function pathHitsHardBody(ctx: BoardCtx, face: Side, pts: string[]): boolean {
  const bs = ctx.bodies[face];
  if (bs.length === 0) return false;
  const own = ownPartsAtEnds(ctx, face, pts[0], pts[pts.length - 1]);
  const coords = pts.map(h => {
    const rc = parseHoleId(ctx.board, h);
    return rc ? holeXY(ctx.board, rc[0], rc[1]) : null;
  });
  for (const b of bs) {
    if (!b.hard || own.has(b.partId)) continue;
    for (const xy of coords) if (xy && underBox(b.box, xy[0], xy[1], PAD_R)) return true;
    for (let i = 0; i + 1 < coords.length; i++) {
      const s = coords[i], e = coords[i + 1];
      if (s && e && segHitsBox(b.box, s[0], s[1], e[0], e[1])) return true;
    }
  }
  return false;
}

function countSoftBodyHits(ctx: BoardCtx, face: Side, pts: string[]): number {
  const bs = ctx.bodies[face];
  if (bs.length === 0) return 0;
  const own = ownPartsAtEnds(ctx, face, pts[0], pts[pts.length - 1]);
  const coords = pts.map(h => {
    const rc = parseHoleId(ctx.board, h);
    return rc ? holeXY(ctx.board, rc[0], rc[1]) : null;
  });
  let hits = 0;
  for (const b of bs) {
    if (b.hard || own.has(b.partId)) continue;
    let hit = false;
    for (const xy of coords) if (xy && underBox(b.box, xy[0], xy[1], PAD_R)) { hit = true; break; }
    if (!hit) {
      for (let i = 0; i + 1 < coords.length; i++) {
        const s = coords[i], e = coords[i + 1];
        if (s && e && segHitsBox(b.box, s[0], s[1], e[0], e[1])) { hit = true; break; }
      }
    }
    if (hit) hits++;
  }
  return hits;
}

function countJointPasses(
  ctx: BoardCtx,
  face: Side,
  segs: Seg2[],
  endA: string,
  endB: string,
  net: string | null,
  extraEnds?: Map<string, string | null>,
): number {
  if (!segs.length) return 0;
  let hits = 0;
  const counted = new Set<string>();
  for (const [node, js] of ctx.jointsByHole) {
    if (node === endA || node === endB) continue;
    if (net && ctx.holeNet.get(node) === net) continue;
    if (!js.some(j => j.face === face && ctx.layout.placed[j.partId]?.fitted !== true)) continue;
    const rc = parseHoleId(ctx.board, node);
    if (!rc) continue;
    const [x, y] = holeXY(ctx.board, rc[0], rc[1]);
    for (const sg of segs) {
      if (distPtSeg(x, y, sg) <= JOINT_REACH + EPS) {
        hits++;
        counted.add(node);
        break;
      }
    }
  }
  if (extraEnds) {
    for (const [node, oNet] of extraEnds) {
      if (node === endA || node === endB || counted.has(node)) continue;
      if (net && oNet && net === oNet) continue;
      const rc = parseHoleId(ctx.board, node);
      if (!rc) continue;
      const [x, y] = holeXY(ctx.board, rc[0], rc[1]);
      for (const sg of segs) {
        if (distPtSeg(x, y, sg) <= JOINT_REACH + EPS) {
          hits++;
          break;
        }
      }
    }
  }
  return hits;
}

function makeMinHeap<T>(less: (a: T, b: T) => boolean) {
  const h: T[] = [];
  return {
    get length() { return h.length; },
    push(item: T) {
      h.push(item);
      let i = h.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(h[i], h[p])) break;
        const tmp = h[p]; h[p] = h[i]; h[i] = tmp;
        i = p;
      }
    },
    pop(): T {
      const top = h[0], last = h.pop()!;
      if (h.length) {
        h[0] = last;
        let i = 0;
        for (;;) {
          let m = i;
          const l = 2 * i + 1, r = l + 1;
          if (l < h.length && less(h[l], h[m])) m = l;
          if (r < h.length && less(h[r], h[m])) m = r;
          if (m === i) break;
          const tmp = h[i]; h[i] = h[m]; h[m] = tmp;
          i = m;
        }
      }
      return top;
    },
  };
}

function routeOnFace(
  ctx: BoardCtx,
  face: Side,
  start: string,
  goal: string,
  net: string | null,
  opts: {
    avoidSoftBodies?: boolean;
    avoidBackCover?: boolean;
    extraBlocked?: Set<string>;
    obs?: CleanObstacles;
  } = {},
): string[] | null {
  const s = parseHoleId(ctx.board, start), g = parseHoleId(ctx.board, goal);
  if (!s || !g) return null;
  const { cols, rows, pitch_mm: pitch } = ctx.board.board;
  const own = ownPartsAtEnds(ctx, face, start, goal);
  const hardBs = ctx.bodies[face].filter(b => b.hard && !own.has(b.partId));
  const softBs = ctx.bodies[face].filter(b => !b.hard && !own.has(b.partId));

  const cellCache = new Float32Array(cols * rows).fill(-2);
  const getCell = (c: number, r: number): number => {
    const idx = r * cols + c;
    if (cellCache[idx] !== -2) return cellCache[idx];
    const id = holeIdAt(ctx.board, c, r)!;
    if (id === start || id === goal) return (cellCache[idx] = 0);
    if (opts.extraBlocked?.has(id) || (opts.avoidBackCover && face === "back" && ctx.softCovered.back.has(id))) return (cellCache[idx] = -1);
    const x = c * pitch, y = (rows - 1 - r) * pitch;
    for (const b of hardBs) if (underBox(b.box, x, y, PAD_R)) return (cellCache[idx] = -1);
    let p = 0;
    if (opts.avoidSoftBodies) for (const b of softBs) if (underBox(b.box, x, y, PAD_R)) { p += 8; break; }
    if (opts.obs ? opts.obs.badHoles.has(id) : ctx.jointsByHole.get(id)?.some(j => j.face === face) && ctx.holeNet.get(id) !== net) p += 16;
    if (ctx.tightHoles[face].has(id)) p += 1.5;
    return (cellCache[idx] = p);
  };

  const D4: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const hEdge = opts.obs ? new Int16Array(cols * rows).fill(-1) : null;
  const vEdge = opts.obs ? new Int16Array(cols * rows).fill(-1) : null;
  const edgeCrossPen = (c: number, r: number, nc: number, nr: number, x0: number, y0: number, x1: number, y1: number): number => {
    if (!opts.obs) return 0;
    const horiz = r === nr, arr = (horiz ? hEdge : vEdge)!;
    const eIdx = horiz ? r * cols + Math.min(c, nc) : Math.min(r, nr) * cols + c;
    if (arr[eIdx] >= 0) return arr[eIdx];
    const minX = Math.min(x0, x1), maxX = Math.max(x0, x1), minY = Math.min(y0, y1), maxY = Math.max(y0, y1), sg: Seg2 = [[x0, y0], [x1, y1]];
    for (const o of opts.obs.sameSegs)
      if (maxX >= o.minX && minX <= o.maxX && maxY >= o.minY && minY <= o.maxY && segsShareRun(sg, o.seg, pitch)) return (arr[eIdx] = 9999);
    let pen = 0;
    for (const o of opts.obs.otherSegs) {
      if (maxX < o.minX || minX > o.maxX || maxY < o.minY || minY > o.maxY) continue;
      if (segsShareRun(sg, o.seg, pitch)) return (arr[eIdx] = 9999);
      if (distSegSeg(sg, o.seg) < CROSS_GAP) pen += 12;
    }
    return (arr[eIdx] = pen);
  };
  const dist = new Float64Array(cols * rows * 5).fill(Infinity);
  const prev = new Int32Array(cols * rows * 5).fill(-1);
  const heap = makeMinHeap<[number, number, number]>((a, b) => a[0] !== b[0] ? a[0] < b[0] : a[1] < b[1]);
  const startState = (s[1] * cols + s[0]) * 5 + 4;
  dist[startState] = 0;
  heap.push([Math.abs(s[0] - g[0]) + Math.abs(s[1] - g[1]), 0, startState]);

  let goalState = -1;
  while (heap.length) {
    const [, d, st] = heap.pop();
    if (d > dist[st]) continue;
    const cell = Math.floor(st / 5), dir = st % 5, c = cell % cols, r = Math.floor(cell / cols);
    if (c === g[0] && r === g[1]) { goalState = st; break; }
    const x0 = c * pitch, y0 = (rows - 1 - r) * pitch;
    for (let nd = 0; nd < 4; nd++) {
      const nc = c + D4[nd][0], nr = r + D4[nd][1];
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const cp = getCell(nc, nr);
      if (cp < 0) continue;
      const x1 = nc * pitch, y1 = (rows - 1 - nr) * pitch;
      let segHard = false;
      for (const b of hardBs) if (segHitsBox(b.box, x0, y0, x1, y1)) { segHard = true; break; }
      if (segHard) continue;
      const ePen = edgeCrossPen(c, r, nc, nr, x0, y0, x1, y1);
      if (ePen >= 9999) continue;
      const ndist = d + 1 + (dir !== 4 && dir !== nd ? 0.6 : 0) + ePen + cp;
      const nst = (nr * cols + nc) * 5 + nd;
      if (ndist < dist[nst]) {
        dist[nst] = ndist;
        prev[nst] = st;
        heap.push([ndist + Math.abs(nc - g[0]) + Math.abs(nr - g[1]), ndist, nst]);
      }
    }
  }

  if (goalState < 0) return null;
  const path: string[] = [];
  for (let st = goalState; st >= 0; st = prev[st]) {
    const cell = Math.floor(st / 5);
    path.push(holeIdAt(ctx.board, cell % cols, Math.floor(cell / cols))!);
  }
  path.reverse();
  return path;
}

interface RawEdge {
  net: string;
  pts: string[];
  wantSolder: boolean;
}

interface ClusterInfo {
  root: string;
  holes: string[];
}

function netOnboardClusters(ctx: BoardCtx, netName: string, find: (x: string) => string): ClusterInfo[] {
  const pins = ctx.board.nets[netName] ?? [];
  const byRoot = new Map<string, Set<string>>();
  for (const ref of pins) {
    const node = ctx.usableChk.pinToNode.get(ref);
    if (!node || node.includes(".")) continue;
    const r = find(node);
    if (!byRoot.has(r)) byRoot.set(r, new Set());
    byRoot.get(r)!.add(node);
    const dot = ref.indexOf(".");
    if (dot > 0) {
      const partId = ref.slice(0, dot);
      const part = ctx.board.parts[partId];
      if (part?.kind === "onboard" && part.joined?.length) {
        for (const [pa, pb] of part.joined) {
          const other = `${partId}.${pa}` === ref ? `${partId}.${pb}` : `${partId}.${pb}` === ref ? `${partId}.${pa}` : null;
          if (!other) continue;
          const onode = ctx.usableChk.pinToNode.get(other);
          if (onode && !onode.includes(".") && find(onode) === r) byRoot.get(r)!.add(onode);
        }
      }
    }
  }
  return [...byRoot.entries()].map(([root, set]) => ({ root, holes: [...set].sort() }));
}

function makeUnionFind(ctx: BoardCtx) {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const base = ctx.usableChk.find(x);
    let r = base;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    let cur = base;
    while (parent.has(cur) && parent.get(cur) !== r) {
      const nx = parent.get(cur)!;
      parent.set(cur, r);
      cur = nx;
    }
    return r;
  };
  const unite = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  return { find, unite };
}

function buildTreeRawEdges(
  ctx: BoardCtx,
  netOrder: string[],
  opts: { limitDegree: boolean; wantShortSolder: boolean; maxSolderPads: number },
): RawEdge[] {
  const out: RawEdge[] = [];
  const uf = makeUnionFind(ctx);
  const padDeg = new Map<string, number>();
  for (const [k, v] of ctx.existingPadEnds) {
    const hole = k.split("|")[1];
    padDeg.set(hole, (padDeg.get(hole) ?? 0) + v);
  }

  for (const net of netOrder) {
    const clusters = netOnboardClusters(ctx, net, uf.find);
    if (clusters.length < 2) continue;
    const inTree = new Set<number>([0]);
    const rest = new Set<number>();
    for (let i = 1; i < clusters.length; i++) rest.add(i);

    while (rest.size > 0) {
      let best: { a: string; b: string; ri: number; cost: number } | null = null;
      for (const ii of inTree) {
        for (const a of clusters[ii].holes) {
          const ac = parseHoleId(ctx.board, a)!;
          const fA = ctx.holeFace.get(a) ?? "back";
          const degA = padDeg.get(a) ?? 0;
          for (const ri of rest) {
            for (const b of clusters[ri].holes) {
              const bc = parseHoleId(ctx.board, b)!;
              const fB = ctx.holeFace.get(b) ?? "back";
              const degB = padDeg.get(b) ?? 0;
              const d = Math.hypot(ac[0] - bc[0], ac[1] - bc[1]);
              const facePen = fA !== fB ? 3.5 : 0;
              const degPen = opts.limitDegree ? (degA >= 2 ? 14 : 0) + (degB >= 2 ? 14 : 0) : 0;
              const cost = d + facePen + degPen;
              if (!best || cost < best.cost - EPS) best = { a, b, ri, cost };
            }
          }
        }
      }
      if (!best) break;
      const ac = parseHoleId(ctx.board, best.a)!, bc = parseHoleId(ctx.board, best.b)!;
      const manhattan = Math.abs(ac[0] - bc[0]) + Math.abs(ac[1] - bc[1]);
      const orth = ac[0] === bc[0] || ac[1] === bc[1];
      const wantSolder = opts.wantShortSolder && orth && manhattan + 1 <= opts.maxSolderPads;
      out.push({ net, pts: [best.a, best.b], wantSolder });
      padDeg.set(best.a, (padDeg.get(best.a) ?? 0) + 1);
      padDeg.set(best.b, (padDeg.get(best.b) ?? 0) + 1);
      uf.unite(best.a, best.b);
      inTree.add(best.ri);
      rest.delete(best.ri);
    }
  }
  return out;
}

function collapseRelays(ctx: BoardCtx, rawWires: Wire[]): RawEdge[] {
  const onboard = rawWires.filter(w => parseHoleId(ctx.board, w.a) && parseHoleId(ctx.board, w.b));
  const deg = new Map<string, number>();
  for (const w of onboard) {
    deg.set(w.a, (deg.get(w.a) ?? 0) + 1);
    deg.set(w.b, (deg.get(w.b) ?? 0) + 1);
  }
  const consumed = new Set<number>();
  const out: RawEdge[] = [];
  for (let i = 0; i < onboard.length; i++) {
    if (consumed.has(i)) continue;
    let pts = [onboard[i].a, ...(onboard[i].via ?? []), onboard[i].b];
    let wantSolder = onboard[i].kind === "solder";
    consumed.add(i);
    let extended = true;
    while (extended) {
      extended = false;
      for (let j = 0; j < onboard.length; j++) {
        if (consumed.has(j)) continue;
        const wj = onboard[j];
        const jpts = [wj.a, ...(wj.via ?? []), wj.b];
        const tail = pts[pts.length - 1];
        const head = pts[0];
        if (!ctx.allPinHoles.has(tail) && deg.get(tail) === 2 && (wj.a === tail || wj.b === tail)) {
          pts = pts.concat((wj.a === tail ? jpts : jpts.slice().reverse()).slice(1));
          if (wj.kind !== "solder") wantSolder = false;
          consumed.add(j);
          extended = true;
          break;
        }
        if (!ctx.allPinHoles.has(head) && deg.get(head) === 2 && (wj.a === head || wj.b === head)) {
          pts = (wj.b === head ? jpts : jpts.slice().reverse()).slice(0, -1).concat(pts);
          if (wj.kind !== "solder") wantSolder = false;
          consumed.add(j);
          extended = true;
          break;
        }
      }
    }
    const net = ctx.holeNet.get(pts[0]) ?? ctx.holeNet.get(pts[pts.length - 1]) ?? "";
    if (net && net !== "#") out.push({ net, pts, wantSolder });
  }
  return out;
}

/**
 * Two-face perfboard layer: turns raw edges into legal wires respecting
 * joint faces, flat bodies, fitted parts, joined pins, board pads, existing wires,
 * clean 2-wire threads, solder trail pad limits, and off-board leads.
 */
function applyPerfboardLayer(
  ctx: BoardCtx,
  rawEdges: RawEdge[],
  netOrder: string[],
  opts: { allowSolderTrails: boolean; maxSolderPads: number; preferDirect: boolean },
): Wire[] {
  const { board } = ctx;
  const added: Wire[] = [];
  const uf = makeUnionFind(ctx);
  const usedNonPin = new Set<string>(ctx.existingNonPinHoles);
  const bridgeHoles = new Set<string>();
  const padEnds = new Map<string, number>(ctx.existingPadEnds);
  const placedSegs: Record<Side, { net: string; segs: Seg2[] }[]> = { front: [], back: [] };
  const placedEnds: Record<Side, Map<string, string | null>> = { front: new Map(), back: new Map() };
  for (const w of ctx.existingWires) {
    const segs = ptsToSegs(board, [w.a, ...(w.via ?? []), w.b]);
    const wn = ctx.holeNet.get(w.a) ?? "#";
    if (segs.length) placedSegs[w.side].push({ net: wn, segs });
    if (parseHoleId(board, w.a)) placedEnds[w.side].set(w.a, wn);
    if (parseHoleId(board, w.b)) placedEnds[w.side].set(w.b, wn);
  }

  const trailUsed: Record<Side, Map<string, string>> = {
    front: new Map([...ctx.existingTrailHoles.front].map(h => [h, ctx.holeNet.get(h) ?? "#"])),
    back: new Map([...ctx.existingTrailHoles.back].map(h => [h, ctx.holeNet.get(h) ?? "#"])),
  };
  const liveHoleNet = new Map<string, string>(ctx.holeNet);
  const liveHoleFace = new Map<string, Side>(ctx.holeFace);
  const netOnboardHoles = new Map<string, Set<string>>();
  for (const [h, n] of liveHoleNet) {
    if (n === "#") continue;
    if (!netOnboardHoles.has(n)) netOnboardHoles.set(n, new Set());
    netOnboardHoles.get(n)!.add(h);
  }

  let seq = 1;
  const nextId = (): string => {
    while (ctx.usedWireIds.has(`aw${seq}`)) seq++;
    return `aw${seq++}`;
  };

  const getEnds = (face: Side, h: string) => padEnds.get(`${face}|${h}`) ?? 0;
  const bumpEnd = (face: Side, h: string) => padEnds.set(`${face}|${h}`, getEnds(face, h) + 1);
  const sharesRun = (face: Side, pts: string[]) => anySegSharesRun(ptsToSegs(board, pts), placedSegs[face], board.board.pitch_mm);
  const buildObs = (face: Side, a: string, b: string, net: string): CleanObstacles => {
    const badHoles = new Set<string>(), badXY: [number, number][] = [];
    const addBad = (h: string) => { if (h !== a && h !== b && !badHoles.has(h)) { const rc = parseHoleId(board, h); if (rc) { badHoles.add(h); badXY.push(holeXY(board, rc[0], rc[1])); } } };
    for (const [node, js] of ctx.jointsByHole)
      if (liveHoleNet.get(node) !== net && js.some(j => j.face === face && ctx.layout.placed[j.partId]?.fitted !== true)) addBad(node);
    for (const [node, oNet] of placedEnds[face]) if (oNet !== net) addBad(node);
    const otherSegs: CleanSeg[] = [], sameSegs: CleanSeg[] = [];
    for (const o of placedSegs[face]) for (const sg of o.segs) (o.net === net ? sameSegs : otherSegs).push(makeCleanSeg(sg));
    return { otherSegs, sameSegs, badHoles, badXY, threadHoles: bridgeHoles };
  };
  const legRoute = (face: Side, u: string, v: string, net: string, extraBlocked: Set<string>, avoidBackCover = false, avoidOv = true) =>
    !pathHitsHardBody(ctx, face, [u, v]) && (!avoidOv || !sharesRun(face, [u, v]))
      ? [u, v]
      : routeOnFace(ctx, face, u, v, net, { avoidBackCover, extraBlocked, ...(avoidOv ? { obs: buildObs(face, u, v, net) } : {}) });

  const countCrossings = (face: Side, segs: Seg2[], net: string): number => {
    let c = 0;
    for (const o of placedSegs[face]) {
      if (o.net === net) continue;
      let hit = false;
      for (const s1 of segs) {
        for (const s2 of o.segs) {
          if (distSegSeg(s1, s2) < CROSS_GAP) { hit = true; break; }
        }
        if (hit) break;
      }
      if (hit) c++;
    }
    return c;
  };

  const canBeLegalSolderTrail = (pts: string[], face: Side, net: string): string[] | null => {
    if (!opts.allowSolderTrails || !ctx.hasPad(face)) return null;
    const simp = simplifyCollinear(board, pts);
    if (!isOrthogonalStepSeq(board, simp)) return null;
    const pads = trailPads(board, simp);
    if (!pads || pads.length < 2 || pads.length > opts.maxSolderPads) return null;
    if (pathHitsHardBody(ctx, face, simp)) return null;
    for (const h of pads) {
      if (bridgeHoles.has(h)) return null;
      const owner = liveHoleNet.get(h);
      if (owner !== undefined && owner !== net) return null;
      const tOwner = trailUsed[face].get(h);
      if (tOwner !== undefined && tOwner !== net) return null;
      const js = ctx.jointsByHole.get(h);
      if (js?.some(j => j.face !== face)) return null;
    }
    return simp;
  };

  const emit = (pts: string[], face: Side, net: string, wantSolder: boolean): boolean => {
    if (!ctx.hasPad(face) || pts.length < 2) return false;
    const solderSimp = wantSolder ? canBeLegalSolderTrail(pts, face, net) : null;
    const clean = solderSimp ?? simplifyCollinear(board, pts);
    const kind: Wire["kind"] = solderSimp ? "solder" : "jumper";
    if (!solderSimp && pathHitsHardBody(ctx, face, clean)) return false;

    const a = clean[0], b = clean[clean.length - 1];
    if (a === b) return false;
    for (const end of [a, b]) {
      const f = ctx.holeFace.get(end);
      if (f && f !== face && !ctx.plated) return false;
      const owner = liveHoleNet.get(end);
      if (owner !== undefined && owner !== net) return false;
    }
    // Never route a jumper's `via` through an existing bridge hole (would break the thread into plated-hole)
    const via = clean.slice(1, -1).filter(v => !bridgeHoles.has(v));
    const finalPts = [a, ...via, b];
    if (!solderSimp && via.length !== clean.length - 2 && pathHitsHardBody(ctx, face, finalPts)) return false;

    const w: Wire = {
      id: nextId(),
      a,
      b,
      side: face,
      kind,
      ...(via.length > 0 ? { via } : {}),
    };
    added.push(w);
    bumpEnd(face, a);
    bumpEnd(face, b);
    uf.unite(a, b);
    const segs = ptsToSegs(board, finalPts);
    if (segs.length) placedSegs[face].push({ net, segs });
    placedEnds[face].set(a, net);
    placedEnds[face].set(b, net);

    if (!netOnboardHoles.has(net)) netOnboardHoles.set(net, new Set());
    if (kind === "solder") {
      for (const h of trailPads(board, finalPts) ?? []) {
        trailUsed[face].set(h, net);
        liveHoleNet.set(h, net);
        if (!liveHoleFace.has(h)) liveHoleFace.set(h, face);
        netOnboardHoles.get(net)!.add(h);
        if (!ctx.allPinHoles.has(h)) usedNonPin.add(h);
        uf.unite(a, h);
      }
    } else {
      for (const end of [a, b]) {
        liveHoleNet.set(end, net);
        if (!liveHoleFace.has(end) && !bridgeHoles.has(end)) liveHoleFace.set(end, face);
        netOnboardHoles.get(net)!.add(end);
        if (!ctx.allPinHoles.has(end)) usedNonPin.add(end);
      }
      for (const v of via) if (!ctx.allPinHoles.has(v)) usedNonPin.add(v);
    }
    return true;
  };

  /** Choose the cleanest unblocked bridge hole for opposite-face endpoints a (faceA) and b (faceB). */
  const bridgeOpposite = (a: string, faceA: Side, b: string, faceB: Side, net: string): boolean => {
    if (!ctx.hasPad(faceA) || !ctx.hasPad(faceB)) return false;
    if (pathHitsHardBody(ctx, faceA, [a]) || pathHitsHardBody(ctx, faceB, [b])) return false;
    const aCR = parseHoleId(board, a)!, bCR = parseHoleId(board, b)!;

    // Score every free hole quickly using straight-line leg geometry (O(1) per hole!)
    const cands: { h: string; score: number; straightOk: boolean; backCoverOk: boolean }[] = [];
    for (let r = 0; r < board.board.rows; r++) {
      for (let c = 0; c < board.board.cols; c++) {
        const h = holeIdAt(board, c, r)!;
        if (ctx.allPinHoles.has(h) || usedNonPin.has(h) || bridgeHoles.has(h) || liveHoleNet.has(h)) continue;
        if (ctx.hardBlocked[faceA].has(h) || ctx.hardBlocked[faceB].has(h)) continue;
        const underBack = ctx.softCovered.back.has(h);
        const underFront = ctx.softCovered.front.has(h);
        const s1Ok = !pathHitsHardBody(ctx, faceA, [a, h]);
        const s2Ok = !pathHitsHardBody(ctx, faceB, [h, b]);
        const straightOk = s1Ok && s2Ok;
        const backLegCovers =
          (faceA === "back" && countSoftBodyHits(ctx, "back", [a, h]) > 0) ||
          (faceB === "back" && countSoftBodyHits(ctx, "back", [h, b]) > 0);
        const d = Math.hypot(c - aCR[0], r - aCR[1]) + Math.hypot(c - bCR[0], r - bCR[1]);
        let score = d * 2.54;
        if (underBack) score += 500;
        if (backLegCovers) score += 200;
        if (underFront) score += 10;
        if (!straightOk) score += 40;
        if (ctx.tightHoles[faceA].has(h) || ctx.tightHoles[faceB].has(h)) score += 6;
        cands.push({ h, score, straightOk, backCoverOk: !underBack && !backLegCovers });
      }
    }
    cands.sort((x, y) => x.score - y.score || x.h.localeCompare(y.h));

    // Re-rank top 24 candidates using exact crossings + joint passes + shared runs for straight legs
    const top = cands.slice(0, 24).map(cand => {
      let fine = cand.score;
      if (cand.straightOk) {
        const s1 = ptsToSegs(board, [a, cand.h]);
        const s2 = ptsToSegs(board, [cand.h, b]);
        fine += (countCrossings(faceA, s1, net) + countCrossings(faceB, s2, net)) * 22;
        fine += (countJointPasses(ctx, faceA, s1, a, cand.h, net, placedEnds[faceA]) + countJointPasses(ctx, faceB, s2, cand.h, b, net, placedEnds[faceB])) * 18;
        if (anySegSharesRun(s1, placedSegs[faceA], board.board.pitch_mm) || anySegSharesRun(s2, placedSegs[faceB], board.board.pitch_mm)) fine += 400;
      }
      return { ...cand, fine };
    });
    top.sort((x, y) => x.fine - y.fine || x.h.localeCompare(y.h));

    for (const cand of top) {
      if (!cand.straightOk || sharesRun(faceA, [a, cand.h]) || sharesRun(faceB, [cand.h, b])) continue;
      if ((liveHoleNet.get(a) !== undefined && liveHoleNet.get(a) !== net) || (liveHoleNet.get(b) !== undefined && liveHoleNet.get(b) !== net)) return false;
      bridgeHoles.add(cand.h);
      const beforeLen = added.length;
      const ok1 = emit([a, cand.h], faceA, net, false);
      const ok2 = ok1 ? emit([cand.h, b], faceB, net, false) : false;
      if (ok1 && ok2) return true;
      added.length = beforeLen;
      bridgeHoles.delete(cand.h);
    }

    // BFS fallback for top 10 bridge candidates if straight legs hit hard bodies or share runs
    for (const [avoidBackCover, avoidOv] of [[true, true], [false, true], [false, false]] as [boolean, boolean][]) {
      for (const cand of top.slice(0, 10)) {
        const p1 = legRoute(faceA, a, cand.h, net, bridgeHoles, avoidBackCover, avoidOv);
        const p2 = p1 ? legRoute(faceB, cand.h, b, net, bridgeHoles, avoidBackCover, avoidOv) : null;
        if (!p1 || !p2) continue;
        bridgeHoles.add(cand.h);
        const beforeLen = added.length;
        const ok1 = emit(p1, faceA, net, false);
        const ok2 = ok1 ? emit(p2, faceB, net, false) : false;
        if (ok1 && ok2) return true;
        added.length = beforeLen;
        bridgeHoles.delete(cand.h);
      }
    }
    return false;
  };

  const doubleBridgeSameFace = (a: string, b: string, face: Side, net: string): boolean => {
    const other: Side = face === "front" ? "back" : "front";
    if (!ctx.hasPad(face) || !ctx.hasPad(other)) return false;
    if (pathHitsHardBody(ctx, face, [a]) || pathHitsHardBody(ctx, face, [b])) return false;
    if ((liveHoleNet.get(a) !== undefined && liveHoleNet.get(a) !== net) || (liveHoleNet.get(b) !== undefined && liveHoleNet.get(b) !== net)) return false;
    const aCR = parseHoleId(board, a)!, bCR = parseHoleId(board, b)!;
    const nearA: string[] = [];
    const nearB: string[] = [];
    for (let r = 0; r < board.board.rows; r++) {
      for (let c = 0; c < board.board.cols; c++) {
        const h = holeIdAt(board, c, r)!;
        if (ctx.allPinHoles.has(h) || usedNonPin.has(h) || bridgeHoles.has(h) || liveHoleNet.has(h)) continue;
        if (ctx.hardBlocked[face].has(h) || ctx.hardBlocked[other].has(h)) continue;
        if (Math.abs(c - aCR[0]) + Math.abs(r - aCR[1]) <= 6) nearA.push(h);
        if (Math.abs(c - bCR[0]) + Math.abs(r - bCR[1]) <= 6) nearB.push(h);
      }
    }
    nearA.sort((x, y) => {
      const xc = parseHoleId(board, x)!, yc = parseHoleId(board, y)!;
      return (Math.abs(xc[0] - aCR[0]) + Math.abs(xc[1] - aCR[1])) - (Math.abs(yc[0] - aCR[0]) + Math.abs(yc[1] - aCR[1]));
    });
    nearB.sort((x, y) => {
      const xc = parseHoleId(board, x)!, yc = parseHoleId(board, y)!;
      return (Math.abs(xc[0] - bCR[0]) + Math.abs(xc[1] - bCR[1])) - (Math.abs(yc[0] - bCR[0]) + Math.abs(yc[1] - bCR[1]));
    });
    const findSplitMid = (h1: string, h2: string, p2: string[], blocked: Set<string>): { p2a: string[]; p2b: string[] } | null => {
      const c1 = parseHoleId(board, h1)!, c2 = parseHoleId(board, h2)!;
      const mx = (c1[0] + c2[0]) / 2, my = (c1[1] + c2[1]) / 2;
      const mids: { h: string; d: number }[] = [];
      const okMid = (h: string) =>
        h !== h1 && h !== h2 && h !== a && h !== b &&
        !ctx.allPinHoles.has(h) && !usedNonPin.has(h) && !blocked.has(h) && !liveHoleNet.has(h) && !ctx.hardBlocked[other].has(h);
      for (const h of p2.slice(1, -1)) if (okMid(h)) {
        const cr = parseHoleId(board, h)!;
        mids.push({ h, d: Math.hypot(cr[0] - mx, cr[1] - my) });
      }
      if (mids.length === 0) {
        for (let r = 0; r < board.board.rows; r++) for (let c = 0; c < board.board.cols; c++) {
          const h = holeIdAt(board, c, r)!;
          if (okMid(h)) mids.push({ h, d: Math.hypot(c - mx, r - my) + (ctx.softCovered[other].has(h) ? 20 : 0) });
        }
      }
      mids.sort((x, y) => x.d - y.d || x.h.localeCompare(y.h));
      for (const { h: hm } of mids.slice(0, 8)) {
        const p2a = legRoute(other, h1, hm, net, blocked);
        const p2b = p2a ? legRoute(other, hm, h2, net, blocked) : null;
        if (p2a && p2b) return { p2a, p2b };
      }
      return null;
    };
    for (const h1 of nearA.slice(0, 8)) {
      const p1 = legRoute(face, a, h1, net, bridgeHoles);
      if (!p1) continue;
      for (const h2 of nearB.slice(0, 8)) {
        if (h2 === h1) continue;
        const blocked = new Set([...bridgeHoles, h1, h2]);
        const p2 = legRoute(other, h1, h2, net, blocked);
        const p3 = p2 ? legRoute(face, h2, b, net, blocked) : null;
        if (!p2 || !p3) continue;
        // On non-plated boards threads() rejects a wire ending on two bridge holes; split p2 at a pad on `other` into two 2-wire threads.
        const split = ctx.plated ? null : findSplitMid(h1, h2, p2, blocked);
        if (!ctx.plated && !split) continue;
        bridgeHoles.add(h1);
        bridgeHoles.add(h2);
        const beforeLen = added.length;
        const ok1 = emit(p1, face, net, false);
        const ok2 = ok1 ? (split ? emit(split.p2a, other, net, false) && emit(split.p2b, other, net, false) : emit(p2, other, net, false)) : false;
        const ok3 = ok2 ? emit(p3, face, net, false) : false;
        if (ok1 && ok2 && ok3) return true;
        added.length = beforeLen;
        bridgeHoles.delete(h1);
        bridgeHoles.delete(h2);
      }
    }
    return false;
  };

  const routeSingleEdge = (edge: RawEdge): boolean => {
    const { net, pts, wantSolder } = edge;
    const a = pts[0], b = pts[pts.length - 1];
    if (a === b || uf.find(a) === uf.find(b)) return true;
    if (liveHoleNet.get(a) !== net || liveHoleNet.get(b) !== net) return false;
    const fA = ctx.holeFace.get(a) ?? null;
    const fB = ctx.holeFace.get(b) ?? null;
    if (fA && !ctx.hasPad(fA)) return false;
    if (fB && !ctx.hasPad(fB)) return false;

    const single: Side | null = fA && fB
      ? (fA === fB ? fA : null)
      : (fA ?? fB ?? (ctx.hasPad("back") && !pathHitsHardBody(ctx, "back", pts) ? "back" : ctx.hasPad("front") ? "front" : null));

    if (single) {
      if (!ctx.hasPad(single)) return false;
      // 1. Keep short legal solder trail if requested and not sharing a run
      const simpRaw = simplifyCollinear(board, pts);
      if (wantSolder && canBeLegalSolderTrail(pts, single, net) && !sharesRun(single, simpRaw)) {
        if (emit(pts, single, net, true)) return true;
      }
      // 2. Keep Perfwright bent path only if clear of hard bodies AND shares no run; else reroute cleanly
      let cachedObs: CleanObstacles | null = null;
      const getObs = () => (cachedObs ??= buildObs(single, a, b, net));
      if (simpRaw.length > 2 && !pathHitsHardBody(ctx, single, simpRaw)) {
        if (!sharesRun(single, simpRaw)) {
          if (emit(simpRaw, single, net, false)) return true;
        } else {
          const clean = findCleanPath(ctx, single, a, b, getObs(), true) ?? findCleanPath(ctx, single, a, b, getObs(), false);
          if (clean && emit(clean, single, net, false)) return true;
        }
      }
      // 3-4. Straight jumper if preferDirect or clear of soft bodies; never commit a shared run
      const straightClear = !pathHitsHardBody(ctx, single, [a, b]);
      const straightFree = straightClear && !sharesRun(single, [a, b]);
      if (straightClear && (opts.preferDirect || countSoftBodyHits(ctx, single, [a, b]) === 0)) {
        const seg = ptsToSegs(board, [a, b]);
        const cr = countCrossings(single, seg, net), jp = countJointPasses(ctx, single, seg, a, b, net, placedEnds[single]);
        if (!straightFree || cr > 0 || jp > 0) {
          let clean = findCleanPath(ctx, single, a, b, getObs(), true);
          if (!clean && (!straightFree || jp > 0)) {
            const alt = findCleanPath(ctx, single, a, b, getObs(), false);
            if (alt && (!straightFree || countSoftBodyHits(ctx, single, alt) * 6 < jp * 16 + cr * 12)) clean = alt;
          }
          if (clean) {
            const aCR = parseHoleId(board, a)!, bCR = parseHoleId(board, b)!;
            const manh = Math.abs(aCR[0] - bCR[0]) + Math.abs(aCR[1] - bCR[1]);
            let steps = 0;
            for (let i = 0; i + 1 < clean.length; i++) {
              const u = parseHoleId(board, clean[i])!, v = parseHoleId(board, clean[i + 1])!;
              steps += Math.abs(u[0] - v[0]) + Math.abs(u[1] - v[1]);
            }
            if ((!straightFree || steps <= manh + 12) && emit(clean, single, net, false)) return true;
          }
        }
        if (straightFree && emit([a, b], single, net, false)) return true;
      }
      // 5. Try routing around bodies and existing runs
      if (!pathHitsHardBody(ctx, single, [a]) && !pathHitsHardBody(ctx, single, [b])) {
        const rerouted = routeOnFace(ctx, single, a, b, net, { avoidSoftBodies: !opts.preferDirect, extraBlocked: bridgeHoles, obs: getObs() });
        if (rerouted) {
          const simp = simplifyCollinear(board, rerouted);
          if (!pathHitsHardBody(ctx, single, simp) && emit(simp, single, net, false)) return true;
        }
      }
      // 6. Straight fallback only if it shares no run
      if (straightFree && emit([a, b], single, net, false)) return true;
      // 7. Double-bridge through the opposite face (or direct opposite face on a plated board)
      if (doubleBridgeSameFace(a, b, single, net)) return true;
      if (ctx.plated) {
        const other: Side = single === "front" ? "back" : "front";
        if (!pathHitsHardBody(ctx, other, [a]) && !pathHitsHardBody(ctx, other, [b])) {
          if (!pathHitsHardBody(ctx, other, [a, b]) && !sharesRun(other, [a, b]) && emit([a, b], other, net, false)) return true;
          const pOther = routeOnFace(ctx, other, a, b, net, { avoidSoftBodies: !opts.preferDirect, extraBlocked: bridgeHoles, obs: buildObs(other, a, b, net) });
          if (pOther && emit(simplifyCollinear(board, pOther), other, net, false)) return true;
        }
      }
      // Last resort to preserve connectivity if every non-overlapping route is physically blocked
      if (straightClear && emit([a, b], single, net, false)) return true;
      if (!pathHitsHardBody(ctx, single, [a]) && !pathHitsHardBody(ctx, single, [b])) {
        const fb = routeOnFace(ctx, single, a, b, net, { avoidSoftBodies: false, extraBlocked: bridgeHoles });
        if (fb && emit(simplifyCollinear(board, fb), single, net, false)) return true;
      }
      return false;
    }

    if (bridgeOpposite(a, fA!, b, fB!, net)) return true;
    if (ctx.plated) {
      for (const face of ["back", "front"] as Side[]) {
        if (pathHitsHardBody(ctx, face, [a]) || pathHitsHardBody(ctx, face, [b])) continue;
        if (!pathHitsHardBody(ctx, face, [a, b]) && !sharesRun(face, [a, b]) && emit([a, b], face, net, false)) return true;
        const pFace = routeOnFace(ctx, face, a, b, net, { avoidSoftBodies: !opts.preferDirect, extraBlocked: bridgeHoles, obs: buildObs(face, a, b, net) });
        if (pFace && emit(simplifyCollinear(board, pFace), face, net, false)) return true;
      }
    }
    return false;
  };

  for (const edge of rawEdges) {
    routeSingleEdge(edge);
  }

  // Sweep any remaining disconnected onboard clusters
  for (const net of netOrder) {
    let prevClusters = Infinity;
    for (let guard = 0; guard < 64; guard++) {
      const clusters = netOnboardClusters(ctx, net, uf.find);
      if (clusters.length < 2 || clusters.length >= prevClusters) break;
      prevClusters = clusters.length;
      const pairs: { a: string; b: string; d: number }[] = [];
      for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j < clusters.length; j++) {
          let best: { a: string; b: string; d: number } | null = null;
          for (const a of clusters[i].holes) {
            const ac = parseHoleId(board, a)!;
            for (const b of clusters[j].holes) {
              const bc = parseHoleId(board, b)!;
              const d = Math.hypot(ac[0] - bc[0], ac[1] - bc[1]);
              if (!best || d < best.d - EPS) best = { a, b, d };
            }
          }
          if (best) pairs.push(best);
        }
      }
      pairs.sort((x, y) => x.d - y.d);
      let joinedOne = false;
      for (const pair of pairs) {
        if (routeSingleEdge({ net, pts: [pair.a, pair.b], wantSolder: false })) { joinedOne = true; break; }
      }
      if (!joinedOne) break;
    }
  }

  // Step 2: Off-board leads
  for (const net of netOrder) {
    const pins = board.nets[net] ?? [];
    const offPins = pins.filter(p => {
      const dot = p.indexOf(".");
      return dot > 0 && board.parts[p.slice(0, dot)]?.kind === "offboard";
    });
    if (offPins.length === 0) continue;

    const onHoles = [...(netOnboardHoles.get(net) ?? [])].filter(h => !bridgeHoles.has(h));
    if (onHoles.length === 0) {
      const anchorOff = offPins[0];
      const leadFace: Side = ctx.hasPad("back") ? "back" : "front";
      for (let i = 1; i < offPins.length; i++) {
        if (uf.find(anchorOff) === uf.find(offPins[i])) continue;
        added.push({ id: nextId(), a: anchorOff, b: offPins[i], side: leadFace, kind: "lead" });
        uf.unite(anchorOff, offPins[i]);
      }
      continue;
    }

    for (const offPin of offPins) {
      if (onHoles.some(h => uf.find(h) === uf.find(offPin))) continue;
      const anchorScore = (h: string): number => {
        const f = liveHoleFace.get(h) ?? (ctx.hasPad("back") ? "back" : "front");
        if (!ctx.hasPad(f) || ctx.hardBlocked[f].has(h)) return 1e9;
        const ends = getEnds(f, h);
        const soft = ctx.softCovered[f].has(h) ? 20 : 0;
        const tight = ctx.tightHoles[f].has(h) ? 6 : 0;
        return ends * 30 + soft + tight;
      };
      onHoles.sort((h1, h2) => anchorScore(h1) - anchorScore(h2) || h1.localeCompare(h2));
      let anchor = onHoles[0];
      let face: Side = liveHoleFace.get(anchor) ?? (ctx.hasPad("back") ? "back" : "front");
      if (!ctx.hasPad(face) || ctx.hardBlocked[face].has(anchor)) continue;

      if (getEnds(face, anchor) >= 2) {
        const cr = parseHoleId(board, anchor)!;
        for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nh = holeIdAt(board, cr[0] + dc, cr[1] + dr);
          if (!nh || ctx.allPinHoles.has(nh) || usedNonPin.has(nh) || bridgeHoles.has(nh) || liveHoleNet.has(nh)) continue;
          if (ctx.hardBlocked[face].has(nh) || ctx.softCovered[face].has(nh)) continue;
          if (emit([anchor, nh], face, net, opts.allowSolderTrails)) {
            anchor = nh;
            onHoles.push(nh);
            break;
          }
        }
      }

      added.push({ id: nextId(), a: anchor, b: offPin, side: face, kind: "lead" });
      bumpEnd(face, anchor);
      uf.unite(anchor, offPin);
    }
  }

  return added;
}

function wirePathMm(board: Board, w: Wire): number {
  const pts = [w.a, ...(w.via ?? []), w.b];
  let sum = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = parseHoleId(board, pts[i]), b = parseHoleId(board, pts[i + 1]);
    if (!a || !b) continue;
    const [x0, y0] = holeXY(board, a[0], a[1]);
    const [x1, y1] = holeXY(board, b[0], b[1]);
    sum += Math.hypot(x1 - x0, y1 - y0);
  }
  return sum;
}

function countNewErrors(ctx: BoardCtx, analysis: Analysis): number {
  const rem = new Map(ctx.baselineErrorCounts);
  let extra = 0;
  for (const p of analysis.problems) {
    if (p.level !== "error") continue;
    const k = errorSig(p);
    const have = rem.get(k) ?? 0;
    if (have > 0) rem.set(k, have - 1);
    else extra++;
  }
  return extra;
}

function evaluatePlan(ctx: BoardCtx, added: Wire[], strategy: string): { plan: Plan; analysis: Analysis } {
  const allWires = [...ctx.existingWires, ...added];
  const layout: Layout = { ...ctx.layout, wires: allWires };
  const analysis = analyze(ctx.board, layout);

  const newErrors = countNewErrors(ctx, analysis);
  const joined = analysis.netStatus.filter(n => n.state === "ok").length;
  const total = analysis.netStatus.length;

  let joinedPairs = 0;
  for (const ns of analysis.netStatus) {
    const placedPins = ns.pins.filter(p => analysis.check.pinToNode.has(p));
    const roots = new Set(placedPins.map(p => analysis.check.find(analysis.check.pinToNode.get(p)!)));
    if (placedPins.length >= 2) joinedPairs += Math.max(0, placedPins.length - roots.size);
  }

  const turns = analysis.order.steps.filter(s => s.kind === "turn").length;
  const warnings: Record<string, number> = {};
  let warningScore = 0;
  let crossings = 0;
  for (const p of analysis.problems) {
    if (p.level === "warn") {
      warnings[p.code] = (warnings[p.code] ?? 0) + 1;
      warningScore += WARNING_WEIGHTS[p.code] ?? 0;
      if (p.code === "wire-cross") crossings++;
    } else if (p.code === "trail-cross") {
      crossings++;
    }
  }

  let length = 0;
  let nonTrailWires = 0;
  let benchCost = 0;
  for (const w of allWires) {
    const mm = wirePathMm(ctx.board, w);
    length += mm;
    if (w.kind === "solder") {
      const pads = trailPads(ctx.board, [w.a, ...(w.via ?? []), w.b])?.length ?? 2;
      benchCost += pads * TRAIL_PAD_BENCH_COST;
    } else {
      nonTrailWires++;
      benchCost += mm;
    }
  }
  const pieces = Math.max(0, nonTrailWires - analysis.threads.length);
  benchCost += pieces * PIECE_BENCH_COST;

  const score: PlanScore = {
    joined,
    joinedPairs,
    newErrors,
    turns,
    warningScore,
    benchCost: Math.round(benchCost * 100) / 100,
  };

  return {
    analysis,
    plan: {
      wires: allWires,
      added,
      joined,
      total,
      crossings,
      pieces,
      length: Math.round(length * 10) / 10,
      turns,
      warnings,
      strategy,
      score,
    },
  };
}

/** Lexicographic comparator: returns < 0 if `a` is better than `b`. */
export function compareScore(a: PlanScore, b: PlanScore): number {
  if (a.newErrors !== b.newErrors) return a.newErrors - b.newErrors;
  if (a.joined !== b.joined) return b.joined - a.joined;
  if (a.joinedPairs !== b.joinedPairs) return b.joinedPairs - a.joinedPairs;
  if (a.turns !== b.turns) return a.turns - b.turns;
  if (a.warningScore !== b.warningScore) return a.warningScore - b.warningScore;
  return a.benchCost - b.benchCost;
}

function wireSig(w: Wire): string {
  const [e0, e1] = w.a < w.b ? [w.a, w.b] : [w.b, w.a];
  const via = w.a < w.b ? (w.via ?? []) : (w.via ?? []).slice().reverse();
  return `${e0}|${e1}|${w.side}|${w.kind ?? "jumper"}|${via.join(",")}`;
}

function planDistance(a: Plan, b: Plan): number {
  const sa = new Set(a.added.map(wireSig));
  const sb = new Set(b.added.map(wireSig));
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const k of sa) if (sb.has(k)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : 1 - inter / union;
}

function plansReallyDifferent(a: Plan, b: Plan): boolean {
  const dist = planDistance(a, b);
  if (dist >= 0.25) return true;
  const trailsA = a.added.filter(w => w.kind === "solder").length;
  const trailsB = b.added.filter(w => w.kind === "solder").length;
  if ((trailsA === 0) !== (trailsB === 0) && dist > 0) return true;
  if (Math.abs(trailsA - trailsB) >= 2 && dist >= 0.12) return true;
  return false;
}

interface CleanSeg { seg: Seg2; minX: number; maxX: number; minY: number; maxY: number }
interface CleanObstacles { otherSegs: CleanSeg[]; sameSegs: CleanSeg[]; badHoles: Set<string>; badXY: [number, number][]; threadHoles: Set<string> }

const makeCleanSeg = (seg: Seg2): CleanSeg => ({
  seg,
  minX: Math.min(seg[0][0], seg[1][0]) - CROSS_GAP,
  maxX: Math.max(seg[0][0], seg[1][0]) + CROSS_GAP,
  minY: Math.min(seg[0][1], seg[1][1]) - CROSS_GAP,
  maxY: Math.max(seg[0][1], seg[1][1]) + CROSS_GAP,
});

/** Crossing-aware, joint-aware, hard-body-aware multi-bend A* on one face; prefers fewer bends and shorter length. Always blocks shared runs. */
function findCleanPath(
  ctx: BoardCtx, face: Side, start: string, goal: string, obs: CleanObstacles, avoidSoft: boolean,
): string[] | null {
  const s = parseHoleId(ctx.board, start), g = parseHoleId(ctx.board, goal);
  if (!s || !g) return null;
  const { cols, rows, pitch_mm } = ctx.board.board;
  const own = ownPartsAtEnds(ctx, face, start, goal);
  const hardBs = ctx.bodies[face].filter(b => b.hard && !own.has(b.partId));
  const softBs = ctx.bodies[face].filter(b => !b.hard && !own.has(b.partId));
  const pS = holeXY(ctx.board, s[0], s[1]), pG = holeXY(ctx.board, g[0], g[1]);
  for (const b of hardBs) if (underBox(b.box, pS[0], pS[1], PAD_R) || underBox(b.box, pG[0], pG[1], PAD_R)) return null;
  if (avoidSoft) for (const b of softBs) if (underBox(b.box, pS[0], pS[1], PAD_R) || underBox(b.box, pG[0], pG[1], PAD_R)) return null;

  const segClear = (p0: [number, number], p1: [number, number], checkBadXY: boolean): boolean => {
    for (const b of hardBs) if (segHitsBox(b.box, p0[0], p0[1], p1[0], p1[1])) return false;
    if (avoidSoft) for (const b of softBs) if (segHitsBox(b.box, p0[0], p0[1], p1[0], p1[1])) return false;
    const minX = Math.min(p0[0], p1[0]), maxX = Math.max(p0[0], p1[0]), minY = Math.min(p0[1], p1[1]), maxY = Math.max(p0[1], p1[1]);
    const sg: Seg2 = [p0, p1];
    for (const o of obs.sameSegs)
      if (maxX >= o.minX && minX <= o.maxX && maxY >= o.minY && minY <= o.maxY && segsShareRun(sg, o.seg, pitch_mm)) return false;
    for (const o of obs.otherSegs)
      if (maxX >= o.minX && minX <= o.maxX && maxY >= o.minY && minY <= o.maxY && distSegSeg(sg, o.seg) < CROSS_GAP) return false;
    if (checkBadXY) for (const [jx, jy] of obs.badXY) if (distPtSeg(jx, jy, sg) <= JOINT_REACH + EPS) return false;
    return true;
  };
  if (segClear(pS, pG, true)) return [start, goal];

  const sIdx = s[1] * cols + s[0], gIdx = g[1] * cols + g[0];
  const blocked = new Uint8Array(cols * rows);
  for (const set of [obs.badHoles, obs.threadHoles]) {
    for (const h of set) {
      const rc = parseHoleId(ctx.board, h);
      if (rc) { const i = rc[1] * cols + rc[0]; if (i !== sIdx && i !== gIdx) blocked[i] = 1; }
    }
  }
  const markBodyCells = (arr: Uint8Array, b: BodyInfo) => {
    const c0 = Math.max(0, Math.floor((b.box.cx - b.box.w / 2 - PAD_R) / pitch_mm));
    const c1 = Math.min(cols - 1, Math.ceil((b.box.cx + b.box.w / 2 + PAD_R) / pitch_mm));
    const r0 = Math.max(0, rows - 1 - Math.ceil((b.box.cy + b.box.l / 2 + PAD_R) / pitch_mm));
    const r1 = Math.min(rows - 1, rows - 1 - Math.floor((b.box.cy - b.box.l / 2 - PAD_R) / pitch_mm));
    for (let r = r0; r <= r1; r++) {
      const y = (rows - 1 - r) * pitch_mm;
      for (let c = c0; c <= c1; c++) {
        const i = r * cols + c;
        if (i !== sIdx && i !== gIdx && underBox(b.box, c * pitch_mm, y, PAD_R)) arr[i] = 1;
      }
    }
  };
  for (const b of hardBs) markBodyCells(blocked, b);
  const softCell = !avoidSoft && softBs.length > 0 ? new Uint8Array(cols * rows) : null;
  if (avoidSoft) for (const b of softBs) markBodyCells(blocked, b);
  else if (softCell) for (const b of softBs) markBodyCells(softCell, b);

  const checkStepBadXY = pitch_mm <= JOINT_REACH + EPS;
  const D4: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const hEdge = new Uint8Array(cols * rows), vEdge = new Uint8Array(cols * rows);
  const stepClear = (c: number, r: number, nc: number, nr: number): boolean => {
    const horiz = r === nr, arr = horiz ? hEdge : vEdge;
    const eIdx = horiz ? r * cols + Math.min(c, nc) : Math.min(r, nr) * cols + c;
    if (arr[eIdx] !== 0) return arr[eIdx] === 1;
    const ok = segClear([c * pitch_mm, (rows - 1 - r) * pitch_mm], [nc * pitch_mm, (rows - 1 - nr) * pitch_mm], checkStepBadXY);
    arr[eIdx] = ok ? 1 : 2;
    return ok;
  };
  const hasExit = (c: number, r: number) => D4.some(([dc, dr]) => {
    const nc = c + dc, nr = r + dr;
    return nc >= 0 && nc < cols && nr >= 0 && nr < rows && !blocked[nr * cols + nc] && stepClear(c, r, nc, nr);
  });
  if (!hasExit(s[0], s[1]) || !hasExit(g[0], g[1])) return null;

  const gCost = new Float64Array(cols * rows * 5).fill(Infinity);
  const prev = new Int32Array(cols * rows * 5).fill(-1);
  const heap = makeMinHeap<[number, number, number]>((a, b) => a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2]);
  const startState = sIdx * 5 + 4;
  gCost[startState] = 0;
  heap.push([Math.abs(s[0] - g[0]) + Math.abs(s[1] - g[1]), 0, startState]);

  let goalState = -1;
  while (heap.length) {
    const [, curG, st] = heap.pop();
    if (curG > gCost[st]) continue;
    const cell = Math.floor(st / 5), dir = st % 5;
    if (cell === gIdx) { goalState = st; break; }
    const c = cell % cols, r = Math.floor(cell / cols);
    for (let nd = 0; nd < 4; nd++) {
      const nc = c + D4[nd][0], nr = r + D4[nd][1];
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const nIdx = nr * cols + nc;
      if (blocked[nIdx] || !stepClear(c, r, nc, nr)) continue;
      const ng = curG + 1 + (dir !== 4 && dir !== nd ? 1.5 : 0) + (softCell && softCell[nIdx] ? 10 : 0);
      const nst = nIdx * 5 + nd;
      if (ng < gCost[nst]) { gCost[nst] = ng; prev[nst] = st; heap.push([ng + Math.abs(nc - g[0]) + Math.abs(nr - g[1]), ng, nst]); }
    }
  }
  if (goalState < 0) return null;
  const path: string[] = [];
  for (let st = goalState; st >= 0; st = prev[st]) {
    const cell = Math.floor(st / 5);
    path.push(holeIdAt(ctx.board, cell % cols, Math.floor(cell / cols))!);
  }
  path.reverse();
  return simplifyCollinear(ctx.board, path);
}

function buildAnalysisObstacles(ctx: BoardCtx, an: Analysis, allWires: Wire[], w: Wire, face: Side): CleanObstacles {
  const myRoot = an.check.find(w.a), myNet = wireNetName(an.check, an.unusableWires, w);
  const badHoles = new Set<string>(), badXY: [number, number][] = [];
  const addBad = (h: string) => {
    if (h === w.a || h === w.b || badHoles.has(h)) return;
    const rc = parseHoleId(ctx.board, h);
    if (rc) { badHoles.add(h); badXY.push(holeXY(ctx.board, rc[0], rc[1])); }
  };
  for (const [node, js] of ctx.jointsByHole) {
    if (an.check.find(node) !== myRoot && js.some(j => j.face === face && ctx.layout.placed[j.partId]?.fitted !== true)) addBad(node);
  }
  const otherSegs: CleanSeg[] = [], sameSegs: CleanSeg[] = [];
  for (const o of allWires) {
    if (o.id === w.id || o.side !== face) continue;
    const oNet = wireNetName(an.check, an.unusableWires, o);
    const same = an.check.find(o.a) === myRoot || Boolean(myNet && oNet && myNet === oNet);
    const dst = same ? sameSegs : otherSegs;
    for (const sg of ptsToSegs(ctx.board, [o.a, ...(o.via ?? []), o.b])) dst.push(makeCleanSeg(sg));
    if (!same) { addBad(o.a); addBad(o.b); }
  }
  return { otherSegs, sameSegs, badHoles, badXY, threadHoles: new Set(an.threads.map(t => t.hole)) };
}

/** Deterministic multi-bend clean-route polish pass verified by analyze(). */
function localImprove(ctx: BoardCtx, initial: { plan: Plan; analysis: Analysis }, maxAnalyzeCalls: number): Plan {
  let curAdded = initial.plan.added.map(w => ({ ...w, ...(w.via ? { via: w.via.slice() } : {}) }));
  let curEval = initial;
  let analyzeCalls = 0;
  const baseErrorsCount = ctx.baseline.problems.filter(p => p.level === "error").length;

  const commitIfBetter = (nextAdded: Wire[]): "ok" | "turns" | "no" => {
    if (analyzeCalls >= maxAnalyzeCalls) return "no";
    analyzeCalls++;
    const nextEval = evaluatePlan(ctx, nextAdded, curEval.plan.strategy);
    const nextErrs = nextEval.analysis.problems.filter(p => p.level === "error").length;
    if (
      nextEval.plan.score.newErrors === 0 && nextErrs <= baseErrorsCount &&
      nextEval.plan.joined >= curEval.plan.joined && nextEval.plan.score.turns <= curEval.plan.score.turns &&
      nextEval.plan.score.warningScore < curEval.plan.score.warningScore && compareScore(nextEval.plan.score, curEval.plan.score) < 0
    ) {
      curAdded = nextAdded; curEval = nextEval; return "ok";
    }
    return nextEval.plan.score.turns > curEval.plan.score.turns ? "turns" : "no";
  };

  const otherSoftTurnFails: Record<Side, number> = { front: 0, back: 0 };
  for (let pass = 0; pass < 3 && analyzeCalls < maxAnalyzeCalls; pass++) {
    let improvedInPass = false;
    const tried = new Set<string>();
    while (analyzeCalls < maxAnalyzeCalls) {
      const an = curEval.analysis;
      const badWeight = new Map<string, number>(), curWarnWeight = new Map<string, number>(), overlapWires = new Set<string>();
      for (const p of an.problems) {
        const wt = p.level === "warn" ? (WARNING_WEIGHTS[p.code] ?? 0) : 0;
        if (!wt) continue;
        for (const wid of p.refs.wires) {
          if (p.code === "wire-overlap") overlapWires.add(wid);
          if (p.code === "wire-overlap" || p.code === "wire-cross" || p.code === "wire-over-joint" || p.code === "crowded-joint") {
            badWeight.set(wid, (badWeight.get(wid) ?? 0) + wt);
          }
          if (p.code === "wire-overlap" || p.code === "wire-cross" || p.code === "wire-over-joint" || p.code === "crowded-joint" || p.code === "solder-first" || p.code === "tight") {
            curWarnWeight.set(wid, (curWarnWeight.get(wid) ?? 0) + wt);
          }
        }
      }
      let bestIdx = -1, bestWt = 0, bestOv = false;
      for (let i = 0; i < curAdded.length; i++) {
        const w = curAdded[i];
        const wt = w.kind === "solder" || tried.has(w.id) ? 0 : (badWeight.get(w.id) ?? 0);
        const ov = overlapWires.has(w.id);
        if (wt > 0 && ((ov && !bestOv) || (ov === bestOv && wt > bestWt)) && parseHoleId(ctx.board, w.a) && parseHoleId(ctx.board, w.b)) {
          bestWt = wt; bestIdx = i; bestOv = ov;
        }
      }
      if (bestIdx < 0) break;

      const w = curAdded[bestIdx];
      tried.add(w.id);
      const threadWires = new Set(an.threads.flatMap(t => [t.front, t.back]));
      const otherFace: Side = w.side === "front" ? "back" : "front";
      const faces: Side[] = !threadWires.has(w.id) && ctx.hasPad(otherFace) && (ctx.plated || (!ctx.holeFace.has(w.a) && !ctx.holeFace.has(w.b)))
        ? [w.side, otherFace] : [w.side];
      const allWires = [...ctx.existingWires, ...curAdded];
      const baseWireWarn = curWarnWeight.get(w.id) ?? bestWt;
      const obsByFace = new Map<Side, CleanObstacles>(faces.map(f => [f, buildAnalysisObstacles(ctx, an, allWires, w, f)]));

      const candidates: { face: Side; pts: string[]; extraWarn: number; bends: number; len: number; softHits: number }[] = [];
      for (const avoidSoft of [true, false]) {
        if (candidates.length > 0) break;
        for (const f of faces) {
          if (!avoidSoft && f !== w.side && otherSoftTurnFails[f] >= 2) continue;
          const pts = findCleanPath(ctx, f, w.a, w.b, obsByFace.get(f)!, avoidSoft);
          if (!pts) continue;
          const softHits = avoidSoft ? 0 : countSoftBodyHits(ctx, f, pts);
          const tightHits = (ctx.tightHoles[f].has(w.a) ? 1 : 0) + (ctx.tightHoles[f].has(w.b) ? 1 : 0);
          const extraWarn = softHits * WARNING_WEIGHTS["solder-first"] + tightHits * WARNING_WEIGHTS["tight"];
          if (extraWarn >= baseWireWarn) continue;
          const bends = Math.max(0, pts.length - 2);
          const candW: Wire = { id: w.id, a: pts[0], b: pts[pts.length - 1], side: f, kind: "jumper", ...(bends > 0 ? { via: pts.slice(1, -1) } : {}) };
          candidates.push({ face: f, pts, extraWarn, bends, len: wirePathMm(ctx.board, candW), softHits });
        }
      }
      if (candidates.length === 0 && (bestOv || bestWt >= 12)) {
        const myNet = wireNetName(an.check, an.unusableWires, w);
        for (const f of faces) {
          if (pathHitsHardBody(ctx, f, [w.a]) || pathHitsHardBody(ctx, f, [w.b])) continue;
          const obs = obsByFace.get(f)!;
          const softModes = f === w.side || otherSoftTurnFails[f] < 2 ? [true, false] : [true];
          for (const avoidSoft of softModes) {
            const raw = routeOnFace(ctx, f, w.a, w.b, myNet, { avoidSoftBodies: avoidSoft, extraBlocked: obs.threadHoles, obs });
            if (!raw) continue;
            const pts = simplifyCollinear(ctx.board, raw), segs = ptsToSegs(ctx.board, pts);
            const candW: Wire = { id: w.id, a: pts[0], b: pts[pts.length - 1], side: f, kind: "jumper", ...(pts.length > 2 ? { via: pts.slice(1, -1) } : {}) };
            if (wireSig(candW) === wireSig(w)) continue;
            const softHits = countSoftBodyHits(ctx, f, pts);
            let estWarn = softHits * 6 + ((ctx.tightHoles[f].has(w.a) ? 1 : 0) + (ctx.tightHoles[f].has(w.b) ? 1 : 0)) * 4;
            for (const sg of segs) {
              for (const o of obs.sameSegs) if (segsShareRun(sg, o.seg, ctx.board.board.pitch_mm)) estWarn += 35;
              for (const o of obs.otherSegs) {
                if (segsShareRun(sg, o.seg, ctx.board.board.pitch_mm)) estWarn += 35;
                else if (distSegSeg(sg, o.seg) < CROSS_GAP) estWarn += 12;
              }
              for (const [jx, jy] of obs.badXY) if (distPtSeg(jx, jy, sg) <= JOINT_REACH + EPS) estWarn += 16;
            }
            if (estWarn > baseWireWarn - (bestOv || pass >= 1 ? 1 : 12)) continue;
            candidates.push({ face: f, pts, extraWarn: estWarn, bends: Math.max(0, pts.length - 2), len: wirePathMm(ctx.board, candW), softHits });
            if (estWarn === 0) break;
          }
        }
      }
      candidates.sort((a, b) => a.extraWarn - b.extraWarn || (a.face === w.side ? 0 : 1) - (b.face === w.side ? 0 : 1) || a.bends - b.bends || a.len - b.len);
      let committed = false;
      for (const cand of candidates) {
        if (analyzeCalls >= maxAnalyzeCalls) break;
        const nextAdded = curAdded.slice();
        nextAdded[bestIdx] = { id: w.id, a: cand.pts[0], b: cand.pts[cand.pts.length - 1], side: cand.face, kind: "jumper", ...(cand.pts.length > 2 ? { via: cand.pts.slice(1, -1) } : {}) };
        const res = commitIfBetter(nextAdded);
        if (res === "ok") { improvedInPass = true; committed = true; break; }
        if (res === "turns" && cand.face !== w.side && cand.softHits > 0) otherSoftTurnFails[cand.face]++;
      }
      // Spanning-tree edge reconnection: if fixed endpoints [w.a, w.b] stay warned on a 3+-pin net, try cleaner subtree pairs (u, v)
      if (!committed && analyzeCalls < maxAnalyzeCalls && !threadWires.has(w.id)) {
        const netName = wireNetName(an.check, an.unusableWires, w);
        if (netName && (ctx.board.nets[netName]?.length ?? 0) >= 3) {
          const without = [...ctx.existingWires, ...curAdded.filter((_, k) => k !== bestIdx)];
          const chkW = check(ctx.board, { ...ctx.layout, wires: without });
          const rA = chkW.find(w.a), rB = chkW.find(w.b);
          if (rA !== rB) {
            const sideA = new Set<string>(), sideB = new Set<string>();
            for (const p of ctx.board.nets[netName]) {
              const node = chkW.pinToNode.get(p);
              if (!node || node.includes(".")) continue;
              const r = chkW.find(node);
              if (r === rA) sideA.add(node); else if (r === rB) sideB.add(node);
            }
            for (const o of without) {
              for (const end of [o.a, o.b]) {
                if (!parseHoleId(ctx.board, end)) continue;
                const r = chkW.find(end);
                if (r === rA) sideA.add(end); else if (r === rB) sideB.add(end);
              }
            }
            const deg = new Map<string, number>();
            for (const o of without) {
              if (parseHoleId(ctx.board, o.a)) deg.set(`${o.side}|${o.a}`, (deg.get(`${o.side}|${o.a}`) ?? 0) + 1);
              if (parseHoleId(ctx.board, o.b)) deg.set(`${o.side}|${o.b}`, (deg.get(`${o.side}|${o.b}`) ?? 0) + 1);
            }
            const pairs: { u: string; v: string; d: number }[] = [];
            for (const u of sideA) {
              const uc = parseHoleId(ctx.board, u)!;
              for (const v of sideB) {
                if ((u === w.a && v === w.b) || (u === w.b && v === w.a)) continue;
                const vc = parseHoleId(ctx.board, v)!;
                pairs.push({ u, v, d: Math.hypot(uc[0] - vc[0], uc[1] - vc[1]) });
              }
            }
            pairs.sort((p, q) => p.d - q.d);
            let swapped = false, swapTries = 0;
            for (const { u, v } of pairs.slice(0, 6)) {
              if (swapped || swapTries >= 2 || analyzeCalls >= maxAnalyzeCalls) break;
              const fU = ctx.holeFace.get(u), fV = ctx.holeFace.get(v);
              if (fU && fV && fU !== fV && !ctx.plated) continue;
              const tryFaces: Side[] = ctx.plated ? (w.side === "back" ? ["back", "front"] : ["front", "back"]) : [fU ?? fV ?? w.side];
              for (const f of tryFaces) {
                if (swapTries >= 2 || analyzeCalls >= maxAnalyzeCalls) break;
                if (!ctx.hasPad(f) || (!ctx.plated && ((fU && fU !== f) || (fV && fV !== f)))) continue;
                if ((deg.get(`${f}|${u}`) ?? 0) >= 2 || (deg.get(`${f}|${v}`) ?? 0) >= 2) continue;
                const swapStub: Wire = { id: w.id, a: u, b: v, side: f, kind: "jumper" };
                const obs = buildAnalysisObstacles(ctx, an, allWires, swapStub, f);
                const allowSoft = baseWireWarn > 6 && (f === w.side || otherSoftTurnFails[f] < 2);
                const pts = findCleanPath(ctx, f, u, v, obs, true) ?? (allowSoft ? findCleanPath(ctx, f, u, v, obs, false) : null);
                if (!pts) continue;
                const softHits = countSoftBodyHits(ctx, f, pts);
                const extra = softHits * 6 + ((ctx.tightHoles[f].has(u) ? 1 : 0) + (ctx.tightHoles[f].has(v) ? 1 : 0)) * 4;
                if (extra >= baseWireWarn) continue;
                swapTries++;
                const nextAdded = curAdded.slice();
                nextAdded[bestIdx] = { id: w.id, a: pts[0], b: pts[pts.length - 1], side: f, kind: "jumper", ...(pts.length > 2 ? { via: pts.slice(1, -1) } : {}) };
                const res = commitIfBetter(nextAdded);
                if (res === "ok") { improvedInPass = true; swapped = true; break; }
                if (res === "turns" && f !== w.side && softHits > 0) otherSoftTurnFails[f]++;
              }
            }
          }
        }
      }
    }
    if (!improvedInPass && pass >= 1) break;
  }

  // Targeted post-cleanup: shift bridge holes on warned threads
  if (analyzeCalls < maxAnalyzeCalls) {
    const an2 = curEval.analysis;
    const badWires2 = new Set(an2.problems.filter(p => p.code === "wire-overlap" || p.code === "wire-cross" || p.code === "wire-over-joint").flatMap(p => p.refs.wires));
    for (const th of an2.threads) {
      if (analyzeCalls >= maxAnalyzeCalls || (!badWires2.has(th.front) && !badWires2.has(th.back))) continue;
      const fi = curAdded.findIndex(x => x.id === th.front), bi = curAdded.findIndex(x => x.id === th.back);
      const hCR = parseHoleId(ctx.board, th.hole);
      if (fi < 0 || bi < 0 || !hCR) continue;
      const wf = curAdded[fi], wb = curAdded[bi];
      const farF = wf.a === th.hole ? wf.b : wf.a, farB = wb.a === th.hole ? wb.b : wb.a;
      const allW = [...ctx.existingWires, ...curAdded];
      const usedH = new Set<string>([...ctx.allPinHoles, ...ctx.existingNonPinHoles]);
      for (const x of curAdded) {
        if (x.id === wf.id || x.id === wb.id) continue;
        const hs = x.kind === "solder" ? (trailPads(ctx.board, [x.a, ...(x.via ?? []), x.b]) ?? []) : [x.a, ...(x.via ?? []), x.b];
        for (const h of hs) if (parseHoleId(ctx.board, h)) usedH.add(h);
      }
      const obsF = buildAnalysisObstacles(ctx, an2, allW, wf, "front"), obsB = buildAnalysisObstacles(ctx, an2, allW, wb, "back");
      const legPen = (face: Side, pts: string[], obs: CleanObstacles) => {
        if (pathHitsHardBody(ctx, face, pts)) return 1e9;
        let pen = countSoftBodyHits(ctx, face, pts) * 6;
        for (const sg of ptsToSegs(ctx.board, pts)) {
          for (const o of obs.sameSegs) if (segsShareRun(sg, o.seg, ctx.board.board.pitch_mm)) pen += 35;
          for (const o of obs.otherSegs) {
            if (segsShareRun(sg, o.seg, ctx.board.board.pitch_mm)) pen += 35;
            else if (distSegSeg(sg, o.seg) < CROSS_GAP) pen += 12;
          }
          for (const [jx, jy] of obs.badXY) if (distPtSeg(jx, jy, sg) <= JOINT_REACH + EPS) pen += 16;
        }
        return pen;
      };
      const basePen = legPen("front", [wf.a, ...(wf.via ?? []), wf.b], obsF) + legPen("back", [wb.a, ...(wb.via ?? []), wb.b], obsB);
      let bestMove: { pen: number; next: Wire[] } | null = null;
      for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const nh = holeIdAt(ctx.board, hCR[0] + dc, hCR[1] + dr);
        if (!nh || usedH.has(nh) || ctx.hardBlocked.front.has(nh) || ctx.hardBlocked.back.has(nh)) continue;
        const pen = legPen("front", [farF, nh], obsF) + legPen("back", [nh, farB], obsB);
        if (pen < basePen && (!bestMove || pen < bestMove.pen)) {
          const next = curAdded.slice();
          next[fi] = { id: wf.id, a: farF, b: nh, side: "front", kind: "jumper" };
          next[bi] = { id: wb.id, a: nh, b: farB, side: "back", kind: "jumper" };
          bestMove = { pen, next };
        }
      }
      if (bestMove) commitIfBetter(bestMove.next);
    }
  }
  return curEval.plan;
}

function makeNetOrderings(ctx: BoardCtx): { name: string; order: string[] }[] {
  const entries = Object.entries(ctx.board.nets).map(([name, pins]) => {
    const coords = pins
      .map(p => ctx.usableChk.pinToNode.get(p))
      .filter((n): n is string => Boolean(n && !n.includes(".")))
      .map(n => parseHoleId(ctx.board, n)!)
      .filter(Boolean);
    const span = coords.length >= 2
      ? (Math.max(...coords.map(c => c[0])) - Math.min(...coords.map(c => c[0]))) +
        (Math.max(...coords.map(c => c[1])) - Math.min(...coords.map(c => c[1])))
      : 0;
    return { name, count: pins.length, span };
  });

  const spanAsc = entries.slice().sort((a, b) => a.span - b.span || a.name.localeCompare(b.name)).map(e => e.name);
  const spanDesc = entries.slice().sort((a, b) => b.span - a.span || a.name.localeCompare(b.name)).map(e => e.name);
  const pinAsc = entries.slice().sort((a, b) => a.count - b.count || a.span - b.span || a.name.localeCompare(b.name)).map(e => e.name);
  return [
    { name: "span-asc", order: spanAsc },
    { name: "span-desc", order: spanDesc },
    { name: "pin-asc", order: pinAsc },
  ];
}

function diagnoseUnjoined(ctx: BoardCtx, bestPlan: Plan | null): UnjoinedInfo[] {
  const wires = bestPlan ? bestPlan.wires : ctx.existingWires;
  const an = analyze(ctx.board, { ...ctx.layout, wires });
  const usedPlanHoles = new Set<string>(ctx.existingNonPinHoles);
  for (const w of wires) {
    const hs = w.kind === "solder" ? (trailPads(ctx.board, [w.a, ...(w.via ?? []), w.b]) ?? []) : [w.a, ...(w.via ?? []), w.b];
    for (const h of hs) if (parseHoleId(ctx.board, h)) usedPlanHoles.add(h);
  }
  const out: UnjoinedInfo[] = [];

  for (const ns of an.netStatus) {
    if (ns.state === "ok") continue;
    const placedPins = ns.pins.filter(p => an.check.pinToNode.has(p));
    const roots = new Set(placedPins.map(p => an.check.find(an.check.pinToNode.get(p)!)));
    if (roots.size < 2) continue;

    const onboardPlaced = placedPins.filter(p => !an.check.pinToNode.get(p)!.includes("."));
    const byRoot = new Map<string, string[]>();
    for (const p of onboardPlaced) {
      const r = an.check.find(an.check.pinToNode.get(p)!);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r)!.push(p);
    }
    const groups = [...byRoot.values()];
    const unjoinedPins = ns.missing.filter(p => an.check.pinToNode.has(p));
    let reason = `No clear way to finish ${ns.net}.`;

    if (groups.length >= 2) {
      const pA = groups[0][0], pB = groups[1][0];
      const hA = an.check.pinToNode.get(pA)!, hB = an.check.pinToNode.get(pB)!;
      const fA = ctx.holeFace.get(hA), fB = ctx.holeFace.get(hB);
      const partA = pA.split(".")[0], partB = pB.split(".")[0];

      if (fA && !ctx.hasPad(fA)) {
        reason = `The board has no pads on the ${fA} face.`;
      } else if (fB && !ctx.hasPad(fB)) {
        reason = `The board has no pads on the ${fB} face.`;
      } else if (fA && fB && fA !== fB) {
        let hasBridge = false;
        for (let r = 0; r < ctx.board.board.rows && !hasBridge; r++) {
          for (let c = 0; c < ctx.board.board.cols; c++) {
            const h = holeIdAt(ctx.board, c, r)!;
            if (!ctx.allPinHoles.has(h) && !usedPlanHoles.has(h) && !ctx.hardBlocked[fA].has(h) && !ctx.hardBlocked[fB].has(h)) {
              hasBridge = true;
              break;
            }
          }
        }
        reason = hasBridge
          ? `The way between ${pA} and ${pB} is blocked.`
          : "No free hole to cross between the front and back.";
      } else {
        const face: Side = fA ?? fB ?? "back";
        const hasFreeNeighbour = (hole: string): boolean => {
          const cr = parseHoleId(ctx.board, hole);
          if (!cr) return false;
          for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nh = holeIdAt(ctx.board, cr[0] + dc, cr[1] + dr);
            if (nh && !ctx.hardBlocked[face].has(nh)) return true;
          }
          return false;
        };
        if (!hasFreeNeighbour(hA)) {
          reason = `No free hole next to ${partA} on the ${face}.`;
        } else if (!hasFreeNeighbour(hB)) {
          reason = `No free hole next to ${partB} on the ${face}.`;
        } else {
          const blocker = findBlockingPart(ctx, face, hA, hB);
          if (blocker) {
            const label = ctx.board.parts[blocker]?.label ?? blocker;
            reason = `The way is blocked by ${label}.`;
          } else {
            reason = `No clear way on the ${face} between ${pA} and ${pB}.`;
          }
        }
      }
    }

    out.push({ net: ns.net, pins: unjoinedPins.length ? unjoinedPins : placedPins, reason });
  }
  return out;
}

function findBlockingPart(ctx: BoardCtx, face: Side, hA: string, hB: string): string | null {
  const hardParts = ctx.bodies[face].filter(b => b.hard);
  if (!hardParts.length) return null;
  const aCR = parseHoleId(ctx.board, hA), bCR = parseHoleId(ctx.board, hB);
  if (!aCR || !bCR) return null;
  const [ax, ay] = holeXY(ctx.board, aCR[0], aCR[1]);
  const [bx, by] = holeXY(ctx.board, bCR[0], bCR[1]);
  const own = ownPartsAtEnds(ctx, face, hA, hB);

  const hitting = hardParts.filter(b => !own.has(b.partId) && segHitsBox(b.box, ax, ay, bx, by));
  if (hitting.length === 1) return hitting[0].partId;

  for (const candidate of hitting.length ? hitting : hardParts) {
    if (own.has(candidate.partId)) continue;
    const saved = ctx.bodies[face];
    ctx.bodies[face] = saved.filter(b => b.partId !== candidate.partId);
    const p = routeOnFace(ctx, face, hA, hB, null, { avoidSoftBodies: false });
    ctx.bodies[face] = saved;
    if (p) return candidate.partId;
  }
  return hitting[0]?.partId ?? null;
}

function findTestedMove(ctx: BoardCtx, currentBest: Plan | null, unjoined: UnjoinedInfo[]): SuggestedMove | null {
  if (unjoined.length === 0) return null;
  const baselineJoined = currentBest?.joined ?? 0;
  const targetPlacedNets = Object.entries(ctx.board.nets).filter(([, pins]) =>
    pins.every(p => {
      const pid = p.split(".")[0];
      return ctx.board.parts[pid]?.kind === "offboard" || Boolean(ctx.layout.placed[pid]);
    }),
  ).length;

  const unjoinedPartIds = new Set(unjoined.flatMap(u => u.pins.map(p => p.split(".")[0])));
  const unlocked = Object.entries(ctx.layout.placed)
    .filter(([id, pl]) => ctx.board.parts[id]?.kind === "onboard" && pl.fitted !== true)
    .map(([id, pl]) => {
      const p = ctx.board.parts[id] as OnboardPart;
      const area = p.w * p.h;
      const small = p.pins.length <= 6 && area <= 12;
      const involved = unjoinedPartIds.has(id) ? 0 : 1;
      return { id, pl, p, area, small, involved };
    })
    .filter(x => x.small)
    .sort((a, b) => a.involved - b.involved || a.p.pins.length - b.p.pins.length || a.area - b.area || a.id.localeCompare(b.id));

  if (unlocked.length === 0) return null;

  const offsets: [number, number][] = [];
  for (let dist = 1; dist <= 3; dist++) {
    for (let dc = -dist; dc <= dist; dc++) {
      const drMag = dist - Math.abs(dc);
      for (const dr of drMag === 0 ? [0] : [-drMag, drMag]) offsets.push([dc, dr]);
    }
  }

  const wiredHoles = new Set<string>();
  for (const w of ctx.existingWires) {
    if (parseHoleId(ctx.board, w.a)) wiredHoles.add(w.a);
    if (parseHoleId(ctx.board, w.b)) wiredHoles.add(w.b);
  }

  let tries = 0;
  let bestMove: SuggestedMove | null = null;
  const { cols, rows, colLabels, rowLabels } = ctx.board.board;

  for (const cand of unlocked) {
    if (tries >= MAX_MOVE_TRIES) break;
    const curPins = pinCoords(ctx.board, cand.id, cand.pl);
    if (curPins.some(pc => pc.node && wiredHoles.has(pc.node))) continue;

    const baseC = typeof cand.pl.col === "number" ? cand.pl.col : colLabels.indexOf(String(cand.pl.col));
    const baseR = typeof cand.pl.row === "number" ? cand.pl.row : rowLabels.indexOf(String(cand.pl.row));
    const baseRot = ((cand.pl.rot ?? 0) % 360 + 360) % 360;

    const placements: { pl: Placement; moved: boolean; rotated: boolean; hole: string }[] = [];
    for (const dRot of [90, 180, 270]) {
      const rot = (baseRot + dRot) % 360;
      const hole = holeIdAt(ctx.board, baseC, baseR)!;
      placements.push({ pl: { ...cand.pl, rot }, moved: false, rotated: true, hole });
    }
    for (const [dc, dr] of offsets) {
      const nc = baseC + dc, nr = baseR + dr;
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const hole = holeIdAt(ctx.board, nc, nr)!;
      placements.push({ pl: { ...cand.pl, col: colLabels[nc], row: rowLabels[nr] }, moved: true, rotated: false, hole });
    }

    const otherPinHoles = new Set<string>();
    for (const [oid, opl] of Object.entries(ctx.layout.placed)) {
      if (oid === cand.id || ctx.board.parts[oid]?.kind !== "onboard") continue;
      for (const pc of pinCoords(ctx.board, oid, opl)) if (pc.node) otherPinHoles.add(pc.node);
    }

    for (const trial of placements) {
      if (tries >= MAX_MOVE_TRIES) break;
      const pcs = pinCoords(ctx.board, cand.id, trial.pl);
      if (pcs.some(pc => !pc.inBounds || !pc.node || otherPinHoles.has(pc.node))) continue;

      const movedLayout: Layout = { ...ctx.layout, placed: { ...ctx.layout.placed, [cand.id]: trial.pl }, wires: ctx.existingWires };
      const movedAn = analyze(ctx.board, movedLayout);
      if (countNewErrors(ctx, movedAn) > 0) continue;
      if (movedAn.problems.some(pr => (pr.level === "error" || pr.code === "body-overhang") && pr.items.includes(cand.id))) continue;

      tries++;
      const res = autowire(ctx.board, movedLayout, { fast: true, skipMoveSearch: true });
      const top = res.plans[0];
      if (!top || top.score.newErrors > 0 || top.joined <= baselineJoined) continue;

      const text = trial.moved && trial.rotated
        ? `Moving and turning ${cand.id} to ${trial.hole} would make room.`
        : trial.moved
          ? `Moving ${cand.id} to ${trial.hole} would make room.`
          : `Turning ${cand.id} would make room.`;

      const move: SuggestedMove = {
        partId: cand.id,
        label: cand.p.label,
        placement: trial.pl,
        targetHole: trial.hole,
        moved: trial.moved,
        rotated: trial.rotated,
        text,
        plan: top,
      };

      if (!bestMove || compareScore(top.score, bestMove.plan.score) < 0) bestMove = move;
      if (top.joined >= targetPlacedNets) {
        const polished = autowire(ctx.board, movedLayout, { skipMoveSearch: true }).plans[0];
        if (polished && polished.score.newErrors === 0 && polished.joined >= top.joined) {
          bestMove = { ...move, plan: polished };
        }
        return bestMove;
      }
    }
  }

  return bestMove;
}

function autowireStripboard(ctx: BoardCtx, opts: AutowireOptions): AutowireResult {
  const { board } = ctx;
  const existingCuts = [...new Set((ctx.layout.cuts ?? []).filter(h => parseHoleId(board, h) !== null))];
  const cuts = existingCuts.slice();
  const addedCuts: string[] = [];
  const cutSet = new Set<string>(cuts);
  const taken = new Set<string>([...ctx.allPinHoles, ...ctx.existingNonPinHoles, ...existingCuts]);

  // Resolve internal part.joined peer groups (e.g. Pico GND..GND 7) without uniting across uncut board strips
  const peerParent = new Map<string, string>();
  const findPeer = (ref: string): string => {
    let r = ref;
    while (peerParent.has(r) && peerParent.get(r) !== r) r = peerParent.get(r)!;
    return r;
  };
  for (const [id, part] of Object.entries(board.parts)) {
    if (!part.joined?.length) continue;
    for (const [pa, pb] of part.joined) {
      const ra = findPeer(`${id}.${pa}`), rb = findPeer(`${id}.${pb}`);
      if (ra !== rb) peerParent.set(ra, rb);
    }
  }
  const peerNet = new Map<string, string>();
  for (const [pinRef, netName] of ctx.pinToNet) peerNet.set(findPeer(pinRef), netName);
  const effectivePinNet = (pinRef: string): string | undefined => ctx.pinToNet.get(pinRef) ?? peerNet.get(findPeer(pinRef));

  // 1. Place track cuts between pins of different nets (or unused pins) sharing a strip row (Perfwright strip.mjs rule)
  const byRow = new Map<number, { c: number; h: string; own: string; networked: boolean }[]>();
  for (const [id, pl] of Object.entries(ctx.layout.placed)) {
    if (board.parts[id]?.kind !== "onboard") continue;
    for (const pc of pinCoords(board, id, pl)) {
      if (!pc.inBounds || !pc.node) continue;
      const net = effectivePinNet(pc.pinRef);
      const own = net ?? `#${findPeer(pc.pinRef)}`;
      if (!byRow.has(pc.r)) byRow.set(pc.r, []);
      byRow.get(pc.r)!.push({ c: pc.c, h: pc.node, own, networked: Boolean(net) });
    }
  }
  for (const [r, list] of byRow) {
    list.sort((a, b) => a.c - b.c);
    let room = list[0].c;
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i], gap = b.c - a.c - 1;
      if (a.own === b.own) { room += Math.max(0, gap); continue; }
      const free: number[] = [];
      let alreadyCut = false;
      for (let c = a.c + 1; c < b.c; c++) {
        const h = holeIdAt(board, c, r)!;
        if (cutSet.has(h)) alreadyCut = true;
        else if (!taken.has(h) && !ctx.hardBlocked.back.has(h)) free.push(c);
      }
      if (alreadyCut) {
        room = 0;
        for (let c = b.c - 1; c > a.c && !cutSet.has(holeIdAt(board, c, r)!); c--) room++;
        continue;
      }
      if (!free.length) { room = Math.max(0, gap); continue; }
      let k = i + 1;
      while (k < list.length && list[k].own === b.own) k++;
      const nextGap = k < list.length ? list[k].c - list[k - 1].c - 1 : board.board.cols - 1 - list[k - 1].c;
      const needsLeft = a.networked && room === 0;
      const needsRight = b.networked && nextGap < 2;
      let chosenC = needsLeft && !needsRight ? free[free.length - 1] : needsRight && !needsLeft ? free[0] : free[free.length >> 1];
      let a0 = i - 1; while (a0 > 0 && list[a0 - 1].own === a.own) a0--;
      const needJ = (x: typeof a, g0: number, g1: number) => x.networked && (board.nets[x.own] ?? []).some(p => !list.slice(g0, g1).some(q => q.h === ctx.baseline.check.pinToNode.get(p)));
      const ff = (c: number) => { const h = holeIdAt(board, c, r)!; return !taken.has(h) && !ctx.hardBlocked.front.has(h); };
      const hasFF = (c0: number, c1: number) => { for (let c = c0; c <= c1; c++) if (ff(c)) return true; return false; };
      const ok = (c: number) => {
        let l = !needJ(a, a0, i) || hasFF(a.c + 1, c - 1), rt = !needJ(b, i, k) || hasFF(c + 1, b.c - 1);
        for (let x = a.c - 1; !l && x >= 0 && !cutSet.has(holeIdAt(board, x, r)!); x--) if (ff(x)) l = true;
        for (let x = b.c + 1, end = k < list.length ? list[k - 1].c : board.board.cols; !rt && x < end && !cutSet.has(holeIdAt(board, x, r)!); x++) if (ff(x)) rt = true;
        return l && rt;
      };
      if (!ok(chosenC)) chosenC = free.filter(ok).sort((u, v) => Math.abs(u - chosenC) - Math.abs(v - chosenC))[0] ?? chosenC;
      const ch = holeIdAt(board, chosenC, r)!;
      cuts.push(ch);
      addedCuts.push(ch);
      cutSet.add(ch);
      taken.add(ch);
      room = b.c - chosenC - 1;
    }
  }

  // 2. Compute unbroken copper strip segments via stripSegments() (Perfwright copper.mjs) and route top-side jumpers between segments
  const segs = stripSegments(board, cuts);
  const segByHole = new Map<string, number>();
  const softFront = new Set<string>();
  const segFreeHoles = segs.map((s, si) => {
    const hs: { c: number; r: number; h: string; x: number; y: number }[] = [];
    for (let c = s.c0; c <= s.c1; c++) {
      const h = holeIdAt(board, c, s.r)!;
      segByHole.set(h, si);
      if (!taken.has(h) && !ctx.hardBlocked.front.has(h)) {
        const [x, y] = holeXY(board, c, s.r);
        hs.push({ c, r: s.r, h, x, y });
        if (ctx.bodies.front.some(b => !b.hard && underBox(b.box, x, y, PAD_R))) softFront.add(h);
      }
    }
    return hs;
  });

  const added: Wire[] = [];
  let seq = 1;
  const nextId = () => { while (ctx.usedWireIds.has(`aw${seq}`)) seq++; return `aw${seq++}`; };
  const frontSegs: { net: string; segs: Seg2[] }[] = [];
  const frontEnds = new Map<string, [number, number]>();
  const addFrontEnd = (h: string) => { const rc = parseHoleId(board, h); if (rc) frontEnds.set(h, holeXY(board, rc[0], rc[1])); };
  for (const w of ctx.existingWires) {
    if (w.side === "front") {
      const ws = ptsToSegs(board, [w.a, ...(w.via ?? []), w.b]);
      if (ws.length) frontSegs.push({ net: ctx.holeNet.get(w.a) ?? "#", segs: ws });
      addFrontEnd(w.a); addFrontEnd(w.b);
    }
  }

  const orderings = makeNetOrderings(ctx);
  const netOrder = orderings[0]?.order ?? Object.keys(board.nets);

  for (const net of netOrder) {
    const pins = board.nets[net] ?? [];
    const segIds = new Set<number>();
    const peerToSegs = new Map<string, number[]>();
    for (const [id, pl] of Object.entries(ctx.layout.placed)) {
      if (board.parts[id]?.kind !== "onboard") continue;
      for (const pc of pinCoords(board, id, pl)) {
        if (!pc.inBounds || !pc.node || effectivePinNet(pc.pinRef) !== net) continue;
        const si = segByHole.get(pc.node);
        if (si === undefined) continue;
        segIds.add(si);
        const pr = findPeer(pc.pinRef);
        if (!peerToSegs.has(pr)) peerToSegs.set(pr, []);
        peerToSegs.get(pr)!.push(si);
      }
    }
    const groups = [...segIds].map(si => new Set([si]));
    const mergeG = (s1: number, s2: number) => {
      const g1 = groups.find(g => g.has(s1)), g2 = groups.find(g => g.has(s2));
      if (g1 && g2 && g1 !== g2) { for (const x of g2) g1.add(x); groups.splice(groups.indexOf(g2), 1); }
    };
    for (const list of peerToSegs.values()) {
      for (let i = 1; i < list.length; i++) mergeG(list[0], list[i]);
    }
    for (const w of ctx.existingWires) {
      const s1 = segByHole.get(w.a), s2 = segByHole.get(w.b);
      if (s1 !== undefined && s2 !== undefined) mergeG(s1, s2);
    }

    const freeAt = (si: number) => segFreeHoles[si].filter(x => !taken.has(x.h) && !frontSegs.some(o => o.segs.some(sg => distPtSeg(x.x, x.y, sg) <= JOINT_REACH + EPS)));
    while (groups.length > 1) {
      let best: { cost: number; hA: string; hB: string; sA: number; sB: number; pts: string[] } | null = null;
      const first = groups[0];
      for (const otherG of groups.slice(1)) {
        for (const sA of first) {
          const freeA = freeAt(sA);
          if (!freeA.length) continue;
          for (const sB of otherG) {
            const freeB = freeAt(sB);
            if (!freeB.length) continue;
            for (const a of freeA) {
              for (const b of freeB) {
                const dx = Math.abs(a.c - b.c), dy = Math.abs(a.r - b.r);
                let cost = dy + dx * 1.6 + (dx > 0 ? 1.2 : 0) + (softFront.has(a.h) ? 8 : 0) + (softFront.has(b.h) ? 8 : 0);
                if (cost >= (best?.cost ?? Infinity)) continue;
                let pts: string[] | null = [a.h, b.h];
                const rawSeg = ptsToSegs(board, pts);
                const badXY = [...frontEnds].filter(([h]) => h !== a.h && h !== b.h).map(([, xy]) => xy);
                const badDirect = pathHitsHardBody(ctx, "front", pts)
                  || anySegSharesRun(rawSeg, frontSegs, board.board.pitch_mm)
                  || frontSegs.some(o => o.net !== net && rawSeg.some(sg1 => o.segs.some(sg2 => distSegSeg(sg1, sg2) < CROSS_GAP)))
                  || badXY.some(([jx, jy]) => rawSeg.some(sg => distPtSeg(jx, jy, sg) <= JOINT_REACH + EPS));
                if (badDirect) {
                  const otherSegs: CleanSeg[] = [], sameSegs: CleanSeg[] = [];
                  for (const o of frontSegs) for (const sg of o.segs) (o.net === net ? sameSegs : otherSegs).push(makeCleanSeg(sg));
                  const obs = { otherSegs, sameSegs, badHoles: taken, badXY, threadHoles: cutSet };
                  pts = findCleanPath(ctx, "front", a.h, b.h, obs, true) ?? findCleanPath(ctx, "front", a.h, b.h, obs, false);
                  if (!pts) continue;
                  cost += (pts.length - 2) * 2.5;
                }
                if (!best || cost < best.cost) best = { cost, hA: a.h, hB: b.h, sA, sB, pts };
              }
            }
          }
        }
      }
      if (!best) break;
      const via = best.pts.length > 2 ? best.pts.slice(1, -1) : undefined;
      added.push({ id: nextId(), a: best.hA, b: best.hB, side: "front", kind: "jumper", ...(via ? { via } : {}) });
      taken.add(best.hA); taken.add(best.hB);
      addFrontEnd(best.hA); addFrontEnd(best.hB);
      if (via) for (const v of via) taken.add(v);
      const wSegs = ptsToSegs(board, best.pts);
      if (wSegs.length) frontSegs.push({ net, segs: wSegs });
      mergeG(best.sA, best.sB);
    }

    // Off-board leads land on a free hole of the net's strip on the back face
    const offPins = pins.filter(p => { const d = p.indexOf("."); return d > 0 && board.parts[p.slice(0, d)]?.kind === "offboard"; });
    if (offPins.length > 0 && segIds.size > 0) {
      const candidateHole = [...segIds].flatMap(si => segFreeHoles[si]).find(x => !taken.has(x.h) && !ctx.hardBlocked.back.has(x.h));
      if (candidateHole) {
        for (const offPin of offPins) {
          added.push({ id: nextId(), a: candidateHole.h, b: offPin, side: "back", kind: "lead" });
        }
        taken.add(candidateHole.h);
      }
    }
  }

  opts.onProgress?.({ done: 1, total: 1, label: "Done" });
  const nextLayout: Layout = { placed: ctx.layout.placed, wires: [...ctx.existingWires, ...added], cuts };
  const an = analyze(board, nextLayout);
  const joined = an.netStatus.filter(n => n.state === "ok").length;
  const total = an.netStatus.length;
  const newErrors = countNewErrors(ctx, an);
  const warnings: Record<string, number> = {};
  let warningScore = 0;
  for (const p of an.problems) {
    if (p.level !== "warn") continue;
    warnings[p.code] = (warnings[p.code] ?? 0) + 1;
    warningScore += WARNING_WEIGHTS[p.code] ?? 0;
  }
  const turns = an.order.steps.filter(s => s.kind === "turn").length;
  const length = Math.round(added.reduce((s, w) => s + wirePathMm(board, w), 0) * 10) / 10;
  const plan: Plan = {
    wires: nextLayout.wires,
    added,
    cuts,
    addedCuts,
    joined,
    total,
    crossings: warnings["wire-cross"] ?? 0,
    pieces: added.length,
    length,
    turns,
    warnings,
    strategy: "stripboard",
    score: {
      joined,
      joinedPairs: joined,
      newErrors,
      turns,
      warningScore,
      benchCost: added.length * PIECE_BENCH_COST + length + addedCuts.length * 6,
    },
  };
  const baseJoined = ctx.baseline.netStatus.filter(n => n.state === "ok").length;
  const plans = (added.length > 0 || (addedCuts.length > 0 && joined > baseJoined)) && newErrors === 0 ? [plan] : [];
  const unjoined: UnjoinedInfo[] = an.netStatus
    .filter(ns => ns.state === "short" || (ns.state !== "ok" && new Set(ns.pins.filter(p => an.check.pinToNode.has(p)).map(p => an.check.find(an.check.pinToNode.get(p)!))).size >= 2))
    .map(ns => ({
      net: ns.net,
      pins: ns.state === "short" ? (ns.missing.length ? ns.missing : ns.pins) : ns.missing.filter(p => an.check.pinToNode.has(p)),
      reason: ns.state === "short"
        ? `Shorted with ${ns.shortedWith.join(", ")} (leave at least one free hole between pins on the same strip row so the strip can be cut).`
        : `No free hole on the strip to place a jumper for ${ns.net}.`,
    }));
  return { plans, unplacedParts: ctx.unplacedParts, unjoined, suggestedMove: null };
}

export function autowire(board: Board, layout: Layout, opts: AutowireOptions = {}): AutowireResult {
  const ctx = buildCtx(board, layout);
  if (isStripboard(board)) return autowireStripboard(ctx, opts);
  const netCount = Object.keys(board.nets).length;

  const placedTodo = ctx.baseline.netStatus.some(ns => {
    if (ns.state === "ok") return false;
    const placedPins = ns.pins.filter(p => ctx.usableChk.pinToNode.has(p));
    const roots = new Set(placedPins.map(p => ctx.usableChk.find(ctx.usableChk.pinToNode.get(p)!)));
    return roots.size >= 2;
  });

  if (netCount === 0 || !placedTodo) {
    return {
      plans: [],
      unplacedParts: ctx.unplacedParts,
      unjoined: [],
      suggestedMove: null,
    };
  }

  const orderings = makeNetOrderings(ctx);
  const defaultOrder = orderings[0].order;
  const candidates: { plan: Plan; analysis: Analysis }[] = [];
  const seenSig = new Set<string>();

  const baseJoined = ctx.baseline.netStatus.filter(n => n.state === "ok").length;
  const baseErrCount = ctx.baseline.problems.filter(p => p.level === "error").length;

  const record = (added: Wire[], strategy: string) => {
    const key = added.map(wireSig).sort().join(";");
    if (seenSig.has(key)) return;
    seenSig.add(key);
    let ev = evaluatePlan(ctx, added, strategy);
    // A crowded board can leave a few wires that Check rejects. Drop only those and keep the rest:
    // a plan that joins most of the board beats no plan at all.
    const baseErrors = new Set(ctx.baseline.problems.filter(p => p.level === "error").map(p => p.text));
    for (let pass = 0; pass < 8 && ev.plan.score.newErrors > 0; pass++) {
      const ids = new Set(added.map(w => w.id));
      const bad = new Set(ev.analysis.problems.filter(p => p.level === "error" && !baseErrors.has(p.text)).flatMap(p => p.items).filter(id => ids.has(id)));
      if (bad.size === 0) break;
      added = added.filter(w => !bad.has(w.id));
      ev = evaluatePlan(ctx, added, strategy);
    }
    const errCount = ev.analysis.problems.filter(p => p.level === "error").length;
    if (ev.plan.score.newErrors === 0 && errCount <= baseErrCount && ev.plan.joined >= baseJoined && added.length > 0) candidates.push(ev);
  };

  interface Job { label: string; run: () => void }
  const jobs: Job[] = [];

  // Family 1: Straight insulated wires (direct MST + degree-limited chain) across net orderings
  for (const ord of opts.fast ? orderings.slice(0, 1) : [orderings[0], orderings[1]]) {
    jobs.push({
      label: `Straight wires (${ord.name})`,
      run: () => {
        const edges = buildTreeRawEdges(ctx, ord.order, { limitDegree: false, wantShortSolder: false, maxSolderPads: 0 });
        record(applyPerfboardLayer(ctx, edges, ord.order, { allowSolderTrails: false, maxSolderPads: 0, preferDirect: true }), `straight-${ord.name}`);
      },
    });
  }
  for (const ord of opts.fast ? orderings.slice(0, 1) : [orderings[0], orderings[2]]) {
    jobs.push({
      label: `Chained wires (${ord.name})`,
      run: () => {
        const edges = buildTreeRawEdges(ctx, ord.order, { limitDegree: true, wantShortSolder: false, maxSolderPads: 0 });
        record(applyPerfboardLayer(ctx, edges, ord.order, { allowSolderTrails: false, maxSolderPads: 0, preferDirect: true }), `chain-${ord.name}`);
      },
    });
  }

  // Family 2: Mixed (short trails where short, chained/straight wires else)
  for (const ord of opts.fast ? orderings.slice(0, 1) : [orderings[0], orderings[1]]) {
    jobs.push({
      label: `Mixed trails and wires (${ord.name})`,
      run: () => {
        const edges = buildTreeRawEdges(ctx, ord.order, { limitDegree: true, wantShortSolder: true, maxSolderPads: MAX_SOLDER_TRAIL_PADS });
        record(applyPerfboardLayer(ctx, edges, ord.order, { allowSolderTrails: true, maxSolderPads: MAX_SOLDER_TRAIL_PADS, preferDirect: true }), `mixed-${ord.name}`);
      },
    });
  }

  // Family 3: Perfwright solder-trail router (run only if cheap families leave unjoined nets,
  // dangling ends, or dense crossings/over-joints >= max(8, 0.6 * wires))
  const pwJobs: Job[] = [];
  const pwProfiles: PerfwrightProfile[] = opts.fast ? ["traces"] : ["traces", "balanced"];
  for (const profile of pwProfiles) {
    pwJobs.push({
      label: `Perfwright (${profile})`,
      run: () => {
        const pw = runPerfwrightRouter(board, ctx.layout, { profile, netOrder: defaultOrder });
        const edges = collapseRelays(ctx, pw.wires);
        record(
          applyPerfboardLayer(ctx, edges, defaultOrder, { allowSolderTrails: true, maxSolderPads: MAX_SOLDER_TRAIL_PADS, preferDirect: false }),
          `perfwright-${profile}`,
        );
        if (!opts.fast && profile === "traces") {
          record(
            applyPerfboardLayer(ctx, edges, defaultOrder, { allowSolderTrails: false, maxSolderPads: 0, preferDirect: false }),
            "perfwright-wires",
          );
        }
      },
    });
  }

  const targetPlacedNets = Object.entries(board.nets).filter(([, pins]) =>
    pins.every(p => {
      const pid = p.split(".")[0];
      return board.parts[pid]?.kind === "offboard" || Boolean(ctx.layout.placed[pid]);
    }),
  ).length;

  let totalSteps = jobs.length + pwJobs.length + (opts.fast ? 0 : LOCAL_IMPROVE_CANDIDATES);
  let step = 0;
  for (const job of jobs) {
    opts.onProgress?.({ done: step, total: totalSteps, label: job.label });
    job.run();
    step++;
  }

  candidates.sort((a, b) => compareScore(a.plan.score, b.plan.score));
  const polishedBySig = new Map<string, Plan>();
  const polishCand = (cand: { plan: Plan; analysis: Analysis }, primary: boolean): Plan => {
    const sig = cand.plan.added.map(wireSig).sort().join(";");
    const hit = polishedBySig.get(sig);
    if (hit) return hit;
    const baseBudget = Math.min(64, Math.max(24, cand.plan.added.length));
    const budget = cand.plan.score.warningScore === 0 ? 0 : primary ? baseBudget : Math.ceil(baseBudget / 3);
    const out = budget > 0 ? localImprove(ctx, cand, budget) : cand.plan;
    polishedBySig.set(sig, out);
    return out;
  };

  let bestCheap = candidates[0]?.plan;
  if (!opts.fast && candidates[0] && bestCheap && bestCheap.joined >= targetPlacedNets && bestCheap.score.warningScore > 0) {
    bestCheap = polishCand(candidates[0], true);
  }
  const cheapBad = bestCheap ? (bestCheap.warnings["wire-cross"] ?? 0) + (bestCheap.warnings["wire-over-joint"] ?? 0) + (bestCheap.warnings["wire-overlap"] ?? 0) : Infinity;
  const needPerfwright =
    !bestCheap ||
    bestCheap.joined < targetPlacedNets ||
    (bestCheap.warnings["dangling-end"] ?? 0) > 0 ||
    (bestCheap.warnings["wire-overlap"] ?? 0) > 0 ||
    cheapBad >= Math.max(6, Math.ceil(bestCheap.added.length * 0.25));

  if (needPerfwright) {
    for (const job of pwJobs) {
      opts.onProgress?.({ done: step, total: totalSteps, label: job.label });
      job.run();
      step++;
    }
    candidates.sort((a, b) => compareScore(a.plan.score, b.plan.score));
  } else {
    totalSteps -= pwJobs.length;
  }

  const isCleanAlt = (p: Plan, bestJoined: number) =>
    p.joined >= bestJoined && (p.warnings["dangling-end"] ?? 0) === 0;
  const finalPlans: Plan[] = [];
  if (opts.fast) {
    for (const c of candidates) {
      if (finalPlans.length >= 3) break;
      if (finalPlans.length > 0 && !isCleanAlt(c.plan, finalPlans[0].joined)) continue;
      if (finalPlans.every(p => plansReallyDifferent(p, c.plan))) finalPlans.push(c.plan);
    }
  } else {
    const bestJoined0 = Math.max(candidates[0]?.plan.joined ?? 0, bestCheap?.joined ?? 0);
    const toPolish: { plan: Plan; analysis: Analysis }[] = [];
    for (const c of candidates) {
      if (toPolish.length >= LOCAL_IMPROVE_CANDIDATES) break;
      if (toPolish.length > 0 && !isCleanAlt(c.plan, bestJoined0)) continue;
      if (toPolish.length === 0 || toPolish.every(x => planDistance(x.plan, c.plan) >= 0.12)) {
        toPolish.push(c);
      }
    }
    const polished: Plan[] = bestCheap ? [bestCheap] : [];
    for (let ci = 0; ci < toPolish.length; ci++) {
      opts.onProgress?.({ done: step, total: totalSteps, label: "Tidying wires" });
      polished.push(polishCand(toPolish[ci], ci === 0 || (needPerfwright && ci === 1)));
      step++;
    }
    const pool = [...polished, ...candidates.map(c => c.plan)].sort((a, b) => compareScore(a.score, b.score));
    for (const p of pool) {
      if (finalPlans.length >= 3) break;
      if (finalPlans.length > 0 && !isCleanAlt(p, finalPlans[0].joined)) continue;
      if (finalPlans.every(chosen => plansReallyDifferent(chosen, p))) finalPlans.push(p);
    }
  }

  opts.onProgress?.({ done: totalSteps, total: totalSteps, label: "Done" });

  const best = finalPlans[0] ?? null;
  const unjoined = diagnoseUnjoined(ctx, best);
  const suggestedMove = !opts.skipMoveSearch && unjoined.length > 0
    ? findTestedMove(ctx, best, unjoined)
    : null;

  return {
    plans: finalPlans,
    unplacedParts: ctx.unplacedParts,
    unjoined,
    suggestedMove,
  };
}
