import * as THREE from 'three';
import type { ContextActions, ToolName } from './bar.ts';
import type { BoardMeshResult } from './boardMesh.ts';
import { camera, orbit } from './camera.ts';
import { type Problem, glueLiftMm, validateLayout } from './core/access.ts';
import { colIndexOf, defaultLayout, holeIdAt, holeXY, makeLayout, nearestHole, parseHoleId, pinCoords, pinCoordsAt, rowIndexOf } from './core/board.ts';
import {
  type MergePromptInfo,
  addPinsToNet,
  connectPins,
  createNetFromPins,
  mergeNets,
  mergePrompt,
  removeNet,
  removePin,
  renameNet,
} from './core/connect.ts';
import { type Glued, faceZ, gluedBoxMm, gluedOf, outward, padsOwner } from './core/extras.ts';
import { applyPartSpread } from './core/shelf.ts';
import type { Board, BoardGeom, Layout, Part, Placement, Side, Wire } from './core/types.ts';
import { problemTitle } from './panels.ts';
import { type PartsMeshResult, buildGhostBox, buildGhostPart } from './partMesh.ts';
import { isAutosavePaused } from './store.ts';
import { type ViewName, cssVar, disposeObject, draw, facingSide, restoreOrbitForView } from './view.ts';
import type { CheckResult, WiresMeshResult } from './wireMesh.ts';

const MAX_HISTORY = 300;
export const STORAGE_PREFIX = 'perfboard3d:';
export const layoutKey = (board: Board) => STORAGE_PREFIX + board.name + (board.rev ? ':' + board.rev : '');
const DRAG_THRESHOLD_PX = 4;
const TOUCH_SLOP_PX = 10;
const TOUCH_HOLD_MS = 350;
const WIRE_TOUCH_PICK_PX = 12;
const WIRE_MOUSE_PICK_PX = 5;
const PIN_TOUCH_PICK_PX = 24;
const PIN_MOUSE_PICK_PX = 14;
const POST_HIT_RADIUS_MM = 1.15;
const MAX_BENDS = 16;
const pointerSlop = (e: PointerEvent) => (e.pointerType === 'touch' ? TOUCH_SLOP_PX : DRAG_THRESHOLD_PX);

let lastPointerTouch: boolean | null = null;
let storageOk = true;
let saveFailedBubbleShown = false;
export const isLastPointerTouch = () => lastPointerTouch === true;
export const isStorageOk = () => storageOk;
export const setStorageOk = (ok: boolean) => { storageOk = ok; };
const isUsingTouch = () => lastPointerTouch ?? window.matchMedia('(pointer: coarse)').matches;
const pickText = (mouse: string, touch: string) => (isUsingTouch() ? touch : mouse);

export function readyStat(): string {
  return '';
}

const FITTED_MSG = 'Already soldered. Untick that in Place to change it.';

function partSelectedStat(pl: Placement, touch = isUsingTouch(), viewedFace: Side = facingSide()): string {
  if (pl.fitted === true) return FITTED_MSG;
  if (pl.side !== viewedFace) return `This part is on the ${pl.side}.`;
  return touch ? 'Press and hold to move it.' : '';
}

function isTinyHoles(): boolean {
  return Boolean(host?.getHolePitchPx && host.getHolePitchPx() < 16);
}

function allPlacedOnFront(): boolean {
  if (!host) return false;
  const placed = Object.entries(host.getLayout().placed).filter(([id]) => host!.board.parts[id]?.kind === 'onboard');
  return placed.length > 0 && placed.every(([, pl]) => pl.side === 'front');
}

export interface HistorySnapshot {
  placed: Record<string, Placement>;
  wires: Wire[];
  cuts?: string[];
  parts?: Record<string, Part>;
  nets?: Record<string, string[]>;
  board?: BoardGeom;
}

export interface EditHost {
  board: Board; boardMesh: BoardMeshResult; rootGroup: THREE.Group; canvas: HTMLCanvasElement; statEl: HTMLElement;
  isProject?: boolean;
  getLayout: () => Layout; getCheck: () => CheckResult | null; getPartsMesh: () => PartsMeshResult | null;
  getWiresMesh: () => WiresMeshResult | null; getProblems: () => Problem[]; getXray: () => boolean; isReady: () => boolean;
  isPanelVisible: () => boolean;
  getHolePitchPx?: () => number;
  applyLayout: (layout: Layout, onCommit?: () => void) => boolean;
  applySnapshot?: (snap: HistorySnapshot, onCommit?: () => void) => boolean;
  saveState?: (layout: Layout) => boolean;
  onExportProject?: () => void;
  onImportProject?: (parsed: unknown, fileName: string) => boolean | Promise<boolean>;
  updateHighlightAndPanels: () => void; syncBar: () => void;
  onView: (name: ViewName) => void; onFlipView: () => void; onXray: () => void; onLabels: () => void; onAirwires: () => void; onTogglePhoto: () => void; onHelp: () => void; clearNetSelection: () => void;
  isBuildMode: () => boolean; onToggleBuild: () => void; onExitBuild: () => void; onBuildStep: (delta: -1 | 1) => void;
  isCaseMode?: () => boolean;
  isTryMode?: () => boolean;
  getCasePickMeshes?: () => THREE.Object3D[];
  onCaseTapPart?: (partId: string) => void;
  onPullStage?: (stage: 'place' | 'wire' | 'check' | 'try' | 'build' | 'case') => void;
  onPlacingDone?: () => void;
  onUserAction?: () => void;
  onCancelAutowire?: () => boolean;
}

type HoleHit = { c: number; r: number; id: string; x: number; y: number };
type DragState = {
  partId: string; origC: number; origR: number; grabDC: number; grabDR: number; startX: number; startY: number;
  active: boolean; wrongFace: boolean; currHole: HoleHit | null; oobMsg: string | null;
  isTouch: boolean; pointerId: number;
};
type PendingHold = {
  pointerId: number; partId: string; origC: number; origR: number; startX: number; startY: number;
  lastX: number; lastY: number; timer: number;
};
type PendingPlace = { hole: HoleHit; face: Side };
type TouchTap = {
  pointerId: number; camPos: THREE.Vector3; target: THREE.Vector3; face: Side;
  placeHole: HoleHit | null; wireTarget: string | null; connectPin: string | null;
  pick: { kind: 'part' | 'wire' | 'offboard'; id: string } | { kind: 'board' } | null;
};
type PinHit = { pinRef: string; node: string; hole: HoleHit | null; worldPos: THREE.Vector3 };

let host: EditHost | null = null;
let history: string[] = [], historyIndex = -1;
let tool: ToolName = 'select', selected: string | null = null, placingPartId: string | null = null;
let ghostRot = 0, wireStart: string | null = null, wireFace: Side | null = null, wireVias: string[] = [], bendMode = false, wireWrongFace = false, activeProblemIndex: number | null = null;
let connectStart: string | null = null, pendingMerge: MergePromptInfo | null = null, connectNoticeActive = false;
let connectCursorPos: THREE.Vector3 | null = null;
let hoveredHole: HoleHit | null = null, hoveredPart: string | null = null, hoveredPost: string | null = null, hoveredPin: PinHit | null = null;
let downX = 0, downY = 0, downMoved = false, drag: DragState | null = null;
let pendingHold: PendingHold | null = null, pendingPlace: PendingPlace | null = null, pendingTap: TouchTap | null = null;
let suppressedPointerId: number | null = null;
let lockedPointer: { partId: string; pointerId: number } | null = null;
const activePointers = new Set<number>();
let multiTouch = false;

const ghostGroup = new THREE.Group();
const wirePreviewPositions = new Float32Array((MAX_BENDS + 2) * 3);
const connectPreviewPositions = new Float32Array(6);
let hoverRing: THREE.Mesh | null = null, wireStartRing: THREE.Group | null = null;
let problemRing: THREE.Group | null = null, problemRingMats: THREE.MeshBasicMaterial[] = [];
let wirePreviewLine: THREE.Line | null = null, connectPreviewLine: THREE.Line | null = null;

const raycaster = new THREE.Raycaster(), ndc = new THREE.Vector2(), hitPt = new THREE.Vector3();
const facePlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

// An error stays until a click on the board, Escape or a new message replaces it; hover text never overwrites it.
let errText = '';
const setStat = (msg: string) => { if (host) host.statEl.textContent = msg; errText = ''; };
export const statError = (msg: string) => { setStat(msg); errText = msg; };
const hoverStat = (msg: string) => { if (!errText || host?.statEl.textContent !== errText) setStat(msg); };
function rejectIfFitted(partId: string): boolean {
  if (host?.getLayout().placed[partId]?.fitted !== true) return false;
  statError(FITTED_MSG);
  return true;
}
const GLUE_PICK_MSG = 'Pick the spot. It is glued on after soldering.';
/** A part on leads that can be glued here: only a project can change its parts. */
const canGlue = (id: string | null): id is string => Boolean(id && host?.applySnapshot && host.board.parts[id]?.kind === 'offboard');
const offboardStat = (p: Part | undefined, id?: string) => { const g = gluedOf(p), o = !g && id && host ? padsOwner(host.board, id) : null; return g ? `Glued on the ${g.side} over ${g.at}.` : o ? `Pads on ${host!.board.parts[o]?.label ?? o}.` : 'On leads, not fixed to the board.'; };
/** Something that can stay selected: a placed part, a wire, or a part on leads that can be glued. */
const selectable = (id: string, layout: Layout) => Boolean(layout.placed[id]) || layout.wires.some(w => w.id === id) || canGlue(id);
const activeProblem = () => (host && activeProblemIndex !== null ? host.getProblems()[activeProblemIndex] ?? null : null);

export function validateLayoutShape(val: unknown): val is Layout {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const o = val as Record<string, unknown>;
  return Boolean(o.placed && typeof o.placed === 'object' && !Array.isArray(o.placed) && Array.isArray(o.wires));
}

export function validateExternalLayout(board: Board, val: unknown): string | null {
  if (!validateLayoutShape(val)) return 'That file is not a board layout.';
  const errs = validateLayout(board, val);
  return errs[0] ? `That file does not match this board: ${errs[0]}` : null;
}

export function loadInitialLayout(board: Board): { layout: Layout; notice: string | null; hadSaved: boolean } {
  let raw: string | null = null;
  try { raw = localStorage.getItem(layoutKey(board)); storageOk = true; }
  catch { storageOk = false; return { layout: defaultLayout(board), notice: null, hadSaved: false }; }
  if (!raw) return { layout: defaultLayout(board), notice: null, hadSaved: false };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return { layout: defaultLayout(board), notice: 'Your saved work could not be read, so this is the original board.', hadSaved: true }; }
  const err = validateExternalLayout(board, parsed);
  if (err) return { layout: defaultLayout(board), notice: 'Your saved work could not be read, so this is the original board.', hadSaved: true };
  const valid = parsed as Layout;
  return { layout: makeLayout(valid.placed, valid.wires, valid.cuts), notice: null, hadSaved: true };
}

function saveLayout(board: Board, layout: Layout): string {
  if (isAutosavePaused()) return '';
  let ok = false;
  if (host?.saveState) {
    ok = host.saveState(layout);
  } else {
    try {
      localStorage.setItem(layoutKey(board), JSON.stringify(makeLayout(layout.placed, layout.wires, layout.cuts)));
      ok = true;
    } catch {
      ok = false;
    }
  }
  storageOk = ok;
  if (!ok && !saveFailedBubbleShown) {
    saveFailedBubbleShown = true;
    return 'This board could not be saved. Save it to a file.';
  }
  return '';
}

function serializeHistory(layout: Layout, parts?: Record<string, Part>, nets?: Record<string, string[]>, board?: BoardGeom): string {
  const cutsPart = layout.cuts?.length ? { cuts: layout.cuts } : {};
  if (host?.isProject) {
    return JSON.stringify({
      board: board ?? host.board.board,
      parts: parts ?? host.board.parts,
      nets: nets ?? host.board.nets,
      placed: layout.placed,
      wires: layout.wires,
      ...cutsPart,
    });
  }
  return JSON.stringify(makeLayout(layout.placed, layout.wires, layout.cuts));
}

export function setBoard(board: Board) {
  if (!host) return;
  host.board = board;
  if (tool === 'cut' && board.board.strips !== true) tool = 'wire';
  if (tool === 'trail' && board.board.strips === true) tool = 'cut';
  if (placingPartId && !board.parts[placingPartId]) exitPlacing();
  if (selected && !board.parts[selected] && !host.getLayout().wires.some(w => w.id === selected)) selected = null;
  if (connectStart) {
    const dot = connectStart.indexOf('.');
    const pid = dot >= 0 ? connectStart.slice(0, dot) : '';
    const part = board.parts[pid];
    const pname = dot >= 0 ? connectStart.slice(dot + 1) : '';
    const valid = part && (part.kind === 'offboard' ? part.pins.includes(pname) : part.pins.some(p => p[2] === pname));
    if (!valid) clearConnectPreview();
  }
  if (pendingMerge && (!Object.hasOwn(board.nets, pendingMerge.aNet) || !Object.hasOwn(board.nets, pendingMerge.bNet))) {
    pendingMerge = null;
  }
}

function boundsErrorAt(
  board: Board,
  partId: string,
  ac: number,
  ar: number,
  side: Side,
  rot: number,
  prefix = 'Does not fit there',
): string | null {
  const { cols, rows, colLabels, rowLabels } = board.board;
  let worst: { pinName: string; c: number; r: number; over: number } | null = null;
  for (const { pinName, c, r, inBounds } of pinCoordsAt(board, partId, ac, ar, side, rot)) {
    if (inBounds) continue;
    const over = Math.max(c < 0 ? -c : c >= cols ? c - (cols - 1) : 0, r < 0 ? -r : r >= rows ? r - (rows - 1) : 0);
    if (!worst || over > worst.over) worst = { pinName, c, r, over };
  }
  if (!worst) return null;
  const holes = (n: number) => `${n} ${n === 1 ? 'hole' : 'holes'}`;
  const edges: string[] = [];
  if (worst.c < 0) edges.push(`${holes(-worst.c)} past column ${colLabels[0]}`);
  else if (worst.c >= cols) edges.push(`${holes(worst.c - (cols - 1))} past column ${colLabels[cols - 1]}`);
  if (worst.r < 0) edges.push(`${holes(-worst.r)} past row ${rowLabels[0]}`);
  else if (worst.r >= rows) edges.push(`${holes(worst.r - (rows - 1))} past row ${rowLabels[rows - 1]}`);
  return `${prefix}: ${worst.pinName} would be ${edges.join(' and ')}.`;
}

function boundsError(board: Board, partId: string, pl: Placement, prefix?: string): string | null {
  return boundsErrorAt(board, partId, colIndexOf(board, pl.col), rowIndexOf(board, pl.row), pl.side, pl.rot ?? 0, prefix);
}

function makeWireId(existing: Wire[]): string {
  const used = new Set(existing.map(w => w.id));
  let id: string;
  do id = `w${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36).padStart(3, '0')}`;
  while (used.has(id));
  return id;
}

function makeDualRing(board: Board, innerR: number, outerR: number, color: THREE.Color, offset: number, name: string) {
  const group = new THREE.Group();
  group.name = name; group.visible = false;
  const mats = (['front', 'back'] as Side[]).map(face => {
    const mat = new THREE.MeshBasicMaterial({ color: color.clone(), side: THREE.DoubleSide });
    const ring = new THREE.Mesh(new THREE.RingGeometry(innerR, outerR, 28), mat);
    ring.position.z = faceZ(board, face) + outward(face) * offset;
    group.add(ring);
    return mat;
  });
  return { group, mats };
}

function clearGhost() {
  for (const child of [...ghostGroup.children]) { ghostGroup.remove(child); disposeObject(child); }
}

function updateGhost() {
  clearGhost();
  const hole = hoveredHole ?? pendingPlace?.hole ?? null;
  if (!host || tool !== 'place' || !placingPartId || !hole) return;
  if (canGlue(placingPartId)) {   // a see-through body box, in the bad colour when it will sit on top of another part
    const { g, parts } = glueSpot(placingPartId, hole.id, facingSide(), ghostRot);
    ghostGroup.add(buildGhostBox(gluedBoxMm({ ...host.board, parts }, placingPartId)!, g.lift_mm !== undefined));
    return;
  }
  const pl: Placement = { side: facingSide(), col: host.board.board.colLabels[hole.c], row: host.board.board.rowLabels[hole.r], rot: ghostRot };
  ghostGroup.add(buildGhostPart(host.board, placingPartId, pl, placingErr(hole, pl.side) !== null));
}

/** Why the part being placed cannot go at this hole. A glued body may hang over the edge, so gluing never refuses. */
const placingErr = (hole: { c: number; r: number }, side: Side): string | null => canGlue(placingPartId) ? null
  : boundsError(host!.board, placingPartId!, { side, col: host!.board.board.colLabels[hole.c], row: host!.board.board.rowLabels[hole.r], rot: ghostRot });
const placingStat = (hole: HoleHit, side: Side) => canGlue(placingPartId) ? GLUE_PICK_MSG : placingErr(hole, side) ?? hole.id;
const placeAt = (partId: string, holeId: string, side: Side, rot: number) => (canGlue(partId) ? gluePart : placePart)(partId, holeId, side, rot);

/** The parts with partId glued at a hole, lifted onto whatever body is under it there. */
function glueSpot(partId: string, at: string, side: Side, rot: number): { g: Glued; parts: Record<string, Part> } {
  const g: Glued = { side, at, ...(rot ? { rot } : {}) };
  const parts = { ...host!.board.parts, [partId]: { ...host!.board.parts[partId], glued: g } as Part };
  const lift = glueLiftMm({ ...host!.board, parts }, host!.getLayout(), partId);
  if (lift !== null) g.lift_mm = lift;
  return { g, parts };
}

export function gluePart(partId: string, holeId: string, side: Side, rot = 0): boolean {
  if (!host || !canGlue(partId)) return false;
  if (!parseHoleId(host.board, holeId)) { statError(`No hole ${holeId} on this board.`); return false; }
  return commitGlue(partId, glueSpot(partId, holeId, side, ((rot % 360) + 360) % 360).parts);
}

export function unglue(partId: string): boolean {
  if (!host || !canGlue(partId) || !gluedOf(host.board.parts[partId])) return false;
  const part = { ...host.board.parts[partId] } as Part & { glued?: Glued };
  delete part.glued;
  return commitGlue(partId, { ...host.board.parts, [partId]: part });
}

const commitGlue = (partId: string, parts: Record<string, Part>) => commitProjectChange(structuredClone(parts), structuredClone(host!.board.nets),
  structuredClone(host!.getLayout()), { selected: partId, resetTool: true, notice: offboardStat(parts[partId]) });

function nodeWorldPos(nodeId: string, side: Side, lift: number): THREE.Vector3 | null {
  if (!host) return null;
  const cr = parseHoleId(host.board, nodeId);
  if (cr) {
    const [x, y] = holeXY(host.board, cr[0], cr[1]);
    return new THREE.Vector3(x, y, faceZ(host.board, side) + outward(side) * lift);
  }
  return host.getPartsMesh()?.offboardPosts.get(nodeId)?.clone() ?? null;
}

const toolIdleStat = (t: 'connect' | 'wire' | 'trail' | 'cut', viewedFace: Side = facingSide()) => {
  if (t === 'connect') return pickText('Click a pin.', 'Tap a pin.');
  if (t === 'cut') return pickText('Click a hole to cut or restore its copper strip.', 'Tap a hole to cut or restore its copper strip.');
  const base = t === 'trail'
    ? pickText('Click where the trail starts', 'Tap where the trail starts')
    : pickText('Click where the wire starts', 'Tap where the wire starts');
  if (viewedFace === 'front' && allPlacedOnFront()) return `${base}. Turn to Back for front parts.`;
  return base;
};

function connectStartedStat(pinRef: string): string {
  return `From ${pinRef}. ${pickText('Click the other pin.', 'Tap the other pin.')}`;
}

function pinWorldPos(pinRef: string, side: Side, lift = 0.35): THREE.Vector3 | null {
  if (!host) return null;
  const node = host.getCheck()?.pinToNode.get(pinRef);
  if (node) {
    const cr = parseHoleId(host.board, node);
    if (cr) {
      const [x, y] = holeXY(host.board, cr[0], cr[1]);
      return new THREE.Vector3(x, y, faceZ(host.board, side) + outward(side) * lift);
    }
  }
  return host.getPartsMesh()?.offboardPosts.get(pinRef)?.clone() ?? null;
}

function clearConnectPreview() {
  connectStart = null;
  connectCursorPos = null;
  connectNoticeActive = false;
  if (connectPreviewLine) {
    connectPreviewLine.visible = false;
  }
  if (wireStartRing && wireStart === null) wireStartRing.visible = false;
}

function updateConnectPreview() {
  if (!host || !connectPreviewLine || !wireStartRing) return;
  if (tool !== 'connect' || !connectStart) {
    connectPreviewLine.visible = false;
    if (wireStart === null) wireStartRing.visible = false;
    return;
  }
  const face = facingSide();
  const startNode = host.getCheck()?.pinToNode.get(connectStart) ?? null;
  const startCr = startNode ? parseHoleId(host.board, startNode) : null;
  if (startCr) {
    const [sx, sy] = holeXY(host.board, startCr[0], startCr[1]);
    wireStartRing.position.set(sx, sy, 0);
    wireStartRing.visible = true;
  } else {
    wireStartRing.visible = false;
  }

  const startPos = pinWorldPos(connectStart, face);
  const endPos = hoveredPin && hoveredPin.pinRef !== connectStart
    ? (pinWorldPos(hoveredPin.pinRef, face) ?? hoveredPin.worldPos)
    : connectCursorPos;
  if (!startPos || !endPos || startPos.distanceToSquared(endPos) < 1e-4) {
    connectPreviewLine.visible = false;
    return;
  }
  connectPreviewPositions[0] = startPos.x;
  connectPreviewPositions[1] = startPos.y;
  connectPreviewPositions[2] = startPos.z;
  connectPreviewPositions[3] = endPos.x;
  connectPreviewPositions[4] = endPos.y;
  connectPreviewPositions[5] = endPos.z;
  connectPreviewLine.geometry.attributes.position.needsUpdate = true;
  connectPreviewLine.computeLineDistances();
  connectPreviewLine.visible = true;
}

function wireDrawingStat(): string {
  if (bendMode) return 'Tap each corner, then tap the end twice.';
  const viaPart = wireVias.length ? ` via ${wireVias.join(', ')}` : '';
  return `From ${wireStart}${viaPart}. ${pickText('Click the end.', 'Tap the end.')}`;
}

function wireWrongFaceStat(): string {
  const kind = tool === 'trail' ? 'trail' : 'wire';
  return `This ${kind} is on the ${wireFace}. Turn the board back to finish it.`;
}

function setWireStat(msg = wireDrawingStat(), viewedFace: Side = facingSide()) {
  if (wireStart === null || wireFace === null) {
    setStat(msg);
    return;
  }
  const wrong = viewedFace !== wireFace;
  wireWrongFace = wrong;
  setStat(wrong ? wireWrongFaceStat() : msg);
}

function clearWirePreview() {
  wireStart = null;
  wireFace = null;
  wireVias = [];
  bendMode = false;
  wireWrongFace = false;
  if (wirePreviewLine) {
    wirePreviewLine.geometry.setDrawRange(0, 0);
    wirePreviewLine.visible = false;
  }
  if (wireStartRing) wireStartRing.visible = false;
}

function syncSelectedFace(viewedFace: Side) {
  if (!host || tool !== 'select' || !selected || activeProblemIndex !== null || wireStart !== null) return;
  const pl = host.getLayout().placed[selected];
  if (!pl) return;
  const cur = host.statEl.textContent ?? '';
  const wasWrongFace = cur === 'This part is on the front.' || cur === 'This part is on the back.';
  if (wasWrongFace || (pl.side !== viewedFace && (cur === '' || cur === 'Press and hold to move it.'))) {
    setStat(partSelectedStat(pl, isUsingTouch(), viewedFace));
  }
}

export function syncWireFace(viewedFace: Side) {
  if (!host) return;
  if (wireStart !== null && wireFace !== null) {
    if (viewedFace !== wireFace || wireWrongFace) setWireStat(wireDrawingStat(), viewedFace);
    return;
  }
  wireWrongFace = false;
  if ((tool === 'wire' || tool === 'trail') && activeProblemIndex === null) {
    const cur = host.statEl.textContent ?? '';
    if (cur === '' || cur.includes('where the wire starts') || cur.includes('where the trail starts')) {
      setStat(toolIdleStat(tool, viewedFace));
    }
    return;
  }
  syncSelectedFace(viewedFace);
}

function updateWirePreview() {
  if (!host || !wirePreviewLine || !wireStartRing) return;
  const side = wireFace ?? facingSide(), lift = tool === 'trail' ? 0.2 : 1.05;
  const startPos = (tool === 'wire' || tool === 'trail') && wireStart ? nodeWorldPos(wireStart, side, lift) : null;
  if (!startPos || !wireStart) {
    wirePreviewLine.geometry.setDrawRange(0, 0);
    wirePreviewLine.visible = wireStartRing.visible = false;
    return;
  }
  const startCr = parseHoleId(host.board, wireStart);
  if (startCr) {
    const [sx, sy] = holeXY(host.board, startCr[0], startCr[1]);
    wireStartRing.position.set(sx, sy, 0);
  }
  wireStartRing.visible = Boolean(startCr);
  const pts: THREE.Vector3[] = [startPos];
  for (const v of wireVias) {
    const vp = nodeWorldPos(v, side, lift);
    if (vp) pts.push(vp);
  }
  const endNode = hoveredPost ?? hoveredHole?.id ?? null;
  const lastNode = wireVias.length ? wireVias[wireVias.length - 1] : wireStart;
  const endPos = endNode && endNode !== lastNode ? nodeWorldPos(endNode, side, lift) : null;
  if (endPos) pts.push(endPos);
  if (pts.length < 2) {
    wirePreviewLine.geometry.setDrawRange(0, 0);
    wirePreviewLine.visible = false;
    return;
  }
  for (let i = 0; i < pts.length; i++) {
    wirePreviewPositions[i * 3] = pts[i].x;
    wirePreviewPositions[i * 3 + 1] = pts[i].y;
    wirePreviewPositions[i * 3 + 2] = pts[i].z;
  }
  wirePreviewLine.geometry.setDrawRange(0, pts.length);
  wirePreviewLine.geometry.attributes.position.needsUpdate = true;
  wirePreviewLine.visible = true;
}

function updateProblemRing() {
  if (!host || !problemRing) return;
  const prob = activeProblem(), cr = prob?.at ? parseHoleId(host.board, prob.at) : null;
  if (!prob || !cr) { problemRing.visible = false; return; }
  const [x, y] = holeXY(host.board, cr[0], cr[1]);
  problemRing.position.set(x, y, 0);
  const hex = prob.level === 'error' ? cssVar('--bad', '#b3261e') : cssVar('--accent-deep', '#25847e');
  for (const m of problemRingMats) m.color.set(hex);
  problemRing.visible = true;
}

function clearHover() {
  hoveredHole = hoveredPart = hoveredPost = null;
  hoveredPin = null;
  if (hoverRing) hoverRing.visible = false;
}

function exitPlacing() {
  const wasPlacing = placingPartId !== null || tool === 'place';
  if (tool === 'place') tool = 'select';
  placingPartId = null;
  pendingPlace = null;
  clearHover();
  clearGhost();
  if (wasPlacing) host?.onPlacingDone?.();
}

function finalizeLayout(layout: Layout): string {
  const saveNotice = saveLayout(host!.board, layout);
  if (selected && !selectable(selected, layout)) selected = null;
  activeProblemIndex = null;
  updateProblemRing();
  return saveNotice;
}

function newProblemsNotice(prevErrors: Problem[]): string {
  if (!host) return '';
  const nextErrors = host.getProblems().filter(p => p.level === 'error');
  const delta = nextErrors.length - prevErrors.length;
  if (delta <= 0) return '';
  const prevCounts = new Map<string, number>();
  for (const p of prevErrors) {
    const k = `${p.code}|${p.at ?? ''}|${p.text}`;
    prevCounts.set(k, (prevCounts.get(k) ?? 0) + 1);
  }
  let firstNew = nextErrors[0];
  for (const p of nextErrors) {
    const k = `${p.code}|${p.at ?? ''}|${p.text}`;
    const n = prevCounts.get(k) ?? 0;
    if (n > 0) prevCounts.set(k, n - 1);
    else { firstNew = p; break; }
  }
  const count = delta === 1 ? 'a new problem' : `${delta} new problems`;
  return `That makes ${count}: ${problemTitle(firstNew.code)}`;
}

function tryLayout(rawNext: Layout, opts?: { selected?: string | null; resetTool?: boolean; exitPlace?: boolean; notice?: string }): boolean {
  if (!host) return false;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  const next = makeLayout(rawNext.placed, rawNext.wires, 'cuts' in rawNext ? rawNext.cuts : host.getLayout().cuts);
  if (drag || pendingHold) abortDrag(true);
  host.onUserAction?.();
  const prevErrors = host.getProblems().filter(p => p.level === 'error');
  let saveNotice = '';
  const ok = host.applyLayout(next, () => {
    if (opts?.resetTool) { exitPlacing(); clearWirePreview(); tool = 'select'; }
    else if (opts?.exitPlace) exitPlacing();
    if (opts && 'selected' in opts) selected = opts.selected ?? null;
    history.splice(historyIndex + 1);
    history.push(serializeHistory(next));
    if (history.length > MAX_HISTORY) history.shift();
    historyIndex = history.length - 1;
    saveNotice = finalizeLayout(next);
  });
  if (ok) {
    const fresh = newProblemsNotice(prevErrors);
    (fresh ? statError : setStat)([saveNotice, opts?.notice ?? '', fresh].filter(Boolean).join(' '));
  }
  return ok;
}

export function applyAutowireLayout(next: Layout, opts?: { replaceCurrent?: boolean; resetTool?: boolean }): boolean {
  if (!host) return false;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  if (drag || pendingHold) abortDrag(true);
  let saveNotice = '';
  const ok = host.applyLayout(next, () => {
    if (opts?.resetTool) { exitPlacing(); clearWirePreview(); clearConnectPreview(); tool = 'select'; }
    selected = null;
    activeProblemIndex = null;
    updateProblemRing();
    if (opts?.replaceCurrent && history.length > 0 && historyIndex >= 0 && historyIndex < history.length) {
      history[historyIndex] = serializeHistory(next);
    } else {
      history.splice(historyIndex + 1);
      history.push(serializeHistory(next));
      if (history.length > MAX_HISTORY) history.shift();
      historyIndex = history.length - 1;
    }
    saveNotice = finalizeLayout(next);
  });
  if (ok) setStat(saveNotice);
  return ok;
}

export function commitProjectChange(
  parts: Record<string, Part>,
  nets: Record<string, string[]>,
  layout: Layout,
  opts?: { selected?: string | null; resetTool?: boolean; startPlacingId?: string; notice?: string; board?: BoardGeom },
): boolean {
  if (!host || !host.applySnapshot) return false;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  if (drag || pendingHold) abortDrag(true);
  host.onUserAction?.();
  const prevErrors = host.getProblems().filter(p => p.level === 'error');
  let saveNotice = '';
  const snap: HistorySnapshot = { parts, nets, placed: layout.placed, wires: layout.wires, ...(layout.cuts?.length ? { cuts: layout.cuts } : {}), ...(opts?.board ? { board: opts.board } : {}) };
  const ok = host.applySnapshot(snap, () => {
    if (opts?.resetTool) { exitPlacing(); clearWirePreview(); tool = 'select'; }
    if (opts && 'selected' in opts) selected = opts.selected ?? null;
    history.splice(historyIndex + 1);
    history.push(serializeHistory(layout, parts, nets, opts?.board));
    if (history.length > MAX_HISTORY) history.shift();
    historyIndex = history.length - 1;
    saveNotice = finalizeLayout(layout);
  });
  if (ok) {
    if (opts?.startPlacingId) {
      startPlacing(opts.startPlacingId);
      if (saveNotice) setStat(saveNotice);
    } else {
      const msgParts = [saveNotice, opts?.notice ?? '', newProblemsNotice(prevErrors)].filter(Boolean);
      setStat(msgParts.join(' '));
    }
  }
  return ok;
}

function updatePart(partId: string, pl: Placement, opts?: { exitPlace?: boolean; checkBounds?: boolean; allowFitted?: boolean; notice?: string }): boolean {
  if (!host) return false;
  if (!opts?.allowFitted && rejectIfFitted(partId)) return false;
  if (opts?.checkBounds !== false) {
    const err = boundsError(host.board, partId, pl);
    if (err) { statError(err); return false; }
  }
  const cur = host.getLayout();
  return tryLayout({ placed: { ...structuredClone(cur.placed), [partId]: pl }, wires: structuredClone(cur.wires) }, { selected: partId, exitPlace: opts?.exitPlace, notice: opts?.notice });
}

export function placePart(partId: string, holeId: string, side: Side, rot = 0): boolean {
  if (!host) return false;
  if (host.board.parts[partId]?.kind !== 'onboard') { statError(`Cannot place ${partId} on the board.`); return false; }
  const cr = parseHoleId(host.board, holeId);
  if (!cr) { statError(`No hole ${holeId} on this board.`); return false; }
  const normRot = ((rot % 360) + 360) % 360;
  const prev = host.getLayout().placed[partId];
  const pl: Placement = {
    side, col: host.board.board.colLabels[cr[0]], row: host.board.board.rowLabels[cr[1]], rot: normRot,
    ...(prev?.pin1_checked ? { pin1_checked: prev.pin1_checked } : {}),
    ...(prev?.fitted === true ? { fitted: true } : {}),
  };
  return updatePart(partId, pl, { exitPlace: true });
}

export function unplacePart(partId: string): boolean {
  const cur = host?.getLayout();
  if (!cur?.placed[partId]) return false;
  if (rejectIfFitted(partId)) return false;
  const placed = structuredClone(cur.placed);
  delete placed[partId];
  return tryLayout({ placed, wires: structuredClone(cur.wires) }, selected === partId ? { selected: null } : undefined);
}

export function addWire(a: string, b: string, side: Side, kind?: 'solder', via?: string[]): boolean {
  if (!host) return false;
  if (a === b) { statError('A wire needs two different ends.'); return false; }
  const cur = host.getLayout(), id = makeWireId(cur.wires);
  const wire: Wire = {
    id, a, b, side,
    ...(kind === 'solder' ? { kind: 'solder' } : {}),
    ...(via?.length ? { via: [...via] } : {}),
  };
  return tryLayout({ placed: structuredClone(cur.placed), wires: [...structuredClone(cur.wires), wire] }, { selected: id });
}

export function toggleStripCut(hole: string): boolean {
  if (!host || host.isBuildMode() || host.board.board.strips !== true || !parseHoleId(host.board, hole)) return false;
  const cur = host.getLayout();
  const set = new Set(cur.cuts ?? []);
  const added = !set.has(hole);
  if (added) set.add(hole); else set.delete(hole);
  return tryLayout(
    { placed: structuredClone(cur.placed), wires: structuredClone(cur.wires), cuts: [...set] },
    { selected: null, notice: added ? `Cut strip at ${hole}.` : `Restored strip at ${hole}.` },
  );
}

function clickNode(target: string, face: Side, shift: boolean) {
  if (!host || host.isBuildMode()) return;
  if (tool === 'cut') { toggleStripCut(target); return; }
  if (tool !== 'wire' && tool !== 'trail') return;
  if (!wireStart) {
    wireStart = target;
    wireFace = face;
    wireVias = [];
    bendMode = false;
    updateWirePreview();
    setWireStat(wireDrawingStat(), face);
    host.syncBar();
    draw();
    return;
  }
  if (wireFace !== null && face !== wireFace) {
    clearWirePreview();
    setStat('Wire cancelled: you turned the board. Start again on this side.');
    host.syncBar();
    draw();
    return;
  }
  const isPost = !parseHoleId(host.board, target);
  const isLastBend = wireVias.length > 0 && wireVias[wireVias.length - 1] === target;
  if (shift || (bendMode && !isPost && !isLastBend)) {
    if (isPost) {
      setWireStat('A bend has to be on a hole.', face);
      return;
    }
    if (target === wireStart) {
      setWireStat('That is where the wire starts.', face);
      return;
    }
    if (isLastBend) {
      setWireStat('You already have a bend there.', face);
      return;
    }
    if (wireVias.length >= MAX_BENDS) {
      setWireStat('That is the most bends one wire can have. Finish it.', face);
      return;
    }
    wireVias.push(target);
    updateWirePreview();
    setWireStat(wireDrawingStat(), face);
    host.syncBar();
    draw();
    return;
  }
  const vias = isLastBend ? wireVias.slice(0, -1) : wireVias;
  if (addWire(wireStart, target, wireFace ?? face, tool === 'trail' ? 'solder' : undefined, vias.length ? vias : undefined)) {
    clearWirePreview();
    host.syncBar();
    draw();
  }
}

export function toggleBendMode() {
  if (!host || host.isBuildMode() || wireStart === null) return;
  bendMode = !bendMode;
  setWireStat();
  host.syncBar();
}

export function undoBend(): boolean {
  if (!host || host.isBuildMode() || wireStart === null) return false;
  if (wireVias.length > 0) {
    wireVias.pop();
    updateWirePreview();
    setWireStat();
    host.syncBar();
    draw();
    return true;
  }
  setWireStat('No bend to undo.');
  return true;
}

export function click(holeOrPost: string, opts?: { shift?: boolean }) {
  clickNode(holeOrPost, facingSide(), Boolean(opts?.shift));
}

export function removeWire(wireId: string): boolean {
  const cur = host?.getLayout();
  if (!cur?.wires.some(w => w.id === wireId)) return false;
  return tryLayout({ placed: structuredClone(cur.placed), wires: structuredClone(cur.wires.filter(w => w.id !== wireId)) }, selected === wireId ? { selected: null } : undefined);
}

export function rotateSelected(): boolean {
  if (!host) return false;
  if (tool === 'place' && placingPartId) {
    ghostRot = (ghostRot + 90) % 360;
    updateGhost();
    const hole = hoveredHole ?? pendingPlace?.hole ?? null;
    setStat(hole ? placingStat(hole, facingSide()) : canGlue(placingPartId) ? GLUE_PICK_MSG : '');
    draw();
    return true;
  }
  const g = selected ? gluedOf(host.board.parts[selected]) : null;
  if (g && canGlue(selected)) return gluePart(selected, g.at, g.side, (g.rot ?? 0) + 90);
  const pl = selected ? host.getLayout().placed[selected] : undefined;
  if (!selected || !pl) return false;
  const rot = (((pl.rot ?? 0) + 90) % 360 + 360) % 360;
  return updatePart(selected, { ...pl, rot });
}

export function flipSelected(): boolean {
  if (!host || !selected) return false;
  const cur = host.getLayout();
  const pl = cur.placed[selected], g = gluedOf(host.board.parts[selected]);
  if (g && canGlue(selected)) return gluePart(selected, g.at, g.side === 'front' ? 'back' : 'front', g.rot ?? 0);
  if (pl) {
    const side: Side = pl.side === 'front' ? 'back' : 'front';
    const notice = side !== facingSide() ? `It is on the ${side} now.` : '';
    return updatePart(selected, { ...pl, side }, { notice });
  }
  const idx = cur.wires.findIndex(w => w.id === selected);
  if (idx < 0) return false;
  const side: Side = cur.wires[idx].side === 'front' ? 'back' : 'front';
  const wires = structuredClone(cur.wires);
  wires[idx] = { ...wires[idx], side };
  const notice = side !== facingSide() ? `It is on the ${side} now.` : '';
  return tryLayout({ placed: structuredClone(cur.placed), wires }, { selected, notice });
}

export function nudgeSelected(dc: number, dr: number): boolean {
  const g = host && selected ? gluedOf(host.board.parts[selected]) : null, at = g ? parseHoleId(host!.board, g.at) : null;
  if (g && at && canGlue(selected)) {
    const hole = holeIdAt(host!.board, at[0] + dc, at[1] + dr);
    return hole ? gluePart(selected, hole, g.side, g.rot ?? 0) : false;
  }
  const pl = host && selected ? host.getLayout().placed[selected] : undefined;
  if (!host || !selected || !pl) return false;
  if (rejectIfFitted(selected)) return false;
  const c = colIndexOf(host.board, pl.col) + dc, r = rowIndexOf(host.board, pl.row) + dr;
  const err = boundsErrorAt(host.board, selected, c, r, pl.side, pl.rot ?? 0);
  if (err) { statError(err); return false; }
  const hole = holeIdAt(host.board, c, r);
  if (!hole) { statError('Does not fit there.'); return false; }
  return updatePart(selected, { ...pl, col: host.board.board.colLabels[c], row: host.board.board.rowLabels[r] }, { checkBounds: false });
}

export function deleteSelected(): boolean {
  const cur = host && selected ? host.getLayout() : null;
  if (!cur || !selected) return false;
  if (canGlue(selected)) return unglue(selected);
  return cur.placed[selected] ? unplacePart(selected) : cur.wires.some(w => w.id === selected) ? removeWire(selected) : false;
}

export function togglePin1(partId: string, checked: boolean): boolean {
  const pl = host?.getLayout().placed[partId];
  if (!pl) return false;
  const nextPl: Placement = { ...pl };
  if (checked) {
    const d = new Date();
    nextPl.pin1_checked = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  } else delete nextPl.pin1_checked;
  return updatePart(partId, nextPl, { checkBounds: false, allowFitted: true });
}

export function toggleFitted(partId: string, checked: boolean): boolean {
  const pl = host?.getLayout().placed[partId];
  if (!pl) return false;
  const nextPl: Placement = { ...pl };
  if (checked) nextPl.fitted = true;
  else delete nextPl.fitted;
  return updatePart(partId, nextPl, { checkBounds: false, allowFitted: true });
}

export function changePartSpread(partId: string, holesApart: number): boolean {
  if (!host || host.isBuildMode()) return false;
  const part = host.board.parts[partId];
  const cur = host.getLayout();
  const pl = cur.placed[partId];
  if (!part || part.kind !== 'onboard' || !part.spread || !pl) return false;
  if (rejectIfFitted(partId)) return false;
  const nextPart = applyPartSpread(part, holesApart);
  const nextBoard: Board = { ...host.board, parts: { ...host.board.parts, [partId]: nextPart } };
  const err = boundsError(nextBoard, partId, pl);
  if (err) {
    statError(err);
    return false;
  }
  const nextParts = { ...structuredClone(host.board.parts), [partId]: nextPart };
  const oldCoords = pinCoords(host.board, partId, pl);
  const newCoords = pinCoords(nextBoard, partId, pl);
  const otherPinHoles = new Set<string>();
  for (const [oid, opl] of Object.entries(cur.placed)) {
    if (oid === partId) continue;
    for (const pc of pinCoords(host.board, oid, opl)) if (pc.inBounds && pc.node) otherPinHoles.add(pc.node);
  }
  const movedMap = new Map<string, string>();
  for (let i = 0; i < oldCoords.length && i < newCoords.length; i++) {
    const from = oldCoords[i].node, to = newCoords[i].node;
    if (from && to && from !== to && !otherPinHoles.has(from)) movedMap.set(from, to);
  }
  const nextLayout = structuredClone(cur);
  let moved = 0, removed = 0;
  if (movedMap.size > 0) {
    const kept: Wire[] = [];
    for (const w of nextLayout.wires) {
      const na = movedMap.get(w.a) ?? w.a;
      const nb = movedMap.get(w.b) ?? w.b;
      if (na !== w.a || nb !== w.b) {
        if (na === nb || w.via?.includes(na) || w.via?.includes(nb)) {
          removed++;
          continue;
        }
        w.a = na;
        w.b = nb;
        moved++;
      }
      kept.push(w);
    }
    nextLayout.wires = kept;
  }
  const notes: string[] = [];
  if (moved > 0) notes.push(moved === 1 ? 'Moved 1 wire with the leg.' : `Moved ${moved} wires with the legs.`);
  if (removed > 0) notes.push(removed === 1 ? 'Removed 1 wire that could not follow.' : `Removed ${removed} wires that could not follow.`);
  return commitProjectChange(nextParts, structuredClone(host.board.nets), nextLayout, { selected: partId, notice: notes.join(' ') || undefined });
}

export function selectItem(id: string | null): boolean {
  if (!host || host.isBuildMode()) return false;
  host.onUserAction?.();
  activeProblemIndex = null; updateProblemRing();
  const cur = host.getLayout();
  if (id === null) { selected = null; setStat(readyStat()); host.updateHighlightAndPanels(); return false; }
  if (selectable(id, cur)) {
    exitPlacing(); clearWirePreview(); tool = 'select'; selected = id;
    setStat(cur.placed[id] ? partSelectedStat(cur.placed[id]) : canGlue(id) ? offboardStat(host.board.parts[id], id) : '');
    host.updateHighlightAndPanels();
    return true;
  }
  return false;
}

export function syncProblemStat() {
  if (!host) return;
  const p = activeProblem();
  if (!p) return;
  if (!host.isPanelVisible()) setStat(p.text);
  else if (host.statEl.textContent === p.text) setStat('');
}

export function selectProblem(index: number): boolean {
  if (!host || host.isBuildMode()) return false;
  if (wireStart !== null) { clearWirePreview(); host.syncBar(); }
  const p = host.getProblems()[index];
  if (activeProblemIndex === index || !p) {
    activeProblemIndex = null; selected = null; updateProblemRing(); setStat(readyStat()); host.updateHighlightAndPanels(); return false;
  }
  activeProblemIndex = index;
  const layout = host.getLayout();
  selected = p.refs.wires[0] ?? p.refs.parts.find(id => layout.placed[id]) ?? p.refs.pins.map(pin => pin.split('.')[0]).find(id => layout.placed[id]) ?? null;
  const wireId = p.refs.wires[0];
  const wire = wireId ? layout.wires.find(w => w.id === wireId) : undefined;
  if (wire && wire.side !== facingSide()) host.onView(wire.side);
  host.onPullStage?.('check');
  updateProblemRing(); setStat(host.isPanelVisible() ? '' : p.text); host.updateHighlightAndPanels();
  return true;
}

export function connectPinPair(a: string, b: string): { ok: true; net: string } | { ok: false; reason: string; message?: string } {
  if (!host || !host.isProject || host.isBuildMode()) return { ok: false, reason: 'unavailable' };
  const res = connectPins(host.board.nets, a, b);
  if (res.ok) {
    pendingMerge = null;
    clearConnectPreview();
    host.clearNetSelection();
    const ok = commitProjectChange(structuredClone(host.board.parts), res.nets, structuredClone(host.getLayout()));
    if (ok && tool === 'connect' && !host.statEl.textContent) {
      setStat(toolIdleStat('connect'));
    }
    return { ok: true, net: res.net };
  }
  if (res.reason === 'needs-merge') {
    clearConnectPreview();
    pendingMerge = mergePrompt(res.aNet, res.bNet);
    setStat('');
    host.updateHighlightAndPanels();
    return { ok: false, reason: 'needs-merge' };
  }
  clearConnectPreview();
  connectNoticeActive = true;
  setStat(res.message);
  host.updateHighlightAndPanels();
  return { ok: false, reason: res.reason, message: res.message };
}

export function confirmMerge(): boolean {
  if (!host || !host.isProject || host.isBuildMode() || !pendingMerge) return false;
  const { aNet, bNet } = pendingMerge;
  pendingMerge = null;
  clearConnectPreview();
  host.clearNetSelection();
  const nextNets = mergeNets(host.board.nets, aNet, bNet);
  const ok = commitProjectChange(structuredClone(host.board.parts), nextNets, structuredClone(host.getLayout()));
  if (ok && tool === 'connect' && !host.statEl.textContent) {
    setStat(toolIdleStat('connect'));
  }
  return ok;
}

export function cancelMerge(): boolean {
  if (!host || !pendingMerge) return false;
  pendingMerge = null;
  clearConnectPreview();
  setStat(tool === 'connect' ? toolIdleStat('connect') : readyStat());
  host.updateHighlightAndPanels();
  return true;
}

export function renameProjectNet(oldName: string, newName: string): { ok: true; name: string } | { ok: false; message: string } {
  if (!host || !host.isProject || host.isBuildMode()) return { ok: false, message: 'Cannot rename right now.' };
  const res = renameNet(host.board.nets, oldName, newName);
  if (!res.ok) return res;
  if (res.name === oldName) return { ok: true, name: res.name };
  const ok = commitProjectChange(structuredClone(host.board.parts), res.nets, structuredClone(host.getLayout()));
  return ok ? { ok: true, name: res.name } : { ok: false, message: 'Could not rename.' };
}

export function removeProjectNet(netName: string): boolean {
  if (!host || !host.isProject || host.isBuildMode()) return false;
  const nextNets = removeNet(host.board.nets, netName);
  return commitProjectChange(structuredClone(host.board.parts), nextNets, structuredClone(host.getLayout()));
}

export function removePinFromProjectNet(netName: string, pinRef: string): boolean {
  if (!host || !host.isProject || host.isBuildMode()) return false;
  const nextNets = removePin(host.board.nets, netName, pinRef);
  return commitProjectChange(structuredClone(host.board.parts), nextNets, structuredClone(host.getLayout()));
}

export function addProblemToNets(addNet: { net: string | null; pins: string[] }): boolean {
  if (!host || !host.isProject || host.isBuildMode()) return false;
  let nextNets: Record<string, string[]>;
  if (addNet.net !== null) {
    nextNets = addPinsToNet(host.board.nets, addNet.net, addNet.pins);
  } else {
    const created = createNetFromPins(host.board.nets, addNet.pins);
    if (!created.net) return false;
    nextNets = created.nets;
  }
  return commitProjectChange(structuredClone(host.board.parts), nextNets, structuredClone(host.getLayout()));
}

function clickPin(pinRef: string) {
  if (!host || !host.isProject || host.isBuildMode() || tool !== 'connect') return;
  if (pendingMerge) pendingMerge = null;
  connectNoticeActive = false;
  if (!connectStart) {
    connectStart = pinRef;
    updateConnectPreview();
    setStat(connectStartedStat(pinRef));
    host.updateHighlightAndPanels();
    return;
  }
  connectPinPair(connectStart, pinRef);
}

export function setToolExplicit(next: 'connect' | 'select' | 'wire' | 'trail' | 'cut', silent = false) {
  if (!host || host.isBuildMode()) return;
  if (!silent) host.onUserAction?.();
  if (next === 'connect' && !host.isProject) next = 'select';
  exitPlacing(); clearWirePreview(); clearConnectPreview(); pendingMerge = null; clearHover();
  tool = next;
  if (next !== 'select') { selected = null; activeProblemIndex = null; updateProblemRing(); }
  if (!silent) {
    setStat(next === 'select' ? readyStat() : toolIdleStat(next));
  }
  host.updateHighlightAndPanels();
}

export function setTool(next: 'connect' | 'wire' | 'trail' | 'cut') {
  if (!host || host.isBuildMode()) return;
  if (next === 'connect' && !host.isProject) return;
  host.onUserAction?.();
  exitPlacing(); clearWirePreview(); clearConnectPreview(); pendingMerge = null; clearHover();
  const turningOff = tool === next;
  tool = turningOff ? 'select' : next;
  if (!turningOff) { selected = null; activeProblemIndex = null; updateProblemRing(); }
  host.onPullStage?.('wire');
  setStat(turningOff ? '' : toolIdleStat(next));
  host.updateHighlightAndPanels();
}

/** Pick a hole for a part: in holes for a part that goes in holes, a glue spot for a part on leads. */
export function startPlacing(partId: string): boolean {
  if (!host || host.isBuildMode() || (host.board.parts[partId]?.kind !== 'onboard' && !canGlue(partId))) return false;
  if (rejectIfFitted(partId)) return false;
  host.onUserAction?.();
  clearWirePreview(); activeProblemIndex = null; updateProblemRing();
  if (tool === 'place' && placingPartId === partId) { exitPlacing(); setStat(readyStat()); host.updateHighlightAndPanels(); return false; }
  tool = 'place'; placingPartId = partId; ghostRot = gluedOf(host.board.parts[partId])?.rot ?? 0; selected = null; pendingPlace = null;
  host.onPullStage?.('place');
  updateGhost();
  const label = host.board.parts[partId].label;
  setStat(canGlue(partId) ? GLUE_PICK_MSG : pickText(`Click a hole for ${label}. R turns it.`, `Tap a hole for ${label}.`));
  host.updateHighlightAndPanels();
  return true;
}

function clearPendingHold() {
  if (!pendingHold) return;
  clearTimeout(pendingHold.timer);
  pendingHold = null;
}

function finishDrag(_d: DragState) {
  restoreOrbitForView();
}

function abortDrag(keepOrbitOff = false) {
  clearPendingHold();
  pendingTap = null;
  if (lockedPointer) {
    const pid = lockedPointer.pointerId;
    lockedPointer = null;
    if (keepOrbitOff) {
      suppressedPointerId = pid;
      orbit.enabled = false;
      orbit.enablePan = false;
      orbit.enableRotate = false;
    } else {
      restoreOrbitForView();
    }
  }
  if (!drag || !host) return;
  const d = drag;
  host.getPartsMesh()?.partGroups.get(d.partId)?.position.set(0, 0, 0);
  host.getPartsMesh()?.setPartDanger(d.partId, false);
  drag = null;
  if (keepOrbitOff) {
    suppressedPointerId = d.pointerId;
    orbit.enabled = false;
    orbit.enablePan = false;
    orbit.enableRotate = false;
  } else {
    finishDrag(d);
  }
}

export function abortPartDrag() {
  const hadDrag = Boolean(drag);
  abortDrag(true);
  if (hadDrag) draw();
}

export function clearEditState() {
  abortDrag(true);
  activePointers.clear();
  multiTouch = false;
  downMoved = false;
  exitPlacing();
  clearWirePreview();
  clearConnectPreview();
  pendingMerge = null;
  tool = 'select';
  selected = null;
  activeProblemIndex = null;
  updateProblemRing();
  clearHover();
}

export function cancelActive() {
  if (!host) return;
  host.onUserAction?.();
  if (drag) { abortDrag(true); setStat(''); draw(); return; }
  if (pendingMerge) { cancelMerge(); return; }
  if (wireStart !== null) {
    clearWirePreview();
    setStat('');
    host.syncBar(); draw(); return;
  }
  if (connectStart !== null) {
    clearConnectPreview();
    setStat(toolIdleStat('connect'));
    host.updateHighlightAndPanels(); return;
  }
  if (tool !== 'select') { exitPlacing(); clearWirePreview(); clearConnectPreview(); clearHover(); tool = 'select'; }
  else { selected = null; activeProblemIndex = null; updateProblemRing(); host.clearNetSelection(); }
  setStat(readyStat()); host.updateHighlightAndPanels();
}

function stepHistory(delta: -1 | 1): boolean {
  if (!host) return false;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  host.onUserAction?.();
  if (drag || pendingHold) { abortDrag(true); draw(); }
  if (pendingMerge) { pendingMerge = null; }
  if (wireStart !== null) {
    clearWirePreview();
    setStat('');
    host.syncBar();
    draw();
    return true;
  }
  if (connectStart !== null) {
    clearConnectPreview();
    setStat(toolIdleStat('connect'));
    host.updateHighlightAndPanels();
    return true;
  }
  const idx = historyIndex + delta;
  if (idx < 0 || idx >= history.length) return false;
  const prevErrors = host.getProblems().filter(p => p.level === 'error');
  const restored = JSON.parse(history[idx]) as HistorySnapshot;
  const restoredLayout = makeLayout(restored.placed, restored.wires, restored.cuts);
  let saveNotice = '';
  const commit = () => {
    historyIndex = idx;
    if (placingPartId && !(restored.parts ? restored.parts[placingPartId] : host!.board.parts[placingPartId])) exitPlacing();
    saveNotice = finalizeLayout(restoredLayout);
  };
  const ok = host.applySnapshot && (restored.parts !== undefined || restored.nets !== undefined || restored.board !== undefined)
    ? host.applySnapshot(restored, commit)
    : host.applyLayout(restoredLayout, commit);
  if (ok) {
    const msgParts = [saveNotice, newProblemsNotice(prevErrors)].filter(Boolean);
    setStat(msgParts.join(' '));
  }
  return ok;
}

export const undo = () => stepHistory(-1);
export const redo = () => stepHistory(1);
export const resetLayout = () => { if (host) tryLayout({ ...defaultLayout(host.board), cuts: [] }, { selected: null, resetTool: true }); };

export function download(name: string, text: string, mime: string) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  URL.revokeObjectURL(url);
}

export function exportLayout() {
  if (!host) return;
  if (host.onExportProject) {
    host.onExportProject();
    return;
  }
  const cur = host.getLayout(), name = `${host.board.name}.layout.json`;
  download(name, JSON.stringify(makeLayout(cur.placed, cur.wires, cur.cuts), null, 2), 'application/json');
  setStat(`Saved ${name}.`);
}

export function importLayoutJson(parsed: unknown, _label: string): boolean {
  if (!host) return false;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  const err = validateExternalLayout(host.board, parsed);
  if (err) { statError(err); return false; }
  const valid = parsed as Layout;
  return tryLayout({ placed: valid.placed, wires: valid.wires, cuts: valid.cuts ?? [] }, { selected: null, resetTool: true });
}

export function importLayout(file: File) {
  if (!host) return;
  if (host.isBuildMode()) { statError('Leave Build to make changes.'); return false; }
  file.text().then(txt => {
    let parsed: unknown;
    try { parsed = JSON.parse(txt); } catch { statError('That file is not a board layout.'); return; }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).format === 'perfboard-project' && host?.onImportProject) {
      host.onImportProject(parsed, file.name);
      return;
    }
    importLayoutJson(parsed, file.name);
  }).catch(() => statError('Could not read that file.'));
}

export function handleKey(rawKey: string, mods?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean }): boolean {
  if (!host) return false;
  let key = rawKey, ctrl = Boolean(mods?.ctrlKey), meta = Boolean(mods?.metaKey), shift = Boolean(mods?.shiftKey), alt = Boolean(mods?.altKey);
  if (!mods && rawKey.includes('+')) {
    const parts = rawKey.split('+'); key = parts.pop()!;
    for (const p of parts.map(s => s.toLowerCase())) {
      if (p === 'ctrl' || p === 'control') ctrl = true; else if (p === 'meta' || p === 'cmd') meta = true;
      else if (p === 'shift') shift = true; else if (p === 'alt') alt = true;
    }
  }
  const k = key.toLowerCase();
  if (alt) return false;
  const inBuild = host.isBuildMode(), inCase = Boolean(host.isCaseMode?.()), inTry = Boolean(host.isTryMode?.()), locked = inBuild || inCase;
  const drawing = tool === 'wire' || tool === 'trail' || tool === 'connect';
  if (ctrl || meta) {
    if (locked) return false;
    return k === 'z' ? (shift ? redo() : undo()) : k === 'y' ? redo() : false;
  }
  switch (k) {
    case '1': host.onView('front'); return true;
    case '2': host.onView('back'); return true;
    case '3': host.onView('iso'); return true;
    case 'v': host.onFlipView(); return true;
    case 'x': host.onXray(); return true;
    case 'l': if (inCase) return false; host.onLabels(); return true;
    case 'a': if (inCase) return false; host.onAirwires(); return true;
    case 'p': host.onTogglePhoto(); return true;
    case 'b': host.onToggleBuild(); return true;
    case '?': host.onHelp(); return true;
    case 'escape': case 'esc': if (inBuild) host.onExitBuild(); else if (!inCase) { if (!host.onCancelAutowire?.()) cancelActive(); } return true;
    case 'arrowleft': if (inBuild) { host.onBuildStep(-1); return true; } return !locked && !drawing && nudgeSelected(-outward(facingSide()), 0);
    case 'arrowright': if (inBuild) { host.onBuildStep(1); return true; } return !locked && !drawing && nudgeSelected(outward(facingSide()), 0);
    case 'r': return !locked && !drawing && rotateSelected();
    case 'f': return !locked && !drawing && flipSelected();
    case 'c': if (locked || !host.isProject) return false; setTool('connect'); return true;
    case 'w': if (locked) return false; setTool('wire'); return true;
    case 't': if (locked) return false; setTool('trail'); return true;
    case 'delete': return !locked && !drawing && wireStart === null && deleteSelected();
    case 'backspace':
      if (locked) return false;
      if (wireStart !== null) return undoBend();
      return !drawing && deleteSelected();
    case 'arrowup': return !locked && !drawing && nudgeSelected(0, -1);
    case 'arrowdown': return !locked && !drawing && nudgeSelected(0, 1);
    default: return false;
  }
}

export function onCameraChange() {
  if (!host) return;
  if (tool === 'place' && (hoveredHole || pendingPlace)) updateGhost();
  if (wireStart) updateWirePreview();
  if (connectStart) updateConnectPreview();
  if (hoverRing && (hoveredHole || hoveredPin?.hole)) {
    const face = facingSide();
    hoverRing.position.z = faceZ(host.board, face) + outward(face) * 0.06;
  }
  syncSelectedFace(facingSide());
}

export function getHighlightSets() {
  const parts = new Set<string>(), wires = new Set<string>(), pins = new Set<string>();
  const prob = activeProblem();
  if (prob && host) {
    for (const id of prob.refs.parts) parts.add(id);
    for (const id of prob.refs.wires) wires.add(id);
    for (const ref of prob.refs.pins) {
      pins.add(ref);
      const pid = ref.split('.')[0];
      if (host.board.parts[pid]) parts.add(pid);
    }
  }
  if (connectStart) pins.add(connectStart);
  if (selected && host) {
    const layout = host.getLayout();
    if (layout.placed[selected] || canGlue(selected)) parts.add(selected);
    else if (layout.wires.some(w => w.id === selected)) wires.add(selected);
  }
  return { parts, wires, pins };
}

function contextActions(): ContextActions {
  if (!host || host.isBuildMode() || host.isCaseMode?.() || host.isTryMode?.()) return 'none';
  if (wireStart !== null) return 'wiring';
  if (tool === 'place' && placingPartId) return 'place';
  if (tool === 'select' && selected) {
    const layout = host.getLayout();
    if (layout.placed[selected]) return layout.placed[selected].fitted === true ? 'none' : 'part';
    if (canGlue(selected)) return gluedOf(host.board.parts[selected]) ? 'glued' : 'glue';
    if (layout.wires.some(w => w.id === selected)) return 'wire';
  }
  return 'none';
}

function selectedSide(): Side | null {
  if (!host || !selected) return null;
  const layout = host.getLayout();
  return layout.placed[selected]?.side ?? layout.wires.find(w => w.id === selected)?.side ?? gluedOf(host.board.parts[selected])?.side ?? null;
}

export const getEditSnapshot = () => ({
  selected, tool, placingPartId, activeProblemIndex,
  contextActions: contextActions(),
  selectedSide: selectedSide(),
  pendingMerge,
  connectStart,
  placingGhost: ghostGroup.children.length > 0,
  wiring: wireStart !== null, bendMode, canUndoBend: wireStart !== null && wireVias.length > 0,
  hoveredHole: hoveredHole?.id ?? null,
  wirePreview: Boolean(wirePreviewLine?.visible || connectPreviewLine?.visible),
  historyLength: history.length, canUndo: historyIndex > 0, canRedo: historyIndex < history.length - 1,
});

function setRayFromClient(clientX: number, clientY: number): boolean {
  if (!host) return false;
  const r = host.canvas.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return true;
}

const setRayFromEvent = (e: PointerEvent) => setRayFromClient(e.clientX, e.clientY);

function hitFaceCell(face: Side): { c: number; r: number } | null {
  if (!host) return null;
  facePlane.constant = -faceZ(host.board, face);
  if (!raycaster.ray.intersectPlane(facePlane, hitPt)) return null;
  const p = host.board.board.pitch_mm;
  return {
    c: hitPt.x / p,
    r: host.board.board.rows - 1 - hitPt.y / p,
  };
}

function hitFaceHole(face: Side): { hole: HoleHit | null; dist: number } {
  if (!host) return { hole: null, dist: Infinity };
  facePlane.constant = -faceZ(host.board, face);
  if (!raycaster.ray.intersectPlane(facePlane, hitPt)) return { hole: null, dist: Infinity };
  const dist = raycaster.ray.origin.distanceTo(hitPt), h = nearestHole(host.board, hitPt.x, hitPt.y);
  if (!h) return { hole: null, dist };
  const [x, y] = holeXY(host.board, h.c, h.r);
  return { hole: { ...h, x, y }, dist };
}

function hitNearerPart(maxDist: number): string | null {
  const bodies = host?.getPartsMesh()?.bodyMeshes;
  if (!bodies?.length) return null;
  for (const h of raycaster.intersectObjects(bodies, false)) {
    if (h.distance < maxDist && h.object.userData?.pickKind === 'part' && h.object.userData?.partId) return h.object.userData.partId as string;
  }
  return null;
}

function findNearestPost(): string | null {
  const posts = host?.getPartsMesh()?.offboardPosts;
  if (!posts) return null;
  let bestD = POST_HIT_RADIUS_MM, bestRef: string | null = null;
  for (const [ref, pos] of posts) { const d = raycaster.ray.distanceToPoint(pos); if (d <= bestD) { bestD = d; bestRef = ref; } }
  return bestRef;
}

const tmpV0 = new THREE.Vector3(), tmpV1 = new THREE.Vector3(), tmpV2 = new THREE.Vector3();
const tmpW0 = new THREE.Vector3(), tmpW1 = new THREE.Vector3(), tmpW2 = new THREE.Vector3();
const tmpBox = new THREE.Box3(), tmpCorner = new THREE.Vector3(), tmpTriPt = new THREE.Vector3();

function closestPointOnSeg2D(
  px: number, py: number,
  ax: number, ay: number,
  bx: number, by: number,
): { distSq: number; t: number; x: number; y: number } {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  const x = ax + t * dx, y = ay + t * dy;
  const ex = px - x, ey = py - y;
  return { distSq: ex * ex + ey * ey, t, x, y };
}

function projectToClient(pt: THREE.Vector3, rect: DOMRect, out: THREE.Vector3): boolean {
  out.copy(pt).project(camera);
  if (out.z < -1 || out.z > 1) return false;
  out.x = rect.left + (out.x * 0.5 + 0.5) * rect.width;
  out.y = rect.top + (-out.y * 0.5 + 0.5) * rect.height;
  return true;
}

function pickNearestWire(clientX: number, clientY: number, radiusPx: number): string | null {
  if (!host || radiusPx <= 0) return null;
  const wiresGroup = host.getWiresMesh()?.group;
  if (!wiresGroup) return null;
  const rect = host.canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  camera.updateMatrixWorld();
  wiresGroup.updateMatrixWorld(true);

  const maxDistSq = radiusPx * radiusPx;
  const candidates: { wireId: string; distSq: number; sx: number; sy: number; worldPt: THREE.Vector3 }[] = [];

  for (const child of wiresGroup.children) {
    const ud = child.userData as { pickKind?: string; wireId?: string };
    if (ud.pickKind !== 'wire' || !ud.wireId || !(child instanceof THREE.Mesh)) continue;
    const geo = child.geometry as THREE.BufferGeometry;
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (!geo.boundingBox) continue;

    tmpBox.copy(geo.boundingBox).applyMatrix4(child.matrixWorld);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, anyVis = false;
    for (let i = 0; i < 8; i++) {
      tmpCorner.set(
        i & 1 ? tmpBox.max.x : tmpBox.min.x,
        i & 2 ? tmpBox.max.y : tmpBox.min.y,
        i & 4 ? tmpBox.max.z : tmpBox.min.z,
      );
      if (projectToClient(tmpCorner, rect, tmpV0)) {
        anyVis = true;
        if (tmpV0.x < minX) minX = tmpV0.x;
        if (tmpV0.x > maxX) maxX = tmpV0.x;
        if (tmpV0.y < minY) minY = tmpV0.y;
        if (tmpV0.y > maxY) maxY = tmpV0.y;
      }
    }
    if (!anyVis || clientX < minX - radiusPx || clientX > maxX + radiusPx || clientY < minY - radiusPx || clientY > maxY + radiusPx) {
      continue;
    }

    const pos = geo.attributes.position;
    if (!pos) continue;
    const index = geo.index;
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    let bestDistSq = maxDistSq + 1;
    let bestSx = 0, bestSy = 0;
    let bestWorld: THREE.Vector3 | null = null;

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      tmpW0.fromBufferAttribute(pos, i0).applyMatrix4(child.matrixWorld);
      tmpW1.fromBufferAttribute(pos, i1).applyMatrix4(child.matrixWorld);
      tmpW2.fromBufferAttribute(pos, i2).applyMatrix4(child.matrixWorld);
      if (!projectToClient(tmpW0, rect, tmpV0) || !projectToClient(tmpW1, rect, tmpV1) || !projectToClient(tmpW2, rect, tmpV2)) continue;
      for (const [sa, sb, wa, wb] of [
        [tmpV0, tmpV1, tmpW0, tmpW1],
        [tmpV1, tmpV2, tmpW1, tmpW2],
        [tmpV2, tmpV0, tmpW2, tmpW0],
      ] as const) {
        const seg = closestPointOnSeg2D(clientX, clientY, sa.x, sa.y, sb.x, sb.y);
        if (seg.distSq < bestDistSq) {
          bestDistSq = seg.distSq;
          bestSx = seg.x;
          bestSy = seg.y;
          tmpTriPt.copy(wa).lerp(wb, seg.t);
          bestWorld = bestWorld ? bestWorld.copy(tmpTriPt) : tmpTriPt.clone();
        }
      }
    }
    if (bestWorld && bestDistSq <= maxDistSq) {
      candidates.push({ wireId: ud.wireId, distSq: bestDistSq, sx: bestSx, sy: bestSy, worldPt: bestWorld });
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.distSq - b.distSq);

  const occluders: THREE.Object3D[] = [
    ...(host.getPartsMesh()?.bodyMeshes ?? []),
    ...(!host.getXray() ? [host.boardMesh.group] : []),
  ];
  for (const c of candidates) {
    if (!occluders.length) return c.wireId;
    if (!setRayFromClient(c.sx, c.sy)) continue;
    const wireDist = raycaster.ray.origin.distanceTo(c.worldPt);
    let occluded = false;
    for (const h of raycaster.intersectObjects(occluders, true)) {
      const margin = h.object.userData?.pickKind === 'part' ? 0.05 : 0.5;
      if (h.distance < wireDist - margin) { occluded = true; break; }
    }
    if (!occluded) return c.wireId;
  }
  return null;
}

function pickNearestPin(clientX: number, clientY: number, radiusPx: number): PinHit | null {
  if (!host || radiusPx <= 0) return null;
  const rect = host.canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  camera.updateMatrixWorld();
  const face = facingSide();
  const z = faceZ(host.board, face);
  const maxDistSq = radiusPx * radiusPx;
  let best: { hit: PinHit; distSq: number; sameFace: boolean } | null = null;

  const consider = (hit: PinHit, distSq: number, sameFace: boolean) => {
    if (distSq > maxDistSq) return;
    if (
      !best ||
      distSq < best.distSq - 1e-3 ||
      (Math.abs(distSq - best.distSq) <= 1e-3 && ((sameFace && !best.sameFace) || (sameFace === best.sameFace && hit.pinRef < best.hit.pinRef)))
    ) {
      best = { hit, distSq, sameFace };
    }
  };

  const layout = host.getLayout();
  for (const [partId, pl] of Object.entries(layout.placed)) {
    const part = host.board.parts[partId];
    if (!part || part.kind !== 'onboard') continue;
    for (const pc of pinCoords(host.board, partId, pl)) {
      if (!pc.inBounds || !pc.node) continue;
      const [x, y] = holeXY(host.board, pc.c, pc.r);
      tmpW0.set(x, y, z);
      if (!projectToClient(tmpW0, rect, tmpV0)) continue;
      const dx = tmpV0.x - clientX, dy = tmpV0.y - clientY;
      const distSq = dx * dx + dy * dy;
      if (distSq <= maxDistSq) {
        consider(
          {
            pinRef: pc.pinRef,
            node: pc.node,
            hole: { c: pc.c, r: pc.r, id: pc.node, x, y },
            worldPos: new THREE.Vector3(x, y, z + outward(face) * 0.35),
          },
          distSq,
          pl.side === face,
        );
      }
    }
  }

  const posts = host.getPartsMesh()?.offboardPosts;
  if (posts) {
    for (const [ref, pos] of posts) {
      if (!projectToClient(pos, rect, tmpV0)) continue;
      const dx = tmpV0.x - clientX, dy = tmpV0.y - clientY;
      const distSq = dx * dx + dy * dy;
      if (distSq <= maxDistSq) {
        consider({ pinRef: ref, node: ref, hole: null, worldPos: pos.clone() }, distSq, true);
      }
    }
  }

  return best ? (best as { hit: PinHit }).hit : null;
}

function pickSceneObject(clientX: number, clientY: number, wireRadiusPx = 0): { kind: 'part' | 'wire' | 'offboard'; id: string } | { kind: 'board' } | null {
  if (!host) return null;
  const targets: THREE.Object3D[] = [
    ...(host.getPartsMesh()?.bodyMeshes ?? []),
    ...(host.getWiresMesh() ? [host.getWiresMesh()!.group] : []),
    ...(!host.getXray() ? [host.boardMesh.group] : []),
  ];
  let centerHit: { kind: 'board' } | null = null;
  for (const h of raycaster.intersectObjects(targets, true)) {
    const ud = h.object.userData as { pickKind?: string; partId?: string; wireId?: string };
    if (ud.pickKind === 'wire' && ud.wireId) return { kind: 'wire', id: ud.wireId };
    if (ud.pickKind === 'part' && ud.partId) return { kind: 'part', id: ud.partId };
    if (ud.pickKind === 'offboard' && ud.partId) return { kind: 'offboard', id: ud.partId };
    if (h.object.name === 'fr4-slab' || h.object.name === 'pads-front' || h.object.name === 'pads-back') {
      centerHit = { kind: 'board' };
      break;
    }
  }
  if (wireRadiusPx > 0) {
    const nearWire = pickNearestWire(clientX, clientY, wireRadiusPx);
    setRayFromClient(clientX, clientY);
    if (nearWire) return { kind: 'wire', id: nearWire };
  }
  return centerHit;
}

function hasWireEnd(nodeId: string): boolean {
  if (!host || !parseHoleId(host.board, nodeId)) return false;
  return host.getLayout().wires.some(w => w.a === nodeId || w.b === nodeId);
}

export function hoverHoleStat(holeId: string): string {
  const check = host?.getCheck();
  if (!host || !check) return readyStat();
  const pins = check.nodeToPins.get(holeId) ?? [];
  const base = pins.length
    ? `${holeId}: ${pins.map(pinRef => {
        const net = check.pinToNet.get(pinRef);
        return net ? `${pinRef}, net ${net}` : pinRef;
      }).join(', ')}`
    : `${holeId}: free`;
  return base + (hasWireEnd(holeId) ? ', wire end' : '');
}

function formatHoverStat(hole: HoleHit): string {
  return hoverHoleStat(hole.id);
}

export function initEditor(h: EditHost, initialLayout: Layout) {
  host = h;
  history = [serializeHistory(initialLayout)];
  historyIndex = 0;

  const scale = h.board.board.pitch_mm / 2.54;
  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  hoverRing = new THREE.Mesh(
    new THREE.RingGeometry(0.95 * scale, 1.38 * scale, 24),
    new THREE.MeshBasicMaterial({ color: accentColor, side: THREE.DoubleSide }),
  );
  hoverRing.visible = false; hoverRing.name = 'hover-ring';

  const startRing = makeDualRing(h.board, 0.95 * scale, 1.45 * scale, new THREE.Color(cssVar('--accent-deep', '#25847e')), 0.08, 'wire-start-ring');
  wireStartRing = startRing.group;
  const probRing = makeDualRing(h.board, 1.08 * scale, 1.6 * scale, new THREE.Color(cssVar('--bad', '#b3261e')), 0.09, 'problem-ring');
  problemRing = probRing.group; problemRingMats = probRing.mats;

  const previewGeo = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(wirePreviewPositions, 3));
  previewGeo.setDrawRange(0, 0);
  wirePreviewLine = new THREE.Line(previewGeo, new THREE.LineBasicMaterial({ color: accentColor, depthTest: false }));
  wirePreviewLine.visible = false; wirePreviewLine.frustumCulled = false; wirePreviewLine.renderOrder = 15; wirePreviewLine.name = 'wire-preview';

  const connectGeo = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(connectPreviewPositions, 3));
  connectPreviewLine = new THREE.Line(
    connectGeo,
    new THREE.LineDashedMaterial({ color: accentColor, dashSize: 1.2, gapSize: 0.7, depthTest: false, depthWrite: false }),
  );
  connectPreviewLine.visible = false; connectPreviewLine.frustumCulled = false; connectPreviewLine.renderOrder = 15; connectPreviewLine.name = 'connect-preview';

  ghostGroup.name = 'placing-ghost';
  h.rootGroup.add(hoverRing, wireStartRing, problemRing, wirePreviewLine, connectPreviewLine, ghostGroup);

  const canvas = h.canvas;

  const restoreTapPose = (tap: TouchTap | null) => {
    if (!tap) return;
    camera.position.copy(tap.camPos);
    orbit.target.copy(tap.target);
    orbit.update();
  };

  const resetOrbitPointers = (pointerId?: number) => {
    if (pointerId !== undefined) {
      try { if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId); } catch { /* ignore */ }
    }
    orbit.connect(canvas);
    restoreOrbitForView();
  };

  let suppressGhostClick: { x: number; y: number; until: number } | null = null;
  window.addEventListener('click', e => {
    if (!suppressGhostClick) return;
    const g = suppressGhostClick;
    suppressGhostClick = null;
    if (performance.now() <= g.until && e.target !== canvas && !canvas.contains(e.target as Node)
      && Math.hypot(e.clientX - g.x, e.clientY - g.y) <= 28) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  window.addEventListener('pointerdown', e => {
    suppressGhostClick = null;
    lastPointerTouch = e.pointerType === 'touch';
    if (e.pointerType !== 'touch') return;
    activePointers.add(e.pointerId);
    if (activePointers.size > 1) {
      multiTouch = true;
      const hadDrag = Boolean(drag);
      abortDrag(e.target !== canvas);
      if (hadDrag) draw();
    }
  }, true);
  window.addEventListener('pointermove', e => {
    if (e.pointerType) lastPointerTouch = e.pointerType === 'touch';
  }, true);

  canvas.addEventListener('pointerdown', e => {
    if (errText && host?.statEl.textContent === errText) setStat('');
    if (e.pointerType === 'touch') {
      activePointers.add(e.pointerId);
      if (activePointers.size > 1) {
        multiTouch = true;
        clearPendingHold();
        pendingTap = null;
        if (drag) { abortDrag(); draw(); }
        return;
      }
    }
    if (!h.isReady() || h.isBuildMode() || e.button !== 0) { pendingTap = null; return; }
    downX = e.clientX; downY = e.clientY; downMoved = false;
    pendingTap = null;
    if (h.isCaseMode?.() || h.isTryMode?.()) return;
    if (!setRayFromEvent(e)) return;
    const face = facingSide();
    if (e.pointerType === 'touch') {
      pendingTap = {
        pointerId: e.pointerId,
        camPos: camera.position.clone(),
        target: orbit.target.clone(),
        face,
        placeHole: tool === 'place' && placingPartId ? hitFaceHole(face).hole : null,
        wireTarget: tool === 'wire' || tool === 'trail' ? (findNearestPost() ?? hitFaceHole(face).hole?.id ?? null) : tool === 'cut' ? (hitFaceHole(face).hole?.id ?? null) : null,
        connectPin: tool === 'connect' ? (pickNearestPin(e.clientX, e.clientY, PIN_TOUCH_PICK_PX)?.pinRef ?? null) : null,
        pick: tool === 'select' ? pickSceneObject(e.clientX, e.clientY, WIRE_TOUCH_PICK_PX) : null,
      };
    }
    if (tool !== 'select') return;
    const hit = e.pointerType === 'touch' ? pendingTap?.pick ?? null : pickSceneObject(e.clientX, e.clientY, 0);
    const pl = hit?.kind === 'part' ? h.getLayout().placed[hit.id] : undefined;
    if (!hit || hit.kind !== 'part' || !pl) return;
    const origC = colIndexOf(h.board, pl.col), origR = rowIndexOf(h.board, pl.row);
    const [startX, startY] = holeXY(h.board, origC, origR);
    if (e.pointerType === 'touch') {
      clearPendingHold();
      const pointerId = e.pointerId, partId = hit.id;
      const ph: PendingHold = {
        pointerId, partId, origC, origR, startX, startY,
        lastX: e.clientX, lastY: e.clientY,
        timer: window.setTimeout(() => {
          if (pendingHold !== ph) return;
          pendingHold = null;
          pendingTap = null;
          if (!h.isReady() || h.isBuildMode() || multiTouch || tool !== 'select') return;
          const curPl = h.getLayout().placed[partId];
          if (!curPl) return;
          if (rejectIfFitted(partId)) {
            suppressedPointerId = pointerId;
            orbit.enabled = false;
            orbit.enablePan = false;
            orbit.enableRotate = false;
            return;
          }
          const holdFace = facingSide();
          const cell = setRayFromClient(ph.lastX, ph.lastY) ? hitFaceCell(holdFace) : null;
          const grabDC = cell ? cell.c - origC : 0;
          const grabDR = cell ? cell.r - origR : 0;
          const wrongFace = holdFace !== curPl.side;
          drag = {
            partId, origC, origR, grabDC, grabDR, startX, startY,
            active: true, wrongFace, currHole: null, oobMsg: null,
            isTouch: true, pointerId,
          };
          orbit.enablePan = false;
          orbit.enableRotate = false;
          if (wrongFace) setStat('Turn the board over to move this part.');
          else {
            setStat('Drag to a hole, then let go.');
            navigator.vibrate?.(10);
          }
        }, TOUCH_HOLD_MS),
      };
      pendingHold = ph;
      return;
    }
    if (pl.fitted === true) {
      lockedPointer = { partId: hit.id, pointerId: e.pointerId };
      orbit.enabled = false;
      return;
    }
    const cell = hitFaceCell(face);
    const grabDC = cell ? cell.c - origC : 0;
    const grabDR = cell ? cell.r - origR : 0;
    drag = {
      partId: hit.id, origC, origR, grabDC, grabDR, startX, startY,
      active: false, wrongFace: face !== pl.side, currHole: null, oobMsg: null,
      isTouch: false, pointerId: e.pointerId,
    };
    orbit.enabled = false;
  });

  canvas.addEventListener('pointermove', e => {
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      if (drag && !drag.isTouch) {
        const pid = drag.pointerId;
        abortDrag();
        resetOrbitPointers(pid);
        setStat('');
        draw();
      } else if (lockedPointer && lockedPointer.pointerId === e.pointerId) {
        lockedPointer = null;
        resetOrbitPointers(e.pointerId);
      } else if (suppressedPointerId === e.pointerId) {
        suppressedPointerId = null;
        resetOrbitPointers(e.pointerId);
      }
    }
    if (suppressedPointerId === e.pointerId) return;
    if (multiTouch || !h.isReady() || h.isBuildMode()) return;
    const slop = pointerSlop(e);
    const movedPx = Math.hypot(e.clientX - downX, e.clientY - downY);
    if (h.isCaseMode?.() || h.isTryMode?.()) {
      if (movedPx > slop) downMoved = true;
      return;
    }
    if (movedPx > slop) {
      downMoved = true;
      if (e.pointerType === 'touch') { clearPendingHold(); pendingTap = null; }
    } else if (pendingHold && e.pointerId === pendingHold.pointerId) {
      pendingHold.lastX = e.clientX;
      pendingHold.lastY = e.clientY;
      return;
    }

    if (lockedPointer && e.pointerId === lockedPointer.pointerId) {
      if (movedPx >= DRAG_THRESHOLD_PX) {
        const partId = lockedPointer.partId;
        lockedPointer = null;
        rejectIfFitted(partId);
        suppressedPointerId = e.pointerId;
        orbit.enabled = false;
        orbit.enablePan = false;
        orbit.enableRotate = false;
      }
      return;
    }

    if (drag && !drag.isTouch && !drag.active && movedPx >= DRAG_THRESHOLD_PX) {
      drag.active = true;
      if (drag.wrongFace) { setStat('Turn the board over to move this part.'); return; }
    }
    if (e.pointerType === 'touch' && !drag) return;
    if (drag && e.pointerId !== drag.pointerId) return;
    if (!setRayFromEvent(e)) return;
    const face = facingSide();

    if (drag) {
      if (drag.active && !drag.wrongFace) {
        const cell = hitFaceCell(face);
        if (cell) {
          const tc = Math.round(cell.c - drag.grabDC), tr = Math.round(cell.r - drag.grabDR);
          const targetId = holeIdAt(h.board, tc, tr);
          const key = targetId ?? `${tc},${tr}`;
          if (key !== drag.currHole?.id) {
            const pl = h.getLayout().placed[drag.partId];
            if (!pl) { abortDrag(true); draw(); return; }
            const [tx, ty] = holeXY(h.board, tc, tr);
            h.getPartsMesh()?.partGroups.get(drag.partId)?.position.set(tx - drag.startX, ty - drag.startY, 0);
            const err = boundsErrorAt(h.board, drag.partId, tc, tr, pl.side, pl.rot ?? 0)
              ?? (targetId ? null : 'Does not fit there.');
            h.getPartsMesh()?.setPartDanger(drag.partId, err !== null);
            drag.currHole = { c: tc, r: tr, id: key, x: tx, y: ty };
            drag.oobMsg = err;
            setStat(err ?? targetId ?? ''); draw();
          }
        }
      }
      return;
    }

    if (tool === 'connect') {
      const nearPin = pickNearestPin(e.clientX, e.clientY, PIN_MOUSE_PICK_PX);
      const pinChanged = nearPin?.pinRef !== hoveredPin?.pinRef;
      hoveredPin = nearPin;
      hoveredHole = nearPin?.hole ?? null;
      hoveredPart = null;
      hoveredPost = nearPin && !nearPin.hole ? nearPin.pinRef : null;

      let needsDraw = false;
      if (nearPin?.hole) {
        hoverRing!.position.set(nearPin.hole.x, nearPin.hole.y, faceZ(h.board, face) + outward(face) * 0.06);
        if (!hoverRing!.visible || pinChanged) needsDraw = true;
        hoverRing!.visible = true;
      } else if (hoverRing!.visible) {
        hoverRing!.visible = false;
        needsDraw = true;
      }

      if (connectStart) {
        facePlane.constant = -faceZ(h.board, face);
        if (raycaster.ray.intersectPlane(facePlane, hitPt)) {
          connectCursorPos = new THREE.Vector3(hitPt.x, hitPt.y, faceZ(h.board, face) + outward(face) * 0.35);
        } else {
          connectCursorPos = null;
        }
        updateConnectPreview();
        needsDraw = true;
        if (pinChanged) {
          if (nearPin) hoverStat(nearPin.pinRef);
          else hoverStat(connectStartedStat(connectStart));
        }
      } else if (pinChanged) {
        if (nearPin) {
          connectNoticeActive = false;
          hoverStat(nearPin.pinRef);
        } else if (!connectNoticeActive && !pendingMerge) {
          hoverStat(toolIdleStat('connect'));
        }
      }
      if (needsDraw) draw();
      return;
    }

    const { hole, dist } = hitFaceHole(face);
    const hitPart = tool === 'select' ? hitNearerPart(dist) : null;
    const nearest = hitPart ? null : hole;
    const nearPost = tool === 'wire' || tool === 'trail' ? findNearestPost() : null;
    const holeChanged = nearest?.id !== hoveredHole?.id, partChanged = hitPart !== hoveredPart, postChanged = nearPost !== hoveredPost;
    hoveredHole = nearest; hoveredPart = hitPart; hoveredPost = nearPost;

    let needsDraw = false;
    if (nearest) {
      hoverRing!.position.set(nearest.x, nearest.y, faceZ(h.board, face) + outward(face) * 0.06);
      if (!hoverRing!.visible || holeChanged) needsDraw = true;
      hoverRing!.visible = true;
    } else if (hoverRing!.visible) { hoverRing!.visible = false; needsDraw = true; }

    if (tool === 'place' && (holeChanged || postChanged)) {
      updateGhost(); needsDraw = true;
      if (nearest && placingPartId) hoverStat(placingStat(nearest, face));
    } else if (tool === 'cut' && holeChanged) {
      hoverStat(nearest ? `${nearest.id}${(h.getLayout().cuts ?? []).includes(nearest.id) ? ' (cut — click to restore)' : ' (click to cut strip)'}` : toolIdleStat('cut'));
    } else if ((tool === 'wire' || tool === 'trail') && (holeChanged || postChanged)) {
      if (wireStart) { updateWirePreview(); needsDraw = true; }
      const target = nearPost ?? nearest?.id ?? null;
      if (target) {
        const base = wireStart ? `${wireStart}${wireVias.length ? ` via ${wireVias.join(', ')}` : ''} to ${target}` : target;
        const msg = base + (hasWireEnd(target) ? ', wire end' : '');
        if (wireStart) setWireStat(msg, face);
        else hoverStat(msg);
      }
    } else if (tool === 'select' && (holeChanged || partChanged)) {
      hoverStat(hitPart ? `${h.board.parts[hitPart].label} (${hitPart})` : nearest ? formatHoverStat(nearest) : readyStat());
    }
    if (needsDraw) draw();
  });

  canvas.addEventListener('pointerup', e => {
    const isTouch = e.pointerType === 'touch';
    const tap = isTouch && pendingTap?.pointerId === e.pointerId ? pendingTap : null;
    if (isTouch && pendingTap?.pointerId === e.pointerId) pendingTap = null;
    if (isTouch) {
      activePointers.delete(e.pointerId);
      if (multiTouch) {
        if (activePointers.size === 0) multiTouch = false;
        return;
      }
    }
    if (suppressedPointerId === e.pointerId) return;
    if (!h.isReady() || h.isBuildMode() || e.button !== 0) {
      if (drag && e.pointerId === drag.pointerId) { abortDrag(); draw(); }
      else if (lockedPointer && e.pointerId === lockedPointer.pointerId) { lockedPointer = null; restoreOrbitForView(); }
      else if (pendingHold && e.pointerId === pendingHold.pointerId) clearPendingHold();
      return;
    }
    if (h.isTryMode?.()) return;
    if (h.isCaseMode?.()) {
      if (!downMoved && Math.hypot(e.clientX - downX, e.clientY - downY) <= pointerSlop(e) && setRayFromEvent(e)) {
        const targets: THREE.Object3D[] = [
          ...(h.getPartsMesh()?.bodyMeshes ?? []),
          ...(h.getCasePickMeshes?.() ?? []),
        ];
        const hits = raycaster.intersectObjects(targets, true);
        for (const hit of hits) {
          let obj: THREE.Object3D | null = hit.object;
          while (obj) {
            if (typeof obj.userData?.partId === 'string') {
              h.onCaseTapPart?.(obj.userData.partId);
              break;
            }
            obj = obj.parent;
          }
          if (obj) break;
        }
      }
      return;
    }

    if (pendingHold && e.pointerId === pendingHold.pointerId) {
      const partId = pendingHold.partId;
      clearPendingHold();
      if (!downMoved && Math.hypot(e.clientX - downX, e.clientY - downY) <= TOUCH_SLOP_PX) {
        restoreTapPose(tap);
        clearHover();
        const pl = h.getLayout().placed[partId];
        selectItem(partId);
        if (pl) setStat(partSelectedStat(pl, true));
      }
      return;
    }

    if (lockedPointer && e.pointerId === lockedPointer.pointerId) {
      const partId = lockedPointer.partId;
      lockedPointer = null;
      restoreOrbitForView();
      const pl = h.getLayout().placed[partId];
      if (pl) {
        selectItem(partId);
        setStat(partSelectedStat(pl, false));
      }
      return;
    }

    if (drag && e.pointerId === drag.pointerId) {
      const d = drag;
      drag = null;
      if (!d.active) {
        finishDrag(d);
        const pl = h.getLayout().placed[d.partId];
        if (pl) {
          selectItem(d.partId);
          setStat(partSelectedStat(pl, d.isTouch));
        }
        return;
      }
      if (d.wrongFace) {
        finishDrag(d);
        return;
      }
      const pl = h.getLayout().placed[d.partId];
      if (!pl) {
        h.getPartsMesh()?.partGroups.get(d.partId)?.position.set(0, 0, 0);
        h.getPartsMesh()?.setPartDanger(d.partId, false);
        finishDrag(d);
        draw();
        return;
      }
      const curC = colIndexOf(h.board, pl.col), curR = rowIndexOf(h.board, pl.row);
      if (d.currHole && !d.oobMsg && (d.currHole.c !== curC || d.currHole.r !== curR)) {
        const ok = updatePart(d.partId, { ...pl, col: h.board.board.colLabels[d.currHole.c], row: h.board.board.rowLabels[d.currHole.r] });
        if (ok) {
          finishDrag(d);
        } else {
          h.getPartsMesh()?.partGroups.get(d.partId)?.position.set(0, 0, 0);
          h.getPartsMesh()?.setPartDanger(d.partId, false);
          finishDrag(d);
          draw();
        }
      } else {
        h.getPartsMesh()?.partGroups.get(d.partId)?.position.set(0, 0, 0);
        h.getPartsMesh()?.setPartDanger(d.partId, false);
        finishDrag(d);
        if (d.oobMsg) {
          statError(d.oobMsg);
          draw();
        } else {
          if (d.isTouch) clearHover();
          selectItem(d.partId);
          setStat(partSelectedStat(pl, d.isTouch));
        }
      }
      return;
    }

    if (downMoved || Math.hypot(e.clientX - downX, e.clientY - downY) > pointerSlop(e)) return;
    if (isTouch) {
      if (!tap) return;
      restoreTapPose(tap);
      clearHover();
      const armGhostGuard = () => {
        suppressGhostClick = { x: e.clientX, y: e.clientY, until: performance.now() + 450 };
      };
      if (tool === 'place' && placingPartId) {
        const hole = tap.placeHole;
        if (!hole) {
          if (isTinyHoles()) setStat('Pinch to zoom in, then tap a hole.');
          return;
        }
        armGhostGuard();
        if (pendingPlace && pendingPlace.hole.id === hole.id && pendingPlace.face === tap.face) {
          placeAt(placingPartId, hole.id, tap.face, ghostRot);
        } else {
          pendingPlace = { hole, face: tap.face };
          updateGhost();
          const err = placingErr(hole, tap.face);
          const label = h.board.parts[placingPartId]?.label ?? placingPartId;
          const zoomTail = isTinyHoles() ? ', or pinch to zoom in' : '';
          setStat(err ?? `Tap ${hole.id} again to place ${label}${zoomTail}.`);
          draw();
        }
        return;
      }
      if (tool === 'connect') {
        if (tap.connectPin) { armGhostGuard(); clickPin(tap.connectPin); }
        else if (isTinyHoles()) setStat('Pinch to zoom in, then tap a pin.');
        return;
      }
      if (tool === 'wire' || tool === 'trail' || tool === 'cut') {
        if (tap.wireTarget) { armGhostGuard(); clickNode(tap.wireTarget, tap.face, e.shiftKey); }
        else if (isTinyHoles()) setStat('Pinch to zoom in, then tap a hole.');
        return;
      }
      if (tap.pick?.kind === 'wire' || tap.pick?.kind === 'part' || (tap.pick?.kind === 'offboard' && canGlue(tap.pick.id))) {
        armGhostGuard();
        selectItem(tap.pick.id);
        const pl = tap.pick.kind === 'part' ? h.getLayout().placed[tap.pick.id] : undefined;
        if (pl) setStat(partSelectedStat(pl, true));
      } else if (tap.pick?.kind === 'offboard') {
        setStat('This sits off the board and joins by leads.');
      } else cancelActive();
      return;
    }

    if (!setRayFromEvent(e)) return;
    const face = facingSide();
    if (tool === 'place' && placingPartId) {
      const { hole } = hitFaceHole(face);
      if (!hole) return;
      placeAt(placingPartId, hole.id, face, ghostRot);
      return;
    }
    if (tool === 'connect') {
      const pin = pickNearestPin(e.clientX, e.clientY, PIN_MOUSE_PICK_PX);
      if (pin) clickPin(pin.pinRef);
      return;
    }
    if (tool === 'wire' || tool === 'trail' || tool === 'cut') {
      const target = tool === 'cut' ? (hitFaceHole(face).hole?.id ?? null) : (findNearestPost() ?? hitFaceHole(face).hole?.id ?? null);
      if (target) clickNode(target, face, e.shiftKey);
      return;
    }
    const hit = pickSceneObject(e.clientX, e.clientY, WIRE_MOUSE_PICK_PX);
    if (hit?.kind === 'wire' || hit?.kind === 'part' || (hit?.kind === 'offboard' && canGlue(hit.id))) {
      selectItem(hit.id);
      const pl = hit.kind === 'part' ? h.getLayout().placed[hit.id] : undefined;
      if (pl) setStat(partSelectedStat(pl, false));
    } else if (hit?.kind === 'offboard') {
      setStat('This sits off the board and joins by leads.');
    } else cancelActive();
  });

  canvas.addEventListener('pointercancel', e => {
    if (e.pointerType === 'touch') {
      activePointers.delete(e.pointerId);
      if (activePointers.size === 0) multiTouch = false;
    }
    if (pendingTap?.pointerId === e.pointerId) pendingTap = null;
    if (suppressedPointerId === e.pointerId) { suppressedPointerId = null; restoreOrbitForView(); }
    abortDrag(); draw();
  });
  const cleanupWindowPointer = (e: PointerEvent) => {
    if (e.pointerType === 'touch') {
      activePointers.delete(e.pointerId);
      if (activePointers.size === 0) multiTouch = false;
      if (pendingTap?.pointerId === e.pointerId) pendingTap = null;
      if (pendingHold?.pointerId === e.pointerId) clearPendingHold();
      if (drag?.isTouch && drag.pointerId === e.pointerId) { abortDrag(); draw(); }
    }
    if (suppressedPointerId === e.pointerId) {
      suppressedPointerId = null;
      restoreOrbitForView();
    }
  };
  window.addEventListener('pointerup', cleanupWindowPointer);
  window.addEventListener('pointercancel', cleanupWindowPointer);
  window.addEventListener('blur', () => {
    const hadDrag = Boolean(drag);
    const pid = drag?.pointerId ?? lockedPointer?.pointerId ?? suppressedPointerId ?? undefined;
    if (!hadDrag && !pendingHold && !lockedPointer && suppressedPointerId === null) return;
    abortDrag();
    suppressedPointerId = null;
    activePointers.clear();
    multiTouch = false;
    resetOrbitPointers(pid);
    if (hadDrag) { setStat(''); draw(); }
  });
  canvas.addEventListener('pointerleave', e => {
    if (!h.isReady() || drag || lockedPointer || e.pointerType === 'touch') return;
    hoveredHole = hoveredPart = hoveredPost = null;
    hoveredPin = null;
    connectCursorPos = null;
    let needsDraw = false;
    if (hoverRing!.visible) { hoverRing!.visible = false; needsDraw = true; }
    if (tool === 'place' && ghostGroup.children.length > 0) { clearGhost(); needsDraw = true; }
    if (wireStart) { updateWirePreview(); needsDraw = true; }
    else if (wirePreviewLine!.visible) { wirePreviewLine!.visible = false; needsDraw = true; }
    if (connectPreviewLine!.visible) { connectPreviewLine!.visible = false; needsDraw = true; }
    if (needsDraw) draw();
  });

  window.addEventListener('keydown', e => {
    const t = e.target instanceof HTMLElement ? e.target : null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (t?.closest('dialog') || document.querySelector('dialog[open]') || document.querySelector('#home')) return;
    if (handleKey(e.key, e) && (e.ctrlKey || e.metaKey || e.key.startsWith('Arrow') || e.key === 'Backspace')) e.preventDefault();
  });
}
