import * as THREE from 'three';
import { LOOKS, bind, camera, frame, orbit, project, resize, touched } from './camera';
import type { Side } from './core/types.ts';

export type ViewName = 'front' | 'back' | 'iso';

export const VIEW_LOOKS: Record<ViewName, number[]> = {
  front: [0, -0.001, 1],
  back: [0, 0.001, -1],
  iso: LOOKS.iso,
};

const canvasEl = document.querySelector<HTMLCanvasElement>('#view');
if (!canvasEl) throw new Error('missing #view canvas');
const canvas: HTMLCanvasElement = canvasEl;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.localClippingEnabled = true;

export const scene = new THREE.Scene();

const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(-150, -250, 400);
const under = new THREE.DirectionalLight(0xffffff, 1.5);
under.position.set(100, 150, -400);
const sky = new THREE.HemisphereLight(0xffffff, 0x50525a, 1.6);

const model = new THREE.Group();
scene.add(model, sun, under, sky);

const moveListeners: (() => void)[] = [];
let flipRaf = 0;
let flipStartMs = -Infinity;
let flipEndMs = -Infinity;
const ignoredFlipPointers = new Set<number>();
let currentView: ViewName = 'iso';

const ignoreFlipPointer = (e: PointerEvent) => {
  if (e.type === 'pointerdown') {
    if (e.target !== canvas || (!isFlipping() && !(e.timeStamp >= flipStartMs && e.timeStamp <= flipEndMs))) return;
    ignoredFlipPointers.add(e.pointerId);
  } else if (!ignoredFlipPointers.has(e.pointerId)) return;
  else if (e.type === 'pointerup' || e.type === 'pointercancel') ignoredFlipPointers.delete(e.pointerId);
  e.preventDefault();
  e.stopImmediatePropagation();
};
for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const) window.addEventListener(t, ignoreFlipPointer, true);
window.addEventListener('blur', () => ignoredFlipPointers.clear());

export function restoreOrbitForView() {
  if (!isFlipping()) orbit.enabled = true;
  orbit.enableRotate = currentView === 'iso';
  orbit.enablePan = true;
}

function cancelFlip() {
  if (flipRaf) {
    cancelAnimationFrame(flipRaf);
    flipRaf = 0;
    flipEndMs = performance.now();
    camera.up.set(0, 0, 1);
    orbit.enabled = true;
  }
}

bind(canvas, () => {
  for (const fn of moveListeners) fn();
  draw();
});

let pendingFrom: number[] | undefined | null = null;
let lastFrom: number[] | undefined = LOOKS.iso;
let frameBoxProvider: (() => THREE.Box3 | null) | null = null;
let queued = false;
let onNextFrame: (() => void)[] = [];

export function setFrameBoxProvider(fn: (() => THREE.Box3 | null) | null) {
  frameBoxProvider = fn;
}

function frameModel(dir?: number[]) {
  model.updateMatrixWorld(true);
  const whole = new THREE.Box3().setFromObject(model);
  const target = frameBoxProvider?.() ?? null;
  const hasTarget = Boolean(target && !target.isEmpty());
  frame(hasTarget ? target! : whole, dir, hasTarget ? 1.06 : 1.12, whole);
}

export function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

export function disposeObject(root: THREE.Object3D) {
  const seenGeo = new Set<THREE.BufferGeometry>();
  const seenMat = new Set<THREE.Material>();
  root.traverse(obj => {
    const o = obj as { isSprite?: boolean; geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
    if (!o.isSprite && o.geometry && !o.geometry.userData?.cached && !seenGeo.has(o.geometry)) {
      seenGeo.add(o.geometry);
      o.geometry.dispose();
    }
    if (!o.material) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (m.userData?.cached || seenMat.has(m)) continue;
      seenMat.add(m);
      const map = (m as { map?: THREE.Texture | null }).map;
      if (map && !map.userData?.cached) map.dispose();
      m.dispose();
    }
  });
}

function syncSize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return false;
  const dpr = devicePixelRatio;
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    resize(w, h);
  }
  return true;
}

export function syncCanvasSize() {
  syncSize();
}

export function reframeIfUntouched() {
  if (!syncSize()) return;
  if (!isFlipping() && !touched && model.children.length > 0) {
    frameModel(lastFrom);
    pendingFrom = null;
    for (const fn of moveListeners) fn();
  }
  draw();
}

function render() {
  if (!syncSize()) return;
  if (!isFlipping() && pendingFrom !== null) {
    frameModel(pendingFrom);
    pendingFrom = null;
    for (const fn of moveListeners) fn();
  }
  if (!isFlipping()) renderer.render(scene, camera);
  const cbs = onNextFrame;
  onNextFrame = [];
  for (const fn of cbs) fn();
}

export function draw(after?: () => void) {
  if (after) onNextFrame.push(after);
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    render();
  });
}

export function show(obj: THREE.Object3D, from: number[] = LOOKS.iso) {
  model.clear();
  model.add(obj);
  if (isFlipping()) return;
  lastFrom = from;
  pendingFrom = from;
  draw();
}

export function setView(name: ViewName) {
  const dir = VIEW_LOOKS[name];
  if (!dir) throw new Error(`unknown view "${name}"`);
  cancelFlip();
  currentView = name;
  const isIso = name === 'iso';
  project(!isIso);
  orbit.zoomToCursor = !isIso;
  orbit.enableRotate = isIso;
  orbit.enablePan = true;
  orbit.screenSpacePanning = true;
  orbit.touches.ONE = isIso ? THREE.TOUCH.ROTATE : THREE.TOUCH.PAN;
  lastFrom = dir;
  if (syncSize() && model.children.length > 0) {
    frameModel(dir);
    pendingFrom = null;
    for (const fn of moveListeners) fn();
  } else {
    pendingFrom = dir;
  }
  draw();
}

const viewDir = new THREE.Vector3();

export function isFlipping(): boolean {
  return flipRaf !== 0;
}

export function facingSide(): Side {
  camera.getWorldDirection(viewDir);
  return viewDir.z <= 0 ? 'front' : 'back';
}

export function flipView(onDone?: (landed: 'front' | 'back') => void) {
  cancelFlip();
  const targetSide: 'front' | 'back' = facingSide() === 'front' ? 'back' : 'front';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    setView(targetSide);
    onDone?.(targetSide);
    return;
  }

  project(true);
  orbit.zoomToCursor = true;
  orbit.enableRotate = false;
  orbit.touches.ONE = THREE.TOUCH.PAN;
  orbit.enabled = false;
  const target = orbit.target.clone();
  const startOff = camera.position.clone().sub(target);
  const dist = Math.max(startOff.length(), 100);
  const startAngle = Math.atan2(startOff.x, startOff.z);
  const endAngle = targetSide === 'back' ? Math.PI : 0;
  const endY = (targetSide === 'back' ? 0.001 : -0.001) * dist;
  const duration = 300;
  const t0 = performance.now();
  flipStartMs = t0;
  pendingFrom = null;

  const step = (now: number) => {
    const raw = Math.min(1, (now - t0) / duration);
    const u = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
    const ang = startAngle + (endAngle - startAngle) * u;
    const yOff = startOff.y * (1 - u) + endY * u;
    const xz = Math.sqrt(Math.max(0, dist * dist - yOff * yOff));
    camera.up.set(0, 1, 0);
    camera.position.set(target.x + Math.sin(ang) * xz, target.y + yOff, target.z + Math.cos(ang) * xz);
    camera.lookAt(target);
    for (const fn of moveListeners) fn();
    if (syncSize()) renderer.render(scene, camera);

    if (raw < 1) {
      flipRaf = requestAnimationFrame(step);
    } else {
      flipRaf = 0;
      flipEndMs = performance.now();
      camera.up.set(0, 0, 1);
      orbit.enabled = true;
      setView(targetSide);
      onDone?.(targetSide);
    }
  };
  flipRaf = requestAnimationFrame(step);
}

export function onCameraMove(fn: () => void) {
  moveListeners.push(fn);
}

export function getCanvas(): HTMLCanvasElement {
  return canvas;
}

new ResizeObserver(() => {
  if (!isFlipping() && !touched && model.children.length) pendingFrom ??= lastFrom;
  draw();
}).observe(canvas);
