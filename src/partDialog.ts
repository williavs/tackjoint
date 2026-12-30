import {
  type CustomPartSpec,
  type PartEditImpact,
  type Project,
  buildCustomPart,
  dedupePinNames,
  editPartImpact,
  onboardPinSlots,
  onboardPinTableRows,
  parsePartForForm,
  pickPartColor,
} from './core/project.ts';
import { DEFAULTS, partX } from './core/extras.ts';
import { MAX_PBM_BYTES, base64ToBytes, bytesToBase64, decodePbm, fitPartModel } from './core/pbm.ts';
import type { Part, PartModel } from './core/types.ts';
import { bakeStepInWorker } from './stepCache.ts';

export interface OpenPartDialogOptions {
  dialogEl: HTMLDialogElement;
  project: Project;
  editPartId?: string;
  initialName?: string;
  onBackToList?: () => void;
  onSave: (part: Part, editPartId?: string) => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function makeCloseIcon(): SVGSVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
  svg.append(svgEl('path', { d: 'M6 6l12 12M18 6 6 18' }));
  return svg;
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseOptionalMm(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : null;
}

function buildPreviewSvg(spec: CustomPartSpec, color: string): SVGSVGElement {
  const svg = svgEl('svg', { class: 'part-preview-svg', role: 'img', 'aria-label': 'Part face preview' });
  if (spec.where === 'offboard') {
    const n = Math.max(1, Math.min(40, spec.pinsPerRow));
    const names = dedupePinNames(Array.from({ length: n }, (_, i) => spec.pinNames[i] ?? String(i + 1)));
    const rowStep = 22;
    const bodyH = Math.max(44, n * rowStep + 18);
    const bodyW = 96;
    const leadLen = 36;
    const pad = 16;
    const vw = pad * 2 + bodyW + leadLen + 70;
    const vh = pad * 2 + bodyH;
    svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
    const bx = pad + leadLen + 60;
    const by = pad;
    svg.append(svgEl('rect', { x: bx, y: by, width: bodyW, height: bodyH, rx: 6, fill: '#2d353c', stroke: '#7b8794', 'stroke-width': 1.5 }));
    for (let i = 0; i < n; i++) {
      const cy = by + 18 + i * rowStep;
      svg.append(svgEl('line', { x1: bx - leadLen, y1: cy, x2: bx, y2: cy, stroke: '#676b68', 'stroke-width': 2.2 }));
      svg.append(svgEl('circle', { cx: bx - leadLen, cy, r: 4, fill: i === 0 ? '#4ecdc4' : '#d4a45a', stroke: '#23282a', 'stroke-width': 1 }));
      const txt = svgEl('text', {
        x: bx - leadLen - 8, y: cy + 4, 'text-anchor': 'end',
        fill: '#23282a', 'font-size': 11, 'font-family': 'var(--mono)',
      });
      txt.textContent = names[i].slice(0, 10);
      svg.append(txt);
    }
    return svg;
  }

  const n = Math.max(1, Math.min(40, spec.pinsPerRow));
  const apart = spec.twoRows ? Math.max(1, Math.min(20, spec.rowsApart)) : 0;
  const slots = onboardPinSlots(n, spec.twoRows, apart, spec.bothDown);
  const names = dedupePinNames(
    slots.map((s, i) => spec.pinNames[i] ?? String(s.pinNum)),
    slots.map(s => s.pinNum),
  );
  const holesW = spec.twoRows ? apart + 1 : 1;
  const holesH = n;
  const pitchPx = n > 16 ? 14 : n > 10 ? 18 : 22;
  const colStepPx = Math.min(pitchPx, apart > 8 ? Math.max(10, 140 / apart) : pitchPx);
  const spanX = spec.twoRows ? apart * colStepPx : 0;
  const spanY = (holesH - 1) * pitchPx;

  const wMm = spec.widthMm ?? holesW * 2.54;
  const lMm = spec.lengthMm ?? holesH * 2.54;
  const bodyW = Math.max(spanX + 26, Math.min(spanX + 64, (wMm / (holesW * 2.54)) * (spanX + 26)));
  const bodyH = Math.max(spanY + 26, Math.min(spanY + 64, (lMm / (holesH * 2.54)) * (spanY + 26)));

  const labelMargin = 66;
  const padY = 20;
  const vw = bodyW + labelMargin * 2;
  const vh = bodyH + padY * 2;
  svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);

  const cx = vw / 2;
  const cy = vh / 2;
  const bx = cx - bodyW / 2;
  const by = cy - bodyH / 2;

  svg.append(svgEl('rect', { x: bx, y: by, width: bodyW, height: bodyH, rx: 5, fill: color, stroke: '#101417', 'stroke-width': 1.5 }));
  // Top orientation notch
  if (spec.twoRows) svg.append(svgEl('path', {
    d: `M ${cx - 7} ${by} A 7 7 0 0 0 ${cx + 7} ${by}`,
    fill: 'none', stroke: 'rgba(255,255,255,0.45)', 'stroke-width': 1.5,
  }));

  const pinStartX = cx - spanX / 2;
  const pinStartY = cy - spanY / 2;
  const pinR = n > 16 ? 3.5 : 4.5;

  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const px = pinStartX + (s.sideCol === 1 ? spanX : 0);
    const py = pinStartY + s.row * pitchPx;
    const isPin1 = i === 0;
    if (isPin1) {
      svg.append(svgEl('circle', { cx: px, cy: py, r: pinR + 3, fill: 'none', stroke: '#4ecdc4', 'stroke-width': 2 }));
    }
    svg.append(svgEl('circle', {
      cx: px, cy: py, r: pinR,
      fill: isPin1 ? '#4ecdc4' : '#d4a45a',
      stroke: '#101417', 'stroke-width': 1,
    }));
    const onRight = spec.twoRows && s.sideCol === 1;
    const tx = onRight ? bx + bodyW + 8 : bx - 8;
    const txt = svgEl('text', {
      x: tx, y: py + 3.5,
      'text-anchor': onRight ? 'start' : 'end',
      fill: isPin1 ? '#25847e' : '#23282a',
      'font-size': n > 18 ? 9.5 : 11,
      'font-weight': isPin1 ? '600' : '400',
      'font-family': 'var(--mono)',
    });
    txt.textContent = names[i].slice(0, 10);
    svg.append(txt);
  }

  return svg;
}

function formatImpactWarning(impact: PartEditImpact): string | null {
  const lines: string[] = [];
  if (impact.deletedWireIds.length > 0) {
    const n = impact.deletedWireIds.length;
    lines.push(`${n} ${n === 1 ? 'wire ends' : 'wires end'} on pins you removed. ${n === 1 ? 'It' : 'They'} will be deleted.`);
  }
  if (impact.affectedNets.length > 0) {
    const n = impact.affectedNets.length;
    lines.push(`${n} ${n === 1 ? 'connection uses' : 'connections use'} pins you removed and will be updated.`);
  }
  if (impact.unplacedBecauseOob) {
    lines.push('This part will be taken off the board because it no longer fits where it was.');
  }
  return lines.length > 0 ? lines.join(' ') : null;
}

export function openPartDialog(opts: OpenPartDialogOptions) {
  const { dialogEl, project, editPartId, onSave } = opts;
  const existing = editPartId ? project.parts[editPartId] : undefined;
  const isEdit = Boolean(existing);
  const color = existing?.kind === 'onboard' && existing.color ? existing.color : pickPartColor(project.parts);

  const spec: CustomPartSpec = existing
    ? parsePartForForm(existing)
    : {
        name: (opts.initialName ?? '').trim().slice(0, 120),
        where: 'onboard',
        twoRows: false,
        pinsPerRow: 4,
        rowsApart: 3,
        bothDown: false,
        pinNames: ['1', '2', '3', '4'],
        lengthMm: null,
        widthMm: null,
        heightMm: null,
        onHeader: false,
        color,
      };

  // Track which logical slots still hold an untouched default number so switching DIP/downwards renumbers them cleanly
  const isDefaultNum = (v: string, pinNum: number) => v.trim() === '' || v.trim() === String(pinNum);
  let pendingConfirm = false;
  let attachedModel: PartModel | null = existing?.model ? structuredClone(existing.model) : null;
  let modelPbmBytes: Uint8Array | null = null;

  dialogEl.replaceChildren();
  dialogEl.className = 'part-form-dialog';

  // Header bar (inside left column)
  const head = document.createElement('div');
  head.className = 'pick-find';
  const heading = document.createElement('h2');
  heading.className = 'part-dialog-title';
  heading.textContent = isEdit ? 'Edit part' : 'Make your own part';
  const headRight = document.createElement('div');
  headRight.className = 'part-head-actions';
  if (!isEdit && opts.onBackToList) {
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn-line part-back-btn';
    backBtn.textContent = 'Back to the list';
    backBtn.addEventListener('click', () => opts.onBackToList?.());
    headRight.append(backBtn);
  }
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn-icon pick-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.append(makeCloseIcon());
  closeBtn.addEventListener('click', () => dialogEl.close());
  headRight.append(closeBtn);
  head.append(heading, headRight);

  // Left scrolling form body
  const formWrap = document.createElement('div');
  formWrap.className = 'part-form';

  const makeRow = (labelText: string, control: HTMLElement) => {
    const g = document.createElement('div');
    g.className = 'part-field';
    const lbl = document.createElement('label');
    lbl.className = 'part-label';
    lbl.textContent = labelText;
    if (control instanceof HTMLInputElement && control.id) lbl.htmlFor = control.id;
    g.append(lbl, control);
    return g;
  };

  // Name
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.id = 'pf-name';
  nameInput.className = 'field';
  nameInput.placeholder = 'ESP32 SuperMini';
  nameInput.maxLength = 120;
  nameInput.value = spec.name;

  // Where segmented control
  const whereSeg = document.createElement('div');
  whereSeg.className = 'seg part-seg';
  whereSeg.setAttribute('role', 'group');
  whereSeg.setAttribute('aria-label', 'Where');
  const onBoardBtn = document.createElement('button');
  onBoardBtn.type = 'button';
  onBoardBtn.textContent = 'On the board';
  const offBoardBtn = document.createElement('button');
  offBoardBtn.type = 'button';
  offBoardBtn.textContent = 'Off the board, on leads';
  whereSeg.append(onBoardBtn, offBoardBtn);

  // Onboard controls container
  const onboardWrap = document.createElement('div');
  onboardWrap.className = 'part-group';

  const rowsSeg = document.createElement('div');
  rowsSeg.className = 'seg part-seg';
  rowsSeg.setAttribute('role', 'group');
  rowsSeg.setAttribute('aria-label', 'Pins');
  const oneRowBtn = document.createElement('button');
  oneRowBtn.type = 'button';
  oneRowBtn.textContent = 'One row';
  const twoRowsBtn = document.createElement('button');
  twoRowsBtn.type = 'button';
  twoRowsBtn.textContent = 'Two rows';
  rowsSeg.append(oneRowBtn, twoRowsBtn);

  const countRow = document.createElement('div');
  countRow.className = 'part-grid-2';

  const pinsCountInput = document.createElement('input');
  pinsCountInput.type = 'number';
  pinsCountInput.id = 'pf-pins-count';
  pinsCountInput.className = 'field';
  pinsCountInput.min = '1';
  pinsCountInput.max = '40';
  pinsCountInput.step = '1';
  pinsCountInput.inputMode = 'numeric';
  pinsCountInput.value = String(spec.pinsPerRow);

  const apartInput = document.createElement('input');
  apartInput.type = 'number';
  apartInput.id = 'pf-rows-apart';
  apartInput.className = 'field';
  apartInput.min = '1';
  apartInput.max = '20';
  apartInput.step = '1';
  apartInput.inputMode = 'numeric';
  apartInput.value = String(spec.rowsApart);

  const pinsCountField = makeRow('Pins in a row', pinsCountInput);
  const apartField = makeRow('Rows apart (holes)', apartInput);
  countRow.append(pinsCountField, apartField);

  const bothDownLbl = document.createElement('label');
  bothDownLbl.className = 'check-line';
  const bothDownCb = document.createElement('input');
  bothDownCb.type = 'checkbox';
  bothDownCb.checked = spec.bothDown;
  bothDownLbl.append(bothDownCb, document.createTextNode('Count both rows downwards'));

  // Offboard count
  const offboardWrap = document.createElement('div');
  offboardWrap.className = 'part-group';
  const leadsCountInput = document.createElement('input');
  leadsCountInput.type = 'number';
  leadsCountInput.id = 'pf-leads-count';
  leadsCountInput.className = 'field';
  leadsCountInput.min = '1';
  leadsCountInput.max = '40';
  leadsCountInput.step = '1';
  leadsCountInput.inputMode = 'numeric';
  leadsCountInput.value = String(spec.pinsPerRow);
  offboardWrap.append(makeRow('How many leads', leadsCountInput));

  // Pin names table
  const pinTableSection = document.createElement('div');
  pinTableSection.className = 'part-field';
  const pinTableLbl = document.createElement('div');
  pinTableLbl.className = 'part-label';
  pinTableLbl.textContent = 'Pin names';
  const pinTableHost = document.createElement('div');
  pinTableHost.className = 'pin-table';
  pinTableSection.append(pinTableLbl, pinTableHost);

  // Optional body size + header checkbox (onboard only)
  const sizeSection = document.createElement('div');
  sizeSection.className = 'part-group';
  const sizeLbl = document.createElement('div');
  sizeLbl.className = 'part-label';
  sizeLbl.textContent = 'Body size in mm (optional)';
  const sizeGrid = document.createElement('div');
  sizeGrid.className = 'part-grid-3';

  const makeSizeInp = (label: string, id: string, val: number | null) => {
    const w = document.createElement('label');
    w.className = 'part-sub-field';
    const sp = document.createElement('span');
    sp.textContent = label;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.id = id;
    inp.className = 'field';
    inp.step = '0.1';
    inp.min = '0.1';
    inp.max = '1000';
    inp.placeholder = 'Auto';
    inp.inputMode = 'decimal';
    if (val !== null) inp.value = String(val);
    w.append(sp, inp);
    return { w, inp };
  };
  const lenField = makeSizeInp('Length', 'pf-len', spec.lengthMm);
  const widField = makeSizeInp('Width', 'pf-wid', spec.widthMm);
  const hgtField = makeSizeInp('Height', 'pf-hgt', spec.heightMm);
  sizeGrid.append(lenField.w, widField.w, hgtField.w);

  const headerLbl = document.createElement('label');
  headerLbl.className = 'check-line';
  const headerCb = document.createElement('input');
  headerCb.type = 'checkbox';
  headerCb.checked = spec.onHeader;
  headerLbl.append(headerCb, document.createTextNode('Stands on a header'));

  const modelField = Object.assign(document.createElement('div'), { className: 'part-field' });
  const modelRow = Object.assign(document.createElement('div'), { className: 'model-strip' });
  const modelInp = Object.assign(document.createElement('input'), { type: 'file', accept: '.step,.stp,.glb,.gltf', hidden: true });
  modelInp.dataset.action = 'dialog-model-file';
  const modelPickBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Use my 3D model' });
  const modelRmBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Remove model', hidden: !attachedModel });
  const modelNote = Object.assign(document.createElement('span'), { className: 'dim', textContent: attachedModel?.name ?? '' });
  modelPickBtn.addEventListener('click', () => modelInp.click());
  modelRmBtn.addEventListener('click', () => { clearConfirm(); attachedModel = null; modelPbmBytes = null; modelRmBtn.hidden = true; modelNote.textContent = ''; });
  modelInp.addEventListener('change', () => {
    const file = modelInp.files?.[0]; modelInp.value = '';
    if (!file) return;
    clearConfirm(); modelPickBtn.disabled = true; modelNote.textContent = 'Reading model...';
    file.arrayBuffer().then(bakeStepInWorker).then(({ pbm }) => {
      const dec = decodePbm(pbm);
      if (!dec) throw new Error('This file could not be read as a 3D model.');
      const fit = fitPartModel(dec, [0, 0, 0], buildCustomPart(spec), project.board.pitch_mm);
      attachedModel = { name: file.name.slice(0, 120), pbm: bytesToBase64(pbm), offset: fit.offset, rotate: fit.rotate, fit: fit.fit };
      modelPbmBytes = pbm;
      [spec.widthMm, spec.lengthMm, spec.heightMm] = fit.size_mm;
      widField.inp.value = String(fit.size_mm[0]); lenField.inp.value = String(fit.size_mm[1]); hgtField.inp.value = String(fit.size_mm[2]);
      modelRmBtn.hidden = false; modelNote.textContent = attachedModel.name; updatePreview();
    }).catch(err => { modelNote.textContent = err instanceof Error ? err.message : 'This file could not be read as a 3D model.'; })
      .finally(() => { modelPickBtn.disabled = false; });
  });
  modelRow.append(modelInp, modelPickBtn, modelRmBtn);
  modelField.append(Object.assign(document.createElement('div'), { className: 'part-label', textContent: '3D model (optional)' }), modelRow, modelNote);
  sizeSection.append(sizeLbl, sizeGrid, headerLbl, modelField);

  onboardWrap.append(makeRow('Pins', rowsSeg), countRow, bothDownLbl);
  formWrap.append(makeRow('Name', nameInput), makeRow('Where', whereSeg), onboardWrap, offboardWrap, pinTableSection, sizeSection);

  // Right preview + actions column (.pick-look)
  const look = document.createElement('div');
  look.className = 'pick-look';
  const stage = document.createElement('div');
  stage.className = 'pick-stage';
  const about = document.createElement('div');
  about.className = 'pick-about';
  const aboutTitle = document.createElement('h2');
  const aboutSize = document.createElement('span');
  aboutSize.className = 'dim';
  const aboutHint = document.createElement('p');
  aboutHint.className = 'part-face-hint';
  aboutHint.textContent = 'Hold the part with this face towards you. Pin names must match what is printed on it.';
  const warnBox = document.createElement('div');
  warnBox.className = 'pick-pins is-missing';
  warnBox.hidden = true;
  about.append(aboutTitle, aboutSize, aboutHint, warnBox);

  const act = document.createElement('div');
  act.className = 'pick-act';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-line';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => dialogEl.close());
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn-primary';
  saveBtn.textContent = isEdit ? 'Save' : 'Add';
  act.append(cancelBtn, saveBtn);

  look.append(stage, about, act);
  dialogEl.append(head, formWrap, look);

  const clearConfirm = () => {
    pendingConfirm = false;
    warnBox.hidden = true;
    warnBox.textContent = '';
    saveBtn.textContent = isEdit ? 'Save' : 'Add';
  };

  function totalPinCount(): number {
    return spec.where === 'offboard' ? spec.pinsPerRow : spec.pinsPerRow * (spec.twoRows ? 2 : 1);
  }

  function ensurePinNameLength() {
    const total = totalPinCount();
    while (spec.pinNames.length < total) spec.pinNames.push(String(spec.pinNames.length + 1));
    if (spec.pinNames.length > total) spec.pinNames.length = total;
  }

  const pinInputs = new Map<number, HTMLInputElement>();

  function applyDedupeToFields() {
    ensurePinNameLength();
    const deduped = dedupePinNames(spec.pinNames);
    spec.pinNames = deduped;
    for (let i = 0; i < deduped.length; i++) {
      const inp = pinInputs.get(i);
      if (inp && inp.value !== deduped[i]) inp.value = deduped[i];
    }
  }

  function updatePreview() {
    aboutTitle.textContent = spec.name.trim() || (isEdit ? 'Edit part' : 'New part');
    if (spec.where === 'offboard') {
      aboutSize.textContent = `${spec.pinsPerRow} ${spec.pinsPerRow === 1 ? 'lead' : 'leads'}`;
    } else {
      const holesW = spec.twoRows ? spec.rowsApart + 1 : 1;
      const holesH = spec.pinsPerRow;
      const w = spec.widthMm ?? Math.round(holesW * 2.54 * 10) / 10;
      const l = spec.lengthMm ?? Math.round(holesH * 2.54 * 10) / 10;
      const h = spec.heightMm ?? DEFAULTS.height_mm;
      const allMeasured = spec.widthMm !== null && spec.lengthMm !== null && spec.heightMm !== null;
      aboutSize.textContent = `${w} x ${l} x ${h} mm${allMeasured ? '' : ' (guess)'}`;
    }
    stage.replaceChildren(buildPreviewSvg(spec, color));
  }

  function makePinInput(logicalIndex: number, pinNum: number): HTMLInputElement {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'field pin-input';
    inp.value = spec.pinNames[logicalIndex] ?? String(pinNum);
    inp.maxLength = 64;
    inp.dataset.pinIndex = String(logicalIndex);
    inp.setAttribute('aria-label', `Pin ${pinNum}`);

    inp.addEventListener('input', () => {
      clearConfirm();
      spec.pinNames[logicalIndex] = inp.value;
      updatePreview();
    });
    inp.addEventListener('change', () => {
      clearConfirm();
      spec.pinNames[logicalIndex] = inp.value;
      applyDedupeToFields();
      updatePreview();
    });
    inp.addEventListener('blur', () => {
      spec.pinNames[logicalIndex] = inp.value;
      applyDedupeToFields();
      updatePreview();
    });
    inp.addEventListener('paste', e => {
      const raw = e.clipboardData?.getData('text') ?? '';
      const parts = raw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
      if (parts.length <= 1) return;
      e.preventDefault();
      clearConfirm();
      const total = totalPinCount();
      for (let k = 0; k < parts.length && logicalIndex + k < total; k++) {
        spec.pinNames[logicalIndex + k] = parts[k];
      }
      applyDedupeToFields();
      updatePreview();
    });

    pinInputs.set(logicalIndex, inp);
    return inp;
  }

  function renderPinTable() {
    ensurePinNameLength();
    pinInputs.clear();
    pinTableHost.replaceChildren();
    pinTableLbl.textContent = spec.where === 'offboard' ? 'Lead names' : 'Pin names';

    if (spec.where === 'offboard') {
      pinTableHost.className = 'pin-table is-single';
      for (let i = 0; i < spec.pinsPerRow; i++) {
        const cell = document.createElement('div');
        cell.className = 'pin-cell';
        const num = document.createElement('span');
        num.className = 'pin-num mono';
        num.textContent = String(i + 1);
        cell.append(num, makePinInput(i, i + 1));
        pinTableHost.append(cell);
      }
      return;
    }

    if (!spec.twoRows) {
      pinTableHost.className = 'pin-table is-single';
      for (let r = 0; r < spec.pinsPerRow; r++) {
        const cell = document.createElement('div');
        cell.className = 'pin-cell';
        const num = document.createElement('span');
        num.className = 'pin-num mono';
        num.textContent = String(r + 1);
        cell.append(num, makePinInput(r, r + 1));
        pinTableHost.append(cell);
      }
      return;
    }

    pinTableHost.className = 'pin-table is-double';
    const tableRows = onboardPinTableRows(spec.pinsPerRow, true, spec.rowsApart, spec.bothDown);
    for (const [leftSlot, rightSlot] of tableRows) {
      const rowEl = document.createElement('div');
      rowEl.className = 'pin-row-pair';

      const leftCell = document.createElement('div');
      leftCell.className = 'pin-cell';
      const lNum = document.createElement('span');
      lNum.className = 'pin-num mono';
      lNum.textContent = String(leftSlot.pinNum);
      leftCell.append(lNum, makePinInput(leftSlot.pinNum - 1, leftSlot.pinNum));

      const rightCell = document.createElement('div');
      rightCell.className = 'pin-cell is-right';
      const rNum = document.createElement('span');
      rNum.className = 'pin-num mono';
      rNum.textContent = String(rightSlot.pinNum);
      rightCell.append(makePinInput(rightSlot.pinNum - 1, rightSlot.pinNum), rNum);

      rowEl.append(leftCell, rightCell);
      pinTableHost.append(rowEl);
    }
  }

  function syncModeVisibility() {
    const isOnboard = spec.where === 'onboard';
    onBoardBtn.setAttribute('aria-pressed', String(isOnboard));
    offBoardBtn.setAttribute('aria-pressed', String(!isOnboard));
    onboardWrap.hidden = !isOnboard;
    sizeSection.hidden = !isOnboard;
    offboardWrap.hidden = isOnboard;
    oneRowBtn.setAttribute('aria-pressed', String(!spec.twoRows));
    twoRowsBtn.setAttribute('aria-pressed', String(spec.twoRows));
    apartField.hidden = !spec.twoRows;
    bothDownLbl.hidden = !spec.twoRows;
  }

  nameInput.addEventListener('input', () => {
    clearConfirm();
    spec.name = nameInput.value;
    updatePreview();
  });

  onBoardBtn.addEventListener('click', () => {
    if (spec.where === 'onboard') return;
    clearConfirm();
    spec.where = 'onboard';
    pinsCountInput.value = String(spec.pinsPerRow);
    syncModeVisibility();
    renderPinTable();
    updatePreview();
  });

  offBoardBtn.addEventListener('click', () => {
    if (spec.where === 'offboard') return;
    clearConfirm();
    spec.where = 'offboard';
    leadsCountInput.value = String(spec.pinsPerRow);
    syncModeVisibility();
    renderPinTable();
    updatePreview();
  });

  oneRowBtn.addEventListener('click', () => {
    if (!spec.twoRows) return;
    clearConfirm();
    spec.twoRows = false;
    syncModeVisibility();
    renderPinTable();
    updatePreview();
  });

  twoRowsBtn.addEventListener('click', () => {
    if (spec.twoRows) return;
    clearConfirm();
    spec.twoRows = true;
    syncModeVisibility();
    renderPinTable();
    updatePreview();
  });

  pinsCountInput.addEventListener('input', () => {
    clearConfirm();
    spec.pinsPerRow = clampInt(pinsCountInput.value, 1, 40, spec.pinsPerRow);
    renderPinTable();
    updatePreview();
  });

  leadsCountInput.addEventListener('input', () => {
    clearConfirm();
    spec.pinsPerRow = clampInt(leadsCountInput.value, 1, 40, spec.pinsPerRow);
    renderPinTable();
    updatePreview();
  });

  apartInput.addEventListener('input', () => {
    clearConfirm();
    spec.rowsApart = clampInt(apartInput.value, 1, 20, spec.rowsApart);
    updatePreview();
  });

  bothDownCb.addEventListener('change', () => {
    clearConfirm();
    const prevSlots = onboardPinSlots(spec.pinsPerRow, true, spec.rowsApart, spec.bothDown);
    const prevRightByRow = new Map<number, { name: string; wasDefault: boolean }>();
    for (const s of prevSlots) {
      if (s.sideCol === 1) {
        const cur = spec.pinNames[s.pinNum - 1] ?? String(s.pinNum);
        prevRightByRow.set(s.row, { name: cur, wasDefault: isDefaultNum(cur, s.pinNum) });
      }
    }
    spec.bothDown = bothDownCb.checked;
    const nextSlots = onboardPinSlots(spec.pinsPerRow, true, spec.rowsApart, spec.bothDown);
    for (const s of nextSlots) {
      if (s.sideCol === 1) {
        const old = prevRightByRow.get(s.row);
        spec.pinNames[s.pinNum - 1] = old && !old.wasDefault ? old.name : String(s.pinNum);
      }
    }
    renderPinTable();
    updatePreview();
  });

  for (const [field, key] of [[lenField.inp, 'lengthMm'], [widField.inp, 'widthMm'], [hgtField.inp, 'heightMm']] as const) {
    field.addEventListener('input', () => {
      clearConfirm();
      spec[key] = parseOptionalMm(field.value);
      updatePreview();
    });
  }

  headerCb.addEventListener('change', () => {
    clearConfirm();
    spec.onHeader = headerCb.checked;
  });

  saveBtn.addEventListener('click', () => {
    const trimmedName = nameInput.value.trim();
    if (!trimmedName) {
      warnBox.textContent = 'Enter a name for this part.';
      warnBox.hidden = false;
      nameInput.focus();
      return;
    }
    spec.name = trimmedName;
    spec.pinsPerRow = clampInt(
      spec.where === 'offboard' ? leadsCountInput.value : pinsCountInput.value,
      1, 40, spec.pinsPerRow,
    );
    spec.rowsApart = clampInt(apartInput.value, 1, 20, spec.rowsApart);
    spec.lengthMm = parseOptionalMm(lenField.inp.value);
    spec.widthMm = parseOptionalMm(widField.inp.value);
    spec.heightMm = parseOptionalMm(hgtField.inp.value);
    spec.onHeader = headerCb.checked;
    spec.color = color;
    applyDedupeToFields();

    const built = buildCustomPart(spec);
    if (attachedModel && built.kind === 'onboard') {
      const raw = modelPbmBytes ?? base64ToBytes(attachedModel.pbm, MAX_PBM_BYTES), dec = raw ? decodePbm(raw) : null;
      const fit = dec ? fitPartModel(dec, attachedModel.rotate, built, project.board.pitch_mm, [0, 0, 0], attachedModel.fit) : null;
      built.model = fit && modelPbmBytes ? { ...attachedModel, offset: fit.offset, rotate: fit.rotate, fit: fit.fit } : attachedModel;
      if (fit) { partX(built).pin1_at_mm = fit.pin1_at_mm; delete partX(built).guess; }
    }
    if (isEdit && editPartId && !pendingConfirm) {
      const impact = editPartImpact(project, editPartId, built);
      const msg = formatImpactWarning(impact);
      if (msg) {
        warnBox.textContent = msg;
        warnBox.hidden = false;
        saveBtn.textContent = 'Save and update';
        pendingConfirm = true;
        return;
      }
    }
    dialogEl.close();
    onSave(built, editPartId);
  });

  // Backdrop click to close (ignore drag-out)
  const isBackdrop = (e: MouseEvent) => {
    if (e.target !== dialogEl) return false;
    const r = dialogEl.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let downOnBackdrop = false;
  dialogEl.onpointerdown = e => { downOnBackdrop = isBackdrop(e); };
  dialogEl.onclick = e => {
    const shouldClose = downOnBackdrop && isBackdrop(e);
    downOnBackdrop = false;
    if (shouldClose) dialogEl.close();
  };

  syncModeVisibility();
  renderPinTable();
  updatePreview();
  if (!dialogEl.open) dialogEl.showModal();
  formWrap.scrollTop = 0;
  if (!window.matchMedia('(pointer: coarse)').matches) nameInput.focus({ preventScroll: true });   // on a phone the keyboard would cover the form
}
