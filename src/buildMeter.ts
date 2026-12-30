// Build-stage meter check cards, Power on voltage verification, Find the fault UI, and lazy benchWorker bridge.
// Imports ONLY pure types/plan helpers (zero catalog/wasm imports in the main bundle).
import type { BenchWorkerReq, BenchWorkerRes } from './benchWorker.ts';
import type { Board, Layout, Side } from './core/types.ts';
import type { BenchReadingValue, ExpectedBoardResult, FaultCause, FaultFinderResult } from './sim/bench.ts';
import type { MeterCheckCard, MeterPair, ProbePoint, VoltageRow } from './sim/benchPlan.ts';
import type { PowerOption } from './sim/doc.ts';

const METER_PREF_KEY = 'perfboard:meterChecks';

export type ExpectedData = Omit<ExpectedBoardResult, 'translated'>;

export interface SavedMeterState {
  readings: Record<string, BenchReadingValue>;
  power?: string;
  supplyVolts?: number;
  switchOn?: boolean;
}

export function isMeterChecksEnabled(): boolean {
  try {
    const v = localStorage.getItem(METER_PREF_KEY);
    if (v === '0' || v === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function setMeterChecksEnabled(on: boolean): void {
  try {
    localStorage.setItem(METER_PREF_KEY, on ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

export function loadSavedReadings(storagePrefix: string): SavedMeterState {
  try {
    const raw = localStorage.getItem(`${storagePrefix}:meterReadings`);
    if (!raw) return { readings: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { readings: {} };
    const readings: Record<string, BenchReadingValue> = {};
    if (parsed.readings && typeof parsed.readings === 'object') {
      for (const [k, v] of Object.entries(parsed.readings)) {
        if (v === 'moving' || (typeof v === 'number' && Number.isFinite(v))) {
          readings[k] = v;
        }
      }
    }
    return {
      readings,
      power: typeof parsed.power === 'string' ? parsed.power : undefined,
      supplyVolts: typeof parsed.supplyVolts === 'number' && Number.isFinite(parsed.supplyVolts) ? parsed.supplyVolts : undefined,
      switchOn: typeof parsed.switchOn === 'boolean' ? parsed.switchOn : undefined,
    };
  } catch {
    return { readings: {} };
  }
}

export function saveReadings(storagePrefix: string, state: SavedMeterState): void {
  try {
    localStorage.setItem(`${storagePrefix}:meterReadings`, JSON.stringify(state));
  } catch {
    /* ignore quota */
  }
}

export function clearSavedReadings(storagePrefix: string): void {
  try {
    localStorage.removeItem(`${storagePrefix}:meterReadings`);
  } catch {
    /* ignore */
  }
}

// ---- Lazy benchWorker client (NEVER instantiated until Power on or Find the fault is opened) ----

export interface BenchWorkerCallbacks {
  onExpected: (seq: number, data: ExpectedData) => void;
  onFaultProgress: (seq: number, progress: number) => void;
  onFault: (seq: number, data: FaultFinderResult) => void;
  onError: (seq: number | undefined, message: string) => void;
}

let worker: Worker | null = null;
let workerCbs: BenchWorkerCallbacks | null = null;
let reqSeq = 0;

function ensureWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./benchWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<BenchWorkerRes>) => {
      const msg = e.data;
      if (!workerCbs) return;
      if (msg.kind === 'expected') workerCbs.onExpected(msg.seq, msg.result);
      else if (msg.kind === 'progress') workerCbs.onFaultProgress(msg.seq, msg.progress);
      else if (msg.kind === 'fault') workerCbs.onFault(msg.seq, msg.result);
      else if (msg.kind === 'error') workerCbs.onError(msg.seq, msg.message);
    };
    worker.onerror = err => {
      workerCbs?.onError(undefined, err.message || 'Meter check worker stopped.');
    };
  }
  return worker;
}

export function setBenchWorkerCallbacks(cbs: BenchWorkerCallbacks | null): void {
  workerCbs = cbs;
}

export function isBenchWorkerStarted(): boolean {
  return worker !== null;
}

export function cancelBenchWork(): void {
  if (!worker) return;
  worker.postMessage({ kind: 'cancel' } satisfies BenchWorkerReq);
}

export function requestExpectedVolts(
  board: Board,
  layout: Layout,
  opts: { power?: string; supplyVolts?: number; state?: Record<string, number> } = {},
): number {
  const seq = ++reqSeq;
  ensureWorker().postMessage({
    kind: 'expected',
    seq,
    board,
    layout,
    power: opts.power,
    supplyVolts: opts.supplyVolts,
    state: opts.state,
  } satisfies BenchWorkerReq);
  return seq;
}

export function requestFaultSearch(
  board: Board,
  layout: Layout,
  readings: Record<string, BenchReadingValue>,
  opts: { power?: string; supplyVolts?: number; state?: Record<string, number> } = {},
): number {
  const seq = ++reqSeq;
  ensureWorker().postMessage({
    kind: 'fault',
    seq,
    board,
    layout,
    readings,
    power: opts.power,
    supplyVolts: opts.supplyVolts,
    state: opts.state,
  } satisfies BenchWorkerReq);
  return seq;
}

// ---- Parsing & range helpers ----

export function parseDecimalReading(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.').replace(/\s*v$/i, '');
  if (!cleaned) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function isRowInRange(row: VoltageRow, val: BenchReadingValue): boolean {
  const moves = row.expectedMax - row.expectedMin > 0.3 && !(row.period && row.period < 0.2);
  if (val === 'moving') return moves;
  if (moves) return val >= row.tolLow && val <= row.tolHigh;
  return val >= row.tolLow && val <= row.tolHigh;
}

// ---- DOM helpers ----

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function shortPowerOptionLabel(po: PowerOption, all: PowerOption[]): string {
  const base = po.kind === 'usb' ? 'USB' : po.kind === 'header' ? 'Pin header' : 'Battery';
  const sameKind = all.filter(o => o.kind === po.kind).length;
  if (sameKind <= 1) return base;
  const partLabel = po.label
    .replace(/^USB on\s+/i, '')
    .replace(/^External supply via\s+/i, '')
    .replace(/^Battery \((.*)\)$/i, '$1')
    .trim();
  return partLabel ? `${base} (${partLabel})` : base;
}

function makeProbeChip(hole: string, label: string, color: 'red' | 'black'): HTMLElement {
  const box = el('div', 'meter-probe');
  const dot = el('span', `meter-dot meter-dot-${color}`);
  dot.setAttribute('aria-hidden', 'true');
  const textWrap = el('div', 'meter-probe-text');
  textWrap.append(el('b', 'meter-hole', hole), el('small', 'meter-pin', label));
  box.append(dot, textWrap);
  return box;
}

// ---- 1. Unpowered check card ("Check before you go on" / "Before power" + "Not right" help) ----

export interface MeterCheckCardOptions {
  card: MeterCheckCard;
  selectedPairIdx: number;
  showingHelp: boolean;
  progressPct: number;
  stepText: string;
  onSelectPair: (idx: number) => void;
  onLooksRight: () => void;
  onNotRight: () => void;
  onCheckAgain: () => void;
  onGoOnAnyway: () => void;
  onSkip: () => void;
  onBack: () => void;
  onExit: () => void;
}

export function renderMeterCheckCard(opts: MeterCheckCardOptions): HTMLElement {
  const { card, selectedPairIdx, showingHelp } = opts;
  const activeIdx = Math.max(0, Math.min(card.pairs.length - 1, selectedPairIdx));
  const activePair: MeterPair = card.pairs[activeIdx];

  const root = el('section', 'build-card meter-card');
  root.setAttribute('aria-label', card.title);
  root.dataset.meterKind = card.kind;

  const panel = el('div', 'stage-panel');

  // Top count line (fits on one line in 320 px desktop panel)
  const countLine = el('div', 'build-count');
  countLine.append(
    el('span', undefined, opts.stepText),
    el('span', undefined, '·'),
    el('span', undefined, card.face),
  );
  const skipBtn = el('button', 'build-exit meter-skip', 'Skip');
  skipBtn.type = 'button';
  skipBtn.dataset.action = 'meter-skip';
  skipBtn.addEventListener('click', opts.onSkip);
  const exitBtn = el('button', 'build-exit', 'Exit');
  exitBtn.type = 'button';
  exitBtn.addEventListener('click', opts.onExit);
  countLine.append(skipBtn, exitBtn);

  const meter = el('div', 'step-meter');
  const fill = document.createElement('i');
  fill.style.width = `${opts.progressPct}%`;
  meter.append(fill);

  const content = el('div', 'build-body');
  content.append(el('h2', 'build-head', showingHelp ? 'What to check' : card.title));

  if (showingHelp && activePair) {
    content.append(
      el('p', 'build-text', activePair.help),
    );
    const pairSummary = el('div', 'meter-help-pair');
    pairSummary.append(
      makeProbeChip(activePair.holeA, activePair.labelA, 'red'),
      makeProbeChip(activePair.holeB, activePair.labelB, 'black'),
    );
    content.append(pairSummary);
  } else {
    content.append(el('p', 'build-text', card.how));
    const list = el('div', 'meter-pairs');
    card.pairs.forEach((pair, idx) => {
      const row = el('button', idx === activeIdx ? 'meter-pair is-active' : 'meter-pair');
      row.type = 'button';
      row.dataset.pairIdx = String(idx);
      row.addEventListener('click', () => opts.onSelectPair(idx));

      const holes = el('div', 'meter-pair-holes');
      holes.append(
        makeProbeChip(pair.holeA, pair.labelA, 'red'),
        makeProbeChip(pair.holeB, pair.labelB, 'black'),
      );
      const exp = el('div', 'meter-expect', pair.expect);
      row.append(holes, exp);
      if (pair.note) row.append(el('p', 'meter-note', pair.note));
      list.append(row);
    });
    content.append(list);
    if (card.note) content.append(el('p', 'meter-note', card.note));
  }

  panel.append(countLine, meter, content);

  const actions = el('div', 'build-actions');
  if (showingHelp) {
    const againBtn = el('button', 'btn-line', 'Check again');
    againBtn.type = 'button';
    againBtn.dataset.action = 'meter-check-again';
    againBtn.addEventListener('click', opts.onCheckAgain);

    const anywayBtn = el('button', 'btn-primary build-next', 'Go on anyway');
    anywayBtn.type = 'button';
    anywayBtn.dataset.action = 'meter-go-on';
    anywayBtn.addEventListener('click', opts.onGoOnAnyway);
    actions.append(againBtn, anywayBtn);
  } else {
    const notRightBtn = el('button', 'btn-line', 'Not right');
    notRightBtn.type = 'button';
    notRightBtn.dataset.action = 'meter-not-right';
    notRightBtn.addEventListener('click', opts.onNotRight);

    const okBtn = el('button', 'btn-primary build-next', 'Looks right');
    okBtn.type = 'button';
    okBtn.dataset.action = 'meter-looks-right';
    okBtn.addEventListener('click', opts.onLooksRight);
    actions.append(notRightBtn, okBtn);
  }

  root.append(panel, actions);
  return root;
}

// ---- 2. Power on voltage card ----

export interface PowerOnCardOptions {
  loading: boolean;
  error: string | null;
  expected: ExpectedData | null;
  readings: Record<string, BenchReadingValue>;
  selectedPower?: string;
  supplyVolts: number;
  switchOn: boolean;
  activeHole: string | null;
  progressPct: number;
  onSelectPower: (powerId: string, supplyVolts: number, switchOn: boolean) => void;
  onFocusRow: (row: VoltageRow, ground: ProbePoint | null) => void;
  onChangeReading: (rowKey: string, val: BenchReadingValue | null) => void;
  onFindFault: () => void;
  onBack: () => void;
  onDone: () => void;
  onExit: () => void;
}

export function renderPowerOnCard(opts: PowerOnCardOptions): HTMLElement {
  const root = el('section', 'build-card meter-card');
  root.setAttribute('aria-label', 'Power on');
  root.dataset.meterKind = 'power';

  const panel = el('div', 'stage-panel');

  const countLine = el('div', 'build-count');
  countLine.append(
    el('span', undefined, 'Power check'),
    el('span', undefined, '·'),
    el('span', undefined, opts.expected?.ground?.face ?? 'back'),
  );
  const exitBtn = el('button', 'build-exit', 'Exit');
  exitBtn.type = 'button';
  exitBtn.addEventListener('click', opts.onExit);
  countLine.append(exitBtn);

  const meter = el('div', 'step-meter');
  const fill = document.createElement('i');
  fill.style.width = `${opts.progressPct}%`;
  meter.append(fill);

  const content = el('div', 'build-body');
  content.append(el('h2', 'build-head', 'Power on'));

  // Dynamic warning/fault banner placed below the rows (sticky at bottom of scroll body so it never pushes the typed row out of view)
  const alertBar = el('div', 'meter-alert-bar');
  alertBar.hidden = true;
  const alertBox = el('div', 'meter-alert');
  alertBox.setAttribute('role', 'alert');

  const faultCtaWrap = el('div', 'meter-fault-cta');
  const faultBtn = el('button', 'btn-line meter-find-btn', 'Find the fault');
  faultBtn.type = 'button';
  faultBtn.dataset.action = 'meter-find-fault';
  faultBtn.addEventListener('click', opts.onFindFault);
  faultCtaWrap.append(faultBtn);
  alertBar.append(alertBox, faultCtaWrap);

  // Quiet "Check the other supply too" button shown once all rows of the current supply are checked and in range
  const otherSupplyWrap = el('div', 'meter-other-supply');
  otherSupplyWrap.hidden = true;
  const otherSupplyBtn = el('button', 'meter-quiet-link', 'Check the other supply too');
  otherSupplyBtn.type = 'button';
  otherSupplyBtn.dataset.action = 'meter-other-supply';
  otherSupplyWrap.append(otherSupplyBtn);

  const rowStatusEls = new Map<string, HTMLElement>();
  const rowItemEls = new Map<string, HTMLElement>();
  let lastTypedRowKey: string | null = null;

  const syncPowerStatus = () => {
    const exp = opts.expected;
    if (!exp) return;
    let badSupply = false;
    let badAny = false;
    let okCount = 0;
    for (const row of exp.rows) {
      const stEl = rowStatusEls.get(row.key);
      const val = opts.readings[row.key];
      if (val === undefined) {
        if (stEl) {
          stEl.textContent = '';
          stEl.className = 'meter-status';
        }
        continue;
      }
      const good = isRowInRange(row, val);
      if (good) {
        okCount++;
        if (stEl) {
          stEl.textContent = '✓';
          stEl.className = 'meter-status is-ok';
          stEl.setAttribute('aria-label', 'In range');
        }
      } else {
        badAny = true;
        if (row.isSupply) badSupply = true;
        if (stEl) {
          stEl.textContent = row.isSupply ? 'Unplug' : 'Off';
          stEl.className = 'meter-status is-bad';
          stEl.setAttribute('aria-label', 'Out of range');
        }
      }
    }
    const wasHidden = alertBar.hidden;
    if (badSupply) {
      alertBox.textContent = 'Unplug it now. A power reading is out of range.';
      alertBar.hidden = false;
    } else if (badAny) {
      alertBox.textContent = 'A reading is out of range.';
      alertBar.hidden = false;
    } else {
      alertBar.hidden = true;
    }
    if (wasHidden && !alertBar.hidden) {
      alertBar.scrollIntoView({ block: 'nearest' });
      if (lastTypedRowKey) {
        const activeEl = rowItemEls.get(lastTypedRowKey);
        if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
      }
    }
    const allGood = exp.rows.length > 0 && okCount === exp.rows.length && !badAny;
    otherSupplyWrap.hidden = !(allGood && exp.powerOptions.length > 1);
  };

  if (opts.loading) {
    content.append(el('p', 'build-text', 'Working out expected voltages...'));
  } else if (opts.error) {
    content.append(el('p', 'build-text', opts.error));
  } else if (!opts.expected || !opts.expected.ok) {
    content.append(
      el(
        'p',
        'build-text',
        opts.expected?.reason ?? 'No power or ground is wired on this board, so voltage checks are skipped.',
      ),
    );
  } else {
    const exp = opts.expected;
    const gnd = exp.ground;
    content.append(
      el(
        'p',
        'build-text',
        gnd
          ? `Turn power on. Set the meter to DC volts. Put the black probe on ${gnd.hole} (${gnd.label}).`
          : 'Turn power on. Set the meter to DC volts.',
      ),
    );

    // Power source selector if >1 power option exists
    if (exp.powerOptions.length > 1) {
      const pWrap = el('div', 'meter-power-pick');
      const sel = document.createElement('select');
      sel.className = 'meter-select';
      sel.setAttribute('aria-label', 'Power source');
      for (const po of exp.powerOptions) {
        const o = document.createElement('option');
        o.value = po.id;
        o.textContent = shortPowerOptionLabel(po, exp.powerOptions);
        if (po.id === (opts.selectedPower ?? exp.selectedPower)) o.selected = true;
        sel.append(o);
      }
      const curOpt = exp.powerOptions.find(o => o.id === (opts.selectedPower ?? exp.selectedPower));
      const curIdx = Math.max(0, exp.powerOptions.findIndex(o => o.id === curOpt?.id));
      const otherOpt = exp.powerOptions[(curIdx + 1) % exp.powerOptions.length];
      if (otherOpt && otherOpt.id !== curOpt?.id) {
        otherSupplyBtn.addEventListener('click', () => {
          const nextV = otherOpt.kind === 'header' ? opts.supplyVolts || 9 : otherOpt.volts ?? 5;
          opts.onSelectPower(otherOpt.id, nextV, opts.switchOn);
        });
      }
      sel.addEventListener('change', () => {
        const nextOpt = exp.powerOptions.find(o => o.id === sel.value);
        const nextV = nextOpt?.kind === 'header' ? opts.supplyVolts || 9 : nextOpt?.volts ?? 5;
        opts.onSelectPower(sel.value, nextV, opts.switchOn);
      });
      pWrap.append(sel);

      if (curOpt?.kind === 'header') {
        const vInput = document.createElement('input');
        vInput.type = 'text';
        vInput.inputMode = 'decimal';
        vInput.className = 'meter-v-input';
        vInput.value = String(opts.supplyVolts);
        vInput.setAttribute('aria-label', 'Supply voltage');
        vInput.addEventListener('change', () => {
          const parsed = parseDecimalReading(vInput.value);
          if (parsed && parsed > 0 && parsed <= 30) {
            opts.onSelectPower(curOpt.id, parsed, opts.switchOn);
          }
        });
        pWrap.append(vInput, el('span', 'meter-v-unit', 'V'));
      }
      content.append(pWrap);
    }

    if (exp.powerSwitches.length > 0 && (opts.selectedPower ?? exp.selectedPower)?.startsWith('usb:') !== true) {
      const swNames = exp.powerSwitches.map(s => s.label).join(', ');
      content.append(el('p', 'meter-note', `Make sure ${swNames} is turned on.`));
    }

    if (exp.reason) {
      content.append(el('p', 'meter-note', exp.reason));
    }

    if (exp.rows.length === 0) {
      content.append(
        el('p', 'build-text', 'All other points on this board depend on your code, so there are no fixed voltages to check.'),
      );
    } else {
      const list = el('div', 'meter-volt-list');
      for (const row of exp.rows) {
        const item = el('div', row.hole === opts.activeHole ? 'meter-volt-row is-active' : 'meter-volt-row');
        item.dataset.rowKey = row.key;
        item.dataset.hole = row.hole;
        rowItemEls.set(row.key, item);

        const left = el('button', 'meter-volt-info');
        left.type = 'button';
        left.addEventListener('click', () => opts.onFocusRow(row, gnd));
        left.append(
          makeProbeChip(row.hole, row.label, 'red'),
          el('div', 'meter-volt-exp', `Expect ${row.expectedText}`),
        );

        const right = el('div', 'meter-volt-input-wrap');
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.inputMode = 'decimal';
        inp.className = 'meter-input';
        inp.placeholder = 'V';
        inp.setAttribute('aria-label', `Voltage at ${row.hole} ${row.label}`);
        const existing = opts.readings[row.key];
        if (typeof existing === 'number') inp.value = String(existing);
        inp.addEventListener('focus', () => {
          lastTypedRowKey = row.key;
          opts.onFocusRow(row, gnd);
        });
        inp.addEventListener('input', () => {
          lastTypedRowKey = row.key;
          const parsed = parseDecimalReading(inp.value);
          opts.onChangeReading(row.key, parsed);
          syncPowerStatus();
        });

        const st = el('span', 'meter-status');
        rowStatusEls.set(row.key, st);
        right.append(inp, st);

        item.append(left, right);
        list.append(item);
      }
      content.append(list);
    }

    content.append(otherSupplyWrap, alertBar);

    if (exp.codePoints.length > 0) {
      const names = exp.codePoints
        .slice(0, 4)
        .map(c => `${c.hole} (${c.label})`)
        .join(', ');
      content.append(
        el('p', 'meter-note', `Depends on your code: ${names}${exp.codePoints.length > 4 ? ', and more' : ''}.`),
      );
    }

    syncPowerStatus();
  }

  panel.append(countLine, meter, content);

  const actions = el('div', 'build-actions');
  const backBtn = el('button', 'btn-line', 'Back');
  backBtn.type = 'button';
  backBtn.addEventListener('click', opts.onBack);

  const doneBtn = el('button', 'btn-primary build-next', 'Done');
  doneBtn.type = 'button';
  doneBtn.dataset.action = 'meter-power-done';
  doneBtn.addEventListener('click', opts.onDone);
  actions.append(backBtn, doneBtn);

  root.append(panel, actions);
  return root;
}

// ---- 3. Find the fault card ----

export interface FaultFinderCardOptions {
  loadingExpected: boolean;
  searching: boolean;
  searchProgress: number;
  error: string | null;
  expected: ExpectedData | null;
  faultResult: FaultFinderResult | null;
  readings: Record<string, BenchReadingValue>;
  selectedPower?: string;
  supplyVolts: number;
  switchOn: boolean;
  selectedCauseId: string | null;
  onSelectPower: (powerId: string, supplyVolts: number, switchOn: boolean) => void;
  onFocusPoint: (row: VoltageRow, ground: ProbePoint | null) => void;
  onCommitReading: (rowKey: string, val: BenchReadingValue | null) => void;
  onSelectCause: (cause: FaultCause) => void;
  onClearReadings: () => void;
  onBack: () => void;
  onExit: () => void;
}

export function renderFaultFinderCard(opts: FaultFinderCardOptions): HTMLElement {
  const root = el('section', 'build-card meter-card');
  root.setAttribute('aria-label', 'Find the fault');
  root.dataset.meterKind = 'fault';

  const panel = el('div', 'stage-panel');

  const countLine = el('div', 'build-count');
  countLine.append(
    el('span', undefined, 'Find the fault'),
    el('span', undefined, '·'),
    el('span', undefined, opts.expected?.ground?.face ?? 'back'),
  );
  const exitBtn = el('button', 'build-exit', 'Exit');
  exitBtn.type = 'button';
  exitBtn.addEventListener('click', opts.onExit);
  countLine.append(exitBtn);

  const content = el('div', 'build-body');
  content.append(el('h2', 'build-head', 'Find the fault'));

  if (opts.loadingExpected) {
    content.append(el('p', 'build-text', 'Getting the board ready...'));
  } else if (opts.error) {
    content.append(el('p', 'build-text', opts.error));
  } else if (!opts.expected || !opts.expected.ok) {
    content.append(
      el(
        'p',
        'build-text',
        opts.expected?.reason ?? 'This board needs power and ground wired before voltages can be checked.',
      ),
    );
  } else {
    const exp = opts.expected;
    const gnd = exp.ground;
    content.append(
      el(
        'p',
        'build-text',
        gnd
          ? `Set the meter to DC volts. Black probe on ${gnd.hole} (${gnd.label}). Measure one point at a time.`
          : 'Set the meter to DC volts. Measure one point at a time.',
      ),
    );

    if (exp.powerOptions.length > 1) {
      const pWrap = el('div', 'meter-power-pick');
      const sel = document.createElement('select');
      sel.className = 'meter-select';
      sel.setAttribute('aria-label', 'Power source');
      for (const po of exp.powerOptions) {
        const o = document.createElement('option');
        o.value = po.id;
        o.textContent = shortPowerOptionLabel(po, exp.powerOptions);
        if (po.id === (opts.selectedPower ?? exp.selectedPower)) o.selected = true;
        sel.append(o);
      }
      const curOpt = exp.powerOptions.find(o => o.id === (opts.selectedPower ?? exp.selectedPower));
      sel.addEventListener('change', () => {
        const nextOpt = exp.powerOptions.find(o => o.id === sel.value);
        const nextV = nextOpt?.kind === 'header' ? opts.supplyVolts || 9 : nextOpt?.volts ?? 5;
        opts.onSelectPower(sel.value, nextV, opts.switchOn);
      });
      pWrap.append(sel);
      if (curOpt?.kind === 'header') {
        const vInput = document.createElement('input');
        vInput.type = 'text';
        vInput.inputMode = 'decimal';
        vInput.className = 'meter-v-input';
        vInput.value = String(opts.supplyVolts);
        vInput.setAttribute('aria-label', 'Supply voltage');
        vInput.addEventListener('change', () => {
          const parsed = parseDecimalReading(vInput.value);
          if (parsed && parsed > 0 && parsed <= 30) {
            opts.onSelectPower(curOpt.id, parsed, opts.switchOn);
          }
        });
        pWrap.append(vInput, el('span', 'meter-v-unit', 'V'));
      }
      content.append(pWrap);
    }

    // Build visible point list: all already-measured holes (incl. second probes on the SAME wire run!) PLUS the single next best unmeasured point
    // In the order they were measured, so the answer appears right under the box just typed in.
    const measuredKeys = new Set(Object.keys(opts.readings));
    const visibleRows: VoltageRow[] = [];
    const seenHoles = new Set<string>();
    for (const holeKey of measuredKeys) {
      const r = exp.rows.find(x => x.hole === holeKey) ?? exp.holeRows?.[holeKey];
      if (!r || seenHoles.has(r.hole)) continue;
      visibleRows.push(r);
      seenHoles.add(r.hole);
    }
    const recommended = opts.faultResult?.nextPoint ?? exp.rows.find(r => !measuredKeys.has(r.hole)) ?? null;
    if (recommended && !seenHoles.has(recommended.hole)) {
      visibleRows.push(recommended);
      seenHoles.add(recommended.hole);
    }

    let nextEl: HTMLElement | null = null;
    if (visibleRows.length === 0) {
      content.append(el('p', 'build-text', 'There are no fixed voltage points on this board to measure.'));
    } else {
      const list = el('div', 'meter-fault-points');
      for (const row of visibleRows) {
        const val = opts.readings[row.key];
        const isNext = recommended?.key === row.key && val === undefined;
        const item = el('div', isNext ? 'meter-fault-point is-next' : 'meter-fault-point');
        item.dataset.rowKey = row.key;
        item.dataset.hole = row.hole;

        const top = el('button', 'meter-volt-info');
        top.type = 'button';
        top.addEventListener('click', () => opts.onFocusPoint(row, gnd));
        top.append(
          makeProbeChip(row.hole, row.label, 'red'),
          el('div', 'meter-volt-exp', isNext ? `Measure next (good: ${row.expectedText})` : `Good: ${row.expectedText}`),
        );

        const ctl = el('div', 'meter-fault-ctl');
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.inputMode = 'decimal';
        inp.className = 'meter-input';
        inp.placeholder = 'Volts';
        inp.setAttribute('aria-label', `Reading at ${row.hole} ${row.label}`);
        if (typeof val === 'number') inp.value = String(val);

        let debounceTimer: number | null = null;
        const commitValue = () => {
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          const parsed = parseDecimalReading(inp.value);
          opts.onCommitReading(row.key, parsed);
        };
        inp.addEventListener('focus', () => opts.onFocusPoint(row, gnd));
        inp.addEventListener('input', () => {
          if (debounceTimer !== null) clearTimeout(debounceTimer);
          debounceTimer = window.setTimeout(commitValue, 400);
        });
        inp.addEventListener('change', commitValue);
        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commitValue();
          }
        });

        const movingBtn = el(
          'button',
          val === 'moving' ? 'btn-line meter-moving is-active' : 'btn-line meter-moving',
          'It keeps changing',
        );
        movingBtn.type = 'button';
        movingBtn.dataset.action = 'meter-moving';
        movingBtn.setAttribute('aria-pressed', String(val === 'moving'));
        movingBtn.addEventListener('click', () => {
          opts.onCommitReading(row.key, val === 'moving' ? null : 'moving');
        });

        ctl.append(inp, movingBtn);
        item.append(top, ctl);
        if (isNext) {
          nextEl = el('div', 'meter-fault-points');
          nextEl.append(item);
        } else list.append(item);
      }
      if (list.childElementCount > 0) content.append(list);
    }

    // Order on the card: what you measured, what it means, what to measure next.
    const count = Object.keys(opts.readings).length;
    const resWrap = el('div', 'meter-results');
    if (count < 2) {
      resWrap.append(
        el(
          'p',
          'meter-note',
          count === 0
            ? 'Enter 2 readings to see likely causes.'
            : 'Enter 1 more reading to see likely causes.',
        ),
      );
    } else if (opts.searching) {
      const pct = Math.round(opts.searchProgress * 100);
      resWrap.append(el('p', 'meter-note', `Checking possible faults (${pct}%)...`));
    } else if (opts.faultResult) {
      const fr = opts.faultResult;
      if (fr.healthy) {
        resWrap.append(el('div', 'meter-healthy', fr.message));
        if (fr.blindSpotsNote) resWrap.append(el('p', 'meter-note', fr.blindSpotsNote));
      } else {
        resWrap.append(el('p', 'meter-results-head', fr.message));
        const causesList = el('div', 'meter-causes');
        for (const cause of fr.causes) {
          const btn = el(
            'button',
            cause.id === opts.selectedCauseId ? 'meter-cause is-selected' : 'meter-cause',
          );
          btn.type = 'button';
          btn.dataset.causeId = cause.id;
          const linesWrap = el('span', 'meter-cause-text meter-cause-lines');
          const causeLines = cause.lines?.length ? cause.lines : cause.text.split('\n');
          for (const line of causeLines) {
            linesWrap.append(el('span', 'meter-cause-line', line));
          }
          btn.append(linesWrap);
          if (cause.holes.length > 0) {
            btn.append(el('small', 'meter-cause-holes', cause.holes.join(' · ')));
          }
          btn.addEventListener('click', () => opts.onSelectCause(cause));
          causesList.append(btn);
        }
        resWrap.append(causesList);
        if (fr.chipsNote) resWrap.append(el('p', 'meter-note', fr.chipsNote));
      }
    }
    content.append(resWrap);
    if (nextEl) content.append(nextEl);
  }

  panel.append(countLine, content);

  const actions = el('div', 'build-actions');
  const backBtn = el('button', 'btn-line', 'Back');
  backBtn.type = 'button';
  backBtn.addEventListener('click', opts.onBack);

  const clearBtn = el('button', 'btn-line', 'Clear readings');
  clearBtn.type = 'button';
  clearBtn.dataset.action = 'meter-clear';
  clearBtn.disabled = Object.keys(opts.readings).length === 0;
  clearBtn.addEventListener('click', opts.onClearReadings);

  actions.append(backBtn, clearBtn);
  root.append(panel, actions);
  return root;
}

/** Swap the card in the dock without throwing someone out of the box they are typing in. */
export function replaceCardKeepingFocus(dock: HTMLElement, card: HTMLElement | null) {
  const old = document.activeElement;
  const rowKey = old instanceof HTMLInputElement && dock.contains(old) ? old.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey : undefined;
  const oldCard = dock.querySelector<HTMLElement>('.meter-card');
  const scroll = oldCard && oldCard.dataset.meterKind === card?.dataset.meterKind ? (oldCard.querySelector('.stage-panel')?.scrollTop ?? 0) : 0;
  const typed = rowKey ? { text: (old as HTMLInputElement).value, at: (old as HTMLInputElement).selectionStart } : null;
  dock.replaceChildren(...(card ? [card] : []));
  const panel = card?.querySelector('.stage-panel');
  if (panel && scroll) panel.scrollTop = scroll;
  if (!rowKey || !typed) return;
  const box = card?.querySelector<HTMLInputElement>(`[data-row-key="${CSS.escape(rowKey)}"] input`);
  if (!box) return;
  box.value = typed.text;
  box.focus({ preventScroll: true });
  box.setSelectionRange(typed.at, typed.at);
  card?.querySelector('.meter-results')?.scrollIntoView({ block: 'nearest' });
  box.closest('[data-row-key]')?.scrollIntoView({ block: 'nearest' });
}
