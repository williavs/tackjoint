import * as THREE from 'three';
import {
  SEARCH_SYNONYMS,
  VALUE_KINDS,
  type ShelfCredit,
  type ShelfEntry,
  type ShelfFile,
  type ShelfMissing,
  normQuery,
  shelfToPart,
  validateShelf,
} from './core/shelf.ts';
export { normQuery };
import type { OnboardPart } from './core/types.ts';
import { type ResolvedPartLook, getCachedPartLook, getSharedLookGeometries, lookDebug, resolvePartLook } from './lookCache.ts';
import { probeMeshesSurfaceZ } from './partMesh.ts';
import { buildStepGeometry } from './stepCache.ts';
import { cssVar, disposeObject } from './view.ts';

export interface PickerSelection {
  entry: ShelfEntry;
  credit: ShelfCredit;
  asOffboard: boolean;
  spread?: number;
  value?: string;
}

export interface OpenPickerOptions {
  dialogEl: HTMLDialogElement;
  onPick: (sel: PickerSelection) => void;
  onMakeOwn: (initialName?: string) => void;
}

const CAP = 150;
const PITCH = 2.54;
const PREVIEW_DELAY_MS = 180;

const PLAIN_KINDS: readonly [string, readonly string[]][] = [
  ['Resistors & caps', ['resistor', 'capacitor', 'diode', 'crystal']],
  ['Lights', ['led']],
  ['Displays', ['display']],
  ['Controllers', ['board', 'ic', 'socket', 'wireless']],
  ['Sensors', ['sensor']],
  ['Connectors', ['connector', 'terminal']],
  ['Switches & knobs', ['switch', 'potentiometer', 'relay']],
  ['Sound', ['buzzer', 'audio']],
  ['Power', ['power', 'battery', 'fuse', 'transistor', 'driver', 'motor']],
  ['Modules', ['module']],
];

const KIND_TO_PLAIN = new Map<string, string>();
for (const [plain, rawKinds] of PLAIN_KINDS) {
  for (const k of rawKinds) KIND_TO_PLAIN.set(k, plain);
}

const fmtMm = (v: number) => { const r = Math.round(v * 10) / 10; return Number.isInteger(r) ? `${r}.0` : String(r); };
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  if (tag === 'button') (node as HTMLButtonElement).type = 'button';
  return node;
}

function makeCloseSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M6 6l12 12M18 6 6 18');
  svg.append(p);
  return svg;
}

interface IndexedEntry {
  entry: ShelfEntry;
  plainKind: string;
  low: string;
  tokens: string[];
  homeRank: number;
  commonRank: number;
}

interface IndexedMissing {
  item: ShelfMissing;
  low: string;
  compact: string;
  tokens: string[];
}

interface ShelfCache {
  file: ShelfFile;
  items: IndexedEntry[];
  missing: IndexedMissing[];
  availablePlainKinds: string[];
}

let shelfCache: ShelfCache | null = null;
let shelfPromise: Promise<ShelfCache> | null = null;

export function loadShelfOnce(): Promise<ShelfCache> {
  if (shelfCache) return Promise.resolve(shelfCache);
  if (shelfPromise) return shelfPromise;
  const base = import.meta.env.BASE_URL ?? '/';
  const url = `${base.endsWith('/') ? base : `${base}/`}shelf.json`;
  shelfPromise = fetch(url)
    .then(r => {
      if (!r.ok) throw new Error(`Could not load parts list (${r.status}).`);
      return r.json();
    })
    .then(raw => {
      const err = validateShelf(raw);
      if (err) throw new Error(err);
      const file = raw as ShelfFile;
      const usedKinds = new Set<string>();
      const items: IndexedEntry[] = file.parts.map(entry => {
        const plainKind = KIND_TO_PLAIN.get(entry.kind) ?? 'Modules';
        usedKinds.add(plainKind);
        const low = normQuery(`${entry.name} ${entry.kind} ${plainKind}`);
        const tokens = low.split(/[^a-z0-9.]+/).filter(Boolean);
        const homeRank = typeof entry.common === 'number' ? 0 : entry.from === 0 ? 1 : 2;
        const commonRank = typeof entry.common === 'number' ? entry.common : 9999;
        return { entry, plainKind, low, tokens, homeRank, commonRank };
      });
      const missing: IndexedMissing[] = file.missing.map(item => {
        const low = normQuery(item.name);
        const compact = low.replace(/[^a-z0-9]+/g, '');
        const tokens = low.split(/[^a-z0-9.-]+/).filter(Boolean);
        return { item, low, compact, tokens };
      });
      const availablePlainKinds = PLAIN_KINDS.map(([k]) => k).filter(k => usedKinds.has(k));
      shelfCache = { file, items, missing, availablePlainKinds };
      return shelfCache;
    })
    .catch(err => {
      shelfPromise = null;
      throw err;
    });
  return shelfPromise;
}

function wordMatchesEntry(word: string, it: IndexedEntry): number {
  const alts = SEARCH_SYNONYMS[word] ?? [word];
  let best = 99;
  for (const alt of alts) {
    if (!it.low.includes(alt)) continue;
    if (alt.includes(' ')) {
      best = Math.min(best, 0);
    } else if (it.tokens.includes(alt)) {
      best = Math.min(best, 0);
    } else if (it.tokens.some(t => t.startsWith(alt))) {
      best = Math.min(best, 1);
    } else {
      best = Math.min(best, 2);
    }
  }
  return best;
}

const GENERIC = new Set('led rgb mm 5 4 v dc pin 4-pin module sensor display oled i2c jack barrel motor driver relay breakout charger encoder rotary usb usb-c generic lipo buck boost buck-boost ssd1306 0.96 in esp32 raspberry pi'.split(' '));
function matchMissing(words: string[], missing: IndexedMissing[]): ShelfMissing | null {
  if (!words.length) return null;
  let best: { item: ShelfMissing; score: number } | null = null;
  for (const m of missing) {
    let score = 0;
    let ok = true;
    for (const w of words) {
      const cw = w.replace(/[^a-z0-9]+/g, '');
      const hit = m.low.includes(w) || (cw.length >= 3 && m.compact.includes(cw));
      if (!hit) { ok = false; break; }
      if (m.tokens.includes(w)) score += 0;
      else if (m.tokens.some(t => t.startsWith(w))) score += 1;
      else score += 2;
    }
    if (ok && (!best || score < best.score)) best = { item: m.item, score };
  }
  return best ? best.item : null;
}

function formatPinsLine(entry: ShelfEntry): string {
  const names = entry.pins.map(p => p[2]);
  const prefix = entry.check ? 'Check these against your part' : 'Pins known';
  if (names.length <= 8) return `${prefix}: ${names.join(', ')}`;
  return `${prefix}: ${names.slice(0, 8).join(', ')} and ${names.length - 8} more`;
}

function entryDefaultSpan(entry: ShelfEntry): number {
  if (entry.pins.length < 2) return 1;
  const [x0, y0] = entry.pins[0];
  const [x1, y1] = entry.pins[1];
  return Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
}

function buildBoxPreviewGroup(entry: ShelfEntry, spreadOverride?: number): THREE.Group {
  const g = new THREE.Group();
  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  const bw = entry.body.w, bl = entry.body.l, bh = entry.body.h;
  const so = entry.standoff ?? 0;

  let pins = entry.pins.map(([dx, dy, nm]) => [dx, dy, nm] as [number, number, string]);
  let atX = entry.at[0], atY = entry.at[1];
  let dispW = bw;
  if (entry.spread && spreadOverride !== undefined && pins.length === 2) {
    const oldSpan = entryDefaultSpan(entry);
    const dx = pins[1][0] - pins[0][0], dy = pins[1][1] - pins[0][1];
    const alongX = Math.abs(dx) >= Math.abs(dy);
    const sign = alongX ? (dx >= 0 ? 1 : -1) : (dy >= 0 ? 1 : -1);
    pins[1] = [
      alongX ? pins[0][0] + sign * spreadOverride : pins[1][0],
      alongX ? pins[1][1] : pins[0][1] + sign * spreadOverride,
      pins[1][2],
    ];
    const deltaMm = (spreadOverride - oldSpan) * PITCH * sign;
    const midOld = (oldSpan * PITCH * sign) / 2;
    if (alongX && Math.abs(atX - midOld) < 1.0) atX += deltaMm / 2;
    if (!alongX && Math.abs(atY - midOld) < 1.0) atY += deltaMm / 2;
    if (alongX && spreadOverride < oldSpan && Math.abs(bw - oldSpan * PITCH) < 0.25) {
      dispW = spreadOverride * PITCH;
    }
  }

  // Body in +x right, +y UP, +z UP
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0x3b444d, roughness: 0.58, metalness: 0.1 });
  const bodyMesh = new THREE.Mesh(new THREE.BoxGeometry(dispW, bl, bh), bodyMat);
  bodyMesh.position.set(atX, -atY, so + bh / 2);
  g.add(bodyMesh);

  // Pins (+ pin 1 highlighted in accent)
  const pinMat = new THREE.MeshStandardMaterial({ color: 0xd0d6dc, metalness: 0.8, roughness: 0.25 });
  const pin1Mat = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: accentColor,
    emissiveIntensity: 0.45,
    roughness: 0.35,
    metalness: 0.1,
  });
  const pinLen = so + 3.0;
  for (let i = 0; i < pins.length; i++) {
    const [dx, dy] = pins[i];
    const px = dx * PITCH, py = -dy * PITCH;
    const pGeo = new THREE.CylinderGeometry(0.32, 0.32, pinLen, 10);
    pGeo.rotateX(Math.PI / 2);
    const pMesh = new THREE.Mesh(pGeo, i === 0 ? pin1Mat : pinMat);
    pMesh.position.set(px, py, so - pinLen / 2 + 0.5);
    g.add(pMesh);
    if (i === 0) {
      const dotR = Math.min(0.85, dispW * 0.3, bl * 0.3);
      const dotGeo = new THREE.CylinderGeometry(dotR, dotR, 0.25, 16);
      dotGeo.rotateX(Math.PI / 2);
      const dot = new THREE.Mesh(dotGeo, pin1Mat);
      dot.position.set(
        Math.max(atX - dispW / 2 + dotR, Math.min(atX + dispW / 2 - dotR, px)),
        Math.max(-atY - bl / 2 + dotR, Math.min(-atY + bl / 2 - dotR, py)),
        so + bh + 0.14,
      );
      g.add(dot);
    }
  }
  return g;
}

function recordPreviewBounds(entryId: string, kind: 'box' | 'step' | 'look' | 'perfwright', meshes: readonly THREE.Mesh[]) {
  const b = new THREE.Box3(), tmp = new THREE.Box3();
  for (const m of meshes) {
    m.updateMatrixWorld(true);
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    if (!m.geometry.boundingBox) continue;
    tmp.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld);
    b.union(tmp);
  }
  if (!b.isEmpty()) {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    lookDebug.lastPreview = { entryId, kind, sizeMm: [r2(b.max.x - b.min.x), r2(b.max.y - b.min.y), r2(b.max.z - b.min.z)] };
  }
}

function addPreviewPinsAndDot(g: THREE.Group, entry: ShelfEntry, meshes: readonly THREE.Mesh[]) {
  const so = entry.standoff ?? 0;
  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  const pinMat = new THREE.MeshStandardMaterial({ color: 0xd0d6dc, metalness: 0.8, roughness: 0.25 });
  const pin1Mat = new THREE.MeshStandardMaterial({ color: accentColor, emissive: accentColor, emissiveIntensity: 0.45, roughness: 0.35, metalness: 0.1 });
  const probe = probeMeshesSurfaceZ(g, meshes, 1);
  const zTip = -3.0;
  for (let i = 0; i < entry.pins.length; i++) {
    const [dx, dy] = entry.pins[i];
    const px = dx * PITCH, py = -dy * PITCH;
    const hit = probe.at(px, py);
    const zEnd = hit && hit.zNear - so > 0.05 ? hit.zNear + 0.1 : so;
    const pinLen = Math.max(0.5, zEnd - zTip);
    const pGeo = new THREE.CylinderGeometry(0.32, 0.32, pinLen, 8);
    pGeo.rotateX(Math.PI / 2);
    const pMesh = new THREE.Mesh(pGeo, i === 0 ? pin1Mat : pinMat);
    pMesh.position.set(px, py, (zEnd + zTip) / 2);
    g.add(pMesh);
    if (i === 0) {
      const dotR = Math.min(0.8, entry.body.w * 0.35, entry.body.l * 0.35);
      const placed = probe.placeDot(px, py, dotR);
      if (placed) {
        const dotGeo = new THREE.CylinderGeometry(dotR, dotR, 0.22, 16);
        dotGeo.rotateX(Math.PI / 2);
        const dot = new THREE.Mesh(dotGeo, pin1Mat);
        dot.position.set(placed.x, placed.y, placed.zOut + 0.11);
        g.add(dot);
      }
    }
  }
}

class PreviewScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 0.1, 2000);
  private pivot = new THREE.Group();
  private canvas: HTMLCanvasElement;
  private reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  private raf = 0;
  private lastT = 0;
  private disposed = false;

  constructor(container: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pick-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    container.replaceChildren(this.canvas);

    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true });
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(-1.5, -2.5, 3.5);
    const fill = new THREE.DirectionalLight(0xffffff, 0.9);
    fill.position.set(2.0, 2.0, -2.0);
    const sky = new THREE.HemisphereLight(0xffffff, 0x7b8794, 1.9);
    this.scene.add(sky, sun, fill, this.pivot);
    this.camera.up.set(0, 0, 1);

    this.lastT = performance.now();
    this.tick();
  }

  private syncSize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const tw = Math.round(w * dpr), th = Math.round(h * dpr);
    if (this.canvas.width !== tw || this.canvas.height !== th) {
      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
  }

  private framePivot() {
    this.pivot.rotation.set(0, 0, 0);
    this.pivot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.pivot);
    if (box.isEmpty()) return;
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    for (const child of this.pivot.children) child.position.sub(sphere.center);
    const r = Math.max(sphere.radius, 1);
    this.syncSize();
    const halfFov = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const fit = Math.min(halfFov, Math.atan(Math.tan(halfFov) * Math.max(this.camera.aspect, 0.4)));
    const dist = (1.28 * r) / Math.sin(fit);
    this.camera.position.set(1.4, -2.1, 1.55).setLength(dist);
    this.camera.lookAt(0, 0, 0);
    this.camera.near = Math.max(0.05, r / 40);
    this.camera.far = Math.max(500, r * 40);
    this.camera.updateProjectionMatrix();
  }

  clear() {
    disposeObject(this.pivot);
    this.pivot.clear();
  }

  showBox(entry: ShelfEntry, spreadOverride?: number) {
    if (this.disposed) return;
    this.clear();
    const g = buildBoxPreviewGroup(entry, spreadOverride);
    this.pivot.add(g);
    const firstMesh = g.children.find((c): c is THREE.Mesh => c instanceof THREE.Mesh);
    if (firstMesh) recordPreviewBounds(entry.id, 'box', [firstMesh]);
    this.framePivot();
  }

  showResolved(entry: ShelfEntry, res: ResolvedPartLook) {
    if (this.disposed || res.kind === 'box') return;
    this.clear();
    const g = new THREE.Group(), so = entry.standoff ?? 0;
    const vtxMat = new THREE.MeshStandardMaterial({
      vertexColors: true, color: 0xffffff,
      roughness: res.kind === 'step' ? 0.5 : 0.55, metalness: res.kind === 'step' ? 0.14 : 0.12,
    });
    let meshes: THREE.Mesh[];
    if (res.kind === 'step') {
      const mesh = new THREE.Mesh(buildStepGeometry(res.data), vtxMat);
      const off = res.step?.offset, rot = res.step?.rotate;
      mesh.position.set(off ? off[0] : 0, off ? off[1] : 0, so + (off ? off[2] : 0));
      if (rot) mesh.rotation.set(rot[0] * (Math.PI / 180), rot[1] * (Math.PI / 180), rot[2] * (Math.PI / 180), 'ZYX');
      meshes = [mesh];
    } else if (res.kind === 'look') {
      const { sidesGeo, topGeo } = getSharedLookGeometries(res.entry, entry.body.h);
      const sidesMesh = new THREE.Mesh(sidesGeo, vtxMat);
      sidesMesh.position.z = so;
      meshes = [sidesMesh];
      if (res.texture) {
        const topMat = new THREE.MeshStandardMaterial({ map: res.texture, color: 0xffffff, alphaTest: 0.45, roughness: 0.52, metalness: 0.06 });
        const topMesh = new THREE.Mesh(topGeo, topMat);
        topMesh.position.z = so;
        meshes.push(topMesh);
      }
    } else {
      const mesh = new THREE.Mesh(res.geo, vtxMat);
      mesh.position.z = so;
      meshes = [mesh];
    }
    g.add(...meshes);
    recordPreviewBounds(entry.id, res.kind, meshes);
    addPreviewPinsAndDot(g, entry, meshes);
    this.pivot.add(g);
    this.framePivot();
  }

  private tick = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastT) / 1000);
    this.lastT = now;
    this.syncSize();
    if (!this.reducedMotion.matches) {
      this.pivot.rotation.z += dt * 0.55;
    }
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.clear();
    this.renderer.dispose();
  }
}

let activeCleanup: (() => void) | null = null;

export function openPartPicker(opts: OpenPickerOptions) {
  const openStart = performance.now();
  const { dialogEl } = opts;
  activeCleanup?.();
  activeCleanup = null;

  dialogEl.onpointerdown = null;
  dialogEl.onclick = null;
  dialogEl.className = 'is-shelf';
  dialogEl.replaceChildren();

  // Header / search bar
  const findBar = document.createElement('div');
  findBar.className = 'pick-find';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'field';
  searchInput.placeholder = 'Search parts (resistor, LED, OLED, Nano…)';
  searchInput.setAttribute('aria-label', 'Search parts');
  searchInput.setAttribute('role', 'combobox');
  searchInput.setAttribute('aria-expanded', 'true');
  searchInput.setAttribute('aria-controls', 'pick-list');
  searchInput.setAttribute('aria-autocomplete', 'list');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn-icon pick-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.append(makeCloseSvg());
  findBar.append(searchInput, closeBtn);

  // Chips
  const kindsBar = document.createElement('div');
  kindsBar.className = 'pick-kinds';
  kindsBar.setAttribute('role', 'group');
  kindsBar.setAttribute('aria-label', 'Part kinds');

  // Listbox
  const listEl = document.createElement('div');
  listEl.id = 'pick-list';
  listEl.className = 'pick-list';
  listEl.setAttribute('role', 'listbox');
  listEl.setAttribute('aria-label', 'Parts');

  // Right preview + info + actions
  const lookEl = document.createElement('div');
  lookEl.className = 'pick-look';

  const stageEl = document.createElement('div');
  stageEl.className = 'pick-stage';
  const aboutEl = document.createElement('div');
  aboutEl.className = 'pick-about';
  const actEl = document.createElement('div');
  actEl.className = 'pick-act';
  lookEl.append(stageEl, aboutEl, actEl);

  dialogEl.append(findBar, kindsBar, listEl, lookEl);

  if (!dialogEl.open) dialogEl.showModal();
  const isTouch = matchMedia('(pointer: coarse)').matches;
  if (isTouch) {
    if (document.activeElement === searchInput) searchInput.blur();
  } else {
    searchInput.focus({ preventScroll: true });
  }

  const preview = new PreviewScene(stageEl);
  let chip = 'Common';
  let data: ShelfCache | null = null;
  let shown: IndexedEntry[] = [];
  let activeIdx = 0; // 0..visibleParts-1 are parts; visibleParts is "Make your own part"
  let currentEntryId = '';
  let currentSpread: number | undefined = undefined;
  let currentValue = '';
  let previewTimer = 0;
  let previewSeq = 0;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(previewTimer);
    previewSeq++;
    preview.dispose();
    dialogEl.classList.remove('is-shelf');
    dialogEl.removeEventListener('close', onDialogClose);
    dialogEl.removeEventListener('keydown', onDialogKeyDown);
    dialogEl.removeEventListener('pointerdown', onBackdropDown);
    dialogEl.removeEventListener('click', onBackdropClick);
    if (activeCleanup === cleanup) activeCleanup = null;
  };
  activeCleanup = cleanup;

  const onDialogClose = () => cleanup();
  const isOutside = (e: MouseEvent) => {
    if (e.target !== dialogEl) return false;
    const r = dialogEl.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let downOut = false;
  const onBackdropDown = (e: MouseEvent) => { downOut = isOutside(e); };
  const onBackdropClick = (e: MouseEvent) => {
    const go = downOut && isOutside(e);
    downOut = false;
    if (go) dialogEl.close();
  };

  closeBtn.addEventListener('click', () => dialogEl.close());
  dialogEl.addEventListener('close', onDialogClose);
  dialogEl.addEventListener('pointerdown', onBackdropDown);
  dialogEl.addEventListener('click', onBackdropClick);

  const visibleCount = () => Math.min(shown.length, CAP);

  function pickActive(asOffboard?: boolean) {
    const vc = visibleCount();
    if (activeIdx >= vc) {
      cleanup();
      opts.onMakeOwn();
      return;
    }
    const it = shown[activeIdx];
    if (!it || !data) return;
    const credit = data.file.credits[it.entry.from];
    const off = asOffboard !== undefined ? asOffboard : Boolean(it.entry.off);
    const val = VALUE_KINDS.has(it.entry.kind) ? currentValue.trim() : undefined;
    const sel: PickerSelection = {
      entry: it.entry,
      credit,
      asOffboard: off,
      ...(it.entry.spread && currentSpread !== undefined ? { spread: currentSpread } : {}),
      ...(val ? { value: val } : {}),
    };
    dialogEl.close();
    opts.onPick(sel);
  }

  function renderLook() {
    clearTimeout(previewTimer);
    previewSeq++;
    const vc = visibleCount();
    if (activeIdx >= vc || !data) {
      currentEntryId = '';
      currentSpread = undefined;
      currentValue = '';
      preview.clear();
      aboutEl.replaceChildren(el('h2', '', 'Make your own part'), el('span', 'dim', 'Enter the pins and size from your real part.'));
      const ownBtn = el('button', 'btn-primary', 'Enter its pins');
      ownBtn.addEventListener('click', () => { cleanup(); opts.onMakeOwn(); });
      actEl.replaceChildren(ownBtn);
      return;
    }

    const { entry } = shown[activeIdx];
    if (entry.id !== currentEntryId) {
      currentEntryId = entry.id;
      currentSpread = entry.spread ? entryDefaultSpan(entry) : undefined;
      currentValue = '';
    }
    const credit = data.file.credits[entry.from];

    // Show box immediately, then upgrade via the same resolver the board uses
    const defaultSpread = !entry.spread || currentSpread === entryDefaultSpan(entry);
    const asPart = shelfToPart(entry, {
      asOffboard: false,
      ...(entry.spread && currentSpread !== undefined ? { spread: currentSpread } : {}),
      ...(VALUE_KINDS.has(entry.kind) && currentValue.trim() ? { value: currentValue.trim() } : {}),
    }) as OnboardPart;
    const cached = defaultSpread ? getCachedPartLook(asPart, entry.body.h) : null;
    if (cached && cached.kind !== 'box') {
      preview.showResolved(entry, cached);
    } else {
      preview.showBox(entry, currentSpread);
      if (defaultSpread) {
        const mySeq = previewSeq;
        previewTimer = window.setTimeout(() => {
          const t0 = performance.now();
          void resolvePartLook(asPart, entry.body.h).then(res => {
            if (closed || mySeq !== previewSeq || res.kind === 'box') return;
            lookDebug.lastShapeMs = Math.round(performance.now() - t0);
            preview.showResolved(entry, res);
          });
        }, PREVIEW_DELAY_MS);
      }
    }

    // Details under preview
    aboutEl.replaceChildren(
      el('h2', '', entry.name),
      el('span', 'dim', `${entry.guess ? 'about ' : ''}${fmtMm(entry.body.w)} x ${fmtMm(entry.body.l)} x ${fmtMm(entry.body.h)} mm`),
      el('div', entry.check ? 'pick-pins is-missing' : 'pick-pins', formatPinsLine(entry)),
    );
    if (entry.stripOnly) {
      aboutEl.append(el('div', 'pick-pins is-missing', 'Real size not known. Only its pins are checked.'));
    } else if (entry.guess) {
      aboutEl.append(el('div', 'pick-pins is-missing', 'Size is a guess. Measure it before you trust clearances.'));
    }

    // Optional legs stepper (for spread parts) & optional Value field (resistor/capacitor/crystal)
    if (entry.spread) {
      const [minS, maxS] = entry.spread;
      const curS = currentSpread ?? entryDefaultSpan(entry);
      const stepRow = el('div', 'pick-stepper');
      const minus = el('button', 'btn-line pick-step-btn', '−');
      minus.setAttribute('aria-label', 'Fewer holes apart');
      minus.disabled = curS <= minS;
      const lbl = el('span', 'pick-step-label', `Legs ${curS} ${curS === 1 ? 'hole' : 'holes'} apart`);
      const plus = el('button', 'btn-line pick-step-btn', '+');
      plus.setAttribute('aria-label', 'More holes apart');
      plus.disabled = curS >= maxS;

      const setSpread = (next: number) => {
        currentSpread = Math.max(minS, Math.min(maxS, next));
        lbl.textContent = `Legs ${currentSpread} ${currentSpread === 1 ? 'hole' : 'holes'} apart`;
        minus.disabled = currentSpread <= minS;
        plus.disabled = currentSpread >= maxS;
        preview.showBox(entry, currentSpread);
      };
      minus.addEventListener('click', () => setSpread((currentSpread ?? curS) - 1));
      plus.addEventListener('click', () => setSpread((currentSpread ?? curS) + 1));
      stepRow.append(minus, lbl, plus);
      aboutEl.append(stepRow);
    }

    if (VALUE_KINDS.has(entry.kind)) {
      const valRow = document.createElement('label');
      valRow.className = 'pick-val-row';
      const valLbl = document.createElement('span');
      valLbl.textContent = 'Value';
      const valInput = document.createElement('input');
      valInput.type = 'text';
      valInput.className = 'field pick-val-input';
      valInput.placeholder = entry.kind === 'resistor' ? 'e.g. 330, 10k' : entry.kind === 'capacitor' ? 'e.g. 10 uF, 100 nF' : 'e.g. 16 MHz';
      valInput.value = currentValue;
      valInput.maxLength = 32;
      valInput.addEventListener('input', () => { currentValue = valInput.value; });
      valRow.append(valLbl, valInput);
      aboutEl.append(valRow);
    }

    aboutEl.append(el('span', 'pick-credit', `${credit.name}, ${credit.licence}`));

    const offBtn = el('button', entry.off ? 'btn-primary' : 'btn-line', 'Off the board');
    offBtn.addEventListener('click', () => pickActive(true));
    const onBtn = el('button', entry.off ? 'btn-line' : 'btn-primary', 'Put on the board');
    onBtn.addEventListener('click', () => pickActive(false));
    actEl.replaceChildren(...(entry.off ? [onBtn, offBtn] : [offBtn, onBtn]));
  }

  function setActive(idx: number, scroll = true) {
    const maxIdx = visibleCount(); // inclusive of "Make your own part" row
    activeIdx = Math.max(0, Math.min(idx, maxIdx));
    const options = listEl.querySelectorAll<HTMLButtonElement>('[role="option"]');
    options.forEach((btn, i) => {
      const sel = i === activeIdx;
      btn.setAttribute('aria-selected', String(sel));
      if (sel) {
        searchInput.setAttribute('aria-activedescendant', btn.id);
        if (scroll) btn.scrollIntoView({ block: 'nearest' });
      }
    });
    renderLook();
  }

  function renderList() {
    if (!data) return;
    const rawQ = searchInput.value.trim();
    const words = normQuery(rawQ).split(/\s+/).filter(Boolean);
    const isKindChip = chip !== 'Common' && chip !== 'All';

    // Filter
    if (words.length > 0) {
      const pool = isKindChip ? data.items.filter(it => it.plainKind === chip) : data.items;
      const scored: { it: IndexedEntry; rank: number }[] = [];
      for (const it of pool) {
        let rank = 0;
        let ok = true;
        for (const w of words) {
          const r = wordMatchesEntry(w, it);
          if (r >= 99) { ok = false; break; }
          rank += r;
        }
        if (ok) scored.push({ it, rank });
      }
      scored.sort(
        (a, b) =>
          a.rank - b.rank ||
          a.it.homeRank - b.it.homeRank ||
          a.it.commonRank - b.it.commonRank ||
          a.it.entry.name.localeCompare(b.it.entry.name),
      );
      shown = scored.map(s => s.it);
    } else if (chip === 'Common') {
      shown = data.items
        .filter(it => typeof it.entry.common === 'number')
        .sort((a, b) => (a.entry.common as number) - (b.entry.common as number));
    } else if (chip === 'All') {
      shown = data.items.slice();
    } else {
      shown = data.items.filter(it => it.plainKind === chip);
    }

    for (const c of kindsBar.children) c.setAttribute('aria-pressed', String(c.textContent === (words.length > 0 && chip === 'Common' ? 'All' : chip)));

    const nodes: Node[] = [];

    // Missing-part banner at top when search matches a missing item
    // for a name of its own ('pico'), or when nothing on the shelf fits: 'led' is not a search for the one LED nobody has
    const onShelf = shown.some(it => words.every(w => it.low.split(/[^a-z0-9.]+/).includes(w)));
    const missingHit = words.length > 0 && (!onShelf || words.some(w => !GENERIC.has(w))) ? matchMissing(words, data.missing) : null;
    if (missingHit) {
      const banner = document.createElement('div');
      banner.className = 'pick-missing';
      const msg = document.createElement('p');
      msg.textContent = `No open library has the pins of ${missingHit.name}. Enter them from your own part.`;
      const enterBtn = document.createElement('button');
      enterBtn.type = 'button';
      enterBtn.className = 'btn-line';
      enterBtn.textContent = 'Enter its pins';
      enterBtn.addEventListener('click', () => {
        cleanup();
        opts.onMakeOwn(missingHit.name);
      });
      banner.append(msg, enterBtn);
      nodes.push(banner);
    }

    const vc = visibleCount();
    for (let i = 0; i < vc; i++) {
      const { entry } = shown[i];
      const row = document.createElement('button');
      row.type = 'button';
      row.id = `pick-opt-${i}`;
      row.dataset.shelfId = entry.id;
      row.className = 'row';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      const lbl = document.createElement('span');
      lbl.className = 'row-label';
      lbl.textContent = entry.name;
      const fact = document.createElement('span');
      fact.className = 'row-fact';
      fact.textContent = `${entry.pins.length} ${entry.pins.length === 1 ? 'pin' : 'pins'}`;
      row.append(lbl, fact);
      row.addEventListener('click', () => setActive(i, false));
      row.addEventListener('dblclick', () => {
        setActive(i, false);
        pickActive();
      });
      nodes.push(row);
    }

    if (shown.length > CAP) {
      const more = document.createElement('div');
      more.className = 'pick-more';
      more.textContent = `${shown.length - CAP} more. Type to narrow them down.`;
      nodes.push(more);
    } else if (shown.length === 0 && words.length > 0 && !missingHit) {
      const empty = document.createElement('div');
      empty.className = 'pick-more';
      empty.textContent = `Nothing matched “${rawQ}”.`;
      nodes.push(empty);
    }

    // List always ends with "Make your own part"
    const ownRow = document.createElement('button');
    ownRow.type = 'button';
    ownRow.id = `pick-opt-${vc}`;
    ownRow.className = 'row pick-own-row';
    ownRow.setAttribute('role', 'option');
    ownRow.setAttribute('aria-selected', 'false');
    const ownLbl = document.createElement('span');
    ownLbl.className = 'row-label';
    ownLbl.textContent = 'Make your own part';
    const ownFact = document.createElement('span');
    ownFact.className = 'row-fact';
    ownFact.textContent = 'Custom';
    ownRow.append(ownLbl, ownFact);
    ownRow.addEventListener('click', () => {
      cleanup();
      opts.onMakeOwn(words.length > 0 && shown.length === 0 ? rawQ : undefined);
    });
    nodes.push(ownRow);

    listEl.replaceChildren(...nodes);
    setActive(0, false);
  }

  function renderChips() {
    if (!data) return;
    const allChips = ['Common', 'All', ...data.availablePlainKinds];
    kindsBar.replaceChildren(
      ...allChips.map(name => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.textContent = name;
        b.setAttribute('aria-pressed', String(name === chip));
        b.addEventListener('click', () => {
          chip = name;
          for (const c of kindsBar.children) {
            c.setAttribute('aria-pressed', String(c === b));
          }
          renderList();
          if (!isTouch) searchInput.focus({ preventScroll: true });
        });
        return b;
      }),
    );
  }

  const onDialogKeyDown = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step !== undefined) {
      e.preventDefault();
      setActive(activeIdx + step);
      return;
    }
    if (e.key === 'Enter') {
      const target = e.target as HTMLElement | null;
      // Let explicit buttons (Off the board, Enter its pins, chips, steppers, close) handle their own Enter
      if (target && target.tagName === 'BUTTON' && !target.classList.contains('row')) return;
      e.preventDefault();
      pickActive();
    }
  };

  searchInput.addEventListener('input', () => renderList());
  dialogEl.addEventListener('keydown', onDialogKeyDown);

  // Loading state while shelf.json loads on first open
  listEl.replaceChildren(Object.assign(document.createElement('div'), { className: 'pick-more', textContent: 'Loading parts…' }));
  void loadShelfOnce()
    .then(loaded => {
      if (closed) return;
      data = loaded;
      renderChips();
      renderList();
      lookDebug.lastOpenMs = Math.round(performance.now() - openStart);
    })
    .catch(err => {
      if (closed) return;
      const msg = document.createElement('div');
      msg.className = 'pick-more';
      msg.textContent = err instanceof Error ? err.message : 'Could not load parts list.';
      const ownRow = document.createElement('button');
      ownRow.type = 'button';
      ownRow.className = 'row pick-own-row';
      ownRow.setAttribute('role', 'option');
      ownRow.append(Object.assign(document.createElement('span'), { className: 'row-label', textContent: 'Make your own part' }));
      ownRow.addEventListener('click', () => { cleanup(); opts.onMakeOwn(); });
      listEl.replaceChildren(msg, ownRow);
    });
}
