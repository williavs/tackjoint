import * as THREE from 'three';
import { holeIdAt, holeXY, parseHoleId } from './core/board.ts';
import { boardTextureSize, boardX, faceZ, outward } from './core/extras.ts';
import { applyHomography, solveHomography } from './core/homography.ts';
import type { Board, Side } from './core/types.ts';
import type { BoardMeshResult } from './boardMesh.ts';
import { STORAGE_PREFIX } from './edit.ts';

const PX_PER_MM = 20, PHOTO_OPACITY = 0.3, MAX_SRC_PX = 2048;

export interface PhotoHost {
  board: Board; boardMesh: BoardMeshResult; rootGroup: THREE.Group;
  photoKeyPrefix?: string;
  dialogEl: HTMLDialogElement; statEl: HTMLElement; onChange: () => void;
}
interface FacePhoto { canvas: HTMLCanvasElement; mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; tex: THREE.CanvasTexture; }

let host: PhotoHost | null = null;
const photoGroup = Object.assign(new THREE.Group(), { name: 'board-photos' });
const faces: Record<Side, FacePhoto | null> = { front: null, back: null };
let visible = true;

const storageKey = (board: Board, face: Side) => `${host?.photoKeyPrefix ?? `${STORAGE_PREFIX}${board.name}`}:photo:${face}`;

export function setBoard(board: Board) {
  if (host) host.board = board;
}
const cornerCoords = (b: Board): [number, number][] => [[0, 0], [b.board.cols - 1, 0], [b.board.cols - 1, b.board.rows - 1], [0, b.board.rows - 1]];
const cornerHints = (b: Board, face: Side) => face === 'front'
  ? ['top-left', 'top-right', 'bottom-right', 'bottom-left']
  : (boardX(b).flip ?? 'page') === 'end'
    ? ['bottom-left', 'bottom-right', 'top-right', 'top-left']
    : ['top-right', 'top-left', 'bottom-left', 'bottom-right'];

export function cornersOk(corners: [number, number][], face: Side): boolean {
  if (corners.length !== 4) return false;
  const sign = face === 'front' ? 1 : -1;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = corners[i], [x1, y1] = corners[(i + 1) % 4], [x2, y2] = corners[(i + 2) % 4];
    const ux = x1 - x0, uy = y1 - y0, vx = x2 - x1, vy = y2 - y1;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (!(len > 0) || (ux * vy - uy * vx) * sign <= len * 1e-3) return false;
  }
  return true;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not read that photo.'));
    img.src = src;
  });
}

export function rectify(
  img: HTMLImageElement, corners: [number, number][], board: Board,
  sizeMm: [number, number], center: [number, number],
): HTMLCanvasElement {
  const scale = Math.min(1, MAX_SRC_PX / Math.max(img.naturalWidth, img.naturalHeight));
  const srcW = Math.round(img.naturalWidth * scale), srcH = Math.round(img.naturalHeight * scale);
  const sxScale = srcW / img.naturalWidth, syScale = srcH / img.naturalHeight;
  const h = solveHomography(
    cornerCoords(board).map(([c, r]) => holeXY(board, c, r)),
    corners.map(([x, y]) => [x * sxScale, y * syScale]),
  );

  const srcCanvas = Object.assign(document.createElement('canvas'), { width: srcW, height: srcH });
  const srcCtx = srcCanvas.getContext('2d')!;
  srcCtx.drawImage(img, 0, 0, srcW, srcH);
  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const { w: outW, h: outH } = boardTextureSize(sizeMm[0], sizeMm[1], PX_PER_MM);
  const outCanvas = Object.assign(document.createElement('canvas'), { width: outW, height: outH });
  const outCtx = outCanvas.getContext('2d')!;
  const outImg = outCtx.createImageData(outW, outH), dst = outImg.data;
  const x0 = center[0] - sizeMm[0] / 2, y1 = center[1] + sizeMm[1] / 2, dx = sizeMm[0] / outW, dy = sizeMm[1] / outH;

  for (let oy = 0; oy < outH; oy++) {
    const by = y1 - (oy + 0.5) * dy, rowOff = oy * outW * 4;
    for (let ox = 0; ox < outW; ox++) {
      const [sx, sy] = applyHomography(h, [x0 + (ox + 0.5) * dx, by]);
      const ix = Math.floor(sx), iy = Math.floor(sy), di = rowOff + ox * 4;
      if (ix < 0 || ix >= srcW || iy < 0 || iy >= srcH) {
        dst[di] = dst[di + 1] = dst[di + 2] = 0x80; dst[di + 3] = 255;
      } else {
        const si = (iy * srcW + ix) * 4;
        dst[di] = srcData[si]; dst[di + 1] = srcData[si + 1]; dst[di + 2] = srcData[si + 2]; dst[di + 3] = srcData[si + 3];
      }
    }
  }
  outCtx.putImageData(outImg, 0, 0);
  return outCanvas;
}

function disposeFace(face: Side) {
  const rec = faces[face];
  if (!rec) return;
  photoGroup.remove(rec.mesh);
  rec.mesh.geometry.dispose(); rec.mat.dispose(); rec.tex.dispose();
  faces[face] = null;
}

function mountCanvas(face: Side, canvas: HTMLCanvasElement) {
  if (!host) return;
  disposeFace(face);
  const { board, boardMesh } = host;
  const [w, h] = boardMesh.sizeMm, [cx, cy] = boardMesh.center;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  mesh.position.set(cx, cy, faceZ(board, face) + outward(face) * 0.02);
  mesh.renderOrder = -1; mesh.name = `photo-${face}`;
  photoGroup.add(mesh);
  faces[face] = { canvas, mesh, mat, tex };
  photoGroup.visible = visible;
}

function commitRectified(face: Side, img: HTMLImageElement, corners: [number, number][]) {
  if (!host) throw new Error('photo: not initialized');
  const canvas = rectify(img, corners, host.board, host.boardMesh.sizeMm, host.boardMesh.center);
  visible = true;
  mountCanvas(face, canvas);
  const key = storageKey(host.board, face);
  localStorage.removeItem(key);
  let saved = true;
  try { localStorage.setItem(key, canvas.toDataURL('image/jpeg', 0.7)); } catch { saved = false; }
  host.statEl.textContent = saved ? 'Photo added.' : 'Photo not kept: browser storage is full.';
  host.onChange();
}

export function initPhoto(h: PhotoHost) {
  host = h; h.dialogEl.tabIndex = -1; h.rootGroup.add(photoGroup);
}

export async function restorePhotos(): Promise<void> {
  if (!host) return;
  let restored = false;
  for (const face of ['front', 'back'] as Side[]) {
    const dataUrl = localStorage.getItem(storageKey(host.board, face));
    if (!dataUrl) continue;
    try {
      const img = await loadImage(dataUrl);
      const canvas = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
      canvas.getContext('2d')!.drawImage(img, 0, 0);
      mountCanvas(face, canvas);
      restored = true;
    } catch { /* ignore invalid stored photo */ }
  }
  if (restored) host.onChange();
}

export async function applyPhoto(face: Side, src: string, corners: [number, number][]): Promise<boolean> {
  if (!host || !cornersOk(corners, face)) return false;
  try { commitRectified(face, await loadImage(src), corners); return true; }
  catch (err) { host.statEl.textContent = err instanceof Error ? err.message : 'Could not read that photo.'; return false; }
}

export function openPhotoFile(face: Side, file: File) {
  const reader = new FileReader();
  reader.onload = () => { if (typeof reader.result === 'string') void openPhotoPick(face, reader.result); };
  reader.onerror = () => { if (host) host.statEl.textContent = 'Could not read that photo.'; };
  reader.readAsDataURL(file);
}

export async function openPhotoPick(face: Side, src: string): Promise<boolean> {
  if (!host) return false;
  let img: HTMLImageElement;
  try {
    img = await loadImage(src);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const p = host.dialogEl.open ? host.dialogEl.querySelector('.photo-pick-prompt') : null;
    if (p) p.textContent = msg;
    host.statEl.textContent = msg;
    return false;
  }

  const h = host, dialog = h.dialogEl;
  const holeIds = cornerCoords(h.board).map(([c, r]) => holeIdAt(h.board, c, r) ?? '');
  const hints = cornerHints(h.board, face);
  const points: [number, number][] = [];
  const dots: HTMLElement[] = [];

  const bar = Object.assign(document.createElement('div'), { className: 'photo-pick-bar' });
  const promptEl = Object.assign(document.createElement('span'), { className: 'photo-pick-prompt' });
  const cancelBtn = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Cancel' });
  bar.append(promptEl, cancelBtn);

  const stage = Object.assign(document.createElement('div'), { className: 'photo-pick-stage' });
  const wrap = Object.assign(document.createElement('div'), { className: 'photo-pick-wrap' });
  img.className = 'photo-pick-img'; img.draggable = false;
  wrap.append(img); stage.append(wrap);

  const updatePrompt = () => {
    const i = points.length;
    promptEl.textContent = `Photo of the ${face} face. Click the centre of hole ${holeIds[i]} (${hints[i]}). ${i + 1} of 4.`;
  };
  const renderDots = () => {
    for (const d of dots) d.remove();
    dots.length = 0;
    for (const [px, py] of points) {
      const dot = Object.assign(document.createElement('span'), { className: 'photo-pick-dot' });
      dot.style.left = `${(px / img.naturalWidth) * 100}%`;
      dot.style.top = `${(py / img.naturalHeight) * 100}%`;
      wrap.append(dot); dots.push(dot);
    }
  };
  const failPick = (msg: string) => {
    points.length = 0; renderDots();
    promptEl.textContent = msg; h.statEl.textContent = msg;
  };

  cancelBtn.addEventListener('click', () => dialog.close());
  img.addEventListener('click', e => {
    if (points.length >= 4) return;
    const rect = img.getBoundingClientRect();
    points.push([((e.clientX - rect.left) / rect.width) * img.naturalWidth, ((e.clientY - rect.top) / rect.height) * img.naturalHeight]);
    renderDots();
    if (points.length < 4) { updatePrompt(); return; }
    if (!cornersOk(points, face)) {
      failPick(`Those corners are out of order or in a line. Start again: click hole ${holeIds[0]}.`);
      return;
    }
    try { commitRectified(face, img, points.slice()); dialog.close(); }
    catch { failPick(`Those corners did not line up. Start again: click hole ${holeIds[0]}.`); }
  });

  dialog.replaceChildren(bar, stage);
  dialog.onkeydown = e => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (points.length > 0) { points.pop(); renderDots(); updatePrompt(); }
    }
  };
  dialog.onclose = () => { dialog.replaceChildren(); dialog.onkeydown = null; };
  updatePrompt();
  if (!dialog.open) dialog.showModal();
  return true;
}

export function clearPhoto(face?: Side) {
  if (!host) return;
  for (const f of face ? [face] : (['front', 'back'] as Side[])) {
    disposeFace(f);
    localStorage.removeItem(storageKey(host.board, f));
  }
  host.onChange();
}

export function togglePhotoVisible() { visible = !visible; photoGroup.visible = visible; host?.onChange(); }

export function getPhotoPixel(face: Side, holeId: string): [number, number, number, number] | null {
  if (!host) return null;
  const rec = faces[face];
  if (!rec) return null;
  const cr = parseHoleId(host.board, holeId);
  if (!cr) return null;
  const [hx, hy] = holeXY(host.board, cr[0], cr[1]);
  const [w, h] = host.boardMesh.sizeMm, [cx, cy] = host.boardMesh.center;
  const ox = Math.floor(((hx - (cx - w / 2)) / w) * rec.canvas.width);
  const oy = Math.floor((((cy + h / 2) - hy) / h) * rec.canvas.height);
  if (ox < 0 || ox >= rec.canvas.width || oy < 0 || oy >= rec.canvas.height) return null;
  const d = rec.canvas.getContext('2d')!.getImageData(ox, oy, 1, 1).data;
  return [d[0], d[1], d[2], d[3]];
}

export const photoOpacity = (side: Side) => (visible && faces[side] ? PHOTO_OPACITY : 1);

export const getPhotoFacts = () => ({
  photos: { front: Boolean(faces.front), back: Boolean(faces.back), visible },
});
