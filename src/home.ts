import {
  BOARD_PRESETS,
  MAX_BOARD_HOLES,
  MIN_BOARD_HOLES,
  type Project,
  boardToProject,
  createProject,
  makeBoardGeom,
  nextBoardName,
} from './core/project.ts';
import { WORKSPACE_FORMAT } from './core/workspace.ts';
import {
  SAMPLE_BOARD_NAME,
  SAMPLE_LABEL,
  type StoredBoardEntry,
  copyProject,
  deleteProject,
  describeStorageTarget,
  exportProjectText,
  generateProjectId,
  importProjectObject,
  importWorkspaceObject,
  isSampleOpened,
  listStoredBoards,
  renameProject,
  safeFileName,
  saveProject,
  setLastOpened,
} from './store.ts';
import { download } from './edit.ts';
import { ownerLinks } from './brand.ts';

export interface HomeOpenOptions {
  canClose: boolean;
  currentProjectId?: string | null;
  notice?: string | null;
  onClose?: () => void;
  onRenamedCurrent?: (name: string) => void;
  onDeletedCurrent?: () => void;
  onImportLayout?: (parsed: unknown, fileName: string) => boolean;
  onOpenStorage?: (refreshHome: () => void) => void;
  fetchSampleProject: () => Promise<Project>;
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

function navToProject(id: string, extra = '') {
  setLastOpened({ kind: 'project', id });
  const u = new URL(location.href);
  u.search = `?p=${encodeURIComponent(id)}${extra}`;
  location.href = u.toString();
}

function navToSample() {
  setLastOpened({ kind: 'sample', name: SAMPLE_BOARD_NAME });
  const u = new URL(location.href);
  u.search = `?board=${encodeURIComponent(SAMPLE_BOARD_NAME)}`;
  location.href = u.toString();
}

export interface ExampleEntry {
  slug: string; title: string; blurb: string; board: string; file: string;
  code: 'micropython' | 'arduino' | 'firmware'; firmware?: string; firmwareName?: string; press?: string[];
}

let examplesCache: Promise<ExampleEntry[]> | null = null;

function parseExampleEntry(raw: unknown): ExampleEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const str = (k: string) => (typeof r[k] === 'string' ? r[k] : '');
  const slug = str('slug'), title = str('title'), file = str('file');
  if (!slug || !title || !file || typeof r.blurb !== 'string' || typeof r.board !== 'string') return null;
  return {
    slug, title, blurb: r.blurb, board: r.board, file,
    code: r.code === 'firmware' ? 'firmware' : r.code === 'arduino' ? 'arduino' : 'micropython',
    ...(str('firmware') ? { firmware: str('firmware') } : {}),
    ...(str('firmwareName') ? { firmwareName: str('firmwareName') } : {}),
    ...(Array.isArray(r.press) ? { press: r.press.filter((x): x is string => typeof x === 'string') } : {}),
  };
}

function fetchExamplesOnce(): Promise<ExampleEntry[]> {
  return fetch(`${import.meta.env.BASE_URL}examples/index.json`)
    .then(res => (res.ok ? res.json() : []))
    .then(raw => (Array.isArray(raw) ? raw.map(parseExampleEntry).filter((x): x is ExampleEntry => x !== null) : []))
    .catch(() => []);
}

export function loadExamples(): Promise<ExampleEntry[]> {
  if (examplesCache) return examplesCache;
  const req = fetchExamplesOnce()
    .then(list => (list.length > 0 ? list : new Promise<ExampleEntry[]>(r => setTimeout(() => r(fetchExamplesOnce()), 400))))
    .then(list => {
      if (list.length === 0 && examplesCache === req) examplesCache = null;
      return list;
    });
  examplesCache = req;
  return req;
}

export async function openExampleEntry(entry: ExampleEntry, onNotice?: (msg: string | null) => void, nav = true): Promise<string> {
  onNotice?.(`Opening ${entry.title}...`);
  let createdId: string | null = null;
  try {
    const base = `${import.meta.env.BASE_URL}examples/`;
    const [projRes, fwRes] = await Promise.all([
      fetch(base + entry.file.replace(/^\/+/, '')),
      entry.firmware ? fetch(base + entry.firmware.replace(/^\/+/, '')) : Promise.resolve(null),
    ]);
    if (!projRes.ok || (fwRes && !fwRes.ok)) throw new Error('Fetch failed');
    const parsed: unknown = await projRes.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid project');
    const fwBytes = fwRes ? new Uint8Array(await fwRes.arrayBuffer()) : null;
    // Ponytail: no dedupe — opening the same example twice makes a second ordinary copy.
    const res = await importProjectObject({ ...(parsed as Record<string, unknown>), name: entry.title.slice(0, 120) });
    if (!res.ok) throw new Error(res.error);
    createdId = res.project.id;
    if (entry.firmware && fwBytes) {
      const { storeProjectFirmware } = await import('./tryStage.ts');
      const fwName = (entry.firmwareName || entry.firmware.replace(/^.*[/\\]/, '') || 'firmware.bin').slice(0, 120);
      const fwCode = await storeProjectFirmware(`project:${createdId}`, fwName, [{ name: fwName, bytes: fwBytes }]);
      if (!saveProject({ ...res.project, code: fwCode, updated: new Date().toISOString() })) throw new Error('Save failed');
    }
    if (nav) navToProject(createdId, '&stage=try&run=1');
    return createdId;
  } catch {
    if (createdId) deleteProject(createdId);
    onNotice?.('Could not open this example.');
    throw new Error('Could not open this example.');
  }
}

export async function openExampleBySlug(slug: string, nav = true): Promise<string> {
  const entry = (await loadExamples()).find(e => e.slug === slug);
  if (!entry) throw new Error(`Unknown example: ${slug}`);
  return openExampleEntry(entry, activeHome?.setNotice, nav);
}

let activeHome: { el: HTMLElement; close: () => void; setNotice: (msg: string | null) => void } | null = null;

export function isHomeOpen(): boolean {
  return activeHome !== null;
}

export function closeHome() {
  activeHome?.close();
}

export function openHome(opts: HomeOpenOptions) {
  if (activeHome) activeHome.close();

  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const inertNodes: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (child instanceof HTMLElement && child.tagName !== 'SCRIPT' && child.id !== 'home') {
      if (!child.inert) {
        child.inert = true;
        inertNodes.push(child);
      }
    }
  }

  const root = document.createElement('div');
  root.id = 'home';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'My boards');

  const body = document.createElement('div');
  body.className = 'home-body';

  // Notice bubble (unknown id, import error, failed save, etc.)
  const noticeEl = document.createElement('div');
  noticeEl.className = 'home-notice';
  noticeEl.setAttribute('role', 'status');
  const setNotice = (msg: string | null) => {
    noticeEl.textContent = msg ?? '';
    noticeEl.hidden = !msg;
  };
  setNotice(opts.notice ?? null);

  // Header
  const top = document.createElement('div');
  top.className = 'home-top';
  const headingWrap = document.createElement('div');
  const title = document.createElement('h1');
  title.className = 'home-title';
  title.textContent = 'Plan it here, then solder it once.';
  const lead = document.createElement('p');
  lead.className = 'home-lead';
  lead.textContent = 'Place real parts on a real board, wire them, and follow the steps at the bench.';
  headingWrap.append(title, lead);
  top.append(headingWrap);

  let canClose = opts.canClose;
  let closeBtn: HTMLButtonElement | null = null;
  if (canClose) {
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn-icon home-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.title = 'Close (Esc)';
    closeBtn.append(makeSvgIcon('M6 6l12 12M18 6 6 18'));
    closeBtn.addEventListener('click', () => teardown(true));
    top.append(closeBtn);
  }

  // New board section
  const newSec = document.createElement('section');
  const newH = document.createElement('h2');
  newH.className = 'home-h';
  newH.textContent = 'New board';

  let selectedSize: string = BOARD_PRESETS[0].key;
  const sizeGrid = document.createElement('div');
  sizeGrid.className = 'size-grid';
  const sizeBtns = new Map<string, HTMLButtonElement>();

  const otherWrap = document.createElement('div');
  otherWrap.className = 'home-other';
  otherWrap.hidden = true;

  const makeNumField = (labelText: string, defaultVal: number, name: string) => {
    const lbl = document.createElement('label');
    lbl.className = 'home-other-field';
    const sp = document.createElement('span');
    sp.textContent = labelText;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'field';
    inp.name = name;
    inp.min = String(MIN_BOARD_HOLES);
    inp.max = String(MAX_BOARD_HOLES);
    inp.step = '1';
    inp.value = String(defaultVal);
    inp.inputMode = 'numeric';
    lbl.append(sp, inp);
    return { lbl, inp };
  };
  const colsField = makeNumField('Columns', 14, 'cols');
  const rowsField = makeNumField('Rows', 20, 'rows');
  const otherHint = document.createElement('span');
  otherHint.className = 'home-other-hint dim';
  const updateOtherHint = () => {
    const c = Number(colsField.inp.value);
    const r = Number(rowsField.inp.value);
    if (Number.isInteger(c) && Number.isInteger(r) && c >= MIN_BOARD_HOLES && c <= MAX_BOARD_HOLES && r >= MIN_BOARD_HOLES && r <= MAX_BOARD_HOLES) {
      otherHint.textContent = `${Math.round(c * 2.54 + 4)} x ${Math.round(r * 2.54 + 4)} mm`;
    } else {
      otherHint.textContent = `Enter ${MIN_BOARD_HOLES} to ${MAX_BOARD_HOLES}`;
    }
  };
  colsField.inp.addEventListener('input', updateOtherHint);
  rowsField.inp.addEventListener('input', updateOtherHint);
  updateOtherHint();
  otherWrap.append(colsField.lbl, rowsField.lbl, otherHint);

  const selectSize = (key: string) => {
    selectedSize = key;
    for (const [k, btn] of sizeBtns) btn.setAttribute('aria-pressed', String(k === key));
    otherWrap.hidden = key !== 'other';
  };

  for (const preset of BOARD_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'size-card';
    btn.dataset.size = preset.key;
    btn.setAttribute('aria-pressed', String(preset.key === selectedSize));
    const shape = document.createElement('span');
    shape.className = 'size-shape';
    shape.style.width = `${preset.size_mm[0] * 0.85}px`;
    shape.style.height = `${preset.size_mm[1] * 0.85}px`;
    const b = document.createElement('b');
    b.textContent = preset.label;
    const small = document.createElement('small');
    small.textContent = `${preset.cols} x ${preset.rows} holes`;
    btn.append(shape, b, small);
    btn.addEventListener('click', () => selectSize(preset.key));
    sizeBtns.set(preset.key, btn);
    sizeGrid.append(btn);
  }
  const otherBtn = document.createElement('button');
  otherBtn.type = 'button';
  otherBtn.className = 'size-card';
  otherBtn.dataset.size = 'other';
  otherBtn.setAttribute('aria-pressed', 'false');
  const otherShape = document.createElement('span');
  otherShape.className = 'size-shape is-other';
  const otherB = document.createElement('b');
  otherB.textContent = 'Other';
  const otherSmall = document.createElement('small');
  otherSmall.textContent = 'Count the holes';
  otherBtn.append(otherShape, otherB, otherSmall);
  otherBtn.addEventListener('click', () => {
    selectSize('other');
    colsField.inp.focus();
  });
  sizeBtns.set('other', otherBtn);
  sizeGrid.append(otherBtn);

  const form = document.createElement('form');
  form.className = 'home-new';
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'field';
  nameInput.name = 'boardName';
  nameInput.placeholder = 'What are you building?';
  nameInput.maxLength = 120;
  nameInput.setAttribute('aria-label', 'Board name');
  const startBtn = document.createElement('button');
  startBtn.type = 'submit';
  startBtn.className = 'btn-primary';
  startBtn.textContent = 'Start';
  form.append(nameInput, startBtn);

  // Allow Enter inside Other inputs to submit too
  const submitNewBoard = () => {
    setNotice(null);
    let geom;
    if (selectedSize === 'other') {
      const c = Number(colsField.inp.value);
      const r = Number(rowsField.inp.value);
      if (!Number.isInteger(c) || c < MIN_BOARD_HOLES || c > MAX_BOARD_HOLES || !Number.isInteger(r) || r < MIN_BOARD_HOLES || r > MAX_BOARD_HOLES) {
        setNotice(`Columns and rows must be whole numbers from ${MIN_BOARD_HOLES} to ${MAX_BOARD_HOLES}.`);
        return;
      }
      geom = makeBoardGeom(c, r);
    } else {
      const preset = BOARD_PRESETS.find(p => p.key === selectedSize) ?? BOARD_PRESETS[0];
      geom = makeBoardGeom(preset.cols, preset.rows, preset.size_mm);
    }
    const existingNames = listStoredBoards()
      .filter((e): e is Extract<StoredBoardEntry, { kind: 'project' }> => e.kind === 'project')
      .map(e => e.project.name);
    const chosenName = nameInput.value.trim() || nextBoardName(existingNames);
    const id = generateProjectId();
    const project = createProject({ id, name: chosenName, board: geom });
    if (!saveProject(project)) {
      setNotice('This board could not be saved. Save it to a file.');
      return;
    }
    navToProject(id);
  };

  form.addEventListener('submit', e => {
    e.preventDefault();
    submitNewBoard();
  });
  for (const inp of [colsField.inp, rowsField.inp]) {
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitNewBoard();
      }
    });
  }

  newSec.append(newH, sizeGrid, otherWrap, form);

  // Your boards section
  const listSec = document.createElement('section');
  const listH = document.createElement('h2');
  listH.className = 'home-h';
  listH.textContent = 'Your boards';
  const listEl = document.createElement('div');
  listEl.className = 'board-list';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.hidden = true;
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    file.text().then(async txt => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(txt);
      } catch {
        setNotice('That file could not be read.');
        return;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).format === WORKSPACE_FORMAT) {
        const res = await importWorkspaceObject(parsed);
        if (!res.ok) { setNotice(res.error); return; }
        renderBoardList();
        setNotice(`Restored backup: ${res.added} added, ${res.updated} updated, ${res.skipped} unchanged.`);
        return;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).format === 'perfboard-project') {
        const res = await importProjectObject(parsed);
        if (!res.ok) {
          setNotice(res.error);
          return;
        }
        navToProject(res.project.id);
        return;
      }
      if (opts.canClose && opts.onImportLayout) {
        const ok = opts.onImportLayout(parsed, file.name);
        if (ok) teardown(true);
        else setNotice('That file does not match this board.');
      } else {
        setNotice('That file is not a board project.');
      }
    }).catch(() => setNotice('Could not read that file.'));
  });

  let openMenuEl: HTMLDetailsElement | null = null;
  let editingId: string | null = null;

  const closeRowMenus = () => {
    if (openMenuEl) {
      openMenuEl.open = false;
      openMenuEl = null;
    }
  };

  function makeTwoTapDelete(label: string, onDelete: () => void, menuToClose?: HTMLDetailsElement): HTMLButtonElement {
    let timer = 0;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    const disarm = () => {
      if (timer) clearTimeout(timer);
      timer = 0;
      btn.textContent = label;
      btn.classList.remove('btn-danger');
    };
    menuToClose?.addEventListener('toggle', () => {
      if (!menuToClose.open && timer) disarm();
    });
    btn.addEventListener('click', () => {
      if (!timer) {
        btn.textContent = 'Tap again to delete';
        btn.classList.add('btn-danger');
        timer = window.setTimeout(() => { disarm(); }, 3000);
        return;
      }
      disarm();
      if (menuToClose) menuToClose.open = false;
      onDelete();
    });
    return btn;
  }

  function renderBoardList() {
    closeRowMenus();
    const entries = listStoredBoards();
    const nodes: Node[] = [];

    for (const entry of entries) {
      if (entry.kind === 'corrupt') {
        const wrap = document.createElement('div');
        wrap.className = 'board-row is-corrupt';
        wrap.dataset.boardId = entry.id;
        const info = document.createElement('div');
        info.className = 'row row-static';
        const sw = document.createElement('span');
        sw.className = 'swatch';
        sw.style.background = 'var(--bad)';
        const lbl = document.createElement('span');
        lbl.className = 'row-label';
        lbl.textContent = 'Could not be read';
        const fact = document.createElement('span');
        fact.className = 'row-fact mono';
        fact.textContent = entry.id;
        info.append(sw, lbl, fact);

        const acts = document.createElement('div');
        acts.className = 'corrupt-actions';
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn-line';
        dlBtn.textContent = 'Download raw';
        dlBtn.addEventListener('click', () => {
          download(`${safeFileName(entry.id)}.corrupt.txt`, entry.raw, 'text/plain');
        });
        const delBtn = makeTwoTapDelete('Delete', () => {
          deleteProject(entry.id);
          renderBoardList();
        });
        delBtn.classList.add('btn-line');
        acts.append(dlBtn, delBtn);
        wrap.append(info, acts);
        nodes.push(wrap);
        continue;
      }

      if (entry.kind === 'project' && editingId === entry.id) {
        const wrap = document.createElement('form');
        wrap.className = 'board-row board-rename';
        wrap.dataset.boardId = entry.id;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'field';
        inp.value = entry.project.name;
        inp.maxLength = 120;
        inp.setAttribute('aria-label', 'Rename board');
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'btn-primary';
        saveBtn.textContent = 'Save';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-line';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          editingId = null;
          renderBoardList();
        });
        wrap.addEventListener('submit', e => {
          e.preventDefault();
          const trimmed = inp.value.trim();
          if (!trimmed) return;
          const renamed = renameProject(entry.id, trimmed);
          if (!renamed) {
            setNotice('This board could not be saved. Save it to a file.');
            return;
          }
          if (opts.currentProjectId === entry.id) opts.onRenamedCurrent?.(renamed.name);
          editingId = null;
          renderBoardList();
        });
        wrap.append(inp, saveBtn, cancelBtn);
        nodes.push(wrap);
        queueMicrotask(() => { inp.focus(); inp.select(); });
        continue;
      }

      const wrap = document.createElement('div');
      wrap.className = 'board-row';
      wrap.dataset.boardId = entry.kind === 'project' ? entry.id : `sample:${entry.name}`;

      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = 'row';
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = 'var(--good)';
      const lbl = document.createElement('span');
      lbl.className = 'row-label';
      lbl.textContent = entry.kind === 'project' ? entry.project.name : entry.label;
      const fact = document.createElement('span');
      fact.className = 'row-fact';
      fact.textContent = entry.summary;
      rowBtn.append(sw, lbl, fact);
      rowBtn.addEventListener('click', () => {
        if (entry.kind === 'project') navToProject(entry.id);
        else navToSample();
      });

      const menu = document.createElement('details');
      menu.className = 'menu board-menu';
      const sum = document.createElement('summary');
      sum.className = 'btn-icon board-menu-btn';
      sum.setAttribute('aria-label', `Actions for ${entry.kind === 'project' ? entry.project.name : entry.label}`);
      sum.append(makeSvgIcon('M12 6h.01M12 12h.01M12 18h.01'));
      const panel = document.createElement('div');
      panel.className = 'menu-panel float';

      menu.addEventListener('toggle', () => {
        if (menu.open) {
          if (openMenuEl && openMenuEl !== menu) openMenuEl.open = false;
          openMenuEl = menu;
          panel.classList.remove('is-up');
          const pr = panel.getBoundingClientRect();
          const sr = sum.getBoundingClientRect();
          if (pr.bottom > window.innerHeight - 12 && sr.top > pr.height + 12) {
            panel.classList.add('is-up');
          }
        } else if (openMenuEl === menu) {
          panel.classList.remove('is-up');
          openMenuEl = null;
        }
      });

      const addItem = (text: string, fn: () => void) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = text;
        b.addEventListener('click', () => {
          menu.open = false;
          fn();
        });
        panel.append(b);
        return b;
      };

      if (entry.kind === 'project') {
        addItem('Rename', () => {
          editingId = entry.id;
          renderBoardList();
        });
        addItem('Make a copy', () => {
          const copied = copyProject(entry.project);
          if (!copied) setNotice('This board could not be saved. Save it to a file.');
          else renderBoardList();
        });
        addItem('Save to a file', () => {
          const fileName = `${safeFileName(entry.project.name)}.perfboard.json`;
          void exportProjectText(entry.project).then(txt => download(fileName, txt, 'application/json'));
        });
        const del = makeTwoTapDelete('Delete', () => {
          deleteProject(entry.id);
          if (opts.currentProjectId === entry.id) {
            canClose = false;
            closeBtn?.remove();
            closeBtn = null;
            opts.onDeletedCurrent?.();
          }
          renderBoardList();
        }, menu);
        panel.append(del);
      } else {
        addItem('Make a copy', () => {
          opts.fetchSampleProject().then(sampleProj => {
            const copied = copyProject(sampleProj);
            if (!copied) setNotice('This board could not be saved. Save it to a file.');
            else renderBoardList();
          }).catch(() => setNotice('Could not copy the sample board.'));
        });
        addItem('Save to a file', () => {
          opts.fetchSampleProject().then(p => exportProjectText(p, `sample:${SAMPLE_BOARD_NAME}`)).then(txt => {
            download(`${safeFileName(SAMPLE_LABEL)}.perfboard.json`, txt, 'application/json');
          }).catch(() => setNotice('Could not save the sample board.'));
        });
      }

      menu.append(sum, panel);
      wrap.append(rowBtn, menu);
      nodes.push(wrap);
    }

    if (!isSampleOpened()) {
      const sampleBtn = document.createElement('button');
      sampleBtn.type = 'button';
      sampleBtn.className = 'row';
      sampleBtn.dataset.action = 'sample';
      const lbl = document.createElement('span');
      lbl.className = 'row-label';
      lbl.textContent = 'Look at the sample';
      sampleBtn.append(lbl);
      sampleBtn.addEventListener('click', navToSample);
      nodes.push(sampleBtn);
    }

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'row';
    openBtn.dataset.action = 'open-file';
    const openLbl = document.createElement('span');
    openLbl.className = 'row-label';
    openLbl.textContent = 'Open a file';
    openBtn.append(openLbl);
    openBtn.addEventListener('click', () => fileInput.click());
    nodes.push(openBtn);

    if (opts.onOpenStorage) {
      const stBtn = document.createElement('button');
      stBtn.type = 'button';
      stBtn.className = 'row';
      stBtn.dataset.action = 'open-storage';
      const stLbl = document.createElement('span');
      stLbl.className = 'row-label';
      stLbl.textContent = 'Storage & JSON';
      const stFact = document.createElement('span');
      stFact.className = 'row-fact';
      stFact.textContent = describeStorageTarget(true);
      stBtn.append(stLbl, stFact);
      stBtn.addEventListener('click', () => opts.onOpenStorage?.(() => renderBoardList()));
      nodes.push(stBtn);
    }

    listEl.replaceChildren(...nodes);
  }

  renderBoardList();
  listSec.append(listH, listEl, fileInput);

  const exSec = document.createElement('section');
  exSec.dataset.section = 'examples';
  exSec.hidden = true;
  const exH = Object.assign(document.createElement('h2'), { className: 'home-h', textContent: 'Ready to play' });
  const exList = Object.assign(document.createElement('div'), { className: 'example-grid' });
  exSec.append(exH, exList);
  let openingExample = false;

  void loadExamples().then(entries => {
    if (!root.isConnected || entries.length === 0) return;
    exList.replaceChildren(...entries.map(entry => {
      const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'example-card' });
      btn.dataset.exampleSlug = entry.slug;
      const img = Object.assign(document.createElement('img'), {
        loading: 'lazy', alt: entry.title, width: 640, height: 480,
        src: `${import.meta.env.BASE_URL}examples/${entry.file.replace(/^\/+/, '').replace(/[^/]*$/, 'card.webp')}`,
      });
      const head = Object.assign(document.createElement('span'), { className: 'example-head' });
      head.append(
        Object.assign(document.createElement('b'), { className: 'example-title', textContent: entry.title }),
        Object.assign(document.createElement('span'), { textContent: entry.board }),
      );
      btn.append(img, head, Object.assign(document.createElement('span'), { className: 'example-sub', textContent: entry.blurb }));
      btn.addEventListener('click', () => {
        if (openingExample) return;
        openingExample = true;
        openExampleEntry(entry, setNotice).catch(() => { openingExample = false; });
      });
      return btn;
    }));
    exSec.hidden = false;
  });

  body.append(noticeEl, top, exSec, newSec, listSec, ownerLinks());
  root.append(body);

  let outsideDown: { x: number; y: number } | null = null;
  const onOutsideDown = (e: PointerEvent) => {
    const t = e.target as Node | null;
    if (openMenuEl && t && !openMenuEl.contains(t)) {
      outsideDown = { x: e.clientX, y: e.clientY };
    } else {
      outsideDown = null;
    }
  };
  const onOutsideUp = (e: PointerEvent) => {
    if (!outsideDown) return;
    const moved = Math.hypot(e.clientX - outsideDown.x, e.clientY - outsideDown.y);
    outsideDown = null;
    const t = e.target as Node | null;
    if (moved < 10 && openMenuEl && t && !openMenuEl.contains(t)) {
      openMenuEl.open = false;
      openMenuEl = null;
    }
  };
  root.addEventListener('pointerdown', onOutsideDown);
  root.addEventListener('pointerup', onOutsideUp);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (document.querySelector('dialog[open]')) return;
      if (openMenuEl) {
        e.preventDefault();
        e.stopPropagation();
        closeRowMenus();
        return;
      }
      if (editingId) {
        e.preventDefault();
        e.stopPropagation();
        editingId = null;
        renderBoardList();
        return;
      }
      if (canClose) {
        e.preventDefault();
        e.stopPropagation();
        teardown(true);
      }
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  function teardown(notify: boolean) {
    window.removeEventListener('keydown', onKeyDown, true);
    root.remove();
    for (const n of inertNodes) n.inert = false;
    activeHome = null;
    if (notify) opts.onClose?.();
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }

  document.body.append(root);
  activeHome = { el: root, close: () => teardown(false), setNotice };
  root.scrollTop = 0;
  const first = closeBtn ?? nameInput;
  if (first === nameInput && window.matchMedia('(pointer: coarse)').matches) { root.tabIndex = -1; root.focus({ preventScroll: true }); }   // no keyboard popping up on a phone
  else first.focus({ preventScroll: true });
  root.scrollTop = 0;
}

export { boardToProject };
