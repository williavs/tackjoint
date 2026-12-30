import { ownerLinks } from './brand.ts';
import type { CaseViewMode } from './caseStage.ts';
import type { MergePromptInfo } from './core/connect.ts';
import type { PartCredit, Side } from './core/types.ts';
import type { ViewName } from './view.ts';

export type ToolName = 'select' | 'place' | 'connect' | 'wire' | 'trail' | 'cut';
export type StageName = 'place' | 'wire' | 'check' | 'try' | 'build' | 'case';

export interface TryDockState {
  running: boolean;
  paused: boolean;
  stopped: boolean;
  hasMcu: boolean;
}
export type ContextActions = 'none' | 'part' | 'wire' | 'place' | 'wiring' | 'glue' | 'glued';

export interface BarElements {
  stagesEl: HTMLElement;
  toolsEl: HTMLElement;
  viewBarEl: HTMLElement;
  dockEl: HTMLElement;
  panelNextEl: HTMLElement;
}

export interface BarActions {
  onStage: (stage: StageName) => void;
  onNextStage: () => void;
  onView: (view: ViewName) => void;
  onXray: () => void;
  onLabels: () => void;
  onAirwires: () => void;
  onKeys: () => void;
  onPhoto: (file: File) => void;
  onClearPhoto: () => void;
  onTogglePhoto: () => void;
  onSetTool: (tool: 'connect' | 'select' | 'wire' | 'trail' | 'cut') => void;
  onConfirmMerge: () => void;
  onCancelMerge: () => void;
  onAutowireKeep: () => void;
  onAutowireCycle: () => void;
  onAutowireUndo: () => void;
  onAutowireMove: () => void;
  onRotate: () => void;
  onFlipSelected: () => void;
  onDeleteSelected: () => void;
  onGlue: () => void;
  onCancel: () => void;
  onToggleBend: () => void;
  onUndoBend: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSheet: () => void;
  onCase: () => void;
  onCaseView: (mode: CaseViewMode) => void;
  onTryTogglePause: () => void;
  onTryRestart: () => void;
  onTryChangeCode: () => void;
  onBoards: () => void;
  onStorage: () => void;
  onTogglePlated: (on: boolean) => void;
  onToggleStripboard: (on: boolean) => void;
  onExport: () => void;
  onImport: (file: File) => void;
  onReset: () => void;
  onHelp: () => void;
}

const HELP_STAGES: [string, string][] = [
  ['Place', 'Pick a part, then a hole.'],
  ['Wire', 'Click a start, then an end. Dashed lines show what is missing.'],
  ['Check', 'Fix everything red. Notes are worth reading.'],
  ['Try it', 'Run your code on the board as wired before you solder.'],
  ['Build', 'Follow the steps with the iron in your hand.'],
  ['Case', 'Build a printable case around your board.'],
];

const HELP_KEYS: [string, string][] = [
  ['1 2 3', 'views'],
  ['V', 'flip'],
  ['W', 'wire'],
  ['T', 'solder trail'],
  ['R', 'rotate'],
  ['F', 'other face'],
  ['Shift+click', 'bend'],
  ['Delete', 'remove'],
  ['Ctrl+Z', 'undo'],
  ['B', 'build'],
  ['Esc', 'cancel'],
];

const TOUCH_HELP_NOTE = 'One finger moves the view, two fingers zoom. Press and hold a part to move it.';

export function initHelp(
  dialogEl: HTMLDialogElement,
  showTouchNote?: () => boolean,
  getCredits?: () => PartCredit[],
): () => void {
  dialogEl.replaceChildren();
  const head = document.createElement('div');
  head.className = 'help-head';
  const heading = document.createElement('h2');
  heading.className = 'help-title';
  heading.textContent = 'How it works';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => dialogEl.close());
  head.append(heading, closeBtn);

  const body = document.createElement('div');
  body.className = 'help-body';

  const steps = document.createElement('ul');
  steps.className = 'help-steps';
  for (const [name, desc] of HELP_STAGES) {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = name;
    const span = document.createElement('span');
    span.textContent = desc;
    li.append(b, span);
    steps.append(li);
  }
  body.append(steps);

  const touchNote = document.createElement('p');
  touchNote.className = 'dim help-touch';
  touchNote.textContent = TOUCH_HELP_NOTE;

  const keysList = document.createElement('dl');
  keysList.className = 'help-keys';
  for (const [key, action] of HELP_KEYS) {
    const dt = document.createElement('dt');
    const kbd = document.createElement('kbd');
    kbd.textContent = key;
    dt.append(kbd);
    const dd = document.createElement('dd');
    dd.textContent = action;
    keysList.append(dt, dd);
  }

  const creditsBox = document.createElement('div');
  creditsBox.className = 'help-credits';

  dialogEl.append(head, body);
  const isBackdrop = (e: MouseEvent) => {
    if (e.target !== dialogEl) return false;
    const r = dialogEl.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let downOnBackdrop = false;
  dialogEl.addEventListener('pointerdown', e => { downOnBackdrop = isBackdrop(e); });
  dialogEl.addEventListener('click', e => {
    const shouldClose = downOnBackdrop && isBackdrop(e);
    downOnBackdrop = false;
    if (shouldClose) dialogEl.close();
  });
  return () => {
    if (!dialogEl.open) {
      const wantTouch = Boolean(showTouchNote?.());
      touchNote.remove();
      keysList.remove();
      creditsBox.remove();
      body.append(wantTouch ? touchNote : keysList);

      const used = getCredits?.() ?? [];
      creditsBox.replaceChildren();
      const label = document.createElement('b');
      label.textContent = 'Part shapes and pins: ';
      const text = document.createElement('span');
      text.textContent = used.length
        ? `${used.map(c => `${c.name} (${c.licence})`).join('; ')}. `
        : 'Open-source part libraries used when you add parts from the list. ';
      const link = document.createElement('a');
      link.href = `${import.meta.env.BASE_URL}licences.html`;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Licences';
      const caseCredit = document.createElement('div');
      caseCredit.className = 'help-credit-line';
      const caseLbl = document.createElement('b');
      caseLbl.textContent = 'Case geometry: ';
      caseCredit.append(caseLbl, document.createTextNode('shellsmith, GPL-3.0.'));
      const routeCredit = document.createElement('div');
      routeCredit.className = 'help-credit-line';
      const routeLbl = document.createElement('b');
      routeLbl.textContent = 'Solder trail routing: ';
      routeCredit.append(routeLbl, document.createTextNode('Perfwright, Apache-2.0.'));
      const lookCredit = document.createElement('div');
      lookCredit.className = 'help-credit-line';
      const lookLbl = document.createElement('b');
      lookLbl.textContent = 'Board pictures & fallback solids: ';
      lookCredit.append(
        lookLbl,
        document.createTextNode(
          'Fritzing & Adafruit Fritzing (CC BY-SA 3.0), Seeed & mgesteiro Fritzing (CC BY-SA 4.0), '
          + 'Raspberry Pi Pico Fritzing (BSD), Wokwi elements, Elegoo & squix78 Fritzing Parts (MIT), '
          + 'Espressif & KiCad Libraries (CC BY-SA 4.0), mkjanke Fritzing-Parts (GPL-3.0), Perfwright (Apache-2.0).',
        ),
      );
      creditsBox.append(label, text, link, caseCredit, routeCredit, lookCredit, ownerLinks());
      body.append(creditsBox);

      dialogEl.showModal();
      dialogEl.scrollTop = 0;
      closeBtn.focus({ preventScroll: true });
      dialogEl.scrollTop = 0;
    }
  };
}

export interface StageCounts {
  placed: number;
  totalParts: number;
  okNets: number;
  totalNets: number;
  errorCount: number;
  nothingToCheck: boolean;
  tryable: boolean;
  buildStep: number | null;
  buildTotal: number;
  buildDone: boolean;
}

export interface AutowireDockState {
  text: string;
  canCycle: boolean;
  canUndo: boolean;
  moveLabel?: string;
}

export interface BarState {
  stage: StageName;
  counts: StageCounts;
  view: ViewName;
  xray: boolean;
  labels: boolean;
  airwires: boolean;
  keys: boolean;
  hasPhoto: boolean;
  hasFacePhoto: boolean;
  showPhoto: boolean;
  tool: ToolName;
  isProject: boolean;
  plated: boolean;
  stripboard: boolean;
  pendingMerge: MergePromptInfo | null;
  autowirePrompt: AutowireDockState | null;
  contextActions: ContextActions;
  selectedSide: Side | null;
  bendMode: boolean;
  canUndoBend: boolean;
  canUndo: boolean;
  canRedo: boolean;
  build: boolean;
  caseView: CaseViewMode;
  caseEmpty: boolean;
  tryDock: TryDockState | null;
  storageOk: boolean;
  storageLabel?: string;
}

function makeSvgIcon(pathD: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', pathD);
  svg.append(path);
  return svg;
}

export function initBar(els: BarElements, actions: BarActions) {
  const { stagesEl, toolsEl, viewBarEl, dockEl, panelNextEl } = els;

  // Stages nav
  const stageDefs: [StageName, string, string?][] = [
    ['place', 'Place'],
    ['wire', 'Wire'],
    ['check', 'Check'],
    ['try', 'Try it', 'Try'],
    ['build', 'Build'],
    ['case', 'Case'],
  ];
  const stageBtns = new Map<StageName, { btn: HTMLButtonElement; count: HTMLSpanElement }>();
  stagesEl.replaceChildren();
  for (const [key, label, shortLabel] of stageDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stage-btn';
    btn.dataset.stage = key;
    const count = document.createElement('span');
    count.className = 'stage-count';
    count.hidden = true;
    if (shortLabel) {
      const lg = document.createElement('span');
      lg.className = 'stage-long';
      lg.textContent = label;
      const sh = document.createElement('span');
      sh.className = 'stage-short';
      sh.textContent = shortLabel;
      btn.append(lg, sh, count);
    } else {
      btn.append(document.createTextNode(label), count);
    }
    btn.addEventListener('click', () => actions.onStage(key));
    stagesEl.append(btn);
    stageBtns.set(key, { btn, count });
  }

  // Tools (undo, redo, menu)
  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'btn-icon edit-only';
  undoBtn.dataset.btn = 'undo';
  undoBtn.setAttribute('aria-label', 'Undo');
  undoBtn.title = 'Undo (Ctrl+Z)';
  undoBtn.append(makeSvgIcon('M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3'));
  undoBtn.addEventListener('click', () => actions.onUndo());

  const redoBtn = document.createElement('button');
  redoBtn.type = 'button';
  redoBtn.className = 'btn-icon edit-only';
  redoBtn.dataset.btn = 'redo';
  redoBtn.setAttribute('aria-label', 'Redo');
  redoBtn.title = 'Redo (Ctrl+Shift+Z)';
  redoBtn.append(makeSvgIcon('m15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3'));
  redoBtn.addEventListener('click', () => actions.onRedo());

  const photoInput = document.createElement('input');
  photoInput.type = 'file';
  photoInput.accept = 'image/*';
  photoInput.hidden = true;
  photoInput.addEventListener('change', () => {
    const file = photoInput.files?.[0];
    photoInput.value = '';
    if (file) actions.onPhoto(file);
  });

  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.accept = '.json,application/json';
  importInput.hidden = true;
  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (file) actions.onImport(file);
  });

  const toolsMenu = document.createElement('details');
  toolsMenu.className = 'menu';
  toolsMenu.id = 'tools-menu';
  const toolsSummary = document.createElement('summary');
  toolsSummary.className = 'btn-icon';
  toolsSummary.setAttribute('aria-label', 'Menu');
  toolsSummary.title = 'Menu';
  toolsSummary.append(makeSvgIcon('M4 7h16M4 12h16M4 17h16'));
  const toolsPanel = document.createElement('div');
  toolsPanel.className = 'menu-panel float';

  const makeMenuBtn = (label: string, onClick: () => void, keepOpen = false) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      if (!keepOpen) toolsMenu.open = false;
      onClick();
    });
    toolsPanel.append(btn);
    return btn;
  };
  const makeMenuHr = () => {
    const hr = document.createElement('hr');
    toolsPanel.append(hr);
  };

  makeMenuBtn('My boards', () => actions.onBoards());
  const platedLbl = document.createElement('label');
  const platedCb = document.createElement('input');
  platedCb.type = 'checkbox'; platedCb.dataset.opt = 'plated';
  platedCb.addEventListener('change', () => actions.onTogglePlated(platedCb.checked));
  platedLbl.append(platedCb, document.createTextNode('Plated holes'));
  const stripLbl = document.createElement('label');
  const stripCb = document.createElement('input');
  stripCb.type = 'checkbox'; stripCb.dataset.opt = 'stripboard';
  stripCb.addEventListener('change', () => actions.onToggleStripboard(stripCb.checked));
  stripLbl.append(stripCb, document.createTextNode('Stripboard'));
  toolsPanel.append(platedLbl, stripLbl);
  makeMenuHr();
  makeMenuBtn('Save to a file', () => actions.onExport());
  const importBtn = makeMenuBtn('Open a file', () => importInput.click());
  makeMenuBtn('Print bench sheet', () => actions.onSheet());
  makeMenuHr();
  const photoBtn = makeMenuBtn('Add board photo', () => photoInput.click());
  const clearPhotoBtn = makeMenuBtn('Remove board photo', () => actions.onClearPhoto());
  makeMenuBtn('Case file (TOML)', () => actions.onCase());
  makeMenuHr();

  let resetTimer = 0;
  const disarmReset = () => {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = 0;
    resetBtn.textContent = 'Start over';
    resetBtn.classList.remove('btn-danger');
  };
  const resetBtn = makeMenuBtn('Start over', () => {
    if (!resetTimer) {
      resetBtn.textContent = 'Tap again to start over';
      resetBtn.classList.add('btn-danger');
      resetTimer = window.setTimeout(() => { disarmReset(); toolsMenu.open = false; }, 3000);
      return;
    }
    disarmReset();
    toolsMenu.open = false;
    actions.onReset();
  }, true);

  const storageBtn = makeMenuBtn('Storage & JSON', () => actions.onStorage());
  storageBtn.dataset.action = 'open-storage';
  makeMenuBtn('How it works', () => actions.onHelp());

  const storageNote = document.createElement('div');
  storageNote.className = 'menu-note dim';
  storageNote.textContent = 'Saved in this browser';
  toolsPanel.append(storageNote);

  toolsMenu.append(toolsSummary, toolsPanel);
  toolsEl.replaceChildren(undoBtn, redoBtn, toolsMenu, photoInput, importInput);

  // View bar
  const viewSeg = document.createElement('div');
  viewSeg.className = 'seg float';
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'View');
  const makeViewBtn = (label: string, view: ViewName, title: string) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.btn = view;
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener('click', () => actions.onView(view));
    viewSeg.append(btn);
    return btn;
  };
  const frontBtn = makeViewBtn('Front', 'front', 'Front view (1)');
  const backBtn = makeViewBtn('Back', 'back', 'Back view (2)');
  const isoBtn = makeViewBtn('3D', 'iso', '3D view (3)');

  const showMenu = document.createElement('details');
  showMenu.className = 'menu float';
  showMenu.id = 'show-menu';
  const showSummary = document.createElement('summary');
  showSummary.textContent = 'Show';
  const showPanel = document.createElement('div');
  showPanel.className = 'menu-panel float';

  const makeShowOpt = (labelText: string, keyHint: string, optName: string, onChange: () => void) => {
    const lbl = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.opt = optName;
    cb.addEventListener('change', onChange);
    const kbd = document.createElement('kbd');
    kbd.textContent = keyHint;
    lbl.append(cb, document.createTextNode(labelText), ...(keyHint ? [kbd] : []));
    showPanel.append(lbl);
    return { lbl, cb };
  };

  const xrayOpt = makeShowOpt('See through parts', 'X', 'xray', () => actions.onXray());
  const labelsOpt = makeShowOpt('Pin names', 'L', 'labels', () => actions.onLabels());
  const airOpt = makeShowOpt('Missing wires', 'A', 'airwires', () => actions.onAirwires());
  const photoOpt = makeShowOpt('Board photo', 'P', 'photo', () => actions.onTogglePhoto());
  const keysOpt = makeShowOpt('Keys', '', 'keys', () => actions.onKeys());
  keysOpt.lbl.classList.add('show-keys');

  showMenu.append(showSummary, showPanel);
  viewBarEl.replaceChildren(viewSeg, showMenu);

  // Menu coordination & closing
  toolsMenu.addEventListener('toggle', () => {
    if (toolsMenu.open) showMenu.open = false;
    else if (resetTimer) disarmReset();
  });
  showMenu.addEventListener('toggle', () => {
    if (showMenu.open) toolsMenu.open = false;
  });
  const closeOutside = (e: Event) => {
    const t = e.target as Node | null;
    if (toolsMenu.open && t && !toolsMenu.contains(t)) toolsMenu.open = false;
    if (showMenu.open && t && !showMenu.contains(t)) showMenu.open = false;
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('click', closeOutside);

  const closeMenus = (): boolean => {
    const any = toolsMenu.open || showMenu.open;
    if (toolsMenu.open) toolsMenu.open = false;
    if (showMenu.open) showMenu.open = false;
    return any;
  };
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (document.querySelector('dialog[open]') || document.querySelector('#home')) return;
    if (closeMenus()) e.stopImmediatePropagation();
  }, true);

  // Dock: context actions (.bar-wire-actions) + wire tool switch
  const wireActions = document.createElement('div');
  wireActions.className = 'bar-wire-actions seg float';
  wireActions.hidden = true;
  const makeCtxBtn = (label: string, title: string, onClick: () => void) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.title = title;
    btn.hidden = true;
    btn.addEventListener('click', onClick);
    wireActions.append(btn);
    return btn;
  };
  const rotateBtn = makeCtxBtn('Rotate', 'Rotate (R)', () => actions.onRotate());
  const flipSelBtn = makeCtxBtn('Move to back', 'Move to the other face (F)', () => actions.onFlipSelected());
  // ponytail: a glued part moves by 'Move' (pick a new spot) or the arrow keys, not by drag: the drag code assumes a part in holes
  const glueBtn = makeCtxBtn('Glue to board', 'Pick a spot on the board', () => actions.onGlue());
  const removeBtn = makeCtxBtn('Remove', 'Remove part (Delete)', () => actions.onDeleteSelected());
  const deleteBtn = makeCtxBtn('Delete', 'Delete wire (Delete)', () => actions.onDeleteSelected());
  const bendBtn = makeCtxBtn('Bend', 'Add a bend on the next tap (Shift+click)', () => actions.onToggleBend());
  bendBtn.setAttribute('aria-pressed', 'false');
  const undoBendBtn = makeCtxBtn('Undo bend', 'Remove the last bend (Backspace)', () => actions.onUndoBend());
  undoBendBtn.disabled = true;
  const cancelBtn = makeCtxBtn('Cancel', 'Cancel (Esc)', () => actions.onCancel());

  const mergePromptEl = document.createElement('div');
  mergePromptEl.id = 'merge-prompt';
  mergePromptEl.className = 'merge-prompt float';
  mergePromptEl.setAttribute('role', 'alertdialog');
  mergePromptEl.hidden = true;
  const mergeTextEl = document.createElement('span');
  mergeTextEl.className = 'merge-text';
  const mergeActionsEl = document.createElement('div');
  mergeActionsEl.className = 'merge-actions';
  mergePromptEl.append(mergeTextEl, mergeActionsEl);
  let lastMergeKey = '';

  const autowirePromptEl = document.createElement('div');
  autowirePromptEl.id = 'autowire-prompt';
  autowirePromptEl.className = 'merge-prompt autowire-prompt float';
  autowirePromptEl.setAttribute('role', 'region');
  autowirePromptEl.setAttribute('aria-label', 'Wire it for me');
  autowirePromptEl.hidden = true;
  const autowireTextEl = document.createElement('span');
  autowireTextEl.className = 'merge-text';
  const autowireActionsEl = document.createElement('div');
  autowireActionsEl.className = 'merge-actions';
  autowirePromptEl.append(autowireTextEl, autowireActionsEl);
  let lastAutowireKey = '';

  const wireTools = document.createElement('div');
  wireTools.id = 'wire-tools';
  wireTools.className = 'seg float';
  wireTools.setAttribute('role', 'radiogroup');
  wireTools.setAttribute('aria-label', 'Wire tool');
  wireTools.hidden = true;
  const makeRadioBtn = (label: string, toolValue: 'connect' | 'wire' | 'trail' | 'cut' | 'select') => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', 'false');
    btn.dataset.tool = toolValue;
    btn.textContent = label;
    btn.addEventListener('click', () => actions.onSetTool(toolValue));
    wireTools.append(btn);
    return btn;
  };
  const connectRadio = makeRadioBtn('Connect', 'connect');
  const wireRadio = makeRadioBtn('Wire', 'wire');
  const trailRadio = makeRadioBtn('Solder trail', 'trail');
  const cutRadio = makeRadioBtn('Cut strip', 'cut');
  const selectRadio = makeRadioBtn('Select', 'select');

  const caseViewSeg = document.createElement('div');
  caseViewSeg.id = 'case-view';
  caseViewSeg.className = 'seg float';
  caseViewSeg.setAttribute('role', 'group');
  caseViewSeg.setAttribute('aria-label', 'Case view');
  caseViewSeg.hidden = true;
  const makeCaseViewBtn = (label: string, mode: CaseViewMode) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.caseView = mode;
    btn.textContent = label;
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => actions.onCaseView(mode));
    caseViewSeg.append(btn);
    return btn;
  };
  const caseClosedBtn = makeCaseViewBtn('Closed', 'closed');
  const caseOpenBtn = makeCaseViewBtn('Open', 'open');
  const caseBoardBtn = makeCaseViewBtn('Board only', 'board');

  const tryActsSeg = document.createElement('div');
  tryActsSeg.id = 'try-acts';
  tryActsSeg.className = 'seg float';
  tryActsSeg.setAttribute('role', 'group');
  tryActsSeg.setAttribute('aria-label', 'Simulation controls');
  tryActsSeg.hidden = true;
  const mkTryBtn = (act: string, label: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.tryAct = act; b.textContent = label;
    b.addEventListener('click', fn); tryActsSeg.append(b); return b;
  };
  const tryPauseBtn = mkTryBtn('pause', 'Pause', () => actions.onTryTogglePause());
  mkTryBtn('restart', 'Restart', () => actions.onTryRestart());
  const tryChangeBtn = mkTryBtn('change', 'Change code', () => actions.onTryChangeCode());

  dockEl.append(mergePromptEl, autowirePromptEl, wireActions, wireTools, caseViewSeg, tryActsSeg);

  // Panel next CTA
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'btn-primary';
  nextBtn.addEventListener('click', () => actions.onNextStage());
  panelNextEl.replaceChildren(nextBtn);
  const tryBtn = document.createElement('button');
  tryBtn.type = 'button';
  tryBtn.className = 'btn-line';
  tryBtn.dataset.action = 'try-first';
  tryBtn.textContent = 'Try it first';
  tryBtn.addEventListener('click', () => actions.onStage('try'));

  return {
    closeMenus,
    sync(s: BarState) {
      if (s.build && resetTimer) disarmReset();

      // Stage tabs
      for (const [key, { btn, count }] of stageBtns) {
        if (key === s.stage) btn.setAttribute('aria-current', 'step');
        else btn.removeAttribute('aria-current');

        if (key === 'place') {
          if (s.counts.totalParts > 0) {
            count.hidden = false;
            count.textContent = `${s.counts.placed}/${s.counts.totalParts}`;
            count.className = s.counts.placed === s.counts.totalParts ? 'stage-count is-done' : 'stage-count';
          } else {
            count.hidden = true;
            count.textContent = '';
            count.className = 'stage-count';
          }
        } else if (key === 'wire') {
          if (s.counts.totalNets > 0) {
            count.hidden = false;
            count.textContent = `${s.counts.okNets}/${s.counts.totalNets}`;
            count.className = s.counts.okNets === s.counts.totalNets ? 'stage-count is-done' : 'stage-count';
          } else {
            count.hidden = true;
            count.textContent = '';
            count.className = 'stage-count';
          }
        } else if (key === 'check') {
          count.hidden = s.counts.placed === 0 && s.counts.errorCount === 0;
          if (s.counts.errorCount > 0) {
            count.textContent = String(s.counts.errorCount);
            count.className = 'stage-count is-bad';
          } else {
            count.textContent = 'ok';
            count.className = 'stage-count is-done';
          }
        } else if (key === 'build') {
          if (s.build && s.counts.buildTotal > 0 && s.counts.buildStep !== null) {
            count.hidden = false;
            count.textContent = `${s.counts.buildStep}/${s.counts.buildTotal}`;
            count.className = s.counts.buildDone ? 'stage-count is-done' : 'stage-count';
          } else {
            count.hidden = true;
            count.textContent = '';
            count.className = 'stage-count';
          }
        } else {
          count.hidden = true;
          count.textContent = '';
          count.className = 'stage-count';
        }
      }

      // Merge prompt & context actions & wire tool radio group
      const inCase = s.stage === 'case';
      const inTry = s.stage === 'try';
      const mp = s.build || inCase || inTry ? null : s.pendingMerge;
      if (mp) {
        const key = `${mp.shortRisk}|${mp.text}|${mp.confirmLabel}`;
        if (key !== lastMergeKey) {
          lastMergeKey = key;
          mergePromptEl.classList.toggle('is-short', mp.shortRisk);
          mergeTextEl.textContent = mp.text;
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = mp.shortRisk ? 'merge-quiet' : 'btn-primary';
          confirmBtn.dataset.action = 'merge-confirm';
          confirmBtn.textContent = mp.confirmLabel;
          confirmBtn.addEventListener('click', () => actions.onConfirmMerge());
          const cancelMergeBtn = document.createElement('button');
          cancelMergeBtn.type = 'button';
          cancelMergeBtn.className = mp.shortRisk ? 'btn-primary' : 'btn-line';
          cancelMergeBtn.dataset.action = 'merge-cancel';
          cancelMergeBtn.textContent = mp.cancelLabel;
          cancelMergeBtn.addEventListener('click', () => actions.onCancelMerge());
          if (mp.shortRisk) mergeActionsEl.replaceChildren(cancelMergeBtn, confirmBtn);
          else mergeActionsEl.replaceChildren(confirmBtn, cancelMergeBtn);
        }
        mergePromptEl.hidden = false;
      } else {
        mergePromptEl.hidden = true;
        lastMergeKey = '';
      }

      const ap = s.build || inCase || inTry || mp ? null : s.autowirePrompt;
      if (ap) {
        const key = `${ap.text}|${ap.canCycle}|${ap.canUndo}|${ap.moveLabel ?? ''}`;
        if (key !== lastAutowireKey) {
          lastAutowireKey = key;
          autowireTextEl.textContent = ap.text;
          const btns: HTMLButtonElement[] = [];
          if (ap.moveLabel) {
            const moveBtn = document.createElement('button');
            moveBtn.type = 'button';
            moveBtn.className = 'btn-primary';
            moveBtn.dataset.action = 'autowire-move';
            moveBtn.textContent = ap.moveLabel;
            moveBtn.addEventListener('click', () => actions.onAutowireMove());
            btns.push(moveBtn);
          }
          const keepBtn = document.createElement('button');
          keepBtn.type = 'button';
          keepBtn.className = ap.moveLabel ? 'btn-line' : 'btn-primary';
          keepBtn.dataset.action = 'autowire-keep';
          keepBtn.textContent = 'Keep';
          keepBtn.addEventListener('click', () => actions.onAutowireKeep());
          btns.push(keepBtn);
          if (ap.canCycle) {
            const cycleBtn = document.createElement('button');
            cycleBtn.type = 'button';
            cycleBtn.className = 'btn-line';
            cycleBtn.dataset.action = 'autowire-cycle';
            cycleBtn.textContent = 'Another way';
            cycleBtn.addEventListener('click', () => actions.onAutowireCycle());
            btns.push(cycleBtn);
          }
          if (ap.canUndo) {
            const undoAwBtn = document.createElement('button');
            undoAwBtn.type = 'button';
            undoAwBtn.className = 'btn-line';
            undoAwBtn.dataset.action = 'autowire-undo';
            undoAwBtn.textContent = 'Undo';
            undoAwBtn.addEventListener('click', () => actions.onAutowireUndo());
            btns.push(undoAwBtn);
          }
          autowireActionsEl.replaceChildren(...btns);
        }
        autowirePromptEl.hidden = false;
      } else {
        autowirePromptEl.hidden = true;
        lastAutowireKey = '';
      }

      const ctx: ContextActions = s.build || inCase || inTry || mp || ap ? 'none' : s.contextActions;
      wireActions.hidden = ctx === 'none';
      rotateBtn.hidden = ctx !== 'part' && ctx !== 'place' && ctx !== 'glued';
      flipSelBtn.hidden = ctx !== 'part' && ctx !== 'wire' && ctx !== 'glued';
      glueBtn.hidden = ctx !== 'glue' && ctx !== 'glued';
      glueBtn.textContent = ctx === 'glued' ? 'Move' : 'Glue to board';
      if (s.selectedSide) flipSelBtn.textContent = s.selectedSide === 'front' ? 'Move to back' : 'Move to front';
      removeBtn.hidden = ctx !== 'part' && ctx !== 'glued';
      removeBtn.textContent = ctx === 'glued' ? 'Unglue' : 'Remove';
      removeBtn.title = ctx === 'glued' ? 'Unglue (Delete)' : 'Remove part (Delete)';
      deleteBtn.hidden = ctx !== 'wire';
      bendBtn.hidden = ctx !== 'wiring';
      undoBendBtn.hidden = ctx !== 'wiring';
      cancelBtn.hidden = ctx !== 'place' && ctx !== 'wiring';
      bendBtn.setAttribute('aria-pressed', String(ctx === 'wiring' && s.bendMode));
      undoBendBtn.disabled = ctx !== 'wiring' || !s.canUndoBend;

      wireTools.hidden = s.build || inCase || Boolean(mp) || Boolean(ap) || s.stage !== 'wire' || ctx !== 'none';
      connectRadio.hidden = !s.isProject;
      trailRadio.hidden = s.stripboard;
      cutRadio.hidden = !s.stripboard;
      connectRadio.setAttribute('aria-checked', String(s.tool === 'connect'));
      wireRadio.setAttribute('aria-checked', String(s.tool === 'wire'));
      trailRadio.setAttribute('aria-checked', String(s.tool === 'trail'));
      cutRadio.setAttribute('aria-checked', String(s.tool === 'cut'));
      selectRadio.setAttribute('aria-checked', String(s.tool === 'select'));

      caseViewSeg.hidden = !inCase || s.caseEmpty;
      caseClosedBtn.setAttribute('aria-pressed', String(s.caseView === 'closed'));
      caseOpenBtn.setAttribute('aria-pressed', String(s.caseView === 'open'));
      caseBoardBtn.setAttribute('aria-pressed', String(s.caseView === 'board'));

      const td = inTry ? s.tryDock : null;
      tryActsSeg.hidden = !td || !td.running;
      if (td) {
        tryPauseBtn.textContent = td.paused ? 'Go on' : 'Pause';
        tryPauseBtn.setAttribute('aria-pressed', String(!td.paused && !td.stopped));
        tryPauseBtn.disabled = td.stopped;
        tryChangeBtn.textContent = td.hasMcu ? 'Change code' : 'Switch off';
      }

      // View bar
      frontBtn.setAttribute('aria-pressed', String(s.view === 'front'));
      backBtn.setAttribute('aria-pressed', String(s.view === 'back'));
      isoBtn.setAttribute('aria-pressed', String(s.view === 'iso'));

      // Show menu
      xrayOpt.cb.checked = s.xray;
      xrayOpt.cb.disabled = s.build;
      xrayOpt.lbl.classList.toggle('dim', s.build);
      labelsOpt.cb.checked = !inCase && s.labels;
      labelsOpt.cb.disabled = inCase;
      labelsOpt.lbl.classList.toggle('dim', inCase);
      airOpt.cb.checked = !inCase && s.airwires;
      airOpt.cb.disabled = inCase;
      airOpt.lbl.classList.toggle('dim', inCase);
      photoOpt.cb.checked = s.hasPhoto && s.showPhoto;
      keysOpt.cb.checked = s.keys;
      photoOpt.cb.disabled = !s.hasPhoto;
      photoOpt.lbl.classList.toggle('dim', !s.hasPhoto);

      // Tools
      platedLbl.hidden = !s.isProject || s.stripboard;
      platedCb.checked = s.plated;
      platedCb.disabled = s.build;
      platedLbl.classList.toggle('dim', s.build);
      stripLbl.hidden = !s.isProject;
      stripCb.checked = s.stripboard;
      stripCb.disabled = s.build;
      stripLbl.classList.toggle('dim', s.build);
      undoBtn.disabled = s.build || inCase || !s.canUndo;
      redoBtn.disabled = s.build || inCase || !s.canRedo;
      photoBtn.disabled = s.build;
      clearPhotoBtn.disabled = s.build || !s.hasFacePhoto;
      importBtn.disabled = s.build;
      resetBtn.disabled = s.build;
      storageNote.textContent = s.storageOk ? (s.storageLabel || 'Saved in this browser') : 'Not saved: this browser blocks storage';

      // Panel next
      if (s.stage === 'build' || s.stage === 'try') {
        panelNextEl.hidden = true;
      } else if (s.stage === 'case') {
        // Case stage renders its own Download print files + Test piece buttons inside panelNextEl
      } else {
        const c = s.counts;
        const want = s.stage === 'check' && c.tryable && c.errorCount === 0 && !c.nothingToCheck ? [tryBtn, nextBtn] : [nextBtn];
        if (want.length !== panelNextEl.childElementCount || want.some((b, i) => panelNextEl.children[i] !== b)) panelNextEl.replaceChildren(...want);
        panelNextEl.classList.toggle('is-done', s.stage === 'place' ? c.totalParts > 0 && c.placed === c.totalParts : s.stage === 'wire' && c.totalNets > 0 && c.okNets === c.totalNets);
        panelNextEl.hidden = false;
        if (s.stage === 'place') {
          nextBtn.textContent = 'Next: wire it';
          nextBtn.disabled = false;
        } else if (s.stage === 'wire') {
          nextBtn.textContent = 'Next: check it';
          nextBtn.disabled = false;
        } else {
          if (s.counts.nothingToCheck) {
            nextBtn.textContent = 'Go to Place';
            nextBtn.disabled = false;
          } else if (s.counts.errorCount > 0) {
            nextBtn.textContent = `Fix ${s.counts.errorCount} to start building`;
            nextBtn.disabled = true;
          } else {
            nextBtn.textContent = 'Start building';
            nextBtn.disabled = false;
          }
        }
      }
    },
  };
}
