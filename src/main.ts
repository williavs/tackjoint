import './styles/theme.css';
import './styles/ui.css';
import * as THREE from 'three';
import { type AutowireDockState, type StageName, type ToolName, initBar, initHelp } from './bar.ts';
import type { AutowireWorkerReq, AutowireWorkerRes } from './autowireWorker.ts';
import { type Plan, type SuggestedMove, type UnjoinedInfo } from './core/autowire.ts';
import { type BoardMeshResult, buildBoardMesh } from './boardMesh.ts';
import { APP_NAME } from './brand.ts';
import { replaceCardKeepingFocus } from './buildMeter.ts';
import * as bld from './build.ts';
import { camera, setHolePitch, touched } from './camera.ts';
import * as cas from './caseStage.ts';
import { type Airwire, type Analysis, type Problem, type SolderStep, type Thread, analyze, isStripboard } from './core/access.ts';
import { defaultLayout, holeXY, loadBoard, makeLayout, parseHoleId, pinCoords } from './core/board.ts';
import { caseToml } from './core/caseExport.ts';
import { type CaseSettings, validateCaseSettings } from './core/casePlan.ts';
import { type BoardExtras, DEFAULTS, type Glued, applyExtras, boardX, bodyBoxMm, faceZ, gluedOf, jointFace, outward, partX } from './core/extras.ts';
import {
  type Project,
  type ProjectCode,
  applyPartEdit,
  applyPartRemove,
  boardToProject,
  cloneProjectCode,
  makePartId,
  makeShelfPartId,
  nextPartLabel,
  parseLaunchParams,
  pickPartColor,
  setBoardPlated,
  setBoardStrips,
  toBoard,
} from './core/project.ts';
import { MAX_PBM_BYTES, type ModelFit, type TurnAxis, type Vec3, applyModelToPart, applyTurns, base64ToBytes, clearModelFromPart, decodePbm, fitPartModel, modelSummary, nudgePartModel, turnRotate } from './core/pbm.ts';
import { benchSheet } from './core/sheet.ts';
import { shelfToPart, valueLabel } from './core/shelf.ts';
import type { Board, Layout, OnboardPart, Part, PartCredit, Side } from './core/types.ts';
import * as ed from './edit.ts';
import { loadExamples, openExampleBySlug, openHome } from './home.ts';
import { renderChecksPanel, renderNetsPanel, renderPartsPanel } from './panels.ts';
import { openPartDialog } from './partDialog.ts';
import { type PartsMeshResult, buildPartsMesh, probeMeshesSurfaceZ } from './partMesh.ts';
import { getLoadedLookCredits, loadPerfwrightCatalog, lookDebug, releaseLookResources } from './lookCache.ts';
import * as photo from './photo.ts';
import { type PickerSelection, loadShelfOnce, openPartPicker } from './picker.ts';
import { deleteFirmwareFiles } from './sim/firmwareDrop.ts';
import { applyKeyChanges } from './sim/keys.ts';
import { bakeStepInWorker } from './stepCache.ts';
import type { Suggestion } from './suggest.ts';
import * as store from './store.ts';
import { type ViewName, draw, facingSide, flipView, getCanvas, isFlipping, onCameraMove, reframeIfUntouched, setFrameBoxProvider, setView, show, syncCanvasSize } from './view.ts';
import type { TryStageFacts } from './tryStage.ts';
import { type AirwiresMeshResult, type CheckResult, type ThreadMarksMeshResult, type WiresMeshResult, buildAirwiresMesh, buildThreadMarksMesh, buildWiresMesh, netColorMap, netColorsFor, netPalette } from './wireMesh.ts';

interface PbFacts {
  holes: number; padsFront: number; padsBack: number; plated: boolean; stripboard: boolean; cuts: string[];
  parts: { id: string; side: Side; box: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number } }[];
  pins: { ref: string; x: number; y: number; zBody: number; zTip: number }[];
  wires: { id: string; points: number }[];
  offboard: string[];
  offboardBlocks: string[];
  padMeshes: Record<string, number>;
  glued: Record<string, Glued | null>;
  netColors: Record<string, string>;
  netPalette: { fixed: Record<string, string>; palette: string[] };
  view: ViewName; xray: boolean; selected: string | null; tool: ToolName; placingGhost: boolean; wiring: boolean; bendMode: boolean; hoveredHole: string | null; wirePreview: boolean; historyLength: number; working: Side;
  build: boolean; step: number; rings: number; threadRings: number; postRings: number; threadMarks: number; pinLabels: number; pin1Visible: number; pin1DotsVisible: number; highlightedWire: string | null; fadedWires: string[]; airwires: number; leadTails: number; leadTailsDashed: number; leadTailMaterials: { name: string; type: string; opacity: number }[];
  photos: { front: boolean; back: boolean; visible: boolean };
  bodyOpacity: { front: number; back: number };
  boardLabelColor: string;
  boardSizeMm: [number, number] | null;
  boardTexturePx: [number, number] | null;
  realShapes: string[];
  partLooks: Record<string, 'step' | 'look' | 'perfwright' | 'box'>;
  models: Record<string, { name: string; bytes: number; fit: ModelFit; size_mm: Vec3 }>;
  partDrawnBoxes: Record<string, { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }>;
  pin1SurfaceInfo: Record<string, { dotZ: number; surfaceZ: number | null; gapMm: number | null }>;
  ledBodyColors: Record<string, string>;
  lookCache: { indexLoaded: boolean };
  pickerMetrics: { lastOpenMs: number; lastShapeMs: number | null; lastPreview: typeof lookDebug.lastPreview };
  case: cas.CaseStageFacts;
  try: TryStageFacts;
  meter: ReturnType<typeof bld.getBuildMeterFacts>;
  narrow: boolean; stage: StageName; sheet: 'open' | 'closed'; viewW: number; viewH: number; holePitchPx: number;
}

interface PbDebug {
  board: Board; readonly layout: Layout;
  setLayout: (layout: Layout) => void; view: (name: ViewName) => void;
  place: (partId: string, holeId: string, side: Side, rot?: number) => boolean;
  unplace: (partId: string) => boolean;
  glue: (partId: string, holeId: string, side: Side, rot?: number) => boolean;
  unglue: (partId: string) => boolean;
  addWire: (a: string, b: string, side: Side, kind?: 'solder', via?: string[]) => boolean;
  click: (holeOrPost: string, opts?: { shift?: boolean }) => void;
  select: (id: string | null) => void; key: (name: string) => boolean;
  undo: () => boolean; redo: () => boolean; setPlated: (on: boolean) => boolean; problems: () => Problem[];
  reset: () => void; facts: () => PbFacts; hover: (holeId: string) => string;
  holeScreen: (id: string) => { x: number; y: number } | null;
  postScreen: (ref: string) => { x: number; y: number } | null;
  worldScreen: (pt: [number, number, number]) => { x: number; y: number } | null;
  netColorsFor: (names: string[]) => Record<string, string>;
  build: (on: boolean) => boolean; step: (i?: number) => number; steps: () => SolderStep[];
  sheet: () => string; caseToml: () => string; airwires: () => Airwire[];
  photo: (face: Side, src: string, corners: [number, number][]) => Promise<boolean>;
  photoPick: (face: Side, src: string) => Promise<boolean>;
  photoPixel: (face: Side, holeId: string) => [number, number, number, number] | null;
  photoClear: (face?: Side) => void;
  examples: () => Promise<{ slug: string; title: string }[]>;
  openExample: (slug: string) => Promise<string>;
  setModel: (partId: string, name: string, bytes: string | ArrayBuffer | null, opts?: { turn?: TurnAxis[]; move?: Vec3; fit?: ModelFit }) => Promise<Vec3 | null>;
  exportProject: () => Promise<string>;
  importProject: (text: string) => Promise<string>;
  clearFirmware: () => Promise<void>;
}

declare global { interface Window { pb?: PbDebug; } }

const barEl = document.querySelector<HTMLElement>('#bar');
const boardBtnEl = document.querySelector<HTMLButtonElement>('#board-btn');
const stagesEl = document.querySelector<HTMLElement>('#stages');
const toolsEl = document.querySelector<HTMLElement>('#tools');
const viewBarEl = document.querySelector<HTMLElement>('#view-bar');
const dockEl = document.querySelector<HTMLElement>('#dock');
const panelNextEl = document.querySelector<HTMLElement>('.panel-next');
const statEl = document.querySelector<HTMLElement>('#stat');
const partsEl = document.querySelector<HTMLElement>('#parts');
const netsEl = document.querySelector<HTMLElement>('#nets');
const checksEl = document.querySelector<HTMLElement>('#checks');
const tryPanelEl = document.querySelector<HTMLElement>('#try-panel');
const stepDockEl = document.querySelector<HTMLElement>('#step-dock');
const casePanelEl = document.querySelector<HTMLElement>('#case-panel');
const mainEl = document.querySelector<HTMLElement>('main');
const pickerEl = document.querySelector<HTMLDialogElement>('#picker');
const photoPickEl = document.querySelector<HTMLDialogElement>('#photo-pick');
const helpEl = document.querySelector<HTMLDialogElement>('#help');
const storageEl = document.querySelector<HTMLDialogElement>('#storage-dialog');
const sheetEl = document.querySelector<HTMLPreElement>('#sheet');
if (!barEl || !boardBtnEl || !stagesEl || !toolsEl || !viewBarEl || !dockEl || !panelNextEl || !statEl || !partsEl || !netsEl || !checksEl || !tryPanelEl || !stepDockEl || !casePanelEl || !mainEl || !pickerEl || !photoPickEl || !helpEl || !storageEl || !sheetEl) throw new Error('missing required layout elements');
document.title = boardBtnEl.textContent = APP_NAME;
function boardCredits(): PartCredit[] {
  const parts = state.board?.parts;
  if (!parts) return [];
  const seen = new Set<string>();
  const out: PartCredit[] = [];
  const sourceIds: string[] = [];
  for (const p of Object.values(parts)) {
    if (p.source) sourceIds.push(p.source);
    const c = p.credit;
    if (!c || !c.name || !c.licence) continue;
    const key = `${c.name}\0${c.licence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: c.name, licence: c.licence });
  }
  for (const lc of getLoadedLookCredits(sourceIds)) {
    const key = `${lc.name}\0${lc.licence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lc);
  }
  return out;
}

const openHelp = initHelp(helpEl, () => isNarrow() || ed.isLastPointerTouch(), boardCredits);

let currentProject: Project | null = null;
let boardLoaded = false;

async function fetchBoard(name: string): Promise<Board> {
  const base = `${import.meta.env.BASE_URL}boards/${name}`;
  const [jsRes, jsonRes] = await Promise.all([fetch(`${base}.js`), fetch(`${base}.3d.json`)]);
  if (!jsRes.ok) throw new Error(`failed to load ${base}.js (${jsRes.status})`);
  if (!jsonRes.ok) throw new Error(`failed to load ${base}.3d.json (${jsonRes.status})`);
  const [src, extras] = await Promise.all([jsRes.text(), jsonRes.json() as Promise<BoardExtras>]);
  return applyExtras(loadBoard(src), extras);
}

async function fetchSampleAsProject(): Promise<Project> {
  if (!currentProject && state.board && state.layout && state.board.name === store.SAMPLE_BOARD_NAME) {
    return boardToProject(state.board, state.layout, { id: store.SAMPLE_BOARD_NAME, name: store.SAMPLE_LABEL });
  }
  const b = await fetchBoard(store.SAMPLE_BOARD_NAME);
  const { layout } = ed.loadInitialLayout(b);
  return boardToProject(b, layout, { id: store.SAMPLE_BOARD_NAME, name: store.SAMPLE_LABEL });
}

function setHeaderTitle(name: string) {
  boardBtnEl!.textContent = name;
  document.title = `${name} - ${APP_NAME}`;
}

const exampleHooks = {
  examples: () => loadExamples().then(list => list.map(({ slug, title }) => ({ slug, title }))),
  openExample: (slug: string) => openExampleBySlug(slug),
};

function showHomeScreen(notice?: string | null) {
  bar.closeMenus();
  if (!window.pb) window.pb = exampleHooks as PbDebug;
  openHome({
    canClose: boardLoaded,
    currentProjectId: currentProject?.id ?? null,
    notice: notice ?? null,
    onRenamedCurrent: name => {
      if (currentProject) {
        currentProject.name = name;
        if (state.board) state.board.name = name;
        setHeaderTitle(name);
      }
    },
    onDeletedCurrent: () => {
      boardLoaded = false;
      currentProject = null;
      releaseLookResources();
    },
    onImportLayout: (parsed, fileName) => ed.importLayoutJson(parsed, fileName),
    onOpenStorage: refreshHome => openStorage(refreshHome),
    fetchSampleProject: fetchSampleAsProject,
  });
}

function applyBoardJsonFromDialog(next: Project): boolean {
  if (!currentProject || !state.layout || bld.isBuildMode()) return false;
  const sameGrid =
    next.board.cols === currentProject.board.cols &&
    next.board.rows === currentProject.board.rows &&
    next.board.pitch_mm === currentProject.board.pitch_mm;
  if (!sameGrid) {
    const resized: Project = { ...next, id: currentProject.id, updated: new Date().toISOString() };
    if (!store.saveProject(resized)) return false;
    location.href = `?p=${encodeURIComponent(resized.id)}`;
    return true;
  }
  const prevName = currentProject.name, prevCase = currentProject.case, prevCode = currentProject.code;
  currentProject = {
    ...currentProject,
    name: next.name,
    ...(next.case !== undefined ? { case: structuredClone(next.case) } : {}),
    ...(next.code !== undefined ? { code: cloneProjectCode(next.code) } : {}),
  };
  if (next.case === undefined) delete currentProject.case;
  if (next.code === undefined) delete currentProject.code;
  if (state.board) state.board.name = next.name;
  setHeaderTitle(next.name);
  const ok = ed.commitProjectChange(
    structuredClone(next.parts),
    structuredClone(next.nets),
    structuredClone(next.layout),
    { board: structuredClone(next.board) },
  );
  if (!ok) {
    currentProject.name = prevName;
    if (prevCase !== undefined) currentProject.case = prevCase; else delete currentProject.case;
    if (prevCode !== undefined) currentProject.code = prevCode; else delete currentProject.code;
    if (state.board) state.board.name = prevName;
    setHeaderTitle(prevName);
    return false;
  }
  cas.onBoardChanged();
  return true;
}

function openStorage(onChanged?: () => void) {
  void import('./storageDialog.ts').then(({ openStorageDialog }) => {
    openStorageDialog({
      dialogEl: storageEl!,
      getCurrentProject: () => (currentProject && state.layout ? { ...currentProject, layout: state.layout } : null),
      isLocked: () => bld.isBuildMode(),
      onApplyProjectJson: applyBoardJsonFromDialog,
      onWorkspaceChanged: () => { onChanged?.(); syncBar(); },
    });
  });
}

boardBtnEl.addEventListener('click', () => {
  if (boardLoaded) showHomeScreen();
});
window.addEventListener('pagehide', () => releaseLookResources());

const state = {
  board: null as Board | null, layout: null as Layout | null, analysis: null as Analysis | null,
  boardMesh: null as BoardMeshResult | null,
  partsMesh: null as PartsMeshResult | null, wiresMesh: null as WiresMeshResult | null, airwiresMesh: null as AirwiresMeshResult | null, threadMarksMesh: null as ThreadMarksMeshResult | null,
  view: 'iso' as ViewName, xray: false, labels: false, airwires: true, keys: true, selectedNet: null as string | null, ready: false,
};

const narrowMql = window.matchMedia('(max-width: 900px), (orientation: landscape) and (max-height: 500px)');
const isNarrow = () => narrowMql.matches;
const isNarrowPortrait = () => isNarrow() && window.innerHeight > window.innerWidth;

let stage: StageName = 'place';
let sheetClosed = false;
let reopenSheetAfterPlace = false;
let showWelcome = false;
let lastShelfPick: PickerSelection | null = null;
document.body.dataset.stage = stage;

interface AutowireReviewState {
  plans: Plan[];
  index: number;
  addedIds: Set<string>;
  unjoined: UnjoinedInfo[];
  unplacedParts: string[];
  suggestedMove: SuggestedMove | null;
  pushedHistory: boolean;
}
let autowireWorker: Worker | null = null;
let autowireSeq = 0;
let autowireBusy = false;
let autowireReview: AutowireReviewState | null = null;

function cancelAutowire(): boolean {
  if (!autowireBusy) return false;
  autowireBusy = false;
  autowireSeq++;
  if (autowireWorker) {
    autowireWorker.terminate();
    autowireWorker = null;
  }
  statEl!.textContent = '';
  updateHighlightAndPanels();
  return true;
}

function acceptAutowire(): boolean {
  if (!autowireReview) return false;
  autowireReview = null;
  return true;
}

function startAutowire() {
  if (!state.board || !state.layout || bld.isBuildMode() || stage === 'case' || autowireBusy) return;
  autowireReview = null;
  autowireBusy = true;
  const seq = ++autowireSeq;
  if (!autowireWorker) {
    autowireWorker = new Worker(new URL('./autowireWorker.ts', import.meta.url), { type: 'module' });
  }
  autowireWorker.onmessage = (e: MessageEvent<AutowireWorkerRes>) => {
    const msg = e.data;
    if (msg.seq !== autowireSeq) return;
    if (msg.kind === 'progress') return;
    autowireBusy = false;
    if (msg.kind === 'error') {
      ed.statError(msg.error);
      updateHighlightAndPanels();
      return;
    }
    const res = msg.result;
    if (!state.board || !state.layout) {
      updateHighlightAndPanels();
      return;
    }
    if (res.plans.length > 0 && (res.plans[0].added.length > 0 || (res.plans[0].addedCuts?.length ?? 0) > 0)) {
      const p = res.plans[0];
      autowireReview = {
        plans: res.plans,
        index: 0,
        addedIds: new Set(p.added.map(w => w.id)),
        unjoined: res.unjoined,
        unplacedParts: res.unplacedParts,
        suggestedMove: res.suggestedMove,
        pushedHistory: true,
      };
      ed.applyAutowireLayout(
        { placed: structuredClone(state.layout.placed), wires: p.wires, ...(p.cuts ? { cuts: p.cuts } : {}) },
        { replaceCurrent: false, resetTool: true },
      );
    } else if (res.unjoined.length > 0) {
      autowireReview = {
        plans: res.plans,
        index: 0,
        addedIds: new Set(),
        unjoined: res.unjoined,
        unplacedParts: res.unplacedParts,
        suggestedMove: res.suggestedMove,
        pushedHistory: false,
      };
      statEl!.textContent = '';
      updateHighlightAndPanels();
    } else {
      updateHighlightAndPanels();
    }
  };
  autowireWorker.onerror = () => {
    if (seq !== autowireSeq) return;
    autowireBusy = false;
    ed.statError('Could not route wires on this board.');
    updateHighlightAndPanels();
  };
  updateHighlightAndPanels();
  autowireWorker.postMessage({
    kind: 'run',
    seq,
    board: state.board,
    layout: state.layout,
  } satisfies AutowireWorkerReq);
}

function cycleAutowire() {
  if (!autowireReview || autowireReview.plans.length < 2 || !state.layout) return;
  const nextIndex = (autowireReview.index + 1) % autowireReview.plans.length;
  const nextPlan = autowireReview.plans[nextIndex];
  autowireReview = {
    ...autowireReview,
    index: nextIndex,
    addedIds: new Set(nextPlan.added.map(w => w.id)),
  };
  ed.applyAutowireLayout(
    { placed: structuredClone(state.layout.placed), wires: nextPlan.wires, ...(nextPlan.cuts ? { cuts: nextPlan.cuts } : {}) },
    { replaceCurrent: true },
  );
}

function undoAutowire() {
  if (!autowireReview) return;
  const hadPush = autowireReview.pushedHistory;
  autowireReview = null;
  if (hadPush) ed.undo();
  else updateHighlightAndPanels();
}

function applyAutowireMove() {
  if (!autowireReview?.suggestedMove || !state.layout) return;
  const mv = autowireReview.suggestedMove;
  const replaceCurrent = autowireReview.pushedHistory;
  const nextPlaced = structuredClone(state.layout.placed);
  nextPlaced[mv.partId] = mv.placement;
  autowireReview = {
    plans: [mv.plan],
    index: 0,
    addedIds: new Set(mv.plan.added.map(w => w.id)),
    unjoined: [],
    unplacedParts: autowireReview.unplacedParts,
    suggestedMove: null,
    pushedHistory: true,
  };
  ed.applyAutowireLayout(
    { placed: nextPlaced, wires: mv.plan.wires, ...(mv.plan.cuts ? { cuts: mv.plan.cuts } : {}) },
    { replaceCurrent, resetTool: true },
  );
}

// Preview flag until ready to ship; delete the check to turn it on for everyone
const planFlag = new URLSearchParams(location.search).has('plan');
let suggestBusy = false;
let suggestion: { s: Suggestion; board: Board } | null = null;
// the parts the plan last had nothing more to say about: the button stays away until a part is added or removed
let suggestSaid = '';
const partsKey = (p: Pick<Project, 'id' | 'parts'>) => `${p.id}|${Object.keys(p.parts).sort().join(',')}`;

async function startSuggest() {
  if (!currentProject || !state.layout || !state.board || bld.isBuildMode() || suggestBusy) return;
  acceptAutowire();
  suggestBusy = true;
  rebuildPanels();
  const project: Project = { ...currentProject, layout: state.layout }, board = state.board;
  try {
    const [{ suggest }, cat, shelf] = await Promise.all([import('./suggest.ts'), loadPerfwrightCatalog(), loadShelfOnce()]);
    if (!cat) throw new Error('Could not load the parts catalog.');
    if (state.board === board) suggestion = { s: suggest(project, cat, shelf.file), board };
    if (suggestion && !suggestion.s.count) suggestSaid = partsKey(project);
  } catch (err) {
    ed.statError(err instanceof Error ? err.message : String(err));
  }
  suggestBusy = false;
  updateHighlightAndPanels();
}

function useSuggestion() {
  if (!suggestion || !state.layout) return;
  const { next, status } = suggestion.s;
  suggestion = null;
  suggestSaid = partsKey(next);
  ed.commitProjectChange(next.parts, next.nets, structuredClone(state.layout), { notice: status });
}

function autowireDockState(): AutowireDockState | null {
  if (!autowireReview || !state.board) return null;
  const curPlan = autowireReview.plans[autowireReview.index] ?? null;
  if (autowireReview.unjoined.length > 0) {
    const first = autowireReview.unjoined[0];
    const reason = first.reason ? first.reason[0].toLowerCase() + first.reason.slice(1) : 'the way is blocked.';
    const joined = curPlan ? curPlan.joined : (state.analysis?.netStatus.filter(n => n.state === 'ok').length ?? 0);
    const total = curPlan ? curPlan.total : (state.analysis?.netStatus.length ?? 0);
    const leftText = autowireReview.unjoined.length === 1
      ? `${first.net} is left: ${reason}`
      : `${first.net} and ${autowireReview.unjoined.length - 1} more left: ${reason}`;
    const moveLabel = autowireReview.suggestedMove
      ? `${autowireReview.suggestedMove.moved ? 'Move' : 'Turn'} ${autowireReview.suggestedMove.partId} and finish`
      : undefined;
    return {
      text: `${joined} of ${total} connections. ${leftText}`,
      canCycle: autowireReview.plans.length > 1,
      canUndo: autowireReview.pushedHistory,
      moveLabel,
    };
  }
  const n = curPlan ? curPlan.added.length : 0;
  const nc = curPlan?.addedCuts?.length ?? 0;
  let text = nc > 0 && n > 0
    ? `${nc} ${nc === 1 ? 'cut' : 'cuts'}, ${n} ${n === 1 ? 'wire' : 'wires'} added.`
    : nc > 0
      ? `${nc} ${nc === 1 ? 'cut' : 'cuts'} added.`
      : n === 1 ? '1 wire added.' : `${n} wires added.`;
  if (autowireReview.unplacedParts.length > 0) {
    const labels = autowireReview.unplacedParts.map(id => state.board!.parts[id]?.label ?? id);
    const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
    text += ` Place ${list} to finish.`;
  }
  return {
    text,
    canCycle: autowireReview.plans.length > 1,
    canUndo: autowireReview.pushedHistory,
  };
}

function addShelfSelection(sel: PickerSelection) {
  if (!currentProject || !state.layout) return;
  const usedIds = [...Object.keys(currentProject.parts), ...state.layout.wires.map(w => w.id)];
  const existingLabels = Object.values(currentProject.parts).map(p => p.label);
  const id = makeShelfPartId(sel.entry.kind, usedIds, currentProject.board);
  const baseLabel = valueLabel(sel.entry.name, sel.entry.kind, sel.value);
  const label = nextPartLabel(baseLabel, existingLabels);
  const part = shelfToPart(sel.entry, {
    credit: sel.credit,
    asOffboard: sel.asOffboard,
    spread: sel.spread,
    label,
    value: sel.value,
    color: pickPartColor(currentProject.parts),
  });
  lastShelfPick = sel;
  const nextParts = { ...structuredClone(currentProject.parts), [id]: part };
  const ok = ed.commitProjectChange(nextParts, structuredClone(currentProject.nets), structuredClone(state.layout), {
    startPlacingId: part.kind === 'onboard' ? id : undefined,
  });
  if (ok && part.kind === 'onboard' && isNarrow()) {
    reopenSheetAfterPlace = true;
    setSheetOpen(false);
  }
}

function openOwnPartForm(initialName?: string, fromPicker = false) {
  if (!currentProject || !state.layout) return;
  const proj = currentProject;
  openPartDialog({
    dialogEl: pickerEl!,
    project: { ...proj, layout: state.layout },
    initialName,
    onBackToList: fromPicker ? () => openPickerDialog() : undefined,
    onSave: part => {
      if (!currentProject || !state.layout) return;
      lastShelfPick = null;
      const usedIds = [...Object.keys(currentProject.parts), ...state.layout.wires.map(w => w.id)];
      const id = makePartId(part.label, usedIds, currentProject.board);
      const nextParts = { ...structuredClone(currentProject.parts), [id]: part };
      const ok = ed.commitProjectChange(nextParts, structuredClone(currentProject.nets), structuredClone(state.layout), {
        startPlacingId: part.kind === 'onboard' ? id : undefined,
      });
      if (ok && part.kind === 'onboard' && isNarrow()) {
        reopenSheetAfterPlace = true;
        setSheetOpen(false);
      }
    },
  });
}

async function attachModelToPart(partId: string, name: string, bytes: ArrayBuffer, opts?: { turn?: TurnAxis[]; move?: Vec3; fit?: ModelFit }): Promise<Vec3 | null> {
  if (!currentProject || !state.layout || bld.isBuildMode() || !currentProject.parts[partId]) return null;
  statEl!.textContent = 'Reading model...';
  try {
    const { pbm } = await bakeStepInWorker(bytes);
    if (!currentProject || !state.layout || !currentProject.parts[partId]) return null;
    const nextParts = structuredClone(currentProject.parts), part = nextParts[partId];
    const fit = applyModelToPart(part, pbm, name, applyTurns([0, 0, 0], opts?.turn ?? []), currentProject.board.pitch_mm, opts?.move, opts?.fit);
    if (!fit) throw new Error('This file could not be read as a 3D model.');
    const ok = ed.commitProjectChange(nextParts, structuredClone(currentProject.nets), structuredClone(state.layout), { selected: partId });
    statEl!.textContent = ok ? `Model set on ${part.label}.` : 'Could not save model.';
    return ok ? fit.size_mm : null;
  } catch (err) {
    ed.statError(err instanceof Error ? err.message : 'This file could not be read as a 3D model.');
    throw err;
  }
}

function adjustPartModel(partId: string, kind: 'turn' | 'nudge' | 'fit' | 'remove', arg?: TurnAxis | Vec3) {
  if (!currentProject || !state.layout || bld.isBuildMode() || !currentProject.parts[partId]?.model) return;
  const nextParts = structuredClone(currentProject.parts), part = nextParts[partId];
  if (kind === 'remove') clearModelFromPart(part);
  else {
    const raw = base64ToBytes(part.model!.pbm, MAX_PBM_BYTES), dec = raw ? decodePbm(raw) : null;
    if (!dec) return;
    const fit = kind === 'turn'
      ? fitPartModel(dec, turnRotate(part.model!.rotate, arg as TurnAxis), part, currentProject.board.pitch_mm, [0, 0, 0], arg === 'z' ? part.model!.fit : undefined)
      : kind === 'fit'
        ? fitPartModel(dec, part.model!.rotate, part, currentProject.board.pitch_mm, [0, 0, 0], (part.model!.fit ?? 'centre') === 'origin' ? 'centre' : 'origin')
        : nudgePartModel(dec, part.model!, arg as Vec3);
    part.model = { ...part.model!, offset: fit.offset, rotate: fit.rotate, fit: fit.fit };
    partX(part).size_mm = fit.size_mm;
    if (part.kind === 'onboard') partX(part).pin1_at_mm = fit.pin1_at_mm;
  }
  ed.commitProjectChange(nextParts, structuredClone(currentProject.nets), structuredClone(state.layout), { selected: partId });
}

function openPickerDialog() {
  if (!currentProject || !state.layout) return;
  openPartPicker({
    dialogEl: pickerEl!,
    onPick: sel => addShelfSelection(sel),
    onMakeOwn: initialName => openOwnPartForm(initialName, true),
  });
}

const isSheetClosed = () => isNarrow() && sheetClosed;

function applySheetClass(refit = true) {
  const closed = isSheetClosed();
  const changed = document.body.classList.contains('sheet-closed') !== closed;
  document.body.classList.toggle('sheet-closed', closed);
  if (changed) ed.syncProblemStat();
  if (changed && refit) reframeIfUntouched();
}

function setSheetOpen(open: boolean) {
  sheetClosed = !open;
  applySheetClass(true);
}

type TryModule = typeof import('./tryStage.ts');
let tryMod: TryModule | null = null;
let tryModLoading: Promise<TryModule> | null = null;
let tryFaultHighlight: { partIds: string[]; pins: string[] } = { partIds: [], pins: [] };
const EMPTY_TRY_FACTS: TryStageFacts = { active: false, running: false, paused: false, stopped: false, powered: false, hasMcu: false, codeName: null, codePrevName: null, simTime: 0, speed: 1, startMs: null, boardChanged: false, ledBrightness: {}, burnedParts: [], serial: '', pictureHash: {}, displayRects: {}, switchNubs: {}, lit3d: {}, pinVolts: {}, faultCount: 0, topFault: null, missingNotes: [], compileError: null, buzzerHz: {}, audio: null };

function loadTryModule(): Promise<TryModule> {
  return tryModLoading ??= import('./tryStage.ts').then(mod => {
    tryMod = mod;
    mod.initTryStage({
      panelEl: tryPanelEl!, mainEl: mainEl!, rootGroup,
      getBoard: () => state.board, getLayout: () => state.layout,
      getPartsMesh: () => state.partsMesh, getWiresMesh: () => state.wiresMesh, getLabelsOn: () => state.labels, getKeysOn: () => state.keys,
      getCode: () => currentProject ? (currentProject.code ?? null) : (state.board ? store.loadSampleCode(state.board) : null),
      getCodePrev: () => currentProject ? (currentProject.codePrev ?? null) : (state.board ? store.loadSampleCode(state.board, true) : null),
      getStorageKey: () => currentProject ? `project:${currentProject.id}` : `sample:${state.board?.name ?? 'sample'}`,
      onSaveCode: (next, prev) => {
        if (currentProject) {
          const u: Project = { ...currentProject, updated: new Date().toISOString() };
          if (next) u.code = cloneProjectCode(next); else delete u.code;
          if (prev !== undefined) { if (prev) u.codePrev = cloneProjectCode(prev); else delete u.codePrev; }
          currentProject = u; store.saveProject(u);
        } else if (state.board) {
          store.saveSampleCode(state.board, next);
          if (prev !== undefined) store.saveSampleCode(state.board, prev, true);
        }
      },
      onSetPartValue: (partId, value) => {
        if (!state.board || !state.layout || !state.board.parts[partId]) return;
        if (currentProject) {
          const p = structuredClone(currentProject.parts); p[partId] = { ...p[partId], value };
          ed.commitProjectChange(p, structuredClone(currentProject.nets), structuredClone(state.layout));
        } else { state.board.parts[partId].value = value; rebuildLayout(state.layout); }
      },
      onSetPartKeys: changes => {
        if (!state.board || !state.layout || !changes.length) return;
        if (currentProject) ed.commitProjectChange(applyKeyChanges(structuredClone(currentProject.parts), changes), structuredClone(currentProject.nets), structuredClone(state.layout));
        else { state.board.parts = applyKeyChanges(state.board.parts, changes); rebuildLayout(state.layout); }
      },
      onHighlightFault: (partIds, pins) => { tryFaultHighlight = { partIds, pins }; applyHighlight(); draw(); },
      onSyncBar: syncBar, onSyncLabels: syncLabelsVisibility,
    });
    return mod;
  });
}

function applyStageVisibility(next: StageName) {
  const changed = stage !== next;
  stage = next;
  document.body.dataset.stage = stage;
  partsEl!.hidden = stage !== 'place';
  netsEl!.hidden = stage !== 'wire';
  checksEl!.hidden = stage !== 'check';
  tryPanelEl!.hidden = stage !== 'try';
  stepDockEl!.hidden = stage !== 'build';
  casePanelEl!.hidden = stage !== 'case';
  if (changed) {
    if (stage === 'place') partsEl!.scrollTop = 0;
    else if (stage === 'wire') netsEl!.scrollTop = 0;
    else if (stage === 'check') checksEl!.scrollTop = 0;
    else if (stage === 'try') tryPanelEl!.scrollTop = 0;
    else if (stage === 'case') casePanelEl!.scrollTop = 0;
  }
}

function enterBuild(): boolean {
  reopenSheetAfterPlace = false;
  if (cas.isCaseActive()) cas.leaveCaseStage();
  tryMod?.leaveTryStage();
  if (ed.getEditSnapshot().tool !== 'select') ed.setToolExplicit('select', true);
  applyStageVisibility('build');
  setSheetOpen(true);
  const ok = bld.setBuildMode(true);
  if (!ok) updateHighlightAndPanels();
  return ok;
}

function exitBuildTo(target: StageName): boolean {
  applyStageVisibility(target);
  return bld.setBuildMode(false);
}

function toggleBuild(): boolean {
  return bld.isBuildMode() ? exitBuildTo('check') : enterBuild();
}

function setStage(next: StageName, opts?: { fromTab?: boolean; autoRun?: boolean }) {
  if (opts?.fromTab && next === stage) {
    if (isNarrow()) {
      reopenSheetAfterPlace = false;
      setSheetOpen(sheetClosed);
    }
    return;
  }
  if (next !== stage) {
    acceptAutowire();
    if (next === 'build' || next === 'case' || next === 'try') cancelAutowire();
  }
  const wasCase = cas.isCaseActive();
  const wasTry = stage === 'try';
  reopenSheetAfterPlace = false;
  setSheetOpen(true);
  if (next === 'build') {
    enterBuild();
    return;
  }
  if (next === 'case') {
    if (wasTry) tryMod?.leaveTryStage();
    if (bld.isBuildMode()) {
      applyStageVisibility('case');
      bld.setBuildMode(false);
    } else {
      applyStageVisibility('case');
    }
    ed.clearEditState();
    state.selectedNet = null;
    cas.enterCaseStage();
    applyHighlight();
    syncBar();
    draw();
    return;
  }
  if (next === 'try') {
    if (wasCase) cas.leaveCaseStage();
    if (bld.isBuildMode()) {
      applyStageVisibility('try');
      bld.setBuildMode(false);
    } else {
      applyStageVisibility('try');
    }
    ed.clearEditState();
    state.selectedNet = null;
    tryFaultHighlight = { partIds: [], pins: [] };
    applyHighlight();
    syncBar();
    draw();
    void loadTryModule().then(mod => {
      if (stage === 'try') mod.enterTryStage(opts?.autoRun ? { autoRun: true } : undefined);
    });
    if (wasCase) reframeIfUntouched();
    return;
  }
  if (wasTry) {
    tryMod?.leaveTryStage();
    tryFaultHighlight = { partIds: [], pins: [] };
  }
  if (wasCase) {
    cas.leaveCaseStage();
  }
  if (bld.isBuildMode()) {
    applyStageVisibility(next);
    bld.setBuildMode(false);
  } else {
    applyStageVisibility(next);
  }
  if (next === 'wire') {
    const netCount = state.board ? Object.keys(state.board.nets).length : 0;
    const allConnected = Boolean(state.analysis && state.analysis.netStatus.length > 0 && state.analysis.netStatus.every(n => n.state === 'ok'));
    if (currentProject) {
      ed.setToolExplicit(netCount === 0 ? 'connect' : allConnected ? 'select' : 'wire');
    } else {
      ed.setToolExplicit(allConnected ? 'select' : 'wire');
    }
  } else {
    if (ed.getEditSnapshot().tool !== 'select') ed.setToolExplicit('select');
    else updateHighlightAndPanels();
  }
  if (wasCase) reframeIfUntouched();
}

function loadFinishedExample() {
  const url = `${import.meta.env.BASE_URL}examples/curator-radio.rev2-complete.layout.json`;
  fetch(url)
    .then(res => {
      if (!res.ok) throw new Error('Could not load the finished board.');
      return res.json();
    })
    .then(data => {
      ed.importLayoutJson(data, 'curator-radio.rev2-complete.layout.json');
    })
    .catch(err => {
      statEl!.textContent = err instanceof Error ? err.message : String(err);
    });
}

const syncCanvasTouchAction = () => {
  const vv = window.visualViewport;
  getCanvas().style.touchAction = vv && vv.scale > 1.01 ? 'pinch-zoom' : 'none';
};
window.visualViewport?.addEventListener('resize', syncCanvasTouchAction);
syncCanvasTouchAction();

const rootGroup = new THREE.Group(), dynamicGroup = new THREE.Group(), labelsGroup = new THREE.Group();
rootGroup.add(dynamicGroup, labelsGroup);

function syncLabelsVisibility() {
  if (!state.partsMesh) return;
  const tryRunning = Boolean(tryMod?.isTryRunning());
  const show = !tryRunning && stage !== 'case' && (state.labels || (ed.getEditSnapshot().tool === 'connect' && !bld.isBuildMode()));
  const face = facingSide();
  state.partsMesh.frontLabels.visible = show && face === 'front';
  state.partsMesh.backLabels.visible = show && face === 'back';
  tryMod?.syncVoltagePinLabels();
}

function syncPin1Visibility() {
  if (!state.partsMesh) return;
  const inBuild = bld.isBuildMode();
  const activePart = inBuild ? ([...bld.getBuildHighlight().parts][0] ?? null) : null;
  state.partsMesh.setPin1Visibility(inBuild, activePart);
}

function syncWireFade() {
  if (!state.wiresMesh) return;
  // a lead off the board is drawn as a stub in the air: in the case view that would poke through a wall
  const leads = new Set((state.layout?.wires ?? []).filter(w => w.a.includes('.') !== w.b.includes('.')).map(w => w.id));
  for (const o of state.wiresMesh.group.children) if (leads.has(o.name.replace(/^wire-(lead-)?/, ''))) o.visible = stage !== 'case';
  if (bld.isBuildMode()) state.wiresMesh.setFarFaceFade(facingSide(), bld.getBuildUnfadedWires());
  else state.wiresMesh.setFarFaceFade(null);
}

function applyHighlight() {
  if (!state.board || !state.partsMesh || !state.wiresMesh) return;
  const net = state.selectedNet;
  const hi = bld.isBuildMode() ? { ...bld.getBuildHighlight(), pins: new Set<string>() } : ed.getHighlightSets();
  if (autowireReview && !bld.isBuildMode()) {
    for (const id of autowireReview.addedIds) hi.wires.add(id);
  }
  const pinSet = new Set<string>(hi.pins);
  if (stage === 'try') {
    for (const p of tryFaultHighlight.pins) pinSet.add(p);
    for (const pid of tryFaultHighlight.partIds) hi.parts.add(pid);
  }
  if (net && state.board.nets[net]) for (const p of state.board.nets[net]) pinSet.add(p);
  state.partsMesh.setHighlightedPins(pinSet.size ? pinSet : null);
  state.partsMesh.setHighlightedParts(hi.parts.size ? hi.parts : null);
  syncLabelsVisibility();
  syncPin1Visibility();
  state.wiresMesh.setHighlightedNet(net);
  state.wiresMesh.setHighlightedWires(hi.wires.size ? hi.wires : null);
  syncWireFade();
  state.airwiresMesh?.sync(state.airwires && !bld.isBuildMode() && stage !== 'case', net);
}

function startPlacingFromUi(id: string) {
  if (ed.startPlacing(id) && isNarrow()) {
    reopenSheetAfterPlace = true;
    setSheetOpen(false);
  }
}

function rebuildPanels() {
  if (!state.board || !state.layout || !state.analysis) return;
  const snap = ed.getEditSnapshot(), inBuild = bld.isBuildMode();
  const wasInBuild = document.body.classList.contains('in-build');
  document.body.classList.toggle('in-build', inBuild);
  applyStageVisibility(stage);

  renderPartsPanel(partsEl!, state.board, state.layout, {
    selectedId: inBuild ? null : snap.selected,
    placingPartId: inBuild ? null : snap.placingPartId,
    locked: inBuild,
    canEditParts: currentProject !== null,
    showWelcome,
    addAnotherName: currentProject !== null && lastShelfPick !== null
      ? valueLabel(lastShelfPick.entry.name, lastShelfPick.entry.kind, lastShelfPick.value)
      : null,
    onLoadFinished: loadFinishedExample,
    onAddPart: () => {
      if (!currentProject || !state.layout || inBuild) return;
      openPickerDialog();
    },
    onAddAnother: () => {
      if (!currentProject || !state.layout || inBuild || !lastShelfPick) return;
      addShelfSelection(lastShelfPick);
    },
    onChangeSpread: (partId, holesApart) => {
      if (!currentProject || inBuild) return;
      ed.changePartSpread(partId, holesApart);
    },
    onEditPart: partId => {
      if (!currentProject || !state.layout || inBuild) return;
      const proj = currentProject;
      openPartDialog({
        dialogEl: pickerEl!,
        project: { ...proj, layout: state.layout },
        editPartId: partId,
        onSave: part => {
          if (!currentProject || !state.layout) return;
          const snapProj: Project = { ...currentProject, layout: state.layout };
          const next = applyPartEdit(snapProj, partId, part);
          ed.commitProjectChange(next.parts, next.nets, next.layout, {
            selected: next.layout.placed[partId] ? partId : null,
          });
        },
      });
    },
    onRemovePart: partId => {
      if (!currentProject || !state.layout || inBuild) return;
      const snapProj: Project = { ...currentProject, layout: state.layout };
      const next = applyPartRemove(snapProj, partId);
      ed.commitProjectChange(next.parts, next.nets, next.layout, { selected: null });
    },
    onSelectPart: id => { ed.selectItem(id); },
    onStartPlace: startPlacingFromUi,
    onTogglePin1: ed.togglePin1,
    onToggleFitted: ed.toggleFitted,
    onUseModel: (partId, file) => { void file.arrayBuffer().then(buf => attachModelToPart(partId, file.name, buf)).catch(() => {}); },
    onTurnModel: (partId, axis) => adjustPartModel(partId, 'turn', axis),
    onNudgeModel: (partId, delta) => adjustPartModel(partId, 'nudge', delta),
    onToggleModelFit: partId => adjustPartModel(partId, 'fit'),
    onRemoveModel: partId => adjustPartModel(partId, 'remove'),
  });

  if (suggestion && (suggestion.board !== state.board || inBuild)) suggestion = null;
  const loose = Object.entries(state.board.parts).some(([id, p]) => p.pins.length && !Object.values(state.board!.nets).some(ps => ps.some(r => r.startsWith(`${id}.`))));
  renderNetsPanel(netsEl!, state.board, state.analysis, {
    suggest: planFlag && currentProject && !inBuild && loose && partsKey(currentProject) !== suggestSaid ? { busy: suggestBusy, onClick: () => { void startSuggest(); } } : undefined,
    suggestion: suggestion ? { s: suggestion.s, onUse: useSuggestion, onCancel: () => { suggestion = null; rebuildPanels(); } } : undefined,
    layout: state.layout,
    selectedNet: state.selectedNet,
    canEditNets: currentProject !== null,
    locked: inBuild,
    autowireBusy,
    onAutowire: startAutowire,
    onSelectNet: netName => {
      acceptAutowire();
      const selected = state.selectedNet !== netName;
      state.selectedNet = selected ? netName : null;
      applyHighlight(); rebuildPanels(); syncBar(); draw();
    },
    onConnectPins: (a, b) => ed.connectPinPair(a, b),
    onRenameNet: (oldName, newName) => {
      const wasSelected = state.selectedNet === oldName;
      const res = ed.renameProjectNet(oldName, newName);
      if (res.ok) {
        if (wasSelected) state.selectedNet = res.name;
        applyHighlight(); rebuildPanels(); draw();
      }
      return res;
    },
    onRemoveNet: netName => {
      if (state.selectedNet === netName) state.selectedNet = null;
      ed.removeProjectNet(netName);
    },
    onRemovePin: (netName, pinRef) => {
      ed.removePinFromProjectNet(netName, pinRef);
    },
  });

  renderChecksPanel(checksEl!, state.analysis, {
    activeProblemIndex: inBuild ? null : snap.activeProblemIndex,
    locked: inBuild,
    empty: nothingToCheck(),
    onSelectProblem: index => { ed.selectProblem(index); },
    onAddNet: currentProject ? addNet => { ed.addProblemToNets(addNet); } : undefined,
    onConfirmPin1: id => { ed.togglePin1(id, true); },
    onSetPlated: currentProject ? () => { setProjectPlated(true); } : undefined,
  });

  if (stage === 'build') {
    const card = inBuild
      ? bld.renderStepCard(facingSide())
      : bld.renderBlockedCard(state.board, state.layout, state.analysis, {
          onCheck: () => setStage('check'),
          onPlace: () => setStage('place'),
          onStartBuild: () => enterBuild(),
          onFindFault: () => { if (enterBuild()) bld.openFaultFinder(); },
        });
    replaceCardKeepingFocus(stepDockEl!, card);
  } else {
    stepDockEl!.replaceChildren();
  }
  if (stage === 'case') {
    cas.renderPanel();
  }
  syncWireFade();
  if (wasInBuild !== inBuild) reframeIfUntouched();
  else if (inBuild) syncCanvasSize();
}

function allHolesOnScreen(board: Board, holes: string[], margin = 24): boolean {
  if (!holes.length) return false;
  return holes.every(id => {
    const cr = parseHoleId(board, id);
    return cr !== null && projectHole(board, cr[0], cr[1], margin).inView;
  });
}

function switchView(name: ViewName, keepIfHoles?: string[]) {
  ed.abortPartDrag();
  if (keepIfHoles && !isFlipping() && state.board && facingSide() === name && touched) {
    syncCanvasSize();
    if (allHolesOnScreen(state.board, keepIfHoles, 24)) {
      syncLabelsVisibility(); ed.onCameraChange(); const face = facingSide(); ed.syncWireFace(face); bld.syncFaceWarn(face); syncWireFade(); syncBar(); draw();
      return;
    }
  }
  state.view = name; setView(name); syncLabelsVisibility(); ed.onCameraChange(); const face = facingSide(); ed.syncWireFace(face); bld.syncFaceWarn(face); syncWireFade(); syncBar();
}
function triggerFlipView() {
  ed.abortPartDrag();
  flipView(landed => { state.view = landed; syncLabelsVisibility(); ed.onCameraChange(); const face = facingSide(); ed.syncWireFace(face); bld.syncFaceWarn(face); syncWireFade(); syncBar(); });
}
const xrayOn = () => state.xray || bld.isBuildMode();
const bodyOpacity = (side: Side) => (xrayOn() || photo.photoOpacity(side) < 1 ? 0.3 : 1);
function applySeeThrough() {
  state.boardMesh?.setXray(xrayOn());
  state.partsMesh?.setBodyOpacity('front', bodyOpacity('front'));
  state.partsMesh?.setBodyOpacity('back', bodyOpacity('back'));
  cas.setCaseXray();
}
function toggleXray() { if (bld.isBuildMode()) return; state.xray = !state.xray; applySeeThrough(); syncBar(); draw(); }
function toggleKeys() { state.keys = !state.keys; tryMod?.syncKeyLayer(); syncBar(); }
function toggleLabels() { if (stage === 'case') return; state.labels = !state.labels; syncLabelsVisibility(); syncBar(); draw(); }
function toggleAirwires() {
  if (stage === 'case') return;
  state.airwires = !state.airwires;
  state.airwiresMesh?.sync(state.airwires && !bld.isBuildMode(), state.selectedNet);
  syncBar(); draw();
}

function fillSheet(): string {
  if (!state.board || !state.layout) return '';
  const text = benchSheet(state.board, state.layout);
  sheetEl!.textContent = text;
  return text;
}
window.addEventListener('beforeprint', () => {
  if (!state.board || !state.layout) return;
  try {
    fillSheet();
  } catch (err) {
    const msg = `Could not make the bench sheet: ${err instanceof Error ? err.message : String(err)}`;
    sheetEl!.textContent = msg;
    statEl!.textContent = msg;
  }
});
function downloadCaseToml() {
  if (!state.board || !state.layout) return;
  try {
    const name = `${state.board.name}.case.toml`;
    const toml = caseToml(state.board, state.layout);
    ed.download(name, toml, 'text/plain');
    const m = toml.match(/^# not placed, left out of the case: (.+)/);
    const n = m ? m[1].split(', ').length : 0;
    statEl!.textContent = n ? `Saved ${name}. Not placed yet: ${m![1]}.` : `Saved ${name}.`;
  } catch (err) {
    statEl!.textContent = err instanceof Error ? err.message : String(err);
  }
}

const bar = initBar({ stagesEl, toolsEl, viewBarEl, dockEl, panelNextEl }, {
  onStage: next => setStage(next, { fromTab: true }),
  onNextStage: () => {
    if (stage === 'place') setStage('wire');
    else if (stage === 'wire') setStage('check');
    else if (stage === 'check') setStage(nothingToCheck() ? 'place' : 'build');
  },
  onView: switchView, onXray: toggleXray, onLabels: toggleLabels, onAirwires: toggleAirwires, onKeys: toggleKeys,
  onPhoto: file => { if (!bld.isBuildMode()) photo.openPhotoFile(facingSide(), file); },
  onClearPhoto: () => { if (!bld.isBuildMode()) photo.clearPhoto(facingSide()); },
  onTogglePhoto: photo.togglePhotoVisible,
  onSetTool: t => ed.setToolExplicit(t),
  onConfirmMerge: () => { ed.confirmMerge(); },
  onCancelMerge: () => { ed.cancelMerge(); },
  onAutowireKeep: () => { if (acceptAutowire()) updateHighlightAndPanels(); },
  onAutowireCycle: cycleAutowire,
  onAutowireUndo: undoAutowire,
  onAutowireMove: applyAutowireMove,
  onRotate: () => { ed.rotateSelected(); }, onFlipSelected: () => { ed.flipSelected(); }, onDeleteSelected: () => { ed.deleteSelected(); }, onGlue: () => { const id = ed.getEditSnapshot().selected; if (id) startPlacingFromUi(id); }, onCancel: ed.cancelActive, onToggleBend: ed.toggleBendMode, onUndoBend: () => { ed.undoBend(); }, onUndo: ed.undo, onRedo: ed.redo,
  onSheet: () => window.print(), onCase: downloadCaseToml,
  onCaseView: cas.setCaseViewMode,
  onTryTogglePause: () => tryMod?.togglePauseTry(),
  onTryRestart: () => tryMod?.restartTry(),
  onTryChangeCode: () => tryMod?.changeCodeTry(),
  onBoards: () => showHomeScreen(),
  onStorage: () => openStorage(),
  onTogglePlated: on => { setProjectPlated(on); },
  onToggleStripboard: on => { setProjectStripboard(on); },
  onExport: ed.exportLayout, onImport: ed.importLayout, onReset: ed.resetLayout, onHelp: openHelp,
});

function checkCounts() {
  const onboardIds = state.board ? Object.entries(state.board.parts).filter(([, p]) => p.kind === 'onboard').map(([id]) => id) : [];
  const placed = state.layout ? onboardIds.filter(id => Boolean(state.layout!.placed[id])).length : 0;
  const errorCount = state.analysis ? state.analysis.problems.filter(p => p.level === 'error').length : 0;
  return { onboardIds, placed, errorCount };
}

function nothingToCheck() {
  const { placed, errorCount } = checkCounts();
  return placed === 0 && errorCount === 0 && !state.analysis?.order.steps.length;
}

// Something Try it can show: a placed part whose Try role is code, a light, a control or a picture.
const TRY_ROLES = new Set(['runs code', 'lights up', 'you press it', 'shows a picture']);
let tryable = false, tryB: unknown = null, tryL: unknown = null;
function refreshTryable() {
  const b = state.board, l = state.layout;
  if (!b || !l || (tryB === b && tryL === l)) return;
  tryB = b; tryL = l;
  void Promise.all([loadPerfwrightCatalog(), import('./sim/role.ts')]).then(([cat, { partSimRole }]) => {
    const next = Boolean(cat && Object.keys(l.placed).some(id => { const p = b.parts[id]; return p && TRY_ROLES.has(partSimRole({ label: p.label, source: p.source, kind: p.kind, pins: p.kind === 'onboard' ? p.pins.map(x => x[2]) : p.pins }, cat)); }));
    if (tryB === b && tryL === l && next !== tryable) { tryable = next; syncBar(); }
  });
}

function syncBar() {
  if (stage === 'check') refreshTryable();
  const snap = ed.getEditSnapshot();
  const pf = photo.getPhotoFacts().photos;
  const { onboardIds, placed, errorCount } = checkCounts();
  const netStatus = state.analysis?.netStatus ?? [];
  const okNets = netStatus.filter(n => n.state === 'ok').length;
  const prog = bld.getBuildProgress();
  document.body.classList.toggle('in-build', bld.isBuildMode());
  bar.sync({
    stage,
    counts: {
      placed,
      totalParts: onboardIds.length,
      okNets,
      totalNets: netStatus.length,
      errorCount,
      nothingToCheck: nothingToCheck(),
      tryable,
      buildStep: prog.step,
      buildTotal: prog.total,
      buildDone: prog.done,
    },
    view: state.view, xray: xrayOn(), labels: state.labels, airwires: state.airwires, keys: state.keys,
    hasPhoto: pf.front || pf.back, hasFacePhoto: pf[facingSide()], showPhoto: pf.visible,
    tool: snap.tool, isProject: currentProject !== null, plated: state.board ? isBoardPlated(state.board) : false, stripboard: state.board ? isStripboard(state.board) : false, pendingMerge: snap.pendingMerge, autowirePrompt: autowireDockState(), contextActions: snap.contextActions, selectedSide: snap.selectedSide,
    bendMode: snap.bendMode, canUndoBend: snap.canUndoBend, canUndo: snap.canUndo, canRedo: snap.canRedo,
    build: bld.isBuildMode(),
    caseView: cas.getCaseViewMode(),
    caseEmpty: cas.isCaseEmpty(),
    tryDock: tryMod?.getTryDockState() ?? null,
    storageOk: ed.isStorageOk(),
    storageLabel: store.describeStorageTarget(),
  });
}

narrowMql.addEventListener('change', () => {
  applySheetClass(false);
  reframeIfUntouched();
  rebuildPanels();
  syncBar();
});

function updateHighlightAndPanels() { applyHighlight(); rebuildPanels(); syncBar(); draw(); }

let offboardWiringVisible = true;
function setOffboardWiringVisible(visible: boolean) {
  offboardWiringVisible = visible;
  if (state.partsMesh) {
    for (const grp of state.partsMesh.offboardGroups.values()) grp.visible = visible;
  }
  if (state.wiresMesh) {
    state.wiresMesh.group.traverse(obj => {
      if (obj.name.startsWith('wire-lead-')) obj.visible = visible;
    });
  }
}

function downloadBinary(fileName: string, bytes: Uint8Array, mime: string) {
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const url = URL.createObjectURL(new Blob([buf], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function loadSampleCaseSettings(board: Board): CaseSettings | null {
  try {
    const raw = localStorage.getItem(store.sampleCaseKey(board));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return validateCaseSettings(parsed) === null ? (parsed as CaseSettings) : null;
  } catch {
    return null;
  }
}

function saveSampleCaseSettings(board: Board, next: CaseSettings) {
  if (store.isAutosavePaused()) return;
  try {
    localStorage.setItem(store.sampleCaseKey(board), JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

function mountMeshes(dispLayout: Layout, chk: CheckResult, airwireList: Airwire[], threadList: Thread[]) {
  const board = state.board!, bm = state.boardMesh!, inBuild = bld.isBuildMode();
  bm.syncBoardKind(board, dispLayout.cuts);
  const nextParts = buildPartsMesh(board, dispLayout, bm.sizeMm, bm.center, () => draw());
  let nextWires: WiresMeshResult | null = null;
  let nextAir: AirwiresMeshResult | null = null;
  let nextMarks: ThreadMarksMeshResult | null = null;
  try {
    const focusWires = inBuild ? bld.getBuildHighlight().wires : undefined;
    nextWires = buildWiresMesh(board, dispLayout.wires ?? [], nextParts.offboardPosts, chk, focusWires);
    nextAir = buildAirwiresMesh(board, inBuild ? [] : airwireList, nextParts.offboardPosts, chk);
    nextMarks = buildThreadMarksMesh(board, inBuild ? [] : threadList);
  } catch (err) {
    nextMarks?.dispose();
    nextAir?.dispose();
    nextWires?.dispose();
    nextParts.dispose();
    throw err;
  }
  const oldParts = state.partsMesh, oldWires = state.wiresMesh, oldAir = state.airwiresMesh, oldMarks = state.threadMarksMesh;
  dynamicGroup.clear(); labelsGroup.clear();
  oldParts?.dispose(); oldWires?.dispose(); oldAir?.dispose(); oldMarks?.dispose();
  state.partsMesh = nextParts; state.wiresMesh = nextWires; state.airwiresMesh = nextAir; state.threadMarksMesh = nextMarks;
  dynamicGroup.add(nextParts.group, nextWires.group, nextAir.group, nextMarks.group);
  labelsGroup.add(nextParts.frontLabels, nextParts.backLabels);
  applySeeThrough();
  syncLabelsVisibility();
  syncPin1Visibility();
  syncWireFade();
  setOffboardWiringVisible(offboardWiringVisible);
}

function rebuildLayout(nextLayout: Layout, onCommit?: () => void): boolean {
  if (!state.board || !state.boardMesh) return false;
  try {
    const nextAnalysis = analyze(state.board, nextLayout);
    mountMeshes(nextLayout, nextAnalysis.check, nextAnalysis.airwires, nextAnalysis.threads);
    state.layout = nextLayout; state.analysis = nextAnalysis;
    if (state.selectedNet && !state.board.nets[state.selectedNet]) state.selectedNet = null;
    if (state.ready) showWelcome = false;
    onCommit?.();
    cas.onBoardChanged();
    if (state.ready) tryMod?.onBoardEdited();
    updateHighlightAndPanels();
    return true;
  } catch (err) {
    ed.statError(err instanceof Error ? err.message : String(err));
    return false;
  }
}

const isBoardPlated = (b: Board) => (b.board.pads ?? DEFAULTS.pads) === 'both' && b.board.plated === true;

function setProjectPlated(on: boolean): boolean {
  if (!currentProject || !state.layout || bld.isBuildMode()) return false;
  return ed.commitProjectChange(
    structuredClone(currentProject.parts),
    structuredClone(currentProject.nets),
    structuredClone(state.layout),
    { board: setBoardPlated(currentProject.board, on) },
  );
}

function setProjectStripboard(on: boolean): boolean {
  if (!currentProject || !state.layout || bld.isBuildMode()) return false;
  const nextLay = structuredClone(state.layout);
  if (!on) delete nextLay.cuts;
  return ed.commitProjectChange(
    structuredClone(currentProject.parts),
    structuredClone(currentProject.nets),
    nextLay,
    { board: setBoardStrips(currentProject.board, on) },
  );
}

function applyProjectSnapshot(snap: ed.HistorySnapshot, onCommit?: () => void): boolean {
  if (!currentProject || !state.boardMesh) return false;
  const prevProject = currentProject;
  const prevBoard = state.board;
  const nextLayout: Layout = {
    placed: structuredClone(snap.placed),
    wires: structuredClone(snap.wires),
    ...(snap.cuts?.length ? { cuts: [...snap.cuts] } : {}),
  };
  const nextProject: Project = {
    ...currentProject,
    board: snap.board ? structuredClone(snap.board) : structuredClone(currentProject.board),
    parts: snap.parts ? structuredClone(snap.parts) : structuredClone(currentProject.parts),
    nets: snap.nets ? structuredClone(snap.nets) : structuredClone(currentProject.nets),
    layout: nextLayout,
  };
  const nextBoard = toBoard(nextProject);
  currentProject = nextProject;
  state.board = nextBoard;
  ed.setBoard(nextBoard);
  bld.setBoard(nextBoard);
  photo.setBoard(nextBoard);
  const ok = rebuildLayout(nextLayout, onCommit);
  if (!ok) {
    currentProject = prevProject;
    state.board = prevBoard;
    if (prevBoard) {
      ed.setBoard(prevBoard);
      bld.setBoard(prevBoard);
      photo.setBoard(prevBoard);
    }
  }
  return ok;
}

syncBar();
let lastFace = facingSide();
onCameraMove(() => {
  syncLabelsVisibility();
  ed.onCameraChange();
  const face = facingSide();
  if (face !== lastFace) { lastFace = face; ed.syncWireFace(face); bld.syncFaceWarn(face); syncWireFade(); syncBar(); }
});

function projectPoint(pt: THREE.Vector3, margin = 0): { x: number; y: number; inView: boolean } {
  const rect = getCanvas().getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0, inView: false };
  camera.updateMatrixWorld();
  const v = pt.clone().project(camera);
  const x = rect.left + (v.x * 0.5 + 0.5) * rect.width;
  const y = rect.top + (-v.y * 0.5 + 0.5) * rect.height;
  const inView = v.z >= -1 && v.z <= 1
    && x >= rect.left + margin && x <= rect.right - margin
    && y >= rect.top + margin && y <= rect.bottom - margin;
  return { x, y, inView };
}

function projectHole(board: Board, c: number, r: number, margin = 0): { x: number; y: number; inView: boolean } {
  const [hx, hy] = holeXY(board, c, r);
  return projectPoint(new THREE.Vector3(hx, hy, faceZ(board, facingSide())), margin);
}

function holeScreen(board: Board, id: string): { x: number; y: number } | null {
  const cr = parseHoleId(board, id);
  if (!cr) return null;
  const p = projectHole(board, cr[0], cr[1]);
  return p.inView ? { x: p.x, y: p.y } : null;
}

function postScreen(ref: string): { x: number; y: number } | null {
  const pos = state.partsMesh?.offboardPosts.get(ref);
  if (!pos) return null;
  const p = projectPoint(pos);
  return p.inView ? { x: p.x, y: p.y } : null;
}

function worldScreen(pt: [number, number, number]): { x: number; y: number } | null {
  const p = projectPoint(new THREE.Vector3(pt[0], pt[1], pt[2]));
  return p.inView ? { x: p.x, y: p.y } : null;
}

function holePitchPx(board: Board): number {
  const c = Math.floor((board.board.cols - 1) / 2);
  const r = Math.floor((board.board.rows - 1) / 2);
  const p0 = projectHole(board, c, r);
  const p1 = projectHole(board, c + 1, r);
  return Math.hypot(p1.x - p0.x, p1.y - p0.y);
}

function computeFacts(board: Board, layout: Layout): PbFacts {
  const bx = boardX(board), holes = bx.cols * bx.rows, padsPref = bx.pads ?? DEFAULTS.pads;
  const parts: PbFacts['parts'] = [], pins: PbFacts['pins'] = [];
  for (const [id, pl] of Object.entries(layout.placed)) {
    const part = board.parts[id];
    if (!part || part.kind !== 'onboard') continue;
    const box = bodyBoxMm(board, id, pl);
    parts.push({ id, side: pl.side, box: { x0: box.cx - box.w / 2, y0: box.cy - box.l / 2, z0: box.z0, x1: box.cx + box.w / 2, y1: box.cy + box.l / 2, z1: box.z1 } });
    const jFace = jointFace(part as OnboardPart, pl.side);
    const protrude = partX(part as OnboardPart).protrude_mm ?? DEFAULTS.protrude_mm;
    const zBody = pl.side === 'front' ? box.z0 : box.z1;
    const zTip = faceZ(board, jFace) + (jFace !== pl.side ? outward(jFace) * protrude : 0);
    for (const pc of pinCoords(board, id, pl)) {
      const [x, y] = holeXY(board, pc.c, pc.r);
      pins.push({ ref: pc.pinRef, x, y, zBody, zTip });
    }
  }
  const wires = (layout.wires ?? []).map(w => {
    const vias = w.via?.length ?? 0, aHole = parseHoleId(board, w.a) !== null, bHole = parseHoleId(board, w.b) !== null;
    const points =
      w.kind === 'solder' && aHole && bHole ? 2 + vias
      : !aHole && !bHole && !vias ? 3
      : aHole !== bHole && vias > 0 ? 5 + vias
      : 4 + vias;
    return { id: w.id, points };
  });
  const snap = ed.getEditSnapshot();
  let pin1RingsVisible = 0, pin1DotsVisible = 0;
  state.partsMesh?.group.traverse(obj => {
    if (obj.name.startsWith('pin1-ring-') && obj.visible) pin1RingsVisible++;
    else if (obj.name.startsWith('pin1-dot-') && obj.visible) pin1DotsVisible++;
  });
  const leadTailMaterials: PbFacts['leadTailMaterials'] = [];
  state.wiresMesh?.group.traverse(obj => {
    if (!obj.name.startsWith('wire-lead-')) return;
    const mat = (obj as THREE.Line).material;
    if (mat && !Array.isArray(mat)) {
      leadTailMaterials.push({ name: obj.name, type: mat.type, opacity: mat.opacity });
    }
  });
  return {
    holes, padsFront: !isStripboard(board) && (padsPref === 'both' || padsPref === 'front') ? holes : 0, padsBack: isStripboard(board) || padsPref === 'both' || padsPref === 'back' ? holes : 0, plated: isBoardPlated(board), stripboard: isStripboard(board), cuts: [...(layout.cuts ?? [])],
    parts, pins, wires,
    offboard: Object.entries(board.parts).filter(([, p]) => p.kind === 'offboard').map(([id]) => id),
    offboardBlocks: [...(state.partsMesh?.offboardGroups.keys() ?? [])],
    padMeshes: Object.fromEntries([...(state.partsMesh?.padGroups ?? [])].map(([id, g]) => [id, g.children.length])),
    glued: Object.fromEntries(Object.entries(board.parts).filter(([, p]) => p.kind === 'offboard').map(([id, p]) => [id, gluedOf(p)])),
    netColors: Object.fromEntries(netColorMap(board)),
    netPalette: netPalette(),
    view: state.view, xray: xrayOn(), selected: snap.selected, tool: snap.tool, placingGhost: snap.placingGhost, wiring: snap.wiring, bendMode: snap.bendMode, hoveredHole: snap.hoveredHole, wirePreview: snap.wirePreview, historyLength: snap.historyLength, working: facingSide(),
    build: bld.isBuildMode(), step: bld.getBuildStepIndex(), rings: bld.getBuildRingCount(),
    threadRings: bld.getBuildThreadRingCount(),
    postRings: bld.getBuildPostRingCount(),
    threadMarks: state.threadMarksMesh?.count ?? 0,
    pinLabels: state.partsMesh
      ? (state.partsMesh.frontLabels.visible ? state.partsMesh.frontLabels.children.length : 0)
        + (state.partsMesh.backLabels.visible ? state.partsMesh.backLabels.children.length : 0)
      : 0,
    pin1Visible: pin1RingsVisible,
    pin1DotsVisible,
    highlightedWire: bld.getBuildHighlightedWire(),
    fadedWires: state.wiresMesh?.fadedWires() ?? [],
    airwires: state.airwiresMesh?.visibleCount() ?? 0,
    leadTails: leadTailMaterials.length,
    leadTailsDashed: leadTailMaterials.filter(m => m.type === 'LineDashedMaterial').length,
    leadTailMaterials,
    ...photo.getPhotoFacts(), bodyOpacity: { front: bodyOpacity('front'), back: bodyOpacity('back') },
    boardLabelColor: state.boardMesh?.labelColor() ?? '#ffffff',
    boardSizeMm: state.boardMesh?.sizeMm ?? null,
    boardTexturePx: state.boardMesh?.texturePx ?? null,
    ...(() => {
      const realShapes: string[] = [];
      const partLooks: PbFacts['partLooks'] = {};
      const ledBodyColors: Record<string, string> = {};
      const partDrawnBoxes: PbFacts['partDrawnBoxes'] = {};
      const pin1SurfaceInfo: PbFacts['pin1SurfaceInfo'] = {};
      const b3 = new THREE.Box3(), tmp = new THREE.Box3();
      const r2 = (n: number) => Math.round(n * 100) / 100, r3 = (n: number) => Math.round(n * 1000) / 1000;
      for (const [id, pg] of state.partsMesh?.partGroups ?? []) {
        const ud = pg.userData as { lookKind?: 'step' | 'look' | 'perfwright' | 'box'; drawnMeshes?: THREE.Mesh[]; side?: Side; pin1Dot?: THREE.Mesh | null; ledBodyColor?: string };
        const kind = ud.lookKind ?? 'box';
        partLooks[id] = kind;
        if (ud.ledBodyColor) ledBodyColors[id] = ud.ledBodyColor;
        if (kind === 'step' || kind === 'look') realShapes.push(id);
        const meshes = ud.drawnMeshes ?? [];
        pg.updateMatrixWorld(true);
        b3.makeEmpty();
        for (const m of meshes) {
          m.updateMatrixWorld(true);
          if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
          if (m.geometry.boundingBox) b3.union(tmp.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld));
        }
        if (!b3.isEmpty()) partDrawnBoxes[id] = { x0: r2(b3.min.x), x1: r2(b3.max.x), y0: r2(b3.min.y), y1: r2(b3.max.y), z0: r2(b3.min.z), z1: r2(b3.max.z) };
        if (ud.pin1Dot && ud.side) {
          const outSign = outward(ud.side), hit = probeMeshesSurfaceZ(pg, meshes, outSign).at(ud.pin1Dot.position.x, ud.pin1Dot.position.y);
          const dotBottomZ = ud.pin1Dot.position.z - outSign * 0.11;
          pin1SurfaceInfo[id] = { dotZ: r3(ud.pin1Dot.position.z), surfaceZ: hit ? r3(hit.zOut) : null, gapMm: hit ? r3(Math.abs(dotBottomZ - hit.zOut)) : null };
        }
      }
      realShapes.sort();
      const models: PbFacts['models'] = Object.fromEntries(Object.entries(board.parts).flatMap(([id, p]) => { const s = modelSummary(p); return s ? [[id, s]] : []; }));
      return { realShapes, partLooks, ledBodyColors, models, partDrawnBoxes, pin1SurfaceInfo };
    })(),
    lookCache: { indexLoaded: lookDebug.indexLoaded },
    pickerMetrics: { lastOpenMs: lookDebug.lastOpenMs, lastShapeMs: lookDebug.lastShapeMs, lastPreview: lookDebug.lastPreview },
    case: cas.getCaseFacts(),
    try: tryMod ? tryMod.getTryFacts() : EMPTY_TRY_FACTS,
    meter: bld.getBuildMeterFacts(),
    narrow: isNarrow(), stage, sheet: isSheetClosed() ? 'closed' : 'open', viewW: getCanvas().clientWidth, viewH: getCanvas().clientHeight,
    holePitchPx: holePitchPx(board),
  };
}

async function main() {
  store.setMirrorErrorHandler(msg => ed.statError(msg));
  const launch = parseLaunchParams(location.search), boardParam = launch.board;
  let pParam = launch.p;
  if (launch.example) {
    launch.stage ??= 'try';
    launch.run ||= launch.stage === 'try';
    try {
      pParam = await openExampleBySlug(launch.example, false);
      history.replaceState(null, '', `?p=${encodeURIComponent(pParam)}`);
    } catch {
      history.replaceState(null, '', location.pathname);
      showHomeScreen('Could not open this example.');
      document.body.dataset.ready = '1';
      return;
    }
  } else if (launch.stage || launch.run) {
    const u = new URL(location.href); u.searchParams.delete('stage'); u.searchParams.delete('run');
    history.replaceState(null, '', u.toString());
  }

  let board: Board;
  let initialLayout: Layout;
  let startupNotice: string | null = null;
  let hadSaved = false;

  if (pParam) {
    const loaded = store.loadProject(pParam);
    if (!loaded.ok) {
      showHomeScreen('That board is not on this device.');
      document.body.dataset.ready = '1';
      return;
    }
    currentProject = loaded.project;
    startupNotice = loaded.notice ?? null;
    store.setLastOpened({ kind: 'project', id: currentProject.id });
    board = toBoard(currentProject);
    initialLayout = structuredClone(currentProject.layout);
    hadSaved = true;
  } else if (boardParam) {
    board = await fetchBoard(boardParam);
    currentProject = null;
    const loaded = ed.loadInitialLayout(board);
    initialLayout = loaded.layout;
    startupNotice = loaded.notice;
    hadSaved = loaded.hadSaved;
    store.markSampleOpened(store.summarizeBoardState(board, initialLayout, store.sampleStepKey(board)));
    store.setLastOpened({ kind: 'sample', name: boardParam });
  } else {
    const last = store.getLastOpened();
    if (last?.kind === 'project') {
      const loaded = store.loadProject(last.id);
      if (loaded.ok) {
        currentProject = loaded.project;
        startupNotice = loaded.notice ?? null;
        board = toBoard(currentProject);
        initialLayout = structuredClone(currentProject.layout);
        hadSaved = true;
      } else {
        store.setLastOpened(null);
        showHomeScreen(null);
        document.body.dataset.ready = '1';
        return;
      }
    } else if (last?.kind === 'sample') {
      board = await fetchBoard(last.name);
      currentProject = null;
      const loaded = ed.loadInitialLayout(board);
      initialLayout = loaded.layout;
      startupNotice = loaded.notice;
      hadSaved = loaded.hadSaved;
      store.markSampleOpened(store.summarizeBoardState(board, initialLayout, store.sampleStepKey(board)));
    } else {
      showHomeScreen(null);
      document.body.dataset.ready = '1';
      return;
    }
  }

  boardLoaded = true;
  setHeaderTitle(currentProject ? currentProject.name : board.name);
  setHolePitch(board.board.pitch_mm);
  state.board = board;
  const bm = buildBoardMesh(board);
  state.boardMesh = bm;
  rootGroup.add(bm.group);
  setFrameBoxProvider(() => {
    if (!bld.isBuildMode() || !isNarrowPortrait() || !state.boardMesh || !state.board) return null;
    const boardBox = new THREE.Box3().setFromObject(state.boardMesh.group);
    const off = bld.getCurrentStepOffboardFrame();
    if (!off) return boardBox;
    const box = new THREE.Box3();
    for (const id of off.offboardIds) {
      const grp = state.partsMesh?.offboardGroups.get(id) ?? state.partsMesh?.padGroups.get(id);
      if (grp) {
        grp.updateMatrixWorld(true);
        box.expandByObject(grp);
      }
    }
    if (off.holes.length > 0) {
      const pad = 3 * state.board.board.pitch_mm;
      const holeBox = new THREE.Box3();
      for (const hid of off.holes) {
        const cr = parseHoleId(state.board, hid);
        if (!cr) continue;
        const [x, y] = holeXY(state.board, cr[0], cr[1]);
        holeBox.expandByPoint(new THREE.Vector3(x - pad, y - pad, boardBox.min.z));
        holeBox.expandByPoint(new THREE.Vector3(x + pad, y + pad, boardBox.max.z));
      }
      if (!holeBox.isEmpty()) {
        holeBox.intersect(boardBox);
        if (!holeBox.isEmpty()) box.union(holeBox);
      }
    }
    return box.isEmpty() ? null : box;
  });

  const stepStorageKey = currentProject ? store.projectStepKey(currentProject.id) : store.sampleStepKey(board);
  const photoKeyPrefix = currentProject ? `${store.PROJECT_PREFIX}${currentProject.id}` : `${store.STORAGE_PREFIX}${board.name}`;

  photo.initPhoto({
    board, boardMesh: bm, rootGroup, dialogEl: photoPickEl!, statEl: statEl!,
    photoKeyPrefix,
    onChange: () => { applySeeThrough(); syncBar(); draw(); },
  });

  let layout = initialLayout;
  showWelcome = !currentProject && board.name === store.SAMPLE_BOARD_NAME && !hadSaved;
  if (!rebuildLayout(layout)) {
    startupNotice = 'Your saved work could not be read, so this is the original board.';
    layout = defaultLayout(board);
    if (!rebuildLayout(layout)) throw new Error(statEl!.textContent || 'failed to build default layout');
  }

  await photo.restorePhotos();

  const boardStorageKey = currentProject ? store.projectKey(currentProject.id) : ed.layoutKey(board);
  store.watchBoardStorage(boardStorageKey, () => {
    statEl!.textContent = 'This board changed in another tab. Reload to see it.';
  });

  ed.initEditor({
    board, boardMesh: bm, rootGroup, canvas: getCanvas(), statEl: statEl!,
    isProject: currentProject !== null,
    getLayout: () => state.layout!, getCheck: () => state.analysis?.check ?? null,
    getPartsMesh: () => state.partsMesh, getWiresMesh: () => state.wiresMesh,
    getProblems: () => state.analysis?.problems ?? [], getXray: xrayOn, isReady: () => state.ready,
    isPanelVisible: () => !isSheetClosed(),
    getHolePitchPx: () => (state.board ? holePitchPx(state.board) : 24),
    applyLayout: rebuildLayout,
    applySnapshot: currentProject ? applyProjectSnapshot : undefined,
    saveState: nextLayout => {
      if (currentProject) {
        currentProject = {
          ...currentProject,
          board: structuredClone(state.board!.board),
          parts: structuredClone(state.board!.parts),
          nets: structuredClone(state.board!.nets),
          layout: makeLayout(structuredClone(nextLayout.placed), structuredClone(nextLayout.wires), nextLayout.cuts),
          updated: new Date().toISOString(),
        };
        return store.saveProject(currentProject);
      }
      try {
        localStorage.setItem(ed.layoutKey(state.board!), JSON.stringify(makeLayout(nextLayout.placed, nextLayout.wires, nextLayout.cuts)));
        store.updateSampleSummary(store.summarizeBoardState(state.board!, nextLayout, stepStorageKey));
        return true;
      } catch {
        return false;
      }
    },
    onExportProject: () => {
      if (!state.board || !state.layout) return;
      const fileName = `${store.safeFileName(currentProject ? currentProject.name : store.SAMPLE_LABEL)}.perfboard.json`;
      void exportCurrentProjectText().then(txt => {
        ed.download(fileName, txt, 'application/json');
        statEl!.textContent = `Saved ${fileName}.`;
      }).catch(() => ed.statError('Could not save this board.'));
    },
    onImportProject: async parsed => {
      const res = await store.importProjectObject(parsed);
      if (!res.ok) {
        ed.statError(res.error);
        return false;
      }
      store.setLastOpened({ kind: 'project', id: res.project.id });
      const u = new URL(location.href);
      u.search = `?p=${encodeURIComponent(res.project.id)}`;
      location.href = u.toString();
      return true;
    },
    updateHighlightAndPanels, syncBar,
    onView: switchView, onFlipView: triggerFlipView, onXray: toggleXray, onLabels: toggleLabels, onAirwires: toggleAirwires, onTogglePhoto: photo.togglePhotoVisible, onHelp: openHelp,
    clearNetSelection: () => { state.selectedNet = null; },
    isBuildMode: bld.isBuildMode, onToggleBuild: toggleBuild,
    onExitBuild: () => { exitBuildTo('check'); }, onBuildStep: delta => { bld.nudgeBuildStep(delta); },
    isCaseMode: () => stage === 'case',
    isTryMode: () => stage === 'try',
    getCasePickMeshes: cas.getCasePickMeshes,
    onCaseTapPart: partId => { cas.handleCaseTapPart(partId); },
    onPullStage: next => { applyStageVisibility(next); },
    onPlacingDone: () => {
      if (reopenSheetAfterPlace) {
        reopenSheetAfterPlace = false;
        if (isNarrow() && stage === 'place') setSheetOpen(true);
      }
    },
    onUserAction: () => {
      acceptAutowire();
      if (autowireBusy) cancelAutowire();
    },
    onCancelAutowire: cancelAutowire,
  }, layout);

  bld.initBuild({
    board, rootGroup, statEl: statEl!,
    stepStorageKey,
    getLayout: () => state.layout!,
    getOffboardPosts: () => state.partsMesh?.offboardPosts ?? null,
    onEnter: () => { ed.clearEditState(); state.selectedNet = null; setSheetOpen(true); },
    onExit: () => switchView(state.view),
    onExitClick: () => { exitBuildTo('check'); },
    onPrint: () => window.print(),
    onMountDisplay: disp => { if (state.analysis) mountMeshes(disp, state.analysis.check, state.analysis.airwires, state.analysis.threads); },
    onView: switchView,
    onSync: updateHighlightAndPanels,
  });

  const initialCase = currentProject ? currentProject.case : loadSampleCaseSettings(board);
  cas.initCaseStage({
    panelEl: casePanelEl!,
    panelNextEl: panelNextEl!,
    rootGroup,
    statEl: statEl!,
    getBoard: () => state.board,
    getLayout: () => state.layout,
    getBoardName: () => currentProject?.name ?? state.board?.name ?? 'board',
    getErrorCount: () => state.analysis ? state.analysis.problems.filter(p => p.level === 'error').length : 0,
    getXray: xrayOn,
    setOffboardWiringVisible,
    onGoToPlace: () => setStage('place'),
    onSaveSettings: next => {
      if (currentProject) {
        currentProject = { ...currentProject, case: structuredClone(next), updated: new Date().toISOString() };
        store.saveProject(currentProject);
      } else if (state.board) {
        saveSampleCaseSettings(state.board, next);
      }
    },
    onSyncBar: syncBar,
    onDownloadBlob: downloadBinary,
  }, initialCase);

  const exportCurrentProjectText = async (): Promise<string> => {
    if (!state.board || !state.layout) throw new Error('No board loaded.');
    const proj = currentProject
      ? { ...currentProject, parts: state.board.parts, nets: state.board.nets, layout: makeLayout(state.layout.placed, state.layout.wires, state.layout.cuts) }
      : boardToProject(state.board, state.layout, {
          id: state.board.name,
          name: store.SAMPLE_LABEL,
          ...(loadSampleCaseSettings(state.board) ? { case: loadSampleCaseSettings(state.board)! } : {}),
          ...(store.loadSampleCode(state.board) ? { code: store.loadSampleCode(state.board)! } : {}),
          ...(store.loadSampleCode(state.board, true) ? { codePrev: store.loadSampleCode(state.board, true)! } : {}),
        });
    const fwKey = currentProject ? `project:${currentProject.id}` : `sample:${state.board.name}`;
    return store.exportProjectText(proj, fwKey);
  };

  window.pb = {
    get board() { return state.board!; },
    get layout() { return state.layout!; },
    setLayout: nextLayout => {
      const err = ed.validateExternalLayout(state.board!, nextLayout);
      if (err) { statEl!.textContent = err; return; }
      acceptAutowire();
      cancelAutowire();
      if (bld.isBuildMode()) exitBuildTo('check');
      showWelcome = false;
      rebuildLayout(nextLayout);
    },
    view: switchView, place: (partId, holeId, side, rot = 0) => ed.placePart(partId, holeId, side, rot),
    unplace: ed.unplacePart, glue: (partId, holeId, side, rot = 0) => ed.gluePart(partId, holeId, side, rot), unglue: ed.unglue, addWire: ed.addWire, click: ed.click, select: ed.selectItem,
    key: name => {
      if ((name === 'Escape' || name === 'Esc') && bar.closeMenus()) return true;
      return ed.handleKey(name);
    },
    undo: ed.undo, redo: ed.redo, setPlated: setProjectPlated, problems: () => state.analysis?.problems ?? [], reset: ed.resetLayout,
    facts: () => computeFacts(state.board!, bld.getBuildDisplayLayout(state.layout!)),
    hover: holeId => { const s = ed.hoverHoleStat(holeId); statEl!.textContent = s; return s; },
    holeScreen: id => holeScreen(state.board!, id),
    postScreen,
    worldScreen,
    netColorsFor,
    build: on => (on ? enterBuild() : bld.isBuildMode() ? exitBuildTo('check') : true),
    step: i => bld.setBuildStep(i),
    steps: () => (bld.isBuildMode() ? bld.getBuildSteps() : (state.analysis?.order.steps ?? [])),
    sheet: fillSheet,
    caseToml: () => caseToml(state.board!, state.layout!),
    airwires: () => state.analysis?.airwires ?? [],
    photo: photo.applyPhoto,
    photoPick: photo.openPhotoPick,
    photoPixel: photo.getPhotoPixel,
    photoClear: photo.clearPhoto,
    ...exampleHooks,
    setModel: async (partId, name, bytes, opts) => {
      if (bytes === null) { adjustPartModel(partId, 'remove'); return null; }
      const raw = typeof bytes === 'string' ? base64ToBytes(bytes) : new Uint8Array(bytes);
      if (!raw) throw new Error('This file could not be read as a 3D model.');
      return attachModelToPart(partId, name, Uint8Array.from(raw).buffer, opts);
    },
    exportProject: exportCurrentProjectText,
    importProject: async (text: string) => {
      const res = await store.importProjectObject(JSON.parse(text));
      if (!res.ok) throw new Error(res.error);
      return res.project.id;
    },
    clearFirmware: () => deleteFirmwareFiles(currentProject ? `project:${currentProject.id}` : `sample:${state.board?.name ?? 'sample'}`),
  };

  show(rootGroup);
  if (launch.stage) setStage(launch.stage, { autoRun: launch.stage === 'try' && launch.run });
  else if (bld.wasBuildActive(board)) enterBuild();
  draw(() => {
    state.ready = true;
    statEl!.textContent = startupNotice ?? ed.readyStat();
    document.body.dataset.ready = '1';
  });
}

main().catch(err => {
  statEl.textContent = err instanceof Error ? err.message : String(err);
  document.body.dataset.ready = '1';
  throw err;
});
