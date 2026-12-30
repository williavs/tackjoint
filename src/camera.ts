// The eye: a perspective and an orthographic camera sharing one orbit, and framing what is shown so all of it fits the canvas.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
const persp = new THREE.PerspectiveCamera(35, 1, 1, 8000), ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -8000, 8000);
persp.position.set(0, -330, 270);
const MAX_HOLE_PITCH_PX = 59.8;
let holePitchMm = 2.54;
let viewH = 1;
let framedDist = Infinity;
let framedBox: THREE.Box3 | null = null;
const framedDir = new THREE.Vector3();
let framedMargin = 1.12;

/** The camera in use: a live binding, it changes when the projection does. */
export let camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = persp;
export let orbit: OrbitControls;
/** Where each look comes from, as a direction from the target. iso: the opening view, square on from the front so the halves sit even. */
export const LOOKS: Record<string, number[]> = { iso: [0, -1, 0.82], top: [0, -0.001, 1], front: [0, -1, 0.05], back: [0, 1, 0.05], left: [-1, 0, 0.05], right: [1, 0, 0.05], under: [0, -0.001, -1] };
/** Set by the person moving the camera: until then every new build is framed again (late parts, the canvas settling). */
export let touched = false;
let gestureStart: { pos: THREE.Vector3; target: THREE.Vector3; zoom: number } | null = null;

function fitMetrics(box: THREE.Box3, dir: THREE.Vector3, aspect: number, margin: number) {
  const to = box.getCenter(new THREE.Vector3());
  const back = dir.clone().normalize();
  const up = Math.abs(back.z) > 0.999 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  const across = up.clone().cross(back).normalize();
  const upward = back.clone().cross(across);
  const corners = [0, 1, 2, 3, 4, 5, 6, 7]
    .map(i => new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(to))
    .map(c => [c.dot(across), c.dot(upward), c.dot(back)]);
  const tanV = Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
  const tanH = tanV * aspect;
  const dist = Math.max(...corners.map(([x, y, z]) => z + margin * Math.max(Math.abs(x) / tanH, Math.abs(y) / tanV)));
  const half = margin * Math.max(...corners.map(([x, y]) => Math.max(Math.abs(y), Math.abs(x) / aspect)));
  const nearZ = Math.max(0, ...corners.map(([, , z]) => z));
  return { to, dist, half, nearZ };
}

function syncZoomLimits() {
  if (!orbit) return;
  const h = Math.max(1, viewH);
  const orthoH = Math.abs(ortho.top - ortho.bottom);
  let minZoom = 1;
  let maxDist = framedDist;
  let nearZ = 0;
  if (framedBox) {
    const curDir = camera.position.clone().sub(orbit.target);
    const dir = curDir.lengthSq() > 1e-9 ? curDir.normalize() : framedDir;
    const fit = fitMetrics(framedBox, dir, persp.aspect, framedMargin);
    if (fit.half > 0) minZoom = Math.min(1, (orthoH / 2) / fit.half);
    maxDist = Number.isFinite(framedDist) ? Math.max(framedDist, fit.dist) : fit.dist;
    nearZ = fit.nearZ;
  }
  if (camera === ortho && ortho.zoom > 0) minZoom = Math.min(minZoom, ortho.zoom);
  const curDist = camera === persp ? persp.position.distanceTo(orbit.target) : 0;
  if (curDist > 0) maxDist = Math.max(maxDist, curDist);
  orbit.minZoom = minZoom;
  orbit.maxZoom = Math.max(minZoom, (MAX_HOLE_PITCH_PX * orthoH) / (holePitchMm * h));
  const tanV = Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
  let minDist = (holePitchMm * h) / (2 * MAX_HOLE_PITCH_PX * tanV) + nearZ;
  if (curDist > 0) minDist = Math.min(minDist, curDist);
  orbit.maxDistance = maxDist;
  orbit.minDistance = Math.min(maxDist, minDist);
}

export function setHolePitch(mm: number) {
  holePitchMm = mm;
  syncZoomLimits();
}

export function bind(canvas: HTMLCanvasElement, changed: () => void) {
  orbit = new OrbitControls(camera, canvas);
  orbit.enablePan = true;
  orbit.screenSpacePanning = true;
  orbit.zoomToCursor = camera === ortho;
  orbit.touches.ONE = THREE.TOUCH.ROTATE;
  orbit.touches.TWO = THREE.TOUCH.DOLLY_PAN;
  viewH = canvas.clientHeight || 1;
  orbit.addEventListener('change', changed);
  orbit.addEventListener('start', () => {
    gestureStart ??= { pos: camera.position.clone(), target: orbit.target.clone(), zoom: camera.zoom };
  });
  orbit.addEventListener('end', () => {
    if (gestureStart) {
      const moved = camera.position.distanceToSquared(gestureStart.pos) > 1e-8
        || orbit.target.distanceToSquared(gestureStart.target) > 1e-8
        || Math.abs(camera.zoom - gestureStart.zoom) > 1e-6;
      if (moved) touched = true;
      gestureStart = null;
    }
    syncZoomLimits();
  });
}

/** Match the canvas: the perspective's aspect, and for ortho keep pixels/mm and the top edge when touched. */
export function resize(w: number, h: number) {
  const oldH = viewH;
  viewH = h;
  persp.aspect = w / h; persp.updateProjectionMatrix();
  const half = (ortho.top - ortho.bottom) / 2;
  if (touched && camera === ortho && oldH > 1 && h > 0 && h !== oldH) {
    const newHalf = half * (h / oldH);
    const shift = new THREE.Vector3(0, 1, 0)
      .applyQuaternion(ortho.quaternion)
      .multiplyScalar((half - newHalf) / ortho.zoom);
    ortho.position.add(shift);
    orbit.target.add(shift);
    Object.assign(ortho, { top: newHalf, bottom: -newHalf, left: -newHalf * w / h, right: newHalf * w / h });
    ortho.updateProjectionMatrix();
    ortho.updateMatrixWorld();
  } else {
    Object.assign(ortho, { left: -half * w / h, right: half * w / h });
    ortho.updateProjectionMatrix();
  }
  syncZoomLimits();
}

/** Switch projection, keeping the view: the orthographic height is what the perspective saw at the target. */
export function project(orthographic: boolean) {
  if (orthographic === (camera === ortho)) {
    if (orbit) orbit.zoomToCursor = orthographic;
    return;
  }
  const d = persp.position.distanceTo(orbit.target), aspect = persp.aspect;
  if (orthographic) {
    const half = d * Math.tan(THREE.MathUtils.degToRad(persp.fov / 2)) / persp.zoom;
    Object.assign(ortho, { top: half, bottom: -half, left: -half * aspect, right: half * aspect, zoom: 1 });
    ortho.position.copy(persp.position); ortho.quaternion.copy(persp.quaternion); ortho.updateProjectionMatrix();
    camera = ortho;
  } else {
    const half = (ortho.top / ortho.zoom), dist = half / Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
    persp.position.copy(ortho.position).sub(orbit.target).setLength(dist).add(orbit.target);
    camera = persp;
  }
  orbit.object = camera;
  orbit.zoomToCursor = orthographic;
  syncZoomLimits();
  orbit.update();
}

/** Frame a box: look at its middle from `from` (or from where the camera is now) at the distance (or zoom) where every corner is in view. */
export function frame(box: THREE.Box3, from?: number[], margin = 1.12, limitBox?: THREE.Box3) {
  if (box.isEmpty()) return;
  const dir = from ? new THREE.Vector3(...from).normalize() : camera.position.clone().sub(orbit.target).normalize();
  const aspect = persp.aspect;
  const { to, dist, half } = fitMetrics(box, dir, aspect, margin);
  orbit.target.copy(to);
  persp.position.copy(to).addScaledVector(dir, dist); persp.zoom = 1; persp.updateProjectionMatrix();
  Object.assign(ortho, { top: half, bottom: -half, left: -half * aspect, right: half * aspect, zoom: 1 });
  ortho.position.copy(to).addScaledVector(dir, Math.max(dist, 1000)); ortho.updateProjectionMatrix();
  const lb = limitBox && !limitBox.isEmpty() ? limitBox : box;
  const limitMargin = Math.max(margin, 1.12);
  framedBox = lb.clone();
  framedDir.copy(dir);
  framedMargin = limitMargin;
  framedDist = lb === box && limitMargin === margin ? dist : fitMetrics(lb, dir, aspect, limitMargin).dist;
  syncZoomLimits();
  orbit.update();
  gestureStart = null;
  touched = false;
}
