import * as THREE from 'three';
import {
  type ExpectedData,
  cancelBenchWork,
  clearSavedReadings,
  isBenchWorkerStarted,
  isMeterChecksEnabled,
  loadSavedReadings,
  renderFaultFinderCard,
  renderMeterCheckCard,
  renderPowerOnCard,
  requestExpectedVolts,
  requestFaultSearch,
  saveReadings,
  setBenchWorkerCallbacks,
  setMeterChecksEnabled,
} from './buildMeter.ts';
import { touched } from './camera.ts';
import { type Analysis, type Problem, type SolderStep, type Thread, analyze, fittedAt, fittedParts, solderOrder } from './core/access.ts';
import { holeXY, makeLayout, parseHoleId } from './core/board.ts';
import { faceZ, outward } from './core/extras.ts';
import type { Board, Layout, Side } from './core/types.ts';
import { STORAGE_PREFIX, readyStat } from './edit.ts';
import type { BenchReadingValue, FaultCause, FaultFinderResult } from './sim/bench.ts';
import { type MeterCheckCard, type MeterPlan, type ProbePoint, type VoltageRow, meterPlan } from './sim/benchPlan.ts';
import { type ViewName, cssVar, disposeObject, facingSide, isFlipping } from './view.ts';

export interface BuildHost {
  board: Board;
  stepStorageKey?: string;
  rootGroup: THREE.Group;
  statEl: HTMLElement;
  getLayout: () => Layout;
  getOffboardPosts: () => Map<string, THREE.Vector3> | null;
  onEnter: () => void;
  onExit: () => void;
  onExitClick: () => void;
  onPrint: () => void;
  onMountDisplay: (displayLayout: Layout) => void;
  onView: (name: ViewName, keepIfHoles?: string[]) => void;
  onSync: () => void;
}

const RING_INNER_R = 0.78;
const RING_OUTER_R = 1.1;
const THREAD_RING_INNER_R = 1.05;
const THREAD_RING_OUTER_R = 1.5;

type BuildPhase = 'solder' | 'check' | 'power' | 'fault' | 'done';

let host: BuildHost | null = null;
let active = false;
let finished = false;
let phase: BuildPhase = 'solder';
let steps: SolderStep[] = [];
let threads: Thread[] = [];
let unconfirmedPin1: string[] = [];
let stepIndex = -1;
let plan: MeterPlan | null = null;
let checkCardIndex = 0;
let checkPairIndex = 0;
let checkShowingHelp = false;
let faultReturnPhase: BuildPhase = 'solder';

// Lazy simulator state (only populated once Power on or Find the fault is opened)
let expectedSeq = 0;
let expectedLoading = false;
let expectedData: ExpectedData | null = null;
let expectedError: string | null = null;
let selectedPower: string | undefined;
let supplyVolts = 9;
let switchOn = true;
let meterReadings: Record<string, BenchReadingValue> = {};
let activeProbeHole: string | null = null;
let faultSeq = 0;
let faultSearching = false;
let faultProgress = 0;
let faultResult: FaultFinderResult | null = null;
let selectedCauseId: string | null = null;

const joinIds = (ids: string[]) => (ids.length <= 1 ? (ids[0] ?? '') : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`);
let displayLayout: Layout | null = null;
let faceWarn: { el: HTMLElement; textEl: HTMLElement; btnEl: HTMLButtonElement } | null = null;
let wakeLock: WakeLockSentinel | null = null;
let wakeLockListenerBound = false;
const ringsGroup = new THREE.Group();
ringsGroup.name = 'build-rings';
const threadRingsGroup = new THREE.Group();
threadRingsGroup.name = 'build-thread-rings';
const postRingsGroup = new THREE.Group();
postRingsGroup.name = 'build-post-rings';

function requestWakeLock() {
  if (!active || wakeLock || !navigator.wakeLock) return;
  navigator.wakeLock.request('screen').then(
    sentinel => {
      if (!active) { sentinel.release().catch(() => {}); return; }
      wakeLock = sentinel;
      sentinel.addEventListener('release', () => { if (wakeLock === sentinel) wakeLock = null; }, { once: true });
    },
    () => { /* ignore wake lock rejection */ },
  );
}

function releaseWakeLock() {
  const s = wakeLock;
  wakeLock = null;
  s?.release().catch(() => {});
}

const stepKey = (board: Board) => host?.stepStorageKey ?? `${STORAGE_PREFIX}${board.name}:step`;

export function setBoard(board: Board) {
  if (host) host.board = board;
}
const stepSig = () => steps.map(s => s.id).join();

function saveStep(board: Board, sig: string, i: number, isActive = active) {
  try { localStorage.setItem(stepKey(board), JSON.stringify({ sig, i, active: isActive })); }
  catch { /* ignore quota */ }
}

export function wasBuildActive(board: Board): boolean {
  try {
    const raw = localStorage.getItem(stepKey(board));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return (parsed as { active?: unknown }).active === true;
      }
    }
  } catch { /* ignore storage errors */ }
  return false;
}

function loadStep(board: Board, sig: string): number {
  try {
    const raw = localStorage.getItem(stepKey(board));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { sig: savedSig, i } = parsed as { sig?: unknown; i?: unknown };
        if (savedSig === sig && typeof i === 'number' && Number.isInteger(i)) return i;
      }
    }
  } catch { /* ignore storage errors */ }
  return -1;
}

function clearRings() {
  disposeObject(ringsGroup);
  ringsGroup.clear();
  disposeObject(threadRingsGroup);
  threadRingsGroup.clear();
  disposeObject(postRingsGroup);
  postRingsGroup.clear();
}

function buildProbeRings(board: Board, redHole: string | null, blackHole: string | null, face: Side) {
  clearRings();
  const z = faceZ(board, face) + outward(face) * 0.055;
  const addOne = (holeId: string | null, varName: string, fallback: string, tag: string, withOutline = false) => {
    if (!holeId) return;
    const cr = parseHoleId(board, holeId);
    if (!cr) return;
    const [x, y] = holeXY(board, cr[0], cr[1]);
    const geo = new THREE.RingGeometry(RING_INNER_R, RING_OUTER_R * 1.15, 28);
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar(varName, fallback)), side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.renderOrder = 12;
    mesh.name = `build-ring-${tag}-${holeId}`;
    if (withOutline) {
      // Light outline from existing theme variable so black probe ring stands out against dark solder joints
      const oGeo = new THREE.RingGeometry(RING_INNER_R * 0.78, RING_OUTER_R * 1.38, 28);
      const oMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--field', '#ffffff')), side: THREE.DoubleSide });
      const outline = new THREE.Mesh(oGeo, oMat);
      outline.position.set(0, 0, -outward(face) * 0.004);
      outline.renderOrder = 11;
      outline.name = `build-ring-${tag}-outline-${holeId}`;
      mesh.add(outline);
    }
    ringsGroup.add(mesh);
  };
  addOne(redHole, '--bad', '#9f2f2d', 'red');
  addOne(blackHole, '--ink', '#23282a', 'black', true);
}

function buildHighlightHolesRings(board: Board, holes: string[], face: Side) {
  clearRings();
  if (!holes.length) return;
  const z = faceZ(board, face) + outward(face) * 0.055;
  const geo = new THREE.RingGeometry(RING_INNER_R, RING_OUTER_R * 1.15, 28);
  const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--bad', '#9f2f2d')), side: THREE.DoubleSide });
  let added = 0;
  for (const holeId of new Set(holes)) {
    const cr = parseHoleId(board, holeId);
    if (!cr) continue;
    const [x, y] = holeXY(board, cr[0], cr[1]);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.renderOrder = 12;
    mesh.name = `build-ring-red-${holeId}`;
    ringsGroup.add(mesh);
    added++;
  }
  if (!added) { geo.dispose(); mat.dispose(); }
}

function cardsAtStep(idx: number): MeterCheckCard[] {
  if (!plan || !isMeterChecksEnabled() || idx < 0 || idx >= steps.length) return [];
  const stepId = steps[idx].id;
  return plan.cards.filter(c => c.afterStepId === stepId);
}

function currentCheckCard(): MeterCheckCard | null {
  if (phase !== 'check') return null;
  const list = cardsAtStep(stepIndex);
  return list[checkCardIndex] ?? null;
}

function buildSwitchState(): Record<string, number> {
  const st: Record<string, number> = {};
  if (expectedData) {
    for (const sw of expectedData.powerSwitches) st[sw.partId] = switchOn ? 1 : 0;
  } else if (host) {
    // Before first worker response, default any 2-pin slide/toggle switch on the board to ON for header/battery checks
    for (const [pid, part] of Object.entries(host.board.parts)) {
      if (/\b(slide|toggle)\s*switch\b|\bpower\s*switch\b/i.test(part.label)) {
        st[pid] = switchOn ? 1 : 0;
      }
    }
  }
  return st;
}

function persistMeterState() {
  if (!host) return;
  saveReadings(stepKey(host.board), {
    readings: meterReadings,
    power: selectedPower,
    supplyVolts,
    switchOn,
  });
}

function resetSimState() {
  cancelBenchWork();
  expectedSeq++;
  faultSeq++;
  expectedLoading = false;
  expectedData = null;
  expectedError = null;
  faultSearching = false;
  faultProgress = 0;
  faultResult = null;
  selectedCauseId = null;
  activeProbeHole = null;
}

function focusFaceHoles(face: Side, holes: string[]) {
  if (!host) return;
  if (!isFlipping() && facingSide() === face && holes.length > 0) {
    host.onView(face, holes);
    return;
  }
  host.onView(face);
}

function syncCheckCard3D() {
  if (!host) return;
  const card = currentCheckCard();
  if (!card) return;
  const pair = card.pairs[Math.max(0, Math.min(card.pairs.length - 1, checkPairIndex))];
  if (!pair) return;
  if (checkShowingHelp && pair.helpHoles.length > 0) {
    buildHighlightHolesRings(host.board, pair.helpHoles, pair.face);
    focusFaceHoles(pair.face, pair.helpHoles);
  } else {
    buildProbeRings(host.board, pair.holeA, pair.holeB, pair.face);
    focusFaceHoles(pair.face, [pair.holeA, pair.holeB]);
  }
}

function syncVoltageOrFault3D() {
  if (!host) return;
  if (phase === 'fault' && selectedCauseId && faultResult) {
    const cause = faultResult.causes.find(c => c.id === selectedCauseId);
    if (cause && cause.holes.length > 0) {
      buildHighlightHolesRings(host.board, cause.holes, cause.face);
      focusFaceHoles(cause.face, cause.holes);
      return;
    }
  }
  if (!expectedData || !expectedData.ok) {
    clearRings();
    return;
  }
  const gnd = expectedData.ground;
  const measuredKeys = new Set(Object.keys(meterReadings));
  const row =
    (activeProbeHole ? expectedData.holeRows?.[activeProbeHole] ?? expectedData.rows.find(r => r.hole === activeProbeHole) : null) ??
    (phase === 'fault' ? faultResult?.nextPoint ?? expectedData.rows.find(r => !measuredKeys.has(r.hole)) : null) ??
    expectedData.rows[0] ??
    null;
  if (row) {
    activeProbeHole = row.hole;
    buildProbeRings(host.board, row.hole, gnd?.hole ?? null, row.face);
    focusFaceHoles(row.face, [row.hole, ...(gnd ? [gnd.hole] : [])]);
  } else if (gnd) {
    buildProbeRings(host.board, null, gnd.hole, gnd.face);
    focusFaceHoles(gnd.face, [gnd.hole]);
  } else {
    clearRings();
  }
}

function bindBenchWorkerCallbacks() {
  setBenchWorkerCallbacks({
    onExpected: (seq, data) => {
      if (seq !== expectedSeq || !active) return;
      expectedLoading = false;
      expectedError = null;
      expectedData = data;
      if (!selectedPower && data.selectedPower) selectedPower = data.selectedPower;
      if (phase === 'power' || phase === 'fault') {
        syncVoltageOrFault3D();
        if (phase === 'fault' && Object.keys(meterReadings).length >= 2) {
          triggerFaultSearch();
        }
        host?.onSync();
      }
    },
    onFaultProgress: (seq, progress) => {
      if (seq !== faultSeq || !active || phase !== 'fault') return;
      faultProgress = progress;
      host?.onSync();
    },
    onFault: (seq, data) => {
      if (seq !== faultSeq || !active) return;
      faultSearching = false;
      faultProgress = 1;
      faultResult = data;
      selectedCauseId = null;
      if (phase === 'fault') {
        syncVoltageOrFault3D();
        host?.onSync();
      }
    },
    onError: (seq, message) => {
      if (seq !== undefined && seq !== expectedSeq && seq !== faultSeq) return;
      expectedLoading = false;
      faultSearching = false;
      expectedError = message;
      if (active && (phase === 'power' || phase === 'fault')) host?.onSync();
    },
  });
}

function ensureExpectedLoaded(force = false) {
  if (!host) return;
  if (!force && (expectedData || expectedLoading)) return;
  bindBenchWorkerCallbacks();
  expectedLoading = true;
  expectedError = null;
  expectedData = null;
  faultResult = null;
  selectedCauseId = null;
  expectedSeq = requestExpectedVolts(host.board, host.getLayout(), {
    power: selectedPower,
    supplyVolts,
    state: buildSwitchState(),
  });
}

function triggerFaultSearch() {
  if (!host || !expectedData || !expectedData.ok) return;
  if (Object.keys(meterReadings).length < 2) {
    cancelBenchWork();
    faultSearching = false;
    faultResult = null;
    selectedCauseId = null;
    return;
  }
  bindBenchWorkerCallbacks();
  faultSearching = true;
  faultProgress = 0;
  selectedCauseId = null;
  faultSeq = requestFaultSearch(host.board, host.getLayout(), meterReadings, {
    power: selectedPower ?? expectedData.selectedPower ?? undefined,
    supplyVolts,
    state: buildSwitchState(),
  });
}

function enterCheckPhase(cardIdx = 0) {
  if (!host) return;
  phase = 'check';
  finished = false;
  checkCardIndex = cardIdx;
  checkPairIndex = 0;
  checkShowingHelp = false;
  displayLayout = makeDisplayLayout(host.board, host.getLayout(), stepIndex);
  host.onMountDisplay(displayLayout);
  syncCheckCard3D();
  host.onSync();
}

function enterPowerPhase() {
  if (!host) return;
  phase = 'power';
  finished = false;
  displayLayout = host.getLayout();
  host.onMountDisplay(displayLayout);
  ensureExpectedLoaded();
  syncVoltageOrFault3D();
  host.onSync();
}

function enterFaultPhase(returnTo: BuildPhase) {
  if (!host) return;
  faultReturnPhase = returnTo;
  phase = 'fault';
  finished = false;
  selectedCauseId = null;
  displayLayout = host.getLayout();
  host.onMountDisplay(displayLayout);
  ensureExpectedLoaded();
  if (expectedData?.ok && Object.keys(meterReadings).length >= 2) {
    triggerFaultSearch();
  }
  syncVoltageOrFault3D();
  host.onSync();
}

function enterDonePhase() {
  if (!host) return;
  phase = 'done';
  finished = true;
  clearRings();
  displayLayout = host.getLayout();
  host.onMountDisplay(displayLayout);
  host.onSync();
}

function advanceFromCheck() {
  const list = cardsAtStep(stepIndex);
  if (checkCardIndex + 1 < list.length) {
    enterCheckPhase(checkCardIndex + 1);
    return;
  }
  if (stepIndex === steps.length - 1) {
    enterPowerPhase();
    return;
  }
  applyStep(stepIndex + 1);
}

function stepThreadHoles(step: SolderStep | null): string[] {
  if (!step || step.kind !== 'wire') return [];
  return [...new Set(threads.filter(t => t.front === step.id || t.back === step.id).map(t => t.hole))];
}

function stepThreadRoles(step: SolderStep | null): { first: string[]; later: string[] } {
  if (!step || step.kind !== 'wire') return { first: [], later: [] };
  const first = new Set<string>();
  const later = new Set<string>();
  for (const t of threads) {
    if (t.front !== step.id && t.back !== step.id) continue;
    const otherId = t.front === step.id ? t.back : t.front;
    const other = steps.find(s => s.kind === 'wire' && s.id === otherId);
    if (!other || step.n < other.n) first.add(t.hole);
    else later.add(t.hole);
  }
  return { first: [...first], later: [...later] };
}

function stepOffboardPosts(step: SolderStep | null, layout: Layout): string[] {
  if (!step || step.kind !== 'wire') return [];
  const w = layout.wires.find(x => x.id === step.id);
  if (!w) return [];
  const out: string[] = [];
  if (w.a.includes('.')) out.push(w.a);
  if (w.b.includes('.') && w.b !== w.a) out.push(w.b);
  return out;
}

function syncPostRingsFace(viewedFace: Side) {
  if (!host || !postRingsGroup.children.length) return;
  const pz = faceZ(host.board, viewedFace) + outward(viewedFace) * 0.05;
  for (const child of postRingsGroup.children) child.position.z = pz;
}

function buildRings(board: Board, step: SolderStep | null, layout: Layout, viewedFace: Side) {
  clearRings();
  if (!step) return;
  if (step.holes.length) {
    const z = faceZ(board, step.solderFace) + outward(step.solderFace) * 0.05;
    const geo = new THREE.RingGeometry(RING_INNER_R, RING_OUTER_R, 28);
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--accent', '#4ecdc4')), side: THREE.DoubleSide });
    let added = 0;
    for (const holeId of new Set(step.holes)) {
      const cr = parseHoleId(board, holeId);
      if (!cr) continue;
      const [x, y] = holeXY(board, cr[0], cr[1]);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(x, y, z);
      mesh.renderOrder = 11;
      mesh.name = `build-ring-${holeId}`;
      ringsGroup.add(mesh);
      added++;
    }
    if (!added) { geo.dispose(); mat.dispose(); }
  }
  const threadHoles = stepThreadHoles(step);
  if (threadHoles.length) {
    const tz = faceZ(board, step.solderFace) + outward(step.solderFace) * 0.06;
    const tGeo = new THREE.RingGeometry(THREAD_RING_INNER_R, THREAD_RING_OUTER_R, 32);
    const tMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--warn', '#d97706')), side: THREE.DoubleSide });
    let added = 0;
    for (const holeId of threadHoles) {
      const cr = parseHoleId(board, holeId);
      if (!cr) continue;
      const [x, y] = holeXY(board, cr[0], cr[1]);
      const mesh = new THREE.Mesh(tGeo, tMat);
      mesh.position.set(x, y, tz);
      mesh.renderOrder = 11;
      mesh.name = `build-thread-ring-${holeId}`;
      threadRingsGroup.add(mesh);
      added++;
    }
    if (!added) { tGeo.dispose(); tMat.dispose(); }
  }
  const offPosts = stepOffboardPosts(step, layout);
  const postMap = host?.getOffboardPosts();
  if (offPosts.length && postMap) {
    const pz = faceZ(board, viewedFace) + outward(viewedFace) * 0.05;
    const pGeo = new THREE.RingGeometry(RING_INNER_R, RING_OUTER_R, 28);
    const pMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--accent', '#4ecdc4')), side: THREE.DoubleSide });
    let added = 0;
    for (const ref of offPosts) {
      const pos = postMap.get(ref);
      if (!pos) continue;
      const mesh = new THREE.Mesh(pGeo, pMat);
      mesh.position.set(pos.x, pos.y, pz);
      mesh.renderOrder = 11;
      mesh.name = `build-post-ring-${ref}`;
      postRingsGroup.add(mesh);
      added++;
    }
    if (!added) { pGeo.dispose(); pMat.dispose(); }
  }
}

function makeDisplayLayout(board: Board, layout: Layout, i: number): Layout {
  const fitted = fittedAt(board, layout, i);
  const partSet = new Set(fitted.parts);
  const wireSet = new Set(fitted.wires);
  const placed: Layout['placed'] = {};
  for (const [id, pl] of Object.entries(layout.placed)) if (partSet.has(id)) placed[id] = pl;
  const wires = (layout.wires ?? []).filter(w => wireSet.has(w.id));
  const cutSet = new Set(fitted.cuts ?? []);
  return makeLayout(placed, wires, layout.cuts?.filter(h => cutSet.has(h)));
}

function stepPointsOfInterest(step: SolderStep, layout: Layout): string[] {
  const pts = new Set<string>(step.holes);
  if (step.kind === 'wire') {
    for (const t of threads) {
      if (t.front === step.id || t.back === step.id) pts.add(t.hole);
    }
    const w = layout.wires.find(x => x.id === step.id);
    if (w?.via) for (const v of w.via) pts.add(v);
  }
  return [...pts];
}

function applyStep(i: number) {
  if (!host || !active) return;
  const clamped = Math.max(-1, Math.min(steps.length - 1, i));
  stepIndex = clamped;
  phase = 'solder';
  finished = false;
  checkCardIndex = 0;
  checkPairIndex = 0;
  checkShowingHelp = false;
  saveStep(host.board, stepSig(), stepIndex);
  const layout = host.getLayout();
  displayLayout = makeDisplayLayout(host.board, layout, stepIndex);
  host.onMountDisplay(displayLayout);
  const step = stepIndex >= 0 ? steps[stepIndex] : null;
  buildRings(host.board, step, layout, step?.solderFace ?? facingSide());
  host.statEl.textContent = '';
  host.onSync();
  if (step) {
    if (step.kind === 'turn') {
      if (!isFlipping() && facingSide() === step.solderFace) {
        if (!touched) host.onView(step.solderFace);
        return;
      }
    } else {
      const poi = stepPointsOfInterest(step, layout);
      if (poi.length === 0 && !isFlipping()) {
        if (!touched) host.onView(step.solderFace);
        return;
      }
      if (!isFlipping() && facingSide() === step.solderFace) {
        host.onView(step.solderFace, poi);
        return;
      }
    }
    host.onView(step.solderFace);
  }
}

export function initBuild(h: BuildHost) {
  host = h;
  h.rootGroup.add(ringsGroup, threadRingsGroup, postRingsGroup);
}

export function setBuildMode(on: boolean): boolean {
  if (!host) return false;
  if (!on) {
    if (!active) return true;
    saveStep(host.board, stepSig(), stepIndex, false);
    resetSimState();
    setBenchWorkerCallbacks(null);
    active = false;
    finished = false;
    phase = 'solder';
    plan = null;
    checkCardIndex = 0;
    checkPairIndex = 0;
    checkShowingHelp = false;
    releaseWakeLock();
    steps = [];
    threads = [];
    unconfirmedPin1 = [];
    stepIndex = -1;
    displayLayout = null;
    faceWarn = null;
    clearRings();
    host.onMountDisplay(host.getLayout());
    host.statEl.textContent = readyStat();
    host.onSync();
    host.onExit();
    return true;
  }
  if (active) return true;

  const layout = host.getLayout();
  const a = analyze(host.board, layout);
  const errs: Problem[] = a.problems.filter(p => p.level === 'error');
  if (errs.length > 0) {
    host.statEl.textContent = '';
    return false;
  }
  const order = a.order;
  if (order.cycle) {
    host.statEl.textContent = '';
    return false;
  }
  if (!order.steps.length) {
    host.statEl.textContent = '';
    return false;
  }

  const pin1Set = new Set(a.problems.filter(p => p.code === 'pin1').flatMap(p => p.refs.parts));
  const already = fittedParts(host.board, layout);
  const alreadySet = new Set(already);
  unconfirmedPin1 = [...already.filter(id => pin1Set.has(id)), ...[...pin1Set].filter(id => !alreadySet.has(id))];
  active = true;
  finished = false;
  phase = 'solder';
  steps = order.steps;
  threads = a.threads;
  plan = meterPlan(host.board, layout);
  resetSimState();
  const saved = loadSavedReadings(stepKey(host.board));
  meterReadings = saved.readings;
  selectedPower = saved.power;
  supplyVolts = saved.supplyVolts ?? 9;
  switchOn = saved.switchOn ?? true;
  if (!wakeLockListenerBound) {
    wakeLockListenerBound = true;
    document.addEventListener('visibilitychange', () => {
      if (active && document.visibilityState === 'visible') requestWakeLock();
    });
  }
  requestWakeLock();
  host.onEnter();
  try {
    applyStep(loadStep(host.board, stepSig()));
  } catch (err) {
    setBuildMode(false);
    host.statEl.textContent = err instanceof Error ? err.message : String(err);
    return false;
  }
  return true;
}

export function toggleBuildMode(): boolean {
  return setBuildMode(!active);
}

export function openFaultFinder(): boolean {
  if (!host) return false;
  if (!active && !setBuildMode(true)) return false;
  enterFaultPhase(phase === 'fault' ? faultReturnPhase : phase);
  return true;
}

export function setBuildStep(i?: number): number {
  if (!active) return -1;
  if (typeof i === 'number' && Number.isInteger(i)) applyStep(i);
  return stepIndex;
}

export function nudgeBuildStep(delta: -1 | 1): number {
  if (!active) return -1;
  const meterOn = isMeterChecksEnabled();

  if (phase === 'fault') {
    if (delta < 0) {
      if (faultReturnPhase === 'power') enterPowerPhase();
      else if (faultReturnPhase === 'done') enterDonePhase();
      else applyStep(stepIndex);
    }
    return stepIndex;
  }

  if (phase === 'done') {
    if (delta < 0) {
      if (meterOn) {
        enterPowerPhase();
      } else {
        applyStep(steps.length - 1);
      }
    }
    return stepIndex;
  }

  if (phase === 'power') {
    if (delta > 0) {
      enterDonePhase();
      return stepIndex;
    }
    const lastChecks = cardsAtStep(steps.length - 1);
    if (meterOn && lastChecks.length > 0) {
      stepIndex = steps.length - 1;
      enterCheckPhase(lastChecks.length - 1);
    } else {
      applyStep(steps.length - 1);
    }
    return stepIndex;
  }

  if (phase === 'check') {
    if (delta > 0) {
      advanceFromCheck();
      return stepIndex;
    }
    if (checkShowingHelp) {
      checkShowingHelp = false;
      syncCheckCard3D();
      host?.onSync();
      return stepIndex;
    }
    if (checkCardIndex > 0) {
      enterCheckPhase(checkCardIndex - 1);
    } else {
      applyStep(stepIndex);
    }
    return stepIndex;
  }

  // phase === 'solder'
  if (delta > 0) {
    if (stepIndex >= 0 && meterOn) {
      const checks = cardsAtStep(stepIndex);
      if (checks.length > 0) {
        enterCheckPhase(0);
        return stepIndex;
      }
    }
    if (stepIndex === steps.length - 1) {
      if (meterOn) enterPowerPhase();
      else enterDonePhase();
      return stepIndex;
    }
    applyStep(stepIndex + 1);
    return stepIndex;
  }

  // delta < 0 in phase === 'solder'
  if (stepIndex > 0 && meterOn) {
    const prevChecks = cardsAtStep(stepIndex - 1);
    if (prevChecks.length > 0) {
      stepIndex = stepIndex - 1;
      saveStep(host!.board, stepSig(), stepIndex);
      enterCheckPhase(prevChecks.length - 1);
      return stepIndex;
    }
  }
  applyStep(stepIndex - 1);
  return stepIndex;
}

export const isBuildMode = () => active;
export const isBuildFinished = () => active && finished;
export function getBuildMeterFacts() {
  const ringNames = ringsGroup.children.map(c => c.name);
  return {
    phase,
    meterChecksOn: isMeterChecksEnabled(),
    benchWorkerStarted: isBenchWorkerStarted(),
    checkKind: currentCheckCard()?.kind ?? null,
    showingHelp: checkShowingHelp,
    ringNames,
    hasRedRing: ringNames.some(n => n.startsWith('build-ring-red-')),
    hasBlackRing: ringNames.some(n => n.startsWith('build-ring-black-')),
    readingCount: Object.keys(meterReadings).length,
    causeCount: faultResult?.causes.length ?? 0,
    healthy: faultResult?.healthy ?? null,
  };
}
export function getBuildProgress(): { step: number | null; total: number; done: boolean } {
  if (!active) return { step: null, total: 0, done: false };
  const total = steps.filter(s => s.n > 0).length;
  if (finished || phase === 'done') return { step: total, total, done: true };
  if (phase === 'power') return { step: total, total, done: false };
  if (stepIndex < 0) return { step: 0, total, done: false };
  const cur = steps[stepIndex];
  if (cur.kind === 'turn') return { step: steps.slice(0, stepIndex).filter(s => s.n > 0).length, total, done: false };
  return { step: cur.n, total, done: false };
}
export const getBuildStepIndex = () => (active ? stepIndex : -1);
export const getBuildSteps = () => (active ? steps.slice() : host ? solderOrder(host.board, host.getLayout()).steps : []);
export const getBuildDisplayLayout = (full: Layout) => (active && displayLayout ? displayLayout : full);
export const getBuildRingCount = () => ringsGroup.children.length;
export const getBuildThreadRingCount = () => (active ? threadRingsGroup.children.length : 0);
export const getBuildPostRingCount = () => (active ? postRingsGroup.children.length : 0);
export const currentStepHasOffboard = () =>
  active && host !== null && stepIndex >= 0 && stepOffboardPosts(steps[stepIndex], host.getLayout()).length > 0;
export function getCurrentStepOffboardFrame(): { holes: string[]; offboardIds: string[] } | null {
  if (!active || !host || stepIndex < 0) return null;
  const step = steps[stepIndex];
  const posts = stepOffboardPosts(step, host.getLayout());
  if (!posts.length) return null;
  const offboardIds = [...new Set(posts.map(ref => ref.split('.')[0]))];
  const holes = [...new Set([...step.holes, ...stepThreadHoles(step)])];
  return { holes, offboardIds };
}
export const getBuildHighlightedWire = (): string | null => {
  if (!active || phase !== 'solder' || stepIndex < 0) return null;
  const step = steps[stepIndex];
  return step?.kind === 'wire' ? step.id : null;
};

export function getBuildHighlight(): { parts: Set<string>; wires: Set<string> } {
  const parts = new Set<string>(), wires = new Set<string>();
  if (!active || phase !== 'solder' || stepIndex < 0) return { parts, wires };
  const step = steps[stepIndex];
  if (step?.kind === 'part') parts.add(step.id);
  else if (step?.kind === 'wire') wires.add(step.id);
  return { parts, wires };
}

export function getBuildUnfadedWires(): Set<string> {
  const keep = new Set<string>();
  if (!active || phase !== 'solder' || stepIndex < 0) return keep;
  const step = steps[stepIndex];
  if (!step || step.kind !== 'wire') return keep;
  keep.add(step.id);
  for (const t of threads) {
    if (t.front === step.id || t.back === step.id) {
      keep.add(t.front);
      keep.add(t.back);
    }
  }
  return keep;
}

function updateFaceWarn(viewedFace: Side) {
  if (!faceWarn) return;
  const step = active && !finished && stepIndex >= 0 ? steps[stepIndex] : null;
  if (!step || step.holes.length === 0 || viewedFace === step.solderFace) {
    faceWarn.el.hidden = true;
    return;
  }
  faceWarn.el.hidden = false;
  faceWarn.textEl.textContent = `This step is on the ${step.solderFace} face.`;
  faceWarn.btnEl.textContent = `Show ${step.solderFace}`;
}

export function syncFaceWarn(viewedFace: Side) {
  updateFaceWarn(viewedFace);
  syncPostRingsFace(viewedFace);
}

export function renderBlockedCard(
  board: Board,
  layout: Layout,
  analysis: Analysis,
  handlers: { onCheck: () => void; onPlace: () => void; onStartBuild: () => void; onFindFault?: () => void },
): HTMLElement {
  faceWarn = null;
  const card = document.createElement('section');
  card.className = 'build-card';
  card.setAttribute('aria-label', 'Build');

  const panel = document.createElement('div');
  panel.className = 'stage-panel';

  const errs = analysis.problems.filter(p => p.level === 'error');
  const nonLoopErrs = errs.filter(p => p.code !== 'solder-deadlock');
  const order = analysis.order;
  const fitted = fittedParts(board, layout);

  let title = 'Not ready to build';
  let lead = '';
  let btnLabel = '';
  let onClick: () => void;
  let isReadyToBuild = false;

  if (nonLoopErrs.length > 0) {
    lead = `Fix ${errs.length} ${errs.length === 1 ? 'problem' : 'problems'} first.`;
    btnLabel = 'Show the problems';
    onClick = handlers.onCheck;
  } else if (order.cycle) {
    lead = `The solder order has a loop: ${order.cycle.join(', ')}.`;
    btnLabel = 'Show the problems';
    onClick = handlers.onCheck;
  } else if (errs.length > 0) {
    lead = `Fix ${errs.length} ${errs.length === 1 ? 'problem' : 'problems'} first.`;
    btnLabel = 'Show the problems';
    onClick = handlers.onCheck;
  } else if (!order.steps.length) {
    lead = fitted.length > 0
      ? 'Every placed part is already soldered and there are no wires.'
      : 'Place parts and draw wires first.';
    btnLabel = 'Place parts';
    onClick = handlers.onPlace;
  } else {
    const realTotal = order.steps.filter(s => s.n > 0).length;
    const turns = order.steps.filter(s => s.kind === 'turn').length;
    title = 'Ready to build';
    lead = `${realTotal} ${realTotal === 1 ? 'step' : 'steps'}${turns > 0 ? `, ${turns} board ${turns === 1 ? 'turn' : 'turns'}` : ''}.`;
    btnLabel = 'Start building';
    onClick = handlers.onStartBuild;
    isReadyToBuild = true;
  }

  const h = document.createElement('h2');
  h.className = 'panel-title';
  h.textContent = title;
  const p = document.createElement('p');
  p.className = 'panel-lead';
  p.textContent = lead;
  panel.append(h, p);

  if (isReadyToBuild) {
    panel.append(makeMeterToggleRow());
    if (handlers.onFindFault) {
      panel.append(makeQuietFaultLink(handlers.onFindFault));
    }
  }

  const actions = document.createElement('div');
  actions.className = 'build-actions';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-primary build-next';
  btn.textContent = btnLabel;
  btn.addEventListener('click', onClick);
  actions.append(btn);

  card.append(panel, actions);
  return card;
}

function makeMeterToggleRow(): HTMLElement {
  const lbl = document.createElement('label');
  lbl.className = 'meter-toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = isMeterChecksEnabled();
  cb.dataset.action = 'meter-toggle';
  cb.addEventListener('change', () => {
    setMeterChecksEnabled(cb.checked);
  });
  const span = document.createElement('span');
  span.textContent = 'Meter checks';
  lbl.append(cb, span);
  return lbl;
}

function makeQuietFaultLink(onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'meter-quiet-link';
  b.dataset.action = 'open-fault-finder';
  b.textContent = 'Already built? Find a fault';
  b.addEventListener('click', onClick);
  return b;
}

export function renderStepCard(viewedFace: Side): HTMLElement | null {
  if (!active) { faceWarn = null; return null; }

  const realTotal = steps.filter(s => s.n > 0).length;
  const exitBuild = () => {
    if (host) host.onExitClick();
    else setBuildMode(false);
  };

  if (phase === 'check') {
    faceWarn = null;
    const card = currentCheckCard();
    if (card) {
      const doneReal = stepIndex >= 0 ? steps.slice(0, stepIndex + 1).filter(s => s.n > 0).length : 0;
      const pct = realTotal > 0 ? Math.round((doneReal / realTotal) * 100) : 0;
      return renderMeterCheckCard({
        card,
        selectedPairIdx: checkPairIndex,
        showingHelp: checkShowingHelp,
        progressPct: pct,
        stepText: card.isBeforePower ? 'Before power' : `After step ${doneReal}`,
        onSelectPair: idx => {
          checkPairIndex = idx;
          checkShowingHelp = false;
          syncCheckCard3D();
          host?.onSync();
        },
        onLooksRight: () => advanceFromCheck(),
        onNotRight: () => {
          checkShowingHelp = true;
          syncCheckCard3D();
          host?.onSync();
        },
        onCheckAgain: () => {
          checkShowingHelp = false;
          syncCheckCard3D();
          host?.onSync();
        },
        onGoOnAnyway: () => advanceFromCheck(),
        onSkip: () => advanceFromCheck(),
        onBack: () => nudgeBuildStep(-1),
        onExit: exitBuild,
      });
    }
  }

  if (phase === 'power') {
    faceWarn = null;
    return renderPowerOnCard({
      loading: expectedLoading,
      error: expectedError,
      expected: expectedData,
      readings: meterReadings,
      selectedPower,
      supplyVolts,
      switchOn,
      activeHole: activeProbeHole,
      progressPct: 100,
      onSelectPower: (powerId, volts, sw) => {
        const switchedSupply = powerId !== (selectedPower ?? expectedData?.selectedPower);
        selectedPower = powerId;
        supplyVolts = volts;
        switchOn = sw;
        activeProbeHole = null;
        if (switchedSupply) meterReadings = {};
        persistMeterState();
        ensureExpectedLoaded(true);
        host?.onSync();
      },
      onFocusRow: (row: VoltageRow, ground: ProbePoint | null) => {
        activeProbeHole = row.hole;
        if (host) {
          buildProbeRings(host.board, row.hole, ground?.hole ?? null, row.face);
          focusFaceHoles(row.face, [row.hole, ...(ground ? [ground.hole] : [])]);
        }
      },
      onChangeReading: (rowKey, val) => {
        if (val === null) delete meterReadings[rowKey];
        else meterReadings[rowKey] = val;
        persistMeterState();
      },
      onFindFault: () => enterFaultPhase('power'),
      onBack: () => nudgeBuildStep(-1),
      onDone: () => enterDonePhase(),
      onExit: exitBuild,
    });
  }

  if (phase === 'fault') {
    faceWarn = null;
    return renderFaultFinderCard({
      loadingExpected: expectedLoading,
      searching: faultSearching,
      searchProgress: faultProgress,
      error: expectedError,
      expected: expectedData,
      faultResult,
      readings: meterReadings,
      selectedPower,
      supplyVolts,
      switchOn,
      selectedCauseId,
      onSelectPower: (powerId, volts, sw) => {
        const switchedSupply = powerId !== (selectedPower ?? expectedData?.selectedPower);
        selectedPower = powerId;
        supplyVolts = volts;
        switchOn = sw;
        activeProbeHole = null;
        if (switchedSupply) meterReadings = {};
        faultResult = null;
        selectedCauseId = null;
        persistMeterState();
        ensureExpectedLoaded(true);
        host?.onSync();
      },
      onFocusPoint: (row: VoltageRow, ground: ProbePoint | null) => {
        selectedCauseId = null;
        activeProbeHole = row.hole;
        if (host) {
          buildProbeRings(host.board, row.hole, ground?.hole ?? null, row.face);
          focusFaceHoles(row.face, [row.hole, ...(ground ? [ground.hole] : [])]);
        }
      },
      onCommitReading: (rowKey, val) => {
        const prev = meterReadings[rowKey];
        if (val === null) {
          if (prev === undefined) return;
          delete meterReadings[rowKey];
        } else {
          if (prev === val) return;
          meterReadings[rowKey] = val;
        }
        persistMeterState();
        if (Object.keys(meterReadings).length >= 2) {
          triggerFaultSearch();
        } else {
          cancelBenchWork();
          faultSearching = false;
          faultResult = null;
          selectedCauseId = null;
        }
        syncVoltageOrFault3D();
        host?.onSync();
      },
      onSelectCause: (cause: FaultCause) => {
        selectedCauseId = cause.id;
        if (host && cause.holes.length > 0) {
          buildHighlightHolesRings(host.board, cause.holes, cause.face);
          focusFaceHoles(cause.face, cause.holes);
        }
        host?.onSync();
      },
      onClearReadings: () => {
        meterReadings = {};
        faultResult = null;
        selectedCauseId = null;
        faultSearching = false;
        cancelBenchWork();
        if (host) clearSavedReadings(stepKey(host.board));
        syncVoltageOrFault3D();
        host?.onSync();
      },
      onBack: () => nudgeBuildStep(-1),
      onExit: exitBuild,
    });
  }

  const card = document.createElement('section');
  card.className = 'build-card';
  card.setAttribute('aria-label', 'Build step');

  const panel = document.createElement('div');
  panel.className = 'stage-panel';

  const turnCount = steps.filter(s => s.kind === 'turn').length;
  const step = !finished && stepIndex >= 0 ? steps[stepIndex] : null;
  const isLast = !finished && stepIndex === steps.length - 1;

  const countLine = document.createElement('div');
  countLine.className = 'build-count';
  if (finished) {
    const doneSpan = document.createElement('span');
    doneSpan.textContent = `All ${realTotal} ${realTotal === 1 ? 'step' : 'steps'} done`;
    countLine.append(doneSpan);
  } else if (step) {
    const leftSpan = document.createElement('span');
    leftSpan.textContent = step.kind === 'turn' ? 'Turn' : `Step ${step.n} of ${realTotal}`;
    const dotSpan = document.createElement('span');
    dotSpan.textContent = '·';
    const faceSpan = document.createElement('span');
    faceSpan.textContent = `${step.solderFace} face`;
    countLine.append(leftSpan, dotSpan, faceSpan);
  }
  const exitBtn = document.createElement('button');
  exitBtn.type = 'button';
  exitBtn.className = 'build-exit';
  exitBtn.textContent = 'Exit';
  exitBtn.addEventListener('click', exitBuild);
  countLine.append(exitBtn);

  const meter = document.createElement('div');
  meter.className = 'step-meter';
  const meterFill = document.createElement('i');
  const doneReal = finished ? realTotal : !step ? 0 : step.kind === 'turn' ? steps.slice(0, stepIndex).filter(s => s.n > 0).length : step.n;
  const pct = realTotal > 0 ? Math.round((doneReal / realTotal) * 100) : 0;
  meterFill.style.width = `${pct}%`;
  meter.append(meterFill);

  const warn = document.createElement('div');
  warn.className = 'build-face-warn';
  const warnText = document.createElement('span');
  const warnBtn = document.createElement('button');
  warnBtn.type = 'button';
  warnBtn.addEventListener('click', () => {
    const cur = active && !finished && stepIndex >= 0 ? steps[stepIndex] : null;
    if (cur && host) host.onView(cur.solderFace);
  });
  warn.append(warnText, warnBtn);
  faceWarn = { el: warn, textEl: warnText, btnEl: warnBtn };
  updateFaceWarn(viewedFace);

  const content = document.createElement('div');
  content.className = 'build-body';

  const already = host ? fittedParts(host.board, host.getLayout()) : [];

  const head = document.createElement('h2');
  head.className = 'build-head';
  head.textContent = finished ? 'All soldered' : !step ? 'Ready to build' : step.title;
  content.append(head);

  const bodyText = finished
    ? 'Now test it: print the bench sheet and check every pair on it with a meter.'
    : !step
      ? `${realTotal} ${realTotal === 1 ? 'step' : 'steps'}${turnCount > 0 ? `, ${turnCount} board ${turnCount === 1 ? 'turn' : 'turns'}` : ''}.`
      : step.detail;
  if (bodyText) {
    const body = document.createElement('p');
    body.className = 'build-text';
    body.textContent = bodyText;
    content.append(body);
  }

  if (!finished && !step && already.length > 0) {
    const fittedLine = document.createElement('p');
    fittedLine.className = 'build-text';
    fittedLine.textContent = `Already on the board: ${joinIds(already)}.`;
    content.append(fittedLine);
  }

  if (!finished && !step && unconfirmedPin1.length > 0) {
    const pin1Warn = document.createElement('p');
    pin1Warn.className = 'build-text';
    pin1Warn.textContent = `Not checked yet: pin 1 of ${joinIds(unconfirmedPin1)}. Check it on the real part before you solder.`;
    content.append(pin1Warn);
  }

  if (!finished && !step) {
    content.append(makeMeterToggleRow());
    content.append(makeQuietFaultLink(() => enterFaultPhase('solder')));
  }

  if (finished) {
    const faultLink = document.createElement('button');
    faultLink.type = 'button';
    faultLink.className = 'btn-line meter-done-fault';
    faultLink.dataset.action = 'open-fault-finder';
    faultLink.textContent = 'Find a fault';
    faultLink.addEventListener('click', () => enterFaultPhase('done'));
    content.append(faultLink);
  }

  const makeHoleLine = (holesList: string[], note: string, extraCls: string, swatchCls: string) => {
    const row = document.createElement('div');
    row.className = extraCls ? `build-holes ${extraCls}` : 'build-holes';
    const sw = document.createElement('span');
    sw.className = `ring-swatch ${swatchCls}`;
    sw.setAttribute('aria-hidden', 'true');
    const wrap = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = holesList.join(' ');
    const sm = document.createElement('small');
    sm.textContent = note;
    wrap.append(b, sm);
    row.append(sw, wrap);
    return row;
  };

  if (step && step.holes.length > 0) {
    content.append(makeHoleLine(step.holes, step.kind === 'cut' ? 'Cut strip here' : 'Solder here', '', 'ring-swatch-solder'));
  }
  const { first: pushFirst, later: pushLater } = stepThreadRoles(step);
  if (pushFirst.length > 0) {
    content.append(makeHoleLine(pushFirst, 'Push through, do not solder here', 'build-push', 'ring-swatch-push'));
  }
  if (pushLater.length > 0) {
    content.append(makeHoleLine(pushLater, 'Already pushed through from the other face', 'build-push', 'ring-swatch-push'));
  }

  panel.append(countLine, meter, warn, content);

  const actions = document.createElement('div');
  actions.className = 'build-actions';
  const makeBtn = (label: string, onClick: () => void, cls: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  };
  if (finished) {
    actions.append(
      makeBtn('Back', () => nudgeBuildStep(-1), 'btn-line'),
      makeBtn('Print bench sheet', () => host?.onPrint(), 'btn-primary build-next'),
    );
  } else if (!step) {
    actions.append(
      makeBtn('Start', () => nudgeBuildStep(1), 'btn-primary build-next'),
    );
  } else {
    actions.append(
      makeBtn('Back', () => nudgeBuildStep(-1), 'btn-line'),
      makeBtn(isLast ? 'Finish' : step.kind === 'turn' ? 'Turned, next step' : 'Done, next step', () => nudgeBuildStep(1), 'btn-primary build-next'),
    );
  }

  card.append(panel, actions);
  return card;
}
