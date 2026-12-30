import type { Analysis, Problem } from './core/access.ts';
import { gluedOf, looseOffboardIds, partX } from './core/extras.ts';
import { orderedByBuild } from './core/sheet.ts';
import { partSpreadSpan } from './core/shelf.ts';
import type { Board, Layout, Part } from './core/types.ts';
import type { Suggestion } from './suggest.ts';
import { netColor } from './wireMesh.ts';

const rememberedGroupOpen = new Map<string, boolean>();
let offboardOpen = false;
let doneNetsOpen = false;
let expandedOffboardId: string | null = null;
let connectListOpen = false;
let connectListA = '';
let connectListB = '';
let renamingNet: string | null = null;
let renameDraft = '';
let renameError = '';
let focusRenameInput = false;

const PROBLEM_TITLES: Record<string, string> = {
  'net-short': 'Nets joined that must not be',
  'unused-pin': 'Net joined to an unused pin',
  'unplanned-pin': 'Joined but not in your connections',
  'no-pad': 'No pad on that face',
  'joint-covered': 'Joint cannot be reached',
  'solder-first': 'Solder before the part on top',
  'pin-hits-body': 'Pin runs into a part',
  'pin-off-board': 'Pin off the board',
  'body-overhang': 'Part hangs over the edge',
  'pin-clash': 'Two pins in one hole',
  'body-overlap': 'Parts overlap',
  'tight-fit': 'Parts very close: measure',
  'tight': 'Little room for the iron',
  'trail-offboard': 'Solder trail leaves the board',
  'wire-wrong-face': 'Wire on the wrong face',
  'dangling-end': 'Wire end joins nothing',
  'wire-through-body': 'Wire under a part with no gap',
  'duplicate-wire': 'The same wire twice',
  'wire-cross': 'Wires cross',
  'wire-overlap': 'Wires on the same path',
  'wire-over-joint': 'Wire lies over a joint',
  'guess': 'Sizes not measured',
  'pin1': 'Pin 1 not confirmed',
  'solder-deadlock': 'No possible solder order',
  'trail-cross': 'Solder trails cross: short',
  'plated-hole': 'Needs a plated hole',
  'crowded-joint': 'Too many wires on one pad',
  'blocked-by-fitted': 'Blocked by a part already soldered',
  'joined-off-board': 'Joined only through an off-board part',
};

export const problemTitle = (code: string) => (Object.hasOwn(PROBLEM_TITLES, code) ? PROBLEM_TITLES[code] : code);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makePartLabel(label: string, id: string): HTMLSpanElement {
  const span = el('span', 'row-label');
  span.classList.add('has-id');
  span.append(el('span', 'row-name', label), el('span', 'row-id', id));
  return span;
}

export interface PartsPanelOptions {
  selectedId: string | null;
  placingPartId: string | null;
  locked?: boolean;
  canEditParts?: boolean;
  showWelcome?: boolean;
  addAnotherName?: string | null;
  onLoadFinished?: () => void;
  onAddPart?: () => void;
  onAddAnother?: () => void;
  onEditPart?: (partId: string) => void;
  onRemovePart?: (partId: string) => void;
  onChangeSpread?: (partId: string, holesApart: number) => void;
  onSelectPart: (partId: string | null) => void;
  onStartPlace: (partId: string) => void;
  onTogglePin1: (partId: string, checked: boolean) => void;
  onToggleFitted: (partId: string, checked: boolean) => void;
  onUseModel?: (partId: string, file: File) => void;
  onTurnModel?: (partId: string, axis: 'x' | 'y' | 'z') => void;
  onNudgeModel?: (partId: string, delta: [number, number, number]) => void;
  onToggleModelFit?: (partId: string) => void;
  onRemoveModel?: (partId: string) => void;
}

function makeModelControls(id: string, part: Part, opts: PartsPanelOptions): HTMLElement {
  const wrap = el('div', 'model-ctl'), locked = Boolean(opts.locked);
  const mk = (txt: string, fn: () => void, attrs?: Record<string, string>) => {
    const b = el('button', 'btn-line', txt); b.type = 'button'; b.disabled = locked;
    if (attrs) for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    b.addEventListener('click', fn); return b;
  };
  const inp = Object.assign(document.createElement('input'), { type: 'file', accept: '.step,.stp,.glb,.gltf', hidden: true });
  inp.dataset.action = 'model-file';
  inp.addEventListener('change', () => { const f = inp.files?.[0]; inp.value = ''; if (f) opts.onUseModel?.(id, f); });
  const top = el('div', 'model-strip');
  top.append(inp, mk('Use my 3D model', () => inp.click(), { 'data-action': 'use-model' }));
  if (part.model) top.append(mk('Remove model', () => opts.onRemoveModel?.(id), { 'data-action': 'remove-model' }));
  wrap.append(top);
  if (part.model) {
    const turns = el('div', 'model-strip'), nudges = el('div', 'model-strip');
    for (const [ax, lbl] of [['z', 'Spin'], ['x', 'Tip forward'], ['y', 'Tip sideways']] as const) turns.append(mk(lbl, () => opts.onTurnModel?.(id, ax), { 'data-model-turn': ax }));
    const fitLbl = (part.model.fit ?? 'centre') === 'origin' ? 'Centre on pins' : "Use the file's own position";
    turns.append(mk(fitLbl, () => opts.onToggleModelFit?.(id), { 'data-action': 'toggle-model-fit' }));
    const dirs: [string, string, [number, number, number]][] = [['←', 'Move left', [-0.5, 0, 0]], ['→', 'Move right', [0.5, 0, 0]], ['↑', 'Move back', [0, 0.5, 0]], ['↓', 'Move forward', [0, -0.5, 0]], ['Up', 'Move up', [0, 0, 0.5]], ['Down', 'Move down', [0, 0, -0.5]]];
    for (const [txt, aria, d] of dirs) nudges.append(mk(txt, () => opts.onNudgeModel?.(id, d), { 'aria-label': aria, 'data-model-nudge': d.join(',') }));
    wrap.append(turns, nudges);
  }
  return wrap;
}

function makePartActions(id: string, opts: PartsPanelOptions): HTMLElement {
  const actions = el('div', 'row-actions');
  const editBtn = el('button', 'btn-line', 'Edit');
  editBtn.type = 'button';
  editBtn.disabled = Boolean(opts.locked);
  editBtn.addEventListener('click', () => opts.onEditPart?.(id));
  const removeBtn = el('button', 'btn-line', 'Remove from project');
  removeBtn.type = 'button';
  removeBtn.disabled = Boolean(opts.locked);
  removeBtn.addEventListener('click', () => opts.onRemovePart?.(id));
  actions.append(editBtn, removeBtn);
  return actions;
}

export function renderPartsPanel(container: HTMLElement, board: Board, layout: Layout, opts: PartsPanelOptions) {
  const prevScroll = container.scrollTop;
  const entries = Object.entries(board.parts);
  const toPlace = entries.filter(([id, p]) => p.kind === 'onboard' && !layout.placed[id]);
  const onBoard = entries.filter(([id, p]) => p.kind === 'onboard' && Boolean(layout.placed[id]));
  const gluedParts = entries.filter(([, p]) => Boolean(gluedOf(p)));
  const looseIds = new Set(looseOffboardIds(board));
  const offBoard = entries.filter(([id]) => looseIds.has(id));
  if (expandedOffboardId && !looseIds.has(expandedOffboardId)) expandedOffboardId = null;

  const isEmpty = entries.length === 0;
  const nodes: Node[] = [
    el('h2', 'panel-title', isEmpty ? 'Start with a part' : toPlace.length > 0 ? 'Place the parts' : 'All parts placed'),
    el('p', 'panel-lead', isEmpty ? 'Add what you want on the board.' : toPlace.length > 0 ? 'Pick a part, then a hole.' : 'Pick one to change it.'),
  ];

  if (opts.canEditParts) {
    const actWrap = el('div', 'panel-action');
    const addBtn = el('button', 'btn-line', 'Add a part');
    addBtn.type = 'button';
    addBtn.dataset.action = 'add-part';
    addBtn.disabled = Boolean(opts.locked);
    addBtn.addEventListener('click', () => opts.onAddPart?.());
    actWrap.append(addBtn);
    if (opts.addAnotherName) {
      const label = `Another ${opts.addAnotherName}`;
      const againBtn = el('button', 'btn-line', label);
      againBtn.type = 'button';
      againBtn.dataset.action = 'add-another';
      againBtn.setAttribute('aria-label', label);
      againBtn.disabled = Boolean(opts.locked);
      againBtn.addEventListener('click', () => opts.onAddAnother?.());
      actWrap.append(againBtn);
    }
    nodes.push(actWrap);
  }

  if (opts.showWelcome) {
    const welcome = el('div', 'welcome');
    welcome.append(el('p', undefined, 'This is a sample board with mistakes left in it.'));
    const btn = el('button', 'btn-line', 'Open the finished one');
    btn.type = 'button';
    btn.addEventListener('click', () => opts.onLoadFinished?.());
    welcome.append(btn);
    nodes.push(welcome);
  }

  if (toPlace.length > 0) {
    const sec = el('section', 'section');
    const head = el('div', 'section-head');
    head.append(el('span', undefined, 'To place'));
    sec.append(head);
    for (const [id, part] of toPlace) {
      if (part.kind !== 'onboard') continue;
      const isPlacing = opts.placingPartId === id;
      const rowWrap = el('div', isPlacing ? 'part-row is-placing' : 'part-row');
      rowWrap.dataset.partId = id;
      const btn = el('button', 'row');
      btn.type = 'button';
      btn.disabled = Boolean(opts.locked);
      if (!opts.locked) btn.addEventListener('click', () => opts.onStartPlace(id));
      const swatch = el('span', 'swatch');
      swatch.style.background = part.color ?? 'var(--dim)';
      btn.append(swatch, makePartLabel(part.label, id), el('span', 'row-fact', isPlacing ? 'Tap a hole' : 'Place'));
      if (opts.canEditParts) {
        const split = el('div', 'part-row-split');
        const editBtn = el('button', 'part-row-edit', 'Edit');
        editBtn.type = 'button';
        editBtn.disabled = Boolean(opts.locked);
        editBtn.addEventListener('click', () => opts.onEditPart?.(id));
        split.append(btn, editBtn);
        rowWrap.append(split);
      } else {
        rowWrap.append(btn);
      }
      sec.append(rowWrap);
    }
    nodes.push(sec);
  }

  if (onBoard.length > 0 || gluedParts.length > 0) {
    const sec = el('section', 'section');
    const head = el('div', 'section-head');
    head.append(el('span', undefined, 'On the board'));
    sec.append(head);
    for (const [id, part] of onBoard) {
      if (part.kind !== 'onboard') continue;
      const pl = layout.placed[id];
      const isSelected = opts.selectedId === id;
      const rowWrap = el('div', isSelected ? 'part-row is-selected' : 'part-row');
      rowWrap.dataset.partId = id;
      const btn = el('button', 'row');
      btn.type = 'button';
      btn.disabled = Boolean(opts.locked);
      if (!opts.locked) btn.addEventListener('click', () => opts.onSelectPart(isSelected ? null : id));
      const swatch = el('span', 'swatch');
      swatch.style.background = part.color ?? 'var(--dim)';
      const fact = el('span', 'row-fact');
      fact.append(document.createTextNode(`${pl.side} `), el('span', 'mono', `${pl.col}${pl.row}`));
      btn.append(swatch, makePartLabel(part.label, id), fact);
      rowWrap.append(btn);

      if (isSelected) {
        const more = el('div', 'row-more');
        const pin1Lbl = el('label', 'check-line');
        const pin1Cb = document.createElement('input');
        pin1Cb.type = 'checkbox';
        pin1Cb.checked = Boolean(pl.pin1_checked);
        pin1Cb.disabled = Boolean(opts.locked);
        if (pl.pin1_checked) pin1Lbl.title = `Confirmed ${pl.pin1_checked}`;
        pin1Cb.addEventListener('change', () => opts.onTogglePin1(id, pin1Cb.checked));
        pin1Lbl.append(pin1Cb, document.createTextNode('Pin 1 checked on the real part'));
        more.append(pin1Lbl);

        const fitLbl = el('label', 'check-line');
        const fitCb = document.createElement('input');
        fitCb.type = 'checkbox';
        fitCb.checked = pl.fitted === true;
        fitCb.disabled = Boolean(opts.locked);
        fitCb.addEventListener('change', () => opts.onToggleFitted(id, fitCb.checked));
        fitLbl.append(fitCb, document.createTextNode('Already soldered'));
        more.append(fitLbl);

        const curSpread = partSpreadSpan(part);
        if (opts.canEditParts && part.spread && curSpread !== null) {
          const [minS, maxS] = part.spread;
          const stepRow = el('div', 'pick-stepper');
          const minus = el('button', 'btn-line pick-step-btn', '−');
          minus.type = 'button';
          minus.setAttribute('aria-label', 'Fewer holes apart');
          minus.disabled = Boolean(opts.locked) || curSpread <= minS;
          minus.addEventListener('click', () => opts.onChangeSpread?.(id, curSpread - 1));
          const lbl = el('span', 'pick-step-label', `Legs ${curSpread} ${curSpread === 1 ? 'hole' : 'holes'} apart`);
          const plus = el('button', 'btn-line pick-step-btn', '+');
          plus.type = 'button';
          plus.setAttribute('aria-label', 'More holes apart');
          plus.disabled = Boolean(opts.locked) || curSpread >= maxS;
          plus.addEventListener('click', () => opts.onChangeSpread?.(id, curSpread + 1));
          stepRow.append(minus, lbl, plus);
          more.append(stepRow);
        }

        if (part.stripOnly) {
          more.append(el('span', undefined, 'Real size not known. Only its pins are checked.'));
        } else if (partX(part).guess) {
          more.append(el('span', undefined, 'Size is a guess. Measure it before you trust clearances.'));
        }
        if (opts.canEditParts) {
          more.append(makeModelControls(id, part, opts), makePartActions(id, opts));
        }
        rowWrap.append(more);
      }
      sec.append(rowWrap);
    }
    for (const [id, part] of gluedParts) {
      const g = gluedOf(part)!;
      const isSelected = opts.selectedId === id;
      const rowWrap = el('div', isSelected ? 'part-row is-selected' : 'part-row');
      rowWrap.dataset.partId = id;
      const btn = el('button', 'row');
      btn.type = 'button';
      btn.disabled = Boolean(opts.locked);
      if (!opts.locked) btn.addEventListener('click', () => opts.onSelectPart(isSelected ? null : id));
      const fact = el('span', 'row-fact');
      fact.append(document.createTextNode(`glued ${g.side} `), el('span', 'mono', g.at));
      btn.append(makePartLabel(part.label, id), fact);
      rowWrap.append(btn);
      if (isSelected && opts.canEditParts && part.kind === 'offboard') {
        const more = el('div', 'row-more');
        more.append(el('span', undefined, `Leads: ${part.pins.join(', ')}`), makeModelControls(id, part, opts), makePartActions(id, opts));
        rowWrap.append(more);
      }
      sec.append(rowWrap);
    }
    nodes.push(sec);
  }

  if (offBoard.length > 0) {
    const details = el('details', 'section');
    details.open = offboardOpen || Boolean(opts.canEditParts && offBoard.some(([id]) => id === expandedOffboardId));
    const summary = el('summary', 'section-head');
    summary.append(el('span', undefined, `${offBoard.length} ${offBoard.length === 1 ? 'part' : 'parts'} off the board, joined by leads`));
    details.addEventListener('toggle', () => { offboardOpen = details.open; });
    details.append(summary);
    for (const [id, part] of offBoard) {
      if (opts.canEditParts) {
        const isOpen = expandedOffboardId === id;
        const rowWrap = el('div', isOpen ? 'part-row is-selected' : 'part-row');
        rowWrap.dataset.partId = id;
        const btn = el('button', 'row');
        btn.type = 'button';
        btn.disabled = Boolean(opts.locked);
        btn.addEventListener('click', () => {
          expandedOffboardId = isOpen ? null : id;
          opts.onSelectPart(isOpen ? null : id);   // redraws this panel too
        });
        btn.append(makePartLabel(part.label, id), el('span', 'row-fact', `${part.pins.length} ${part.pins.length === 1 ? 'lead' : 'leads'}`));
        rowWrap.append(btn);
        if (isOpen) {
          const more = el('div', 'row-more');
          more.append(el('span', undefined, `Leads: ${part.pins.join(', ')}`));
          more.append(makePartActions(id, opts));
          rowWrap.append(more);
        }
        details.append(rowWrap);
      } else {
        const rowWrap = el('div', 'part-row');
        rowWrap.dataset.partId = id;
        const row = el('div', 'row row-static');
        row.append(makePartLabel(part.label, id));
        rowWrap.append(row);
        details.append(rowWrap);
      }
    }
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
  container.scrollTop = prevScroll;
}

export interface NetsPanelOptions {
  layout: Layout;
  selectedNet: string | null;
  canEditNets?: boolean;
  locked?: boolean;
  autowireBusy?: boolean;
  onAutowire?: () => void;
  suggest?: { busy: boolean; onClick: () => void };
  suggestion?: { s: Suggestion; onUse: () => void; onCancel: () => void };
  onSelectNet: (netName: string) => void;
  onConnectPins?: (a: string, b: string) => { ok: boolean; message?: string };
  onRenameNet?: (oldName: string, newName: string) => { ok: true; name: string } | { ok: false; message: string };
  onRemoveNet?: (netName: string) => void;
  onRemovePin?: (netName: string, pinRef: string) => void;
}

function appendPinLabel(target: HTMLElement, p: string, pinToNode: Map<string, string>) {
  const node = pinToNode.get(p);
  if (node && !node.includes('.')) {
    target.append(document.createTextNode(`${p} `), el('span', 'mono', node));
  } else if (node) {
    target.append(document.createTextNode(p));
  } else {
    target.append(document.createTextNode(`${p} (not placed)`));
  }
}

function appendPinList(
  parent: HTMLElement,
  prefix: string,
  pins: string[],
  pinToNode: Map<string, string>,
  edit?: { netName: string; locked: boolean; onRemovePin: (netName: string, pinRef: string) => void },
) {
  if (!edit) {
    const span = el('span');
    span.append(document.createTextNode(`${prefix}: `));
    pins.forEach((p, idx) => {
      if (idx > 0) span.append(document.createTextNode(', '));
      appendPinLabel(span, p, pinToNode);
    });
    parent.append(span);
    return;
  }
  const wrap = el('div', 'net-pin-group');
  wrap.append(el('span', 'net-pin-prefix', `${prefix}:`));
  const list = el('div', 'net-pin-list');
  for (const p of pins) {
    const item = el('span', 'net-pin-item');
    appendPinLabel(item, p, pinToNode);
    const rm = el('button', 'net-pin-rm', '×');
    rm.type = 'button';
    rm.disabled = edit.locked;
    rm.setAttribute('aria-label', `Take ${p} out`);
    rm.title = `Take ${p} out`;
    rm.dataset.pin = p;
    rm.addEventListener('click', () => edit.onRemovePin(edit.netName, p));
    item.append(rm);
    list.append(item);
  }
  wrap.append(list);
  parent.append(wrap);
}

function buildConnectListWidget(
  container: HTMLElement,
  board: Board,
  analysis: Analysis,
  opts: NetsPanelOptions,
): Node[] {
  const partEntries = Object.entries(board.parts);
  const allRefs: string[] = [];
  const groups: { label: string; pins: { ref: string; name: string; net: string | null }[] }[] = [];

  for (const [id, part] of partEntries) {
    const pinNames = part.kind === 'onboard' ? part.pins.map(p => p[2]) : part.pins;
    if (pinNames.length === 0) continue;
    const pins = pinNames.map(name => {
      const ref = `${id}.${name}`;
      allRefs.push(ref);
      return { ref, name, net: analysis.check.pinToNet.get(ref) ?? null };
    });
    groups.push({ label: `${part.label} (${id})`, pins });
  }

  const locked = Boolean(opts.locked);
  const disabled = locked || allRefs.length < 2;
  if (disabled) connectListOpen = false;

  const actWrap = el('div', 'panel-action');
  const toggleBtn = el('button', 'btn-line', 'Pick from a list');
  toggleBtn.type = 'button';
  toggleBtn.dataset.action = 'toggle-connect-list';
  toggleBtn.setAttribute('aria-expanded', String(connectListOpen));
  toggleBtn.disabled = disabled;
  toggleBtn.addEventListener('click', () => {
    connectListOpen = !connectListOpen;
    renderNetsPanel(container, board, analysis, opts);
  });
  actWrap.append(toggleBtn);
  const out: Node[] = [actWrap];

  if (!connectListOpen || allRefs.length < 2) return out;

  // nothing is chosen for the person: a preset pair would be one tap from joining 5V to GND
  if (!allRefs.includes(connectListA)) connectListA = '';
  if (!allRefs.includes(connectListB)) connectListB = '';

  const makeSelect = (role: 'connect-a' | 'connect-b', ariaLabel: string, value: string, onChange: (v: string) => void) => {
    const sel = document.createElement('select');
    sel.className = 'field connect-select';
    sel.dataset.role = role;
    sel.setAttribute('aria-label', ariaLabel);
    sel.disabled = locked;
    const none = document.createElement('option');
    none.value = '';
    none.textContent = role === 'connect-a' ? 'Pick a pin' : 'Pick the other pin';
    sel.append(none);
    for (const g of groups) {
      const og = document.createElement('optgroup');
      og.label = g.label;
      for (const p of g.pins) {
        const opt = document.createElement('option');
        opt.value = p.ref;
        const where = p.ref.replace('.', ' ');
        opt.textContent = p.net ? `${where} (${p.net})` : where;
        og.append(opt);
      }
      sel.append(og);
    }
    sel.value = value;
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
  };

  const box = el('div', 'connect-list');
  const selA = makeSelect('connect-a', 'First pin', connectListA, v => { connectListA = v; syncConnect(); });
  const selB = makeSelect('connect-b', 'Second pin', connectListB, v => { connectListB = v; syncConnect(); });

  const acts = el('div', 'connect-list-actions');
  const connectBtn = el('button', 'btn-primary', 'Connect');
  connectBtn.type = 'button';
  connectBtn.dataset.action = 'list-connect';
  const syncConnect = () => { connectBtn.disabled = locked || !selA.value || !selB.value || selA.value === selB.value; };
  syncConnect();
  connectBtn.addEventListener('click', () => {
    const a = selA.value, b = selB.value;
    connectListA = a;
    connectListB = '';
    opts.onConnectPins?.(a, b);
  });

  const doneBtn = el('button', 'btn-line', 'Done');
  doneBtn.type = 'button';
  doneBtn.dataset.action = 'list-close';
  doneBtn.addEventListener('click', () => {
    connectListOpen = false;
    renderNetsPanel(container, board, analysis, opts);
  });

  acts.append(connectBtn, doneBtn);
  box.append(selA, selB, acts);
  out.push(box);
  return out;
}

function makeNetRow(
  container: HTMLElement,
  board: Board,
  analysis: Analysis,
  info: Analysis['netStatus'][number],
  opts: NetsPanelOptions,
): HTMLElement {
  const isSelected = opts.selectedNet === info.net;
  const rowWrap = el('div', `net-row net-${info.state}${isSelected ? ' is-selected' : ''}`);
  rowWrap.dataset.net = info.net;

  const btn = el('button', 'row');
  btn.type = 'button';
  btn.setAttribute('aria-pressed', String(isSelected));
  btn.addEventListener('click', () => {
    if (renamingNet && renamingNet !== info.net) {
      renamingNet = null;
      renameError = '';
    }
    opts.onSelectNet(info.net);
  });

  const swatch = el('span', 'swatch');
  swatch.style.background = netColor(board, info.net);

  const factText =
    info.state === 'short' ? `touches ${info.shortedWith[0] ?? ''}`
    : info.state === 'open' ? `${info.missing.length} of ${info.pins.length} left`
    : `${info.pins.length} pins`;

  btn.append(swatch, el('span', 'row-label', info.net), el('span', 'row-fact', factText));
  rowWrap.append(btn);

  if (isSelected) {
    const more = el('div', 'row-more');
    const missingSet = new Set(info.missing);
    const stillToJoin = info.pins.filter(p => missingSet.has(p));
    const joined = info.pins.filter(p => !missingSet.has(p));
    const pinEdit = opts.canEditNets && opts.onRemovePin
      ? { netName: info.net, locked: Boolean(opts.locked), onRemovePin: opts.onRemovePin }
      : undefined;
    if (stillToJoin.length > 0) appendPinList(more, 'Still to join', stillToJoin, analysis.check.pinToNode, pinEdit);
    if (joined.length > 0) appendPinList(more, 'Joined', joined, analysis.check.pinToNode, pinEdit);
    if (info.shortedWith.length > 0) more.append(el('span', undefined, `Touches: ${info.shortedWith.join(', ')}`));

    if (opts.canEditNets) {
      const locked = Boolean(opts.locked);
      if (renamingNet === info.net) {
        const form = el('form', 'net-rename');
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'field';
        input.maxLength = 40;
        input.value = renameDraft;
        input.disabled = locked;
        input.setAttribute('aria-label', 'Connection name');
        input.addEventListener('input', () => { renameDraft = input.value; });
        input.addEventListener('keydown', e => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            renamingNet = null;
            renameError = '';
            renderNetsPanel(container, board, analysis, opts);
          }
        });
        const saveBtn = el('button', 'btn-primary', 'Save');
        saveBtn.type = 'submit';
        saveBtn.disabled = locked;
        const cancelBtn = el('button', 'btn-line', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          renamingNet = null;
          renameError = '';
          renderNetsPanel(container, board, analysis, opts);
        });
        const btnRow = el('div', 'row-actions');
        btnRow.append(saveBtn, cancelBtn);
        form.append(input, btnRow);
        if (renameError) form.append(el('span', 'net-rename-err', renameError));
        form.addEventListener('submit', e => {
          e.preventDefault();
          const res = opts.onRenameNet?.(info.net, input.value);
          if (!res) return;
          if (!res.ok) {
            renameError = res.message;
            renderNetsPanel(container, board, analysis, opts);
          } else {
            renamingNet = null;
            renameError = '';
          }
        });
        more.append(form);
        if (focusRenameInput) {
          focusRenameInput = false;
          queueMicrotask(() => { input.focus(); input.select(); });
        }
      } else {
        const actions = el('div', 'row-actions');
        const renameBtn = el('button', 'btn-line', 'Rename');
        renameBtn.type = 'button';
        renameBtn.dataset.action = 'rename-net';
        renameBtn.disabled = locked;
        renameBtn.addEventListener('click', () => {
          renamingNet = info.net;
          renameDraft = info.net;
          renameError = '';
          focusRenameInput = true;
          renderNetsPanel(container, board, analysis, opts);
        });
        const removeBtn = el('button', 'btn-line', 'Remove');
        removeBtn.type = 'button';
        removeBtn.dataset.action = 'remove-net';
        removeBtn.disabled = locked;
        removeBtn.addEventListener('click', () => {
          renamingNet = null;
          renameError = '';
          opts.onRemoveNet?.(info.net);
        });
        actions.append(renameBtn, removeBtn);
        more.append(actions);
      }
    }
    rowWrap.append(more);
  }
  return rowWrap;
}

function suggestButton(opts: NetsPanelOptions): HTMLButtonElement[] {
  if (!opts.suggest) return [];
  const busy = opts.suggest.busy;
  const btn = el('button', 'btn-line autowire-btn suggest-btn', busy ? 'Working on it' : 'Suggest connections');
  btn.type = 'button';
  btn.dataset.action = 'suggest';
  btn.disabled = busy;
  if (busy) btn.setAttribute('aria-busy', 'true');
  btn.addEventListener('click', opts.suggest.onClick);
  return [btn];
}

let shownSuggestion: Suggestion | null = null, suggestNotesOpen = false;
function renderSuggestion(container: HTMLElement, { s, onUse, onCancel }: NonNullable<NetsPanelOptions['suggestion']>) {
  const fresh = shownSuggestion !== s, prevScroll = fresh ? 0 : container.scrollTop;
  if (fresh) { shownSuggestion = s; suggestNotesOpen = false; }
  const list = (box: HTMLElement, items: string[]) => { box.append(...items.map(t => el('p', 'suggest-line', t))); return box; };
  const head = (box: HTMLElement, text: string) => { const h = el(box.tagName === 'DETAILS' ? 'summary' : 'div', 'section-head'); h.append(el('span', undefined, text)); box.append(h); return box; };
  const nodes: Node[] = [el('h2', 'panel-title', s.title)];
  if (s.warnings.length) nodes.push(list(head(el('section', 'section suggest-list suggest-warn'), 'Check first'), s.warnings));
  if (s.lines.length) nodes.push(list(el('section', 'section suggest-list'), s.lines));
  if (s.yours.length) nodes.push(list(head(el('section', 'section suggest-list'), 'You connect these'), s.yours));
  if (s.notes.length) {
    const notes = el('details', 'section suggest-list suggest-notes');
    notes.open = suggestNotesOpen;
    notes.addEventListener('toggle', () => { suggestNotesOpen = notes.open; });
    nodes.push(list(head(notes, `Notes (${s.notes.length})`), s.notes));
  }
  const src = el('p', 'panel-note suggest-src'), link = el('a', undefined, 'Hook-ups come from Perfwright.');
  link.href = `${import.meta.env.BASE_URL}licences.html`;
  link.target = '_blank';
  link.rel = 'noopener';
  src.append(link);
  const acts = el('div', 'panel-action suggest-actions');
  const btn = (cls: string, text: string, action: string, fn: () => void) => { const b = el('button', cls, text); b.type = 'button'; b.dataset.action = action; b.addEventListener('click', fn); acts.append(b); };
  if (s.count) btn('btn-primary', 'Use these', 'suggest-use', onUse);
  btn('btn-line', 'Cancel', 'suggest-cancel', onCancel);
  container.replaceChildren(...nodes, src, acts);
  container.scrollTop = prevScroll;
}

export function renderNetsPanel(container: HTMLElement, board: Board, analysis: Analysis, opts: NetsPanelOptions) {
  if (opts.suggestion) return renderSuggestion(container, opts.suggestion);
  const prevScroll = container.scrollTop;
  if (renamingNet && (!opts.canEditNets || !Object.hasOwn(board.nets, renamingNet) || opts.selectedNet !== renamingNet)) {
    renamingNet = null;
    renameError = '';
  }
  const infos = analysis.netStatus;
  if (Object.keys(board.nets).length === 0) {
    const emptyNodes: Node[] = opts.canEditNets
      ? [
          el('h2', 'panel-title', 'What should join what?'),
          el('p', 'panel-lead', 'Pick two pins. A dashed line shows what still needs a wire.'),
          ...suggestButton(opts).map(b => { const act = el('div', 'panel-action'); act.append(b); return act; }),
          ...buildConnectListWidget(container, board, analysis, opts),
        ]
      : [
          el('h2', 'panel-title', 'Nothing to connect yet'),
          el('p', 'panel-lead', 'Draw wires between pins. The app follows them.'),
        ];
    container.replaceChildren(...emptyNodes);
    container.scrollTop = prevScroll;
    return;
  }
  const shorted = infos.filter(i => i.state === 'short');
  const open = infos.filter(i => i.state === 'open');
  const done = infos.filter(i => i.state === 'ok');
  const todoCount = shorted.length + open.length;
  const wiresLeft = analysis.airwires.length;
  const lead = todoCount === 0
    ? 'Nothing left to join.'
    : wiresLeft === 1
      ? '1 wire to draw. Pick a name to see just that one.'
      : wiresLeft > 1
        ? `${wiresLeft} wires to draw. Pick a name to see just that one.`
        : 'Pick a name to see just that one.';

  const nodes: Node[] = [
    el(
      'h2',
      'panel-title',
      todoCount === 0 ? 'Everything is connected'
      : todoCount === 1 ? '1 connection to make'
      : `${todoCount} connections to make`,
    ),
    el('p', 'panel-lead', lead),
  ];

  const act = el('div', 'panel-action');
  act.append(...suggestButton(opts));
  if (opts.autowireBusy) {
    const btn = el('button', 'btn-line autowire-btn', 'Working on it');
    btn.type = 'button';
    btn.dataset.action = 'autowire';
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    act.append(btn);
  } else if (wiresLeft > 0 && opts.onAutowire) {
    const btn = el('button', 'btn-line autowire-btn', 'Wire it for me');
    btn.type = 'button';
    btn.dataset.action = 'autowire';
    btn.disabled = Boolean(opts.locked);
    btn.addEventListener('click', () => opts.onAutowire?.());
    act.append(btn);
  }
  if (act.firstChild) nodes.push(act);
  if (!opts.autowireBusy && !(wiresLeft > 0 && opts.onAutowire) && todoCount > 0 && shorted.length === 0) {
    const missingPartIds: string[] = [];
    for (const info of open) {
      for (const pinRef of info.missing) {
        const dot = pinRef.indexOf('.');
        const pid = dot > 0 ? pinRef.slice(0, dot) : '';
        if (pid && board.parts[pid]?.kind === 'onboard' && !opts.layout.placed[pid] && !missingPartIds.includes(pid)) {
          missingPartIds.push(pid);
        }
      }
    }
    if (missingPartIds.length > 0) {
      const labels = missingPartIds.map(id => board.parts[id].label);
      const joinedLabels = labels.length === 1
        ? labels[0]
        : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
      const note = el('p', 'panel-note', `Place ${joinedLabels} first.`);
      note.dataset.role = 'autowire-unplaced';
      nodes.push(note);
    }
  }

  if (opts.canEditNets) {
    nodes.push(...buildConnectListWidget(container, board, analysis, opts));
  }

  if (shorted.length > 0) {
    const sec = el('section', 'section');
    const head = el('div', 'section-head');
    head.append(el('span', undefined, 'Joined by mistake'));
    sec.append(head);
    for (const info of shorted) sec.append(makeNetRow(container, board, analysis, info, opts));
    nodes.push(sec);
  }

  if (open.length > 0) {
    const sec = el('section', 'section');
    for (const info of open) sec.append(makeNetRow(container, board, analysis, info, opts));
    nodes.push(sec);
  }

  if (done.length > 0) {
    const details = el('details', 'section');
    details.open = doneNetsOpen;
    const summary = el('summary', 'section-head');
    summary.append(el('span', undefined, `${done.length} done`));
    details.addEventListener('toggle', () => { doneNetsOpen = details.open; });
    details.append(summary);
    for (const info of done) details.append(makeNetRow(container, board, analysis, info, opts));
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
  container.scrollTop = prevScroll;
}

export interface ChecksPanelOptions {
  activeProblemIndex: number | null;
  locked?: boolean;
  empty?: boolean;
  onSelectProblem: (index: number) => void;
  onAddNet?: (addNet: { net: string | null; pins: string[] }) => void;
  onConfirmPin1?: (partId: string) => void;
  onSetPlated?: () => void;
}

function makeProblemItem(p: Problem, index: number, opts: ChecksPanelOptions): HTMLElement {
  const isActive = opts.activeProblemIndex === index;
  const btn = el('button', 'problem-row');
  btn.type = 'button';
  btn.setAttribute('aria-pressed', String(isActive));
  btn.addEventListener('click', () => opts.onSelectProblem(index));
  if (p.at) btn.append(el('span', 'mono', p.at));
  else btn.append(el('span', undefined, p.items.length ? p.items.join(', ') : p.code));
  btn.append(el('span', 'problem-text', p.text));
  if (isActive && p.addNet && opts.onAddNet) {
    const wrap = el('div', 'problem-wrap');
    const act = el('div', 'problem-actions');
    const addBtn = el('button', 'btn-line', 'Add it');
    addBtn.type = 'button';
    addBtn.dataset.action = 'add-net';
    addBtn.disabled = Boolean(opts.locked);
    addBtn.addEventListener('click', () => opts.onAddNet?.(p.addNet!));
    act.append(addBtn);
    wrap.append(btn, act);
    return wrap;
  }
  if (isActive && p.code === 'pin1' && p.refs.parts[0] && opts.onConfirmPin1) {
    const partId = p.refs.parts[0];
    const wrap = el('div', 'problem-wrap');
    const act = el('div', 'problem-actions');
    const confirmBtn = el('button', 'btn-line', 'Pin 1 checked on the real part');
    confirmBtn.type = 'button';
    confirmBtn.dataset.action = 'confirm-pin1';
    confirmBtn.disabled = Boolean(opts.locked);
    confirmBtn.addEventListener('click', () => opts.onConfirmPin1?.(partId));
    act.append(confirmBtn);
    wrap.append(btn, act);
    return wrap;
  }
  if (isActive && p.code === 'plated-hole' && opts.onSetPlated) {
    const wrap = el('div', 'problem-wrap'), act = el('div', 'problem-actions');
    const platedBtn = el('button', 'btn-line', 'My board has plated holes');
    platedBtn.type = 'button'; platedBtn.dataset.action = 'set-plated'; platedBtn.disabled = Boolean(opts.locked);
    platedBtn.addEventListener('click', () => opts.onSetPlated?.());
    act.append(platedBtn); wrap.append(btn, act);
    return wrap;
  }
  return btn;
}

function makeProblemGroup(
  g: { code: string; level: Problem['level']; items: { problem: Problem; index: number }[] },
  opts: ChecksPanelOptions,
): HTMLDetailsElement {
  const details = el('details', g.level === 'error' ? 'is-error' : 'is-warn');
  const defaultOpen = g.level === 'error' && g.items.length <= 4;
  const initialOpen = rememberedGroupOpen.get(g.code) ?? defaultOpen;
  details.open = initialOpen;
  let lastOpen = initialOpen;

  const summary = el('summary', 'group-summary');
  summary.title = g.code;
  summary.append(
    el('span', 'row-label', problemTitle(g.code)),
    el('span', 'group-count', String(g.items.length)),
  );
  summary.addEventListener('click', () => {
    const nextOpen = !details.open;
    lastOpen = nextOpen;
    rememberedGroupOpen.set(g.code, nextOpen);
  });
  details.addEventListener('toggle', () => {
    if (details.open === lastOpen) return;
    lastOpen = details.open;
    rememberedGroupOpen.set(g.code, details.open);
  });

  details.append(summary);
  for (const item of g.items) details.append(makeProblemItem(item.problem, item.index, opts));
  return details;
}

export function renderChecksPanel(container: HTMLElement, analysis: Analysis, opts: ChecksPanelOptions) {
  const prevScroll = container.scrollTop;
  // ponytail: solder-first notes Build already orders stay in Build; Check keeps only ones the order misses.
  const shown = analysis.problems.map((problem, index) => ({ problem, index })).filter(({ problem: p }) => p.code !== 'solder-first' || p.level === 'error' || !orderedByBuild(p, analysis.order.steps));
  const errCount = shown.filter(({ problem: p }) => p.level === 'error').length;
  const warnCount = shown.length - errCount;
  if (opts.empty) {
    container.replaceChildren(el('h2', 'panel-title', 'Nothing to check yet'));
    return;
  }

  const nodes: Node[] = [
    el(
      'h2',
      'panel-title',
      errCount === 0 ? 'Nothing to fix'
      : errCount === 1 ? '1 thing to fix'
      : `${errCount} things to fix`,
    ),
    el(
      'p',
      'panel-lead',
      errCount > 0 ? 'Pick one to see it on the board.'
      : warnCount > 0 ? 'Read the notes below, then build.'
      : 'Ready to build.',
    ),
  ];

  const byCode = new Map<string, { code: string; level: Problem['level']; items: { problem: Problem; index: number }[] }>();
  shown.forEach(({ problem: p, index: i }) => {
    let g = byCode.get(p.code);
    if (!g) {
      g = { code: p.code, level: p.level, items: [] };
      byCode.set(p.code, g);
    } else if (p.level === 'error') {
      g.level = 'error';
    }
    g.items.push({ problem: p, index: i });
  });

  const groups = [...byCode.values()];
  const errGroups = groups.filter(g => g.level === 'error');
  const warnGroups = groups.filter(g => g.level !== 'error');

  if (errGroups.length > 0) {
    const sec = el('section', 'section');
    for (const g of errGroups) sec.append(makeProblemGroup(g, opts));
    nodes.push(sec);
  }

  if (warnGroups.length > 0) {
    const sec = el('section', 'section');
    const head = el('div', 'section-head');
    head.append(el('span', undefined, 'Good to know'));
    sec.append(head);
    for (const g of warnGroups) sec.append(makeProblemGroup(g, opts));
    nodes.push(sec);
  }

  container.replaceChildren(...nodes);
  container.scrollTop = prevScroll;
}
