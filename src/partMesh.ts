import * as THREE from 'three';
import { colIndexOf, holeXY, parseHoleId, pinCoords, rowIndexOf } from './core/board.ts';
import { type BodyBox, DEFAULTS, GLUED_DEFAULT_SIZE_MM, GLUE_LIFT_MM, bodyBoxMm, faceZ, gluedOf, jointFace, outward, padsLayoutMm, padsOwner, partStandoffMm, partX } from './core/extras.ts';
import { remapLedLensColors } from './core/pbm.ts';
import type { Board, Layout, OffboardPart, OnboardPart, Placement, Side } from './core/types.ts';
import { type ResolvedPartLook, getCachedPartLook, getSharedLookGeometries, resolvePartLook } from './lookCache.ts';
import { getSharedStepGeometry } from './stepCache.ts';
import { cssVar, disposeObject } from './view.ts';

export interface PartsMeshResult {
  group: THREE.Group;
  frontLabels: THREE.Group;
  backLabels: THREE.Group;
  bodyMeshes: THREE.Object3D[];
  offboardPosts: Map<string, THREE.Vector3>;
  offboardGroups: Map<string, THREE.Group>;
  padGroups: Map<string, THREE.Group>;
  partGroups: Map<string, THREE.Group>;
  setHighlightedPins: (refs: Set<string> | null) => void;
  setHighlightedParts: (ids: Set<string> | null) => void;
  setPartDanger: (partId: string, danger: boolean) => void;
  setBodyOpacity: (side: Side, opacity: number) => void;
  setPin1Visibility: (inBuild: boolean, activePartId: string | null) => void;
  dispose: () => void;
}

const PIN_RADIUS = 0.32; // diameter 0.64 mm
const CONE_BASE_RADIUS = 0.85;
const CONE_HEIGHT = 0.72;
const PIN1_DOT_RADIUS = 0.8;
const PIN1_DOT_H = 0.22;

export interface SurfaceProbe {
  at: (qx: number, qy: number) => { zOut: number; zNear: number } | null;
  placeDot: (px: number, py: number, dotR: number) => { x: number; y: number; zOut: number } | null;
}

/** Build a vertical-ray surface Z probe over mounted meshes in `root`'s local coordinate space. */
export function probeMeshesSurfaceZ(
  root: THREE.Object3D,
  meshes: readonly THREE.Mesh[],
  outSign: 1 | -1,
): SurfaceProbe {
  root.updateMatrixWorld(true);
  const rootInv = root.matrixWorld.clone().invert();
  const mat = new THREE.Matrix4();
  const bounds = new THREE.Box3(), tmpBox = new THREE.Box3();
  for (const mesh of meshes) {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingBox) continue;
    mat.multiplyMatrices(rootInv, mesh.matrixWorld);
    bounds.union(tmpBox.copy(mesh.geometry.boundingBox).applyMatrix4(mat));
  }
  const ray = new THREE.Raycaster();
  const orig = new THREE.Vector3(), dir = new THREE.Vector3(), pt = new THREE.Vector3();
  const cast = (qx: number, qy: number, zFrom: number, dz: number) => {
    orig.set(qx, qy, zFrom).applyMatrix4(root.matrixWorld);
    dir.set(0, 0, dz).transformDirection(root.matrixWorld);
    ray.set(orig, dir);
    return ray.intersectObjects([...meshes], false);
  };

  const at = (qx: number, qy: number): { zOut: number; zNear: number } | null => {
    if (bounds.isEmpty()) return null;
    const zTop = outSign > 0 ? bounds.max.z + 5 : bounds.min.z - 5;
    const zBot = outSign > 0 ? bounds.min.z - 5 : bounds.max.z + 5;
    let bestOut = -Infinity, bestNear = Infinity, hit = false;
    for (const h of [...cast(qx, qy, zTop, -outSign), ...cast(qx, qy, zBot, outSign)]) {
      const s = pt.copy(h.point).applyMatrix4(rootInv).z * outSign;
      if (s > bestOut) bestOut = s;
      if (s < bestNear) bestNear = s;
      hit = true;
    }
    return hit ? { zOut: bestOut * outSign, zNear: bestNear * outSign } : null;
  };

  const placeDot = (px: number, py: number, dotR: number): { x: number; y: number; zOut: number } | null => {
    const direct = at(px, py);
    if (direct) return { x: px, y: py, zOut: direct.zOut };
    if (bounds.isEmpty()) return null;
    const { min, max } = bounds;
    const insetX = Math.min(dotR, (max.x - min.x) * 0.45);
    const insetY = Math.min(dotR, (max.y - min.y) * 0.45);
    const cx = Math.max(min.x + insetX, Math.min(max.x - insetX, px));
    const cy = Math.max(min.y + insetY, Math.min(max.y - insetY, py));
    const clamped = at(cx, cy);
    if (clamped) return { x: cx, y: cy, zOut: clamped.zOut };
    const mx = (min.x + max.x) / 2, my = (min.y + max.y) / 2;
    for (let k = 1; k <= 10; k++) {
      const t = k / 10, sx = px + (mx - px) * t, sy = py + (my - py) * t;
      const h = at(sx, sy);
      if (h) return { x: sx, y: sy, zOut: h.zOut };
    }
    return null;
  };

  return { at, placeDot };
}

const pinLabelCache = new Map<string, { mat: THREE.SpriteMaterial; aspect: number }>();

function makePinSprite(text: string): THREE.Sprite {
  let entry = pinLabelCache.get(text);
  if (!entry) {
    const padX = 10, fontSize = 26, h = 40;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    const mono = cssVar('--mono', 'ui-monospace, Menlo, monospace');
    ctx.font = `bold ${fontSize}px ${mono}`;
    canvas.width = Math.max(40, Math.ceil(ctx.measureText(text).width) + padX * 2);
    canvas.height = h;
    ctx.fillStyle = 'rgba(20, 26, 28, 0.86)';
    ctx.fillRect(0, 0, canvas.width, h);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, canvas.width - 2, h - 2);
    ctx.font = `bold ${fontSize}px ${mono}`;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, canvas.width / 2, h / 2 + 1);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.userData.cached = true;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
    mat.userData.cached = true;
    entry = { mat, aspect: canvas.width / h };
    pinLabelCache.set(text, entry);
  }
  const sprite = new THREE.Sprite(entry.mat);
  const worldH = 1.65;
  sprite.scale.set(entry.aspect * worldH, worldH, 1);
  sprite.renderOrder = 20;
  return sprite;
}

function makeOffboardLabelMesh(
  id: string,
  part: OffboardPart,
  blockW: number,
  blockH: number,
  pinOffsetsY: number[],
  face: Side,
  z: number,
): THREE.Mesh {
  const pxPerMm = 20;
  const w = Math.round(blockW * pxPerMm);
  const h = Math.round(blockH * pxPerMm);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const mono = cssVar('--mono', 'ui-monospace, Menlo, monospace');
  const sans = cssVar('--font', 'system-ui, sans-serif');

  ctx.fillStyle = '#2d353c';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#7b8794';
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, w - 3, h - 3);

  const postsOnLeft = face === 'front';

  // Pin names aligned with posts
  ctx.font = `bold ${Math.round(1.15 * pxPerMm)}px ${mono}`;
  ctx.fillStyle = '#e5ecef';
  ctx.textBaseline = 'middle';
  ctx.textAlign = postsOnLeft ? 'left' : 'right';
  const pinTextX = postsOnLeft ? Math.round(0.7 * pxPerMm) : w - Math.round(0.7 * pxPerMm);
  for (let i = 0; i < part.pins.length; i++) {
    const py = (blockH / 2 - pinOffsetsY[i]) * pxPerMm;
    ctx.fillText(part.pins[i], pinTextX, py);
  }

  // Part id on opposite half from posts
  ctx.font = `bold ${Math.round(1.65 * pxPerMm)}px ${sans}`;
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = postsOnLeft ? 'right' : 'left';
  const idTextX = postsOnLeft ? w - Math.round(0.9 * pxPerMm) : Math.round(0.9 * pxPerMm);
  ctx.fillText(id, idTextX, h / 2);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(blockW, blockH), mat);
  mesh.position.z = z;
  if (face === 'back') mesh.rotation.y = Math.PI;
  return mesh;
}

interface PartBuildMats {
  pinMat: THREE.MeshStandardMaterial;
  pinDangerMat: THREE.MeshStandardMaterial;
  solderMat: THREE.MeshStandardMaterial;
  pin1Mat: THREE.MeshStandardMaterial;
  stripeMat: THREE.MeshStandardMaterial;
  bodyMat: THREE.MeshStandardMaterial;
}

function makePartPivot(board: Board, partId: string, part: OnboardPart, pl: Placement, prefix: string): { pivot: THREE.Group; rotGroup: THREE.Group } {
  const [px, py] = holeXY(board, colIndexOf(board, pl.col), rowIndexOf(board, pl.row));
  const so = partStandoffMm(part);
  const zBase = faceZ(board, pl.side) + outward(pl.side) * so;
  const rotRad = ((((pl.rot ?? 0) % 360) + 360) % 360) * (Math.PI / 180);

  const pivot = new THREE.Group();
  pivot.name = `${prefix}-pivot-${partId}`;
  pivot.position.set(px, py, zBase);
  if (pl.side === 'back') pivot.rotation.set(0, Math.PI, 0);

  const rotGroup = new THREE.Group();
  rotGroup.rotation.set(0, 0, -rotRad);
  pivot.add(rotGroup);
  return { pivot, rotGroup };
}

interface BuiltOnboardPart {
  group: THREE.Group;
  outline: THREE.LineSegments | null;
  boxMesh: THREE.Mesh;
  stripeMesh: THREE.Mesh | null;
  pin1Dot: THREE.Mesh | null;
  pin1XY: [number, number] | null;
  dotR: number;
  sideLabels: Array<{ sprite: THREE.Sprite; px: number; py: number }>;
  pinCyls: Array<{ mesh: THREE.Mesh; px: number; py: number; through: boolean; zTip: number; zBody: number; r: number }>;
}

function buildOnboardPartGroup(
  board: Board,
  partId: string,
  part: OnboardPart,
  pl: Placement,
  mats: PartBuildMats,
  opts?: {
    ghost?: boolean;
    accentColor?: THREE.Color;
    onPinMesh?: (ref: string, mesh: THREE.Mesh, kind: 'pin' | 'solder') => void;
    onPin1Mesh?: (dot: THREE.Mesh, ring: THREE.Mesh | null) => void;
    bodyMeshes?: THREE.Object3D[];
    frontLabels?: THREE.Group;
    backLabels?: THREE.Group;
  },
): BuiltOnboardPart {
  const pGroup = new THREE.Group();
  pGroup.name = opts?.ghost ? `ghost-${partId}` : `part-${partId}`;

  const box = bodyBoxMm(board, partId, pl);
  const x0 = box.cx - box.w / 2, x1 = box.cx + box.w / 2;
  const y0 = box.cy - box.l / 2, y1 = box.cy + box.l / 2;
  const bodyH = box.z1 - box.z0;
  const bodyGeo = new THREE.BoxGeometry(box.w, box.l, bodyH);
  const bodyMesh = new THREE.Mesh(bodyGeo, mats.bodyMat);
  bodyMesh.position.set(box.cx, box.cy, (box.z0 + box.z1) / 2);
  bodyMesh.name = `body-${partId}`;
  if (!opts?.ghost) {
    bodyMesh.userData = { pickKind: 'part', partId };
    opts?.bodyMeshes?.push(bodyMesh);
  }
  pGroup.add(bodyMesh);

  let outline: THREE.LineSegments | null = null;
  if (!opts?.ghost && opts?.accentColor) {
    outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(bodyGeo),
      new THREE.LineBasicMaterial({ color: opts.accentColor }),
    );
    outline.position.copy(bodyMesh.position);
    outline.scale.setScalar(1.015);
    outline.visible = false;
    outline.name = `outline-${partId}`;
    pGroup.add(outline);
  }

  const protrude = partX(part).protrude_mm ?? DEFAULTS.protrude_mm;
  const jFace = jointFace(part, pl.side);
  const through = jFace !== pl.side;
  const jz = faceZ(board, jFace);
  const jOut = outward(jFace);
  const zBody = pl.side === 'front' ? box.z0 : box.z1;
  const zTop = pl.side === 'front' ? box.z1 : box.z0;
  const zTip = jz + (through ? jOut * protrude : 0);
  const scale = board.board.pitch_mm / 2.54;
  const coords = pinCoords(board, partId, pl);

  let plusPos: [number, number] | null = null;
  let minusPos: [number, number] | null = null;
  let pin1Dot: THREE.Mesh | null = null;
  let pin1XY: [number, number] | null = null;
  const dotR = Math.min(PIN1_DOT_RADIUS, box.w * 0.35, box.l * 0.35);
  const sideLabels: BuiltOnboardPart['sideLabels'] = [];
  const pinCyls: BuiltOnboardPart['pinCyls'] = [];

  for (let i = 0; i < coords.length; i++) {
    const pc = coords[i];
    const [px, py] = holeXY(board, pc.c, pc.r);
    if (pc.pinName === '+') plusPos = [px, py];
    if (pc.pinName === '-') minusPos = [px, py];

    const oob = !pc.inBounds;
    const pinMat = oob && !opts?.ghost ? mats.pinDangerMat : mats.pinMat;
    const r = through ? PIN_RADIUS : PIN_RADIUS * 1.4;
    const len = through ? Math.abs(zTip - zBody) : Math.max(Math.abs(zBody - zTip), 0.35);
    const pinGeo = new THREE.CylinderGeometry(r, r, len, 10);
    pinGeo.rotateX(Math.PI / 2);
    const pinMesh = new THREE.Mesh(pinGeo, pinMat);
    pinMesh.position.set(px, py, through ? (zBody + zTip) / 2 : jz + jOut * (len / 2));
    pinMesh.name = `pin-${pc.pinRef}`;
    pGroup.add(pinMesh);
    pinCyls.push({ mesh: pinMesh, px, py, through, zTip, zBody, r });
    if (!oob) opts?.onPinMesh?.(pc.pinRef, pinMesh, 'pin');

    if (!opts?.ghost && !oob) {
      const coneGeo = new THREE.CylinderGeometry(PIN_RADIUS, CONE_BASE_RADIUS, CONE_HEIGHT, 14);
      coneGeo.rotateX((jOut * Math.PI) / 2);
      const coneMesh = new THREE.Mesh(coneGeo, mats.solderMat);
      coneMesh.position.set(px, py, jz + jOut * (0.02 + CONE_HEIGHT / 2));
      coneMesh.name = `solder-${pc.pinRef}`;
      pGroup.add(coneMesh);
      opts?.onPinMesh?.(pc.pinRef, coneMesh, 'solder');
    }

    if (i === 0) {
      const dotGeo = new THREE.CylinderGeometry(dotR, dotR, PIN1_DOT_H, 16);
      dotGeo.rotateX(Math.PI / 2);
      const dotMesh = new THREE.Mesh(dotGeo, mats.pin1Mat);
      dotMesh.position.set(
        Math.max(x0 + dotR, Math.min(x1 - dotR, px)),
        Math.max(y0 + dotR, Math.min(y1 - dotR, py)),
        zTop + outward(pl.side) * (PIN1_DOT_H / 2),
      );
      dotMesh.name = `pin1-dot-${partId}`;
      pGroup.add(dotMesh);
      pin1Dot = dotMesh;
      pin1XY = [px, py];

      let ringMesh: THREE.Mesh | null = null;
      if (!oob) {
        const ringGeo = new THREE.RingGeometry(0.98 * scale, 1.32 * scale, 24);
        if (jFace === 'back') ringGeo.rotateX(Math.PI);
        ringMesh = new THREE.Mesh(ringGeo, mats.pin1Mat);
        ringMesh.position.set(px, py, jz + jOut * 0.04);
        ringMesh.name = `pin1-ring-${partId}`;
        pGroup.add(ringMesh);
      }
      opts?.onPin1Mesh?.(dotMesh, ringMesh);
    }

    if (!opts?.ghost && !/^pin \d+$/i.test(pc.pinName)) {
      for (const [face, target] of [['front', opts?.frontLabels], ['back', opts?.backLabels]] as const) {
        if (!target || (face !== pl.side && face !== jFace)) continue;
        const sp = makePinSprite(pc.pinName);
        sp.position.set(px, py, (face === pl.side ? zTop : zTip) + outward(face) * 0.9);
        target.add(sp);
        if (face === pl.side) sideLabels.push({ sprite: sp, px, py });
      }
    }
  }

  let stripeMesh: THREE.Mesh | null = null;
  if (plusPos && minusPos) {
    const dx = minusPos[0] - plusPos[0], dy = minusPos[1] - plusPos[1];
    let stripeGeo: THREE.BoxGeometry;
    let sx = box.cx, sy = box.cy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const sw = Math.min(1.4, box.w * 0.28);
      stripeGeo = new THREE.BoxGeometry(sw, box.l + 0.06, bodyH + 0.08);
      sx = dx >= 0 ? x1 - sw / 2 + 0.03 : x0 + sw / 2 - 0.03;
    } else {
      const sl = Math.min(1.4, box.l * 0.28);
      stripeGeo = new THREE.BoxGeometry(box.w + 0.06, sl, bodyH + 0.08);
      sy = dy >= 0 ? y1 - sl / 2 + 0.03 : y0 + sl / 2 - 0.03;
    }
    const stripe = new THREE.Mesh(stripeGeo, mats.stripeMat);
    stripe.position.set(sx, sy, (box.z0 + box.z1) / 2);
    stripe.name = `polarity-${partId}`;
    if (!opts?.ghost) {
      stripe.userData = { pickKind: 'part', partId };
      opts?.bodyMeshes?.push(stripe);
    }
    pGroup.add(stripe);
    stripeMesh = stripe;
  }

  return { group: pGroup, outline, boxMesh: bodyMesh, stripeMesh, pin1Dot, pin1XY, dotR, sideLabels, pinCyls };
}

export function buildGhostPart(board: Board, partId: string, pl: Placement, danger: boolean): THREE.Group {
  const part = board.parts[partId];
  if (!part || part.kind !== 'onboard') throw new Error(`buildGhostPart: ${partId} is not an onboard part`);
  const dangerColor = new THREE.Color(cssVar('--bad', '#b3261e'));
  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  const bodyMat = new THREE.MeshStandardMaterial({
    color: danger ? dangerColor : new THREE.Color(part.color ?? '#4b5563'),
    emissive: danger ? dangerColor : accentColor,
    emissiveIntensity: danger ? 0.45 : 0.2,
    transparent: true, opacity: 0.48, depthWrite: false, roughness: 0.55, metalness: 0.05,
  });
  const pinMat = new THREE.MeshStandardMaterial({
    color: danger ? dangerColor : 0xd0d6dc,
    transparent: true, opacity: 0.6, depthWrite: false, metalness: 0.5, roughness: 0.3,
  });
  const pin1Mat = new THREE.MeshStandardMaterial({
    color: danger ? dangerColor : accentColor,
    emissive: danger ? dangerColor : accentColor,
    emissiveIntensity: 0.5, transparent: true, opacity: 0.75, depthWrite: false,
  });
  const stripeMat = new THREE.MeshStandardMaterial({
    color: danger ? dangerColor : 0xeaf0f5, transparent: true, opacity: 0.5, depthWrite: false,
  });

  return buildOnboardPartGroup(
    board, partId, part, pl,
    { bodyMat, pinMat, pinDangerMat: pinMat, solderMat: pinMat, pin1Mat, stripeMat },
    { ghost: true },
  ).group;
}

/** A see-through body box: the ghost of a part being glued on. */
export function buildGhostBox(b: BodyBox, danger: boolean): THREE.Mesh {
  const color = new THREE.Color(danger ? cssVar('--bad', '#b3261e') : cssVar('--accent', '#4ecdc4'));
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.l, b.z1 - b.z0),
    new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: danger ? 0.45 : 0.2, transparent: true, opacity: 0.48, depthWrite: false }));
  mesh.position.set(b.cx, b.cy, (b.z0 + b.z1) / 2);
  return mesh;
}

interface GluedDraw { part: OnboardPart; pl: Placement; lift: number; at: [number, number] }

/** Glued parts (on leads, stuck to the board) drawn as themselves: each becomes an on-board-shaped part for drawing only.
 *  A shelf part brings its shape; anything else is a plain body with its pins in a row. */
function gluedDrawParts(board: Board): Map<string, GluedDraw> {
  const out = new Map<string, GluedDraw>(), pitch = board.board.pitch_mm;
  for (const [id, p] of Object.entries(board.parts)) {
    const g = gluedOf(p), rc = g ? parseHoleId(board, g.at) : null;
    if (!g || !rc || p.kind !== 'offboard') continue;
    const shape = (p as { shape?: { pins?: unknown; pin1_at_mm?: unknown; step?: OnboardPart['step'] } }).shape;
    const sp = shape && Array.isArray(shape.pins) ? shape.pins as unknown[] : null;
    const ok = Boolean(sp && sp.length === p.pins.length && sp.every(q => Array.isArray(q) && Number.isInteger(q[0]) && Number.isInteger(q[1]))
      && Array.isArray(shape!.pin1_at_mm) && (shape!.pin1_at_mm as unknown[]).length === 2 && (shape!.pin1_at_mm as unknown[]).every(v => typeof v === 'number'));
    const pins = p.pins.map((name, i): [number, number, string] => ok ? [(sp![i] as number[])[0], (sp![i] as number[])[1], name] : [0, i, name]);
    const xs = pins.map(q => q[0]), ys = pins.map(q => q[1]);
    const part = {
      label: p.label, kind: 'onboard', pins,
      w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1,
      size_mm: partX(p).size_mm ?? GLUED_DEFAULT_SIZE_MM,
      pin1_at_mm: ok ? shape!.pin1_at_mm : [0, ((p.pins.length - 1) / 2) * pitch],
      standoff_mm: 0,
      ...(p.model ? { model: p.model } : {}),
      ...(ok && shape!.step ? { step: shape!.step } : {}),
      ...(p.source ? { source: p.source } : {}), ...(p.value ? { value: p.value } : {}),
    } as OnboardPart;
    out.set(id, {
      part, lift: g.lift_mm ?? GLUE_LIFT_MM, at: holeXY(board, rc[0], rc[1]),
      pl: { side: g.side, col: board.board.colLabels[rc[0]], row: board.board.rowLabels[rc[1]], rot: g.rot ?? 0 },
    });
  }
  return out;
}

export function buildPartsMesh(
  board: Board,
  layout: Layout,
  boardSizeMm: [number, number],
  boardCenter: [number, number],
  onAsyncReady?: () => void,
): PartsMeshResult {
  let disposed = false;
  const origBoard = board;
  // from here on `board` is the board as drawn: glued parts stand in it as on-board-shaped parts
  const gluedDraw = gluedDrawParts(board);
  if (gluedDraw.size) board = { ...board, parts: { ...board.parts, ...Object.fromEntries([...gluedDraw].map(([id, g]) => [id, g.part])) } };
  const offboardPosts = new Map<string, THREE.Vector3>();
  const group = new THREE.Group();
  group.name = 'parts';
  const frontLabels = new THREE.Group();
  frontLabels.name = 'labels-front';
  const backLabels = new THREE.Group();
  backLabels.name = 'labels-back';

  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  const dangerColor = new THREE.Color(cssVar('--bad', '#b3261e'));
  const whiteColor = new THREE.Color(0xffffff);

  const pinNormalMat = new THREE.MeshStandardMaterial({ color: 0xd0d6dc, metalness: 0.85, roughness: 0.25 });
  const pinHighlightMat = new THREE.MeshStandardMaterial({ color: 0xd0d6dc, emissive: accentColor, emissiveIntensity: 0.9, metalness: 0.5, roughness: 0.25 });
  const pinDangerMat = new THREE.MeshStandardMaterial({ color: dangerColor, emissive: dangerColor, emissiveIntensity: 0.35, metalness: 0.3, roughness: 0.4 });
  const solderNormalMat = new THREE.MeshStandardMaterial({ color: 0xdbe0e6, metalness: 0.9, roughness: 0.2 });
  const solderHighlightMat = new THREE.MeshStandardMaterial({ color: 0xdbe0e6, emissive: accentColor, emissiveIntensity: 0.9, metalness: 0.5, roughness: 0.2 });
  const pin1Mat = new THREE.MeshStandardMaterial({ color: accentColor, emissive: accentColor, emissiveIntensity: 0.45, roughness: 0.35, metalness: 0.1 });
  const stripeFrontMat = new THREE.MeshStandardMaterial({ color: 0xeaf0f5, roughness: 0.55, metalness: 0.05 });
  const stripeBackMat = stripeFrontMat.clone();
  const stripeMats: Record<Side, THREE.MeshStandardMaterial> = { front: stripeFrontMat, back: stripeBackMat };
  // Shared vertex-colored material per side for all look PCB slabs/solids and Perfwright solids
  const vtxFrontMat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.55, metalness: 0.12 });
  const vtxBackMat = vtxFrontMat.clone();
  vtxFrontMat.userData.cached = true;
  vtxBackMat.userData.cached = true;
  const sharedVtxMats: Record<Side, THREE.MeshStandardMaterial> = { front: vtxFrontMat, back: vtxBackMat };
  const sharedTopMats = new Map<string, { side: Side; mat: THREE.MeshStandardMaterial }>();
  const sharedMats: THREE.Material[] = [
    pinNormalMat, pinHighlightMat, pinDangerMat, solderNormalMat, solderHighlightMat,
    pin1Mat, stripeFrontMat, stripeBackMat, vtxFrontMat, vtxBackMat,
  ];

  const getSharedTopMat = (lookId: string, side: Side, tex: THREE.Texture): THREE.MeshStandardMaterial => {
    const key = `${lookId}|${side}`;
    let entry = sharedTopMats.get(key);
    if (!entry) {
      const mat = new THREE.MeshStandardMaterial({ map: tex, color: 0xffffff, alphaTest: 0.45, roughness: 0.52, metalness: 0.06 });
      mat.userData.cached = true;
      applyMatOpacity(mat, sideOpacity[side]);
      entry = { side, mat };
      sharedTopMats.set(key, entry);
      sharedMats.push(mat);
    }
    return entry.mat;
  };

  const bodyMeshes: THREE.Object3D[] = [];
  const pinMeshes = new Map<string, { mesh: THREE.Mesh; kind: 'pin' | 'solder' }[]>();
  const pin1Markers = new Map<string, { dot: THREE.Mesh; ring: THREE.Mesh | null }>();
  const partGroups = new Map<string, THREE.Group>();
  interface PartVisual {
    side: Side; kind: 'box' | 'step' | 'look' | 'perfwright'; meshes: THREE.Mesh[];
    normalMats: THREE.MeshStandardMaterial[]; overrideMats: THREE.MeshStandardMaterial[] | null;
    sharedNormal: boolean; baseColor: THREE.Color; outline: THREE.LineSegments | null;
  }
  const partVisuals = new Map<string, PartVisual>();
  const sideOpacity: Record<Side, number> = { front: 1, back: 1 };
  const registerPinMesh = (ref: string, mesh: THREE.Mesh, kind: 'pin' | 'solder') => {
    const list = pinMeshes.get(ref);
    if (list) list.push({ mesh, kind }); else pinMeshes.set(ref, [{ mesh, kind }]);
  };

  let highlightedParts = new Set<string>();
  const dangerParts = new Set<string>();
  const applyMatOpacity = (mat: THREE.MeshStandardMaterial, opacity: number) => {
    mat.transparent = opacity < 1; mat.opacity = opacity; mat.depthWrite = opacity >= 1; mat.needsUpdate = true;
  };
  const clearOverrides = (v: PartVisual) => {
    if (!v.overrideMats) return;
    for (let i = 0; i < v.meshes.length; i++) v.meshes[i].material = v.normalMats[i];
    for (const m of v.overrideMats) m.dispose();
    v.overrideMats = null;
  };

  const syncPartVisual = (partId: string) => {
    const v = partVisuals.get(partId);
    if (!v) return;
    const isDanger = dangerParts.has(partId), isHigh = !isDanger && highlightedParts.has(partId), keepWhite = v.kind !== 'box';
    if (!isDanger && !isHigh) {
      if (v.sharedNormal) clearOverrides(v);
      else for (const m of v.normalMats) { m.color.copy(keepWhite ? whiteColor : v.baseColor); m.emissive.setHex(0); m.emissiveIntensity = 0; }
      if (v.outline) v.outline.visible = false;
      return;
    }
    if (v.sharedNormal && !v.overrideMats) {
      v.overrideMats = v.normalMats.map(nm => { const c = nm.clone(); c.userData = {}; applyMatOpacity(c, sideOpacity[v.side]); return c; });
      for (let i = 0; i < v.meshes.length; i++) v.meshes[i].material = v.overrideMats[i];
    }
    for (const m of v.overrideMats ?? v.normalMats) {
      m.color.copy(isDanger ? dangerColor : (keepWhite ? whiteColor : v.baseColor));
      m.emissive.copy(isDanger ? dangerColor : accentColor);
      m.emissiveIntensity = isDanger ? 0.45 : 0.5;
    }
    if (v.outline) v.outline.visible = true;
  };

  const syncPinsAndLabelsToDrawn = (pl: Placement, built: BuiltOnboardPart, meshes: readonly THREE.Mesh[]) => {
    const out = outward(pl.side), probe = probeMeshesSurfaceZ(built.group, meshes, out);
    if (built.pin1Dot && built.pin1XY) {
      const placed = probe.placeDot(built.pin1XY[0], built.pin1XY[1], built.dotR);
      if (placed) built.pin1Dot.position.set(placed.x, placed.y, placed.zOut + out * (PIN1_DOT_H / 2));
    }
    for (const pc of built.pinCyls) {
      if (!pc.through) continue;
      const hit = probe.at(pc.px, pc.py);
      if (!hit || (hit.zNear - pc.zBody) * out <= 0.05) continue;
      const zEnd = hit.zNear + out * 0.1, newGeo = new THREE.CylinderGeometry(pc.r, pc.r, Math.abs(zEnd - pc.zTip), 10);
      newGeo.rotateX(Math.PI / 2);
      pc.mesh.geometry.dispose();
      pc.mesh.geometry = newGeo;
      pc.mesh.position.z = (zEnd + pc.zTip) / 2;
    }
    for (const lbl of built.sideLabels) {
      const hit = probe.at(lbl.px, lbl.py);
      lbl.sprite.position.z = (hit ? hit.zOut : (built.pinCyls[0]?.zBody ?? faceZ(board, pl.side))) + out * 0.9;
    }
  };

  const removePlaceholderBox = (
    built: BuiltOnboardPart,
    prev: PartVisual,
  ) => {
    clearOverrides(prev);
    built.group.remove(built.boxMesh);
    built.boxMesh.geometry.dispose();
    if (!prev.sharedNormal) for (const m of prev.normalMats) m.dispose();
    const boxIdx = bodyMeshes.indexOf(built.boxMesh);
    if (boxIdx >= 0) bodyMeshes.splice(boxIdx, 1);

    if (built.stripeMesh) {
      built.group.remove(built.stripeMesh);
      built.stripeMesh.geometry.dispose();
      const sIdx = bodyMeshes.indexOf(built.stripeMesh);
      if (sIdx >= 0) bodyMeshes.splice(sIdx, 1);
    }
  };

  const mountVisual = (
    partId: string,
    pl: Placement,
    built: BuiltOnboardPart,
    kind: 'step' | 'look' | 'perfwright',
    pivot: THREE.Group,
    meshes: THREE.Mesh[],
    normalMats: THREE.MeshStandardMaterial[],
  ) => {
    const prev = partVisuals.get(partId);
    if (!prev || prev.kind !== 'box') return;
    removePlaceholderBox(built, prev);
    built.group.add(pivot);
    if (gluedDraw.has(partId)) for (const m of meshes) m.userData = { ...m.userData, pickKind: 'offboard' };
    bodyMeshes.push(...meshes);
    partVisuals.set(partId, {
      side: pl.side, kind, meshes, normalMats,
      overrideMats: null, sharedNormal: true, baseColor: whiteColor, outline: built.outline,
    });
    built.group.userData = { lookKind: kind, drawnMeshes: meshes, side: pl.side, pin1Dot: built.pin1Dot };
    syncPinsAndLabelsToDrawn(pl, built, meshes);
    syncPartVisual(partId);
  };

  const applyResolvedLook = (
    partId: string,
    part: OnboardPart,
    pl: Placement,
    built: BuiltOnboardPart,
    bodyH: number,
    res: ResolvedPartLook,
  ): boolean => {
    if (disposed || res.kind === 'box') return false;
    const prev = partVisuals.get(partId);
    if (!prev || prev.kind !== 'box') return false;
    const vtxMat = sharedVtxMats[pl.side];
    if (res.kind === 'step') {
      const step = res.step ?? part.step!;
      const { pivot, rotGroup } = makePartPivot(board, partId, part, pl, 'step');
      const isLed = Boolean((part.source && /^kc-led-(?!.*irblack)/i.test(part.source)) || (part.step?.url && /LED_THT\.3dshapes/i.test(part.step.url) && !/irblack/i.test(part.step.url)));
      const ledRemap = isLed ? (() => { const r = remapLedLensColors(res.data, part.value); return r.hex ? r : remapLedLensColors(res.data, part.label); })() : null;
      const geo = ledRemap?.hex ? getSharedStepGeometry(res.data, ledRemap.hex, ledRemap.color) : getSharedStepGeometry(res.data);
      const mesh = new THREE.Mesh(geo, vtxMat);
      mesh.name = `step-${partId}`;
      mesh.position.set(step.offset[0], step.offset[1], step.offset[2]);
      mesh.rotation.set(step.rotate[0] * (Math.PI / 180), step.rotate[1] * (Math.PI / 180), step.rotate[2] * (Math.PI / 180), 'ZYX');
      mesh.userData = { pickKind: 'part', partId };
      rotGroup.add(mesh);
      mountVisual(partId, pl, built, 'step', pivot, [mesh], [vtxMat]);
      if (ledRemap?.hex) built.group.userData.ledBodyColor = ledRemap.hex;
      return true;
    }
    if (res.kind === 'look') {
      const { sidesGeo, topGeo } = getSharedLookGeometries(res.entry, bodyH);
      const { pivot, rotGroup } = makePartPivot(board, partId, part, pl, 'look');
      const sidesMesh = new THREE.Mesh(sidesGeo, vtxMat);
      sidesMesh.name = `look-sides-${partId}`;
      sidesMesh.userData = { pickKind: 'part', partId };
      const meshes: THREE.Mesh[] = [sidesMesh], mats: THREE.MeshStandardMaterial[] = [vtxMat];
      if (res.texture) {
        const topMat = getSharedTopMat(res.entry.id, pl.side, res.texture);
        const topMesh = new THREE.Mesh(topGeo, topMat);
        topMesh.name = `look-top-${partId}`;
        topMesh.userData = { pickKind: 'part', partId };
        meshes.push(topMesh); mats.push(topMat);
      }
      rotGroup.add(...meshes);
      mountVisual(partId, pl, built, 'look', pivot, meshes, mats);
      return true;
    }
    const { pivot, rotGroup } = makePartPivot(board, partId, part, pl, 'pw');
    const mesh = new THREE.Mesh(res.geo, vtxMat);
    mesh.name = `pw-${partId}`;
    mesh.userData = { pickKind: 'part', partId };
    rotGroup.add(mesh);
    mountVisual(partId, pl, built, 'perfwright', pivot, [mesh], [vtxMat]);
    return true;
  };

  for (const [partId, pl] of [...Object.entries(layout.placed), ...[...gluedDraw].map(([id, g]): [string, Placement] => [id, g.pl])]) {
    const part = board.parts[partId];
    if (!part || part.kind !== 'onboard') continue;
    const gd = gluedDraw.get(partId);
    const lblFront = gd ? new THREE.Group() : frontLabels, lblBack = gd ? new THREE.Group() : backLabels;
    const baseColor = new THREE.Color(part.color ?? '#4b5563');
    const bodyMat = new THREE.MeshStandardMaterial({ color: baseColor.clone(), roughness: 0.62, metalness: 0.08 });
    const built = buildOnboardPartGroup(
      board, partId, part, pl,
      { bodyMat, pinMat: pinNormalMat, pinDangerMat, solderMat: solderNormalMat, pin1Mat, stripeMat: stripeMats[pl.side] },
      { accentColor, onPinMesh: registerPinMesh, onPin1Mesh: (dot, ring) => pin1Markers.set(partId, { dot, ring }), bodyMeshes, frontLabels: lblFront, backLabels: lblBack },
    );
    if (gd) {
      // built with pin 1 in a hole, then moved as one piece: centre over the glue spot, lifted off the board, legs hidden (its pins are on leads)
      const b0 = bodyBoxMm(board, partId, pl);
      const shift = new THREE.Vector3(gd.at[0] - b0.cx, gd.at[1] - b0.cy, outward(pl.side) * gd.lift);
      for (const o of [built.group, lblFront, lblBack]) o.position.copy(shift);
      frontLabels.add(lblFront); backLabels.add(lblBack);
      built.group.traverse(o => {
        if (o.name.startsWith('pin-') || o.name.startsWith('solder-') || o.name.startsWith('pin1-')) o.visible = false;
        if (o.userData?.pickKind === 'part') o.userData = { ...o.userData, pickKind: 'offboard' };
      });
      for (const pc of pinCoords(board, partId, pl)) {
        const [x, y] = holeXY(board, pc.c, pc.r);
        offboardPosts.set(pc.pinRef, new THREE.Vector3(x + shift.x, y + shift.y, faceZ(board, pl.side) + shift.z));
      }
    }
    partGroups.set(partId, built.group);
    built.group.userData = { lookKind: 'box', drawnMeshes: [built.boxMesh], side: pl.side, pin1Dot: built.pin1Dot };
    partVisuals.set(partId, {
      side: pl.side, kind: 'box', meshes: [built.boxMesh], normalMats: [bodyMat],
      overrideMats: null, sharedNormal: false, baseColor, outline: built.outline,
    });
    group.add(built.group);

    const box = bodyBoxMm(board, partId, pl);
    const bodyH = Math.abs(box.z1 - box.z0);
    const loadNow = (late = false) => {
      if (disposed) return;
      const cached = getCachedPartLook(part, bodyH);
      // late: the board is already drawn, so a look swapped in from memory needs its own redraw
      if (cached) { if (applyResolvedLook(partId, part, pl, built, bodyH, cached) && late) onAsyncReady?.(); return; }
      void resolvePartLook(part, bodyH).then(res => {
        if (applyResolvedLook(partId, part, pl, built, bodyH, res)) onAsyncReady?.();
      });
    };
    const hasExplicitAsset = Boolean(part.model || part.step?.url || part.source || typeof part.look === 'string');
    if (hasExplicitAsset || (typeof document !== 'undefined' && document.body?.dataset?.ready === '1')) {
      loadNow();
    } else if (typeof window !== 'undefined') {
      const waitFirstPaint = () => {
        if (disposed) return;
        if (document.body?.dataset?.ready === '1') window.setTimeout(() => loadNow(true), 250);
        else window.setTimeout(waitFirstPaint, 80);
      };
      window.setTimeout(waitFirstPaint, 80);
    }
  }

  // Off-board parts: pads_of parts draw as copper pads on their owner's outer face; other unglued parts draw as blocks right of the board
  const offboardEntries = Object.entries(board.parts).filter((e): e is [string, OffboardPart] => e[1].kind === 'offboard');
  const padsEntries = offboardEntries.filter(([id]) => Boolean(padsOwner(origBoard, id)));
  const blockEntries = offboardEntries.filter(([id]) => !padsOwner(origBoard, id));
  const offboardGroups = new Map<string, THREE.Group>(), padGroups = new Map<string, THREE.Group>();

  if (padsEntries.length > 0) {
    const padMat = new THREE.MeshStandardMaterial({ color: 0xd4a45a, metalness: 0.72, roughness: 0.35 });
    const padBaseColor = new THREE.Color(0xd4a45a);
    sharedMats.push(padMat);
    for (const [id] of padsEntries) {
      const pl = padsLayoutMm(origBoard, layout, id);
      if (!pl) continue;
      const out = outward(pl.side), padGrp = new THREE.Group(), meshes: THREE.Mesh[] = [];
      padGrp.name = `pads-${id}`;
      for (const pad of pl.pads) {
        const geo = new THREE.CylinderGeometry(0.8, 0.8, 0.24, 16);
        geo.rotateX(Math.PI / 2);
        const mesh = new THREE.Mesh(geo, padMat);
        mesh.position.set(pad.x, pad.y, pl.z + out * 0.12);
        mesh.name = `pad-${pad.ref}`;
        padGrp.add(mesh); meshes.push(mesh);
        registerPinMesh(pad.ref, mesh, 'solder');
        offboardPosts.set(pad.ref, new THREE.Vector3(pad.x, pad.y, pl.z + out * 0.24));
      }
      partVisuals.set(id, { side: pl.side, kind: 'box', meshes, normalMats: meshes.map(() => padMat), overrideMats: null, sharedNormal: true, baseColor: padBaseColor, outline: null });
      padGroups.set(id, padGrp); group.add(padGrp);
    }
  }

  if (blockEntries.length > 0) {
    const pitch = board.board.pitch_mm;
    const colLeftX = boardCenter[0] + boardSizeMm[0] / 2 + 12;
    const blockW = 16, blockZ = 3.2, gapY = 3.6;
    const blockCenterZ = (faceZ(board, 'front') + faceZ(board, 'back')) / 2;

    const heights = blockEntries.map(([, p]) => Math.max(7.2, p.pins.length * pitch + 2.4));
    const totalH = heights.reduce((a, b) => a + b, 0) + gapY * (blockEntries.length - 1);
    let cursorY = boardCenter[1] + totalH / 2;

    const offBodyMat = new THREE.MeshStandardMaterial({ color: 0x3b444d, roughness: 0.65, metalness: 0.1 });
    sharedMats.push(offBodyMat);

    for (let idx = 0; idx < blockEntries.length; idx++) {
      const [id, part] = blockEntries[idx];
      const bh = heights[idx];
      const cy = cursorY - bh / 2;
      cursorY -= bh + gapY;

      const obGroup = new THREE.Group();
      obGroup.name = `offboard-${id}`;
      obGroup.position.set(colLeftX + blockW / 2, cy, blockCenterZ);
      const obBody = new THREE.Mesh(new THREE.BoxGeometry(blockW, bh, blockZ), offBodyMat);
      obGroup.add(obBody);

      const pinOffsetsY: number[] = [];
      const n = part.pins.length;
      const span = (n - 1) * pitch;
      const postLen = 2.4;

      for (let i = 0; i < n; i++) {
        const localY = span / 2 - i * pitch;
        pinOffsetsY.push(localY);
        const postGeo = new THREE.CylinderGeometry(PIN_RADIUS, PIN_RADIUS, postLen, 10);
        postGeo.rotateZ(Math.PI / 2);
        const post = new THREE.Mesh(postGeo, pinNormalMat);
        post.position.set(-blockW / 2 - postLen / 2, localY, 0);
        const ref = `${id}.${part.pins[i]}`;
        post.name = `post-${ref}`;
        obGroup.add(post);
        registerPinMesh(ref, post, 'pin');
        offboardPosts.set(ref, new THREE.Vector3(colLeftX - postLen, cy + localY, blockCenterZ));
      }

      const frontLbl = makeOffboardLabelMesh(id, part, blockW, bh, pinOffsetsY, 'front', blockZ / 2 + 0.03);
      const backLbl = makeOffboardLabelMesh(id, part, blockW, bh, pinOffsetsY, 'back', -blockZ / 2 - 0.03);
      for (const m of [obBody, frontLbl, backLbl]) { m.userData = { pickKind: 'offboard', partId: id }; bodyMeshes.push(m); }
      obGroup.add(frontLbl, backLbl);
      offboardGroups.set(id, obGroup);
      group.add(obGroup);
    }
  }

  let currentHighlighted = new Set<string>();
  const setHighlightedPins = (refs: Set<string> | null) => {
    for (const ref of currentHighlighted) {
      for (const item of pinMeshes.get(ref) ?? []) {
        item.mesh.material = item.kind === 'solder' ? solderNormalMat : pinNormalMat;
      }
    }
    currentHighlighted = refs ? new Set(refs) : new Set();
    for (const ref of currentHighlighted) {
      for (const item of pinMeshes.get(ref) ?? []) {
        item.mesh.material = item.kind === 'solder' ? solderHighlightMat : pinHighlightMat;
      }
    }
  };

  const setHighlightedParts = (ids: Set<string> | null) => {
    const prev = highlightedParts;
    highlightedParts = ids ? new Set(ids) : new Set();
    for (const id of prev) syncPartVisual(id);
    for (const id of highlightedParts) syncPartVisual(id);
  };

  const setPartDanger = (partId: string, danger: boolean) => {
    if (danger) dangerParts.add(partId);
    else dangerParts.delete(partId);
    syncPartVisual(partId);
  };

  const setBodyOpacity = (side: Side, opacity: number) => {
    sideOpacity[side] = opacity;
    applyMatOpacity(sharedVtxMats[side], opacity);
    for (const tm of sharedTopMats.values()) {
      if (tm.side === side) applyMatOpacity(tm.mat, opacity);
    }
    for (const v of partVisuals.values()) {
      if (v.side !== side) continue;
      if (!v.sharedNormal) for (const m of v.normalMats) applyMatOpacity(m, opacity);
      if (v.overrideMats) for (const m of v.overrideMats) applyMatOpacity(m, opacity);
    }
    applyMatOpacity(stripeMats[side], opacity);
  };

  const setPin1Visibility = (inBuild: boolean, activePartId: string | null) => {
    for (const [partId, m] of pin1Markers) {
      const show = !inBuild || partId === activePartId;
      m.dot.visible = show;
      if (m.ring) m.ring.visible = show;
    }
  };

  const dispose = () => {
    disposed = true;
    for (const v of partVisuals.values()) clearOverrides(v);
    disposeObject(group);
    disposeObject(frontLabels);
    disposeObject(backLabels);
    for (const m of sharedMats) m.dispose();
  };

  return {
    group, frontLabels, backLabels, bodyMeshes, offboardPosts, offboardGroups, padGroups, partGroups,
    setHighlightedPins, setHighlightedParts, setPartDanger, setBodyOpacity, setPin1Visibility, dispose,
  };
}
