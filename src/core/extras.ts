// What the 3D app knows beyond the 2D planner's board file: physical sizes, how a part is mounted, which faces have pads.
// It lives in a sidecar (public/boards/<name>.3d.json) because the board file belongs to the 2D planner.
import { colIndexOf, holeXY, parseHoleId, rotateLocal, rowIndexOf } from "./board.ts";
import type { Board, Layout, OnboardPart, Part, Placement, Side } from "./types.ts";

export interface PartExtras {
  size_mm?: [number, number, number];   // body [w, l, h] in the part's own frame: w along its +x, l along its y, h off the board
  pin1_at_mm?: [number, number];        // pin 1 from the body's centre, own frame, +y UP (the case generator's convention)
  standoff_mm?: number;                 // gap between the board face and the body's underside
  mount?: "tht" | "smd";                // tht: pins go through, joints are on the FAR face. smd: joints on the part's own face
  protrude_mm?: number;                 // how far a tht pin sticks out of the far face
  screen_turn?: 0 | 90 | 180 | 270;      // a screen's picture, turned clockwise from the part's own up
  guess?: boolean;                      // sizes not measured on the real part yet
  case?: Record<string, unknown>;       // case-generator keys, carried through untouched
}
export interface BoardExtras {
  board?: { size_mm?: [number, number]; thickness_mm?: number; pads?: "both" | Side; plated?: boolean; silkscreen?: "both" | Side | "none"; flip?: "page" | "end" };
  parts?: Record<string, PartExtras>;
}

/** A part that is not in holes but stuck to the board (hot glue, tape). Its pins stay on leads; only its body has a place.
 *  at: the hole under the body's centre. lift_mm: gap under it (default GLUE_LIFT_MM), or the height of the part it is stuck on top of. */
export interface Glued { side: Side; at: string; rot?: number; lift_mm?: number }
export const GLUE_LIFT_MM = 2;                                        // clears soldered joints (1.5 mm) and wires underneath
export const GLUED_DEFAULT_SIZE_MM: [number, number, number] = [12, 12, 6];
export const gluedOf = (p: Part | undefined): Glued | null => {
  const g = p?.kind === "offboard" ? (p as { glued?: Glued }).glued : undefined;
  return g && typeof g === "object" && (g.side === "front" || g.side === "back") && typeof g.at === "string" ? g : null;
};

/** Off-board part whose pins are extra solder pads physically on another part. */
export interface PadsOf { pads_of?: string }
const rawPadsOf = (p: Part | undefined): string | null =>
  p?.kind === "offboard" && typeof (p as PadsOf).pads_of === "string" && (p as PadsOf).pads_of!.trim() ? (p as PadsOf).pads_of! : null;
export const padsOwner = (board: Board, partId: string): string | null => {
  const owner = rawPadsOf(board.parts[partId]);
  return owner && owner !== partId && Object.hasOwn(board.parts, owner) && !rawPadsOf(board.parts[owner]) ? owner : null;
};

/** Off-board part ids that are truly loose on leads (neither glued to the board nor extra pads of another part). */
export const looseOffboardIds = (board: Board): string[] =>
  Object.entries(board.parts).filter(([id, p]) => p.kind === "offboard" && !gluedOf(p) && !padsOwner(board, id)).map(([id]) => id);

export const DEFAULTS = { thickness_mm: 1.6, height_mm: 3, standoff_mm: 0, protrude_mm: 1.5, mount: "tht" as const, pads: "both" as const };

/** Merge the sidecar into the board in place: board-level keys onto board.board, per-part keys onto each part. Unknown part ids throw. */
export function applyExtras(board: Board, extras: BoardExtras): Board {
  Object.assign(board.board, extras.board ?? {});
  for (const [id, x] of Object.entries(extras.parts ?? {})) {
    if (!board.parts[id]) throw new Error(`extras: no part "${id}" in board ${board.name}`);
    Object.assign(board.parts[id], x);
  }
  return board;
}

export const partX = <P extends Part>(p: P) => p as P & PartExtras;
/** Height (mm) between the board face and an onboard part's body underside (shared by 3D drawing, collision boxes, reach check, Try it, access, and autowire). */
export const partStandoffMm = (part: OnboardPart): number => partX(part).standoff_mm ?? part.standoff_mm ?? DEFAULTS.standoff_mm;
export const thickness = (b: Board) => b.board.thickness_mm ?? DEFAULTS.thickness_mm;
/** The face a part's solder joints are on. */
export const jointFace = (p: OnboardPart, side: Side): Side => (partX(p).mount ?? DEFAULTS.mount) === "smd" ? side : side === "front" ? "back" : "front";

export interface BodyBox { cx: number; cy: number; w: number; l: number; z0: number; z1: number; side: Side }

/** A placed part's body as a box in the board frame (mm; origin hole 01/A, front face z = 0, +z out of the front). w is along board x, l along board y, after rot. */
export function bodyBoxMm(board: Board, partId: string, pl: Placement): BodyBox {
  const part = board.parts[partId];
  if (!part || part.kind !== "onboard") throw new Error(`bodyBoxMm: ${partId} is not an onboard part`);
  const x = partX(part), p = board.board.pitch_mm, holes = part.body ?? { w: part.w, h: part.h };
  const [w, l, h] = x.size_mm ?? [holes.w * p, holes.h * p, part.height_mm ?? DEFAULTS.height_mm];
  // body centre from pin 1 in the own frame used by footprints (+y DOWN): pin1_at_mm is the reverse vector with +y up
  const own = x.pin1_at_mm ? [-x.pin1_at_mm[0], x.pin1_at_mm[1]] : [(holes.w - 1) / 2 * p, (holes.h - 1) / 2 * p];
  const rot = ((pl.rot ?? 0) % 360 + 360) % 360;
  let [rx, ry] = rotateLocal(own[0], own[1], rot);
  if (pl.side === "back") rx = -rx;
  const [cx, cy] = holeXY(board, colIndexOf(board, pl.col) + rx / p, rowIndexOf(board, pl.row) + ry / p);
  const turned = rot === 90 || rot === 270, so = partStandoffMm(part), t = thickness(board);
  return { cx, cy, w: turned ? l : w, l: turned ? w : l, side: pl.side, ...(pl.side === "front" ? { z0: so, z1: so + h } : { z0: -(t + so + h), z1: -(t + so) }) };
}

export const boardX = (b: Board) => b.board as Board["board"] & NonNullable<BoardExtras["board"]>;
/** z of a face in the board frame, and the direction pointing away from the board on that face. */
export const faceZ = (b: Board, face: Side) => face === "front" ? 0 : -thickness(b);
export const outward = (face: Side) => face === "front" ? 1 : -1;

export interface BoardRect { x0: number; y0: number; x1: number; y1: number }

/** Board outline in the board frame (mm), centred on the hole grid. */
export function boardRectMm(board: Board): BoardRect {
  const bx = boardX(board), { cols, rows, pitch_mm: p } = bx;
  const [hx0, hy1] = holeXY(board, 0, 0);
  const [hx1, hy0] = holeXY(board, cols - 1, rows - 1);
  const gx = (hx0 + hx1) / 2, gy = (hy0 + hy1) / 2;
  const [sx, sy] = bx.size_mm ? [bx.size_mm[0], bx.size_mm[1]] : [(cols - 1 + 3.2) * p, (rows - 1 + 3.2) * p];
  return { x0: gx - sx / 2, y0: gy - sy / 2, x1: gx + sx / 2, y1: gy + sy / 2 };
}

export const MAX_BOARD_TEX_PX = 4096;

/** Adaptive canvas density so neither side exceeds maxPx while small boards keep basePxPerMm. */
export function boardTextureSize(sizeX: number, sizeY: number, basePxPerMm = 24, maxPx = MAX_BOARD_TEX_PX): { pxPerMm: number; w: number; h: number } {
  const pxPerMm = Math.min(basePxPerMm, maxPx / Math.max(sizeX, sizeY, 1e-6));
  return { pxPerMm, w: Math.min(maxPx, Math.round(sizeX * pxPerMm)), h: Math.min(maxPx, Math.round(sizeY * pxPerMm)) };
}

/** Body of a glued part, same shape as bodyBoxMm. null when the part is not glued or its hole is not on this board. */
export function gluedBoxMm(board: Board, partId: string): BodyBox | null {
  const part = board.parts[partId], g = gluedOf(part), rc = g ? parseHoleId(board, g.at) : null;
  if (!part || !g || !rc) return null;
  const [w, l, h] = partX(part).size_mm ?? GLUED_DEFAULT_SIZE_MM, turned = (((g.rot ?? 0) % 180) + 180) % 180 === 90;
  const [cx, cy] = holeXY(board, rc[0], rc[1]), lift = g.lift_mm ?? GLUE_LIFT_MM, t = thickness(board);
  return { cx, cy, w: turned ? l : w, l: turned ? w : l, side: g.side, ...(g.side === "front" ? { z0: lift, z1: lift + h } : { z0: -(t + lift + h), z1: -(t + lift) }) };
}

export interface PadsLayout { ownerId: string; side: Side; z: number; pads: { pin: string; ref: string; x: number; y: number }[]; box: BodyBox }

/** Positions of an unglued pads_of part's solder pads on its owner's outer face, spread along the edge farthest from pin 1. */
export function padsLayoutMm(board: Board, layout: Layout, partId: string): PadsLayout | null {
  const part = board.parts[partId], ownerId = padsOwner(board, partId);
  if (!part || part.kind !== "offboard" || !ownerId || gluedOf(part)) return null;
  const owner = board.parts[ownerId], pl = layout.placed[ownerId];
  const ob = owner?.kind === "onboard" ? (pl ? bodyBoxMm(board, ownerId, pl) : null) : gluedBoxMm(board, ownerId);
  if (!ob) return null;
  const out = outward(ob.side), z = out > 0 ? Math.max(ob.z0, ob.z1) : Math.min(ob.z0, ob.z1);
  const p1 = owner?.kind === "onboard" && pl ? holeXY(board, colIndexOf(board, pl.col), rowIndexOf(board, pl.row)) : null;
  const dx = p1 ? p1[0] - ob.cx : 0, dy = p1 ? p1[1] - ob.cy : 0, hasDir = Math.abs(dx) > 1e-3 || Math.abs(dy) > 1e-3;
  const alongY = hasDir ? Math.abs(dx) / Math.max(1e-3, ob.w) >= Math.abs(dy) / Math.max(1e-3, ob.l) : ob.l > ob.w;
  const n = part.pins.length, edgeLen = alongY ? ob.l : ob.w, across = alongY ? ob.w : ob.l;
  const edgeMargin = Math.min(1.6, across * 0.45), endMargin = Math.min(1.6, edgeLen * 0.35);
  const step = n > 1 ? Math.min(board.board.pitch_mm, Math.max(0, edgeLen - 2 * endMargin) / (n - 1)) : 0;
  const shift = hasDir ? -Math.sign((alongY ? dx : dy) || 1) * Math.max(0, across / 2 - edgeMargin) : 0;
  const pads = part.pins.map((pin, i) => {
    const t = (i - (n - 1) / 2) * step;
    return { pin, ref: `${partId}.${pin}`, x: ob.cx + (alongY ? shift : t), y: ob.cy + (alongY ? t : shift) };
  });
  const span = n > 1 ? (n - 1) * step + 1.6 : 1.6;
  const box: BodyBox = { cx: ob.cx + (alongY ? shift : 0), cy: ob.cy + (alongY ? 0 : shift), w: alongY ? 1.6 : span, l: alongY ? span : 1.6, z0: out > 0 ? z : z - 0.24, z1: out > 0 ? z + 0.24 : z, side: ob.side };
  return { ownerId, side: ob.side, z, pads, box };
}

/** Clockwise degrees a display picture turns on its glass (shared by Try 3D and agent facing). */
export function displayTurn(part: Part | undefined, gw: number, gl: number, isDigits: boolean): 0 | 90 | 180 | 270 {
  return (part ? partX(part).screen_turn : undefined) ?? (isDigits && gl > gw ? 90 : 0);
}
