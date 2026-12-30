import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { isStripboard, stripSegments } from './core/access.ts';
import { holeXY, parseHoleId } from './core/board.ts';
import { DEFAULTS, boardRectMm, boardTextureSize, boardX, faceZ, outward, thickness } from './core/extras.ts';
import type { Board, Side } from './core/types.ts';
import { cssVar } from './view.ts';

export interface BoardMeshResult {
  group: THREE.Group;
  setXray: (on: boolean) => void;
  syncBoardKind: (board: Board, cuts?: readonly string[]) => void;
  labelColor: () => string;
  sizeMm: [number, number];
  center: [number, number];
  texturePx: [number, number] | null;
}

function makeSilkscreenPlane(
  board: Board,
  sizeX: number,
  sizeY: number,
  gx: number,
  gy: number,
  padR: number,
  face: Side,
  z: number,
): { mesh: THREE.Mesh; px: [number, number] } {
  const { pxPerMm, w, h } = boardTextureSize(sizeX, sizeY);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('boardMesh: unable to get 2d context for silkscreen');

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const leftEdge = gx - sizeX / 2, rightEdge = gx + sizeX / 2;
  const bottomEdge = gy - sizeY / 2, topEdge = gy + sizeY / 2;

  // Board frame: hole "01A" is the origin (0, 0), +x runs toward the last column, +y runs toward row T (row index 0).
  // Back plane is rotated PI around Y, so canvas left-to-right runs from +x to -x
  // and text reads normally when looking at the back face with row T (+y) up.
  const toPxX = (bx: number) => (face === 'front' ? bx - leftEdge : rightEdge - bx) * pxPerMm;
  const toPxY = (by: number) => (topEdge - by) * pxPerMm;

  const { cols, rows, pitch_mm, colLabels, rowLabels } = board.board;
  const [minHoleX, maxHoleY] = holeXY(board, 0, 0);
  const [maxHoleX, minHoleY] = holeXY(board, cols - 1, rows - 1);

  const topLabelY = (maxHoleY + padR + topEdge) / 2;
  const botLabelY = (minHoleY - padR + bottomEdge) / 2;
  const leftLabelX = (minHoleX - padR + leftEdge) / 2;
  const rightLabelX = (maxHoleX + padR + rightEdge) / 2;

  const scale = pitch_mm / 2.54;
  const mono = cssVar('--mono', 'ui-monospace, Menlo, monospace');

  ctx.font = `bold ${Math.round(1.35 * scale * pxPerMm)}px ${mono}`;
  for (let c = 0; c < cols; c++) {
    const px = toPxX(holeXY(board, c, 0)[0]);
    ctx.fillText(colLabels[c], px, toPxY(topLabelY));
    ctx.fillText(colLabels[c], px, toPxY(botLabelY));
  }

  const singleRowFont = `bold ${Math.round(1.45 * scale * pxPerMm)}px ${mono}`;
  const multiRowFont = `bold ${Math.round(1.12 * scale * pxPerMm)}px ${mono}`;
  for (let r = 0; r < rows; r++) {
    ctx.font = rowLabels[r].length > 1 ? multiRowFont : singleRowFont;
    const py = toPxY(holeXY(board, 0, r)[1]);
    ctx.fillText(rowLabels[r], toPxX(leftLabelX), py);
    ctx.fillText(rowLabels[r], toPxX(rightLabelX), py);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;

  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(sizeX, sizeY),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, alphaTest: 0.05, depthWrite: false }),
  );
  mesh.position.set(gx, gy, z);
  if (face === 'back') mesh.rotation.y = Math.PI;
  mesh.name = `silkscreen-${face}`;
  return { mesh, px: [w, h] };
}

export function buildBoardMesh(board: Board): BoardMeshResult {
  const bx = boardX(board);
  const { cols, rows, pitch_mm } = bx;
  const t = thickness(board);
  const scale = pitch_mm / 2.54;
  const holeR = 0.5 * scale;
  const padR = 0.95 * scale;

  const rect = boardRectMm(board);
  const sizeX = rect.x1 - rect.x0, sizeY = rect.y1 - rect.y0;
  const sizeMm: [number, number] = [sizeX, sizeY];
  const gx = (rect.x0 + rect.x1) / 2, gy = (rect.y0 + rect.y1) / 2;

  const holesXY: [number, number][] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) holesXY.push(holeXY(board, c, r));
  }

  const xMin = rect.x0, yMin = rect.y0;
  const shape = new THREE.Shape()
    .moveTo(xMin, yMin)
    .lineTo(xMin + sizeX, yMin)
    .lineTo(xMin + sizeX, yMin + sizeY)
    .lineTo(xMin, yMin + sizeY)
    .closePath();

  const slabMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(cssVar('--pcb', '#2f8a5f')),
    roughness: 0.72,
    metalness: 0.05,
  });
  const group = new THREE.Group();
  group.name = 'board';
  const dummy = new THREE.Object3D();
  const zBack = faceZ(board, 'back');
  const hp = pitch_mm / 2, gx0 = -hp, gx1 = (cols - 1) * pitch_mm + hp, gy0 = -hp, gy1 = (rows - 1) * pitch_mm + hp;
  if (rect.x0 < gx0 - 1e-4 && rect.x1 > gx1 + 1e-4 && rect.y0 < gy0 - 1e-4 && rect.y1 > gy1 + 1e-4) {
    shape.holes.push(new THREE.Path().moveTo(gx0, gy0).lineTo(gx0, gy1).lineTo(gx1, gy1).lineTo(gx1, gy0).closePath());
    const border = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: t, bevelEnabled: false }), slabMat);
    border.position.z = zBack; border.name = 'fr4-slab';
    const cellShape = new THREE.Shape().moveTo(-hp, -hp).lineTo(hp, -hp).lineTo(hp, hp).lineTo(-hp, hp).closePath();
    cellShape.holes.push(new THREE.Path().absarc(0, 0, holeR, 0, Math.PI * 2, true));
    const front = new THREE.ShapeGeometry(cellShape, 14).translate(0, 0, t).toNonIndexed();
    const back = new THREE.ShapeGeometry(cellShape, 14).rotateX(Math.PI).toNonIndexed();
    const cyl = new THREE.CylinderGeometry(holeR, holeR, t, 14, 1, true).rotateX(Math.PI / 2).translate(0, 0, t / 2);
    for (let i = 0; i < cyl.index!.count; i += 3) { const a = cyl.index!.getX(i + 1); cyl.index!.setX(i + 1, cyl.index!.getX(i + 2)); cyl.index!.setX(i + 2, a); }
    cyl.computeVertexNormals();
    const cylNI = cyl.toNonIndexed(), cellGeo = mergeGeometries([front, back, cylNI], false)!;
    front.dispose(); back.dispose(); cyl.dispose(); cylNI.dispose();
    const cells = new THREE.InstancedMesh(cellGeo, slabMat, holesXY.length);
    cells.position.z = zBack; cells.name = 'fr4-slab';
    for (let i = 0; i < holesXY.length; i++) { dummy.position.set(holesXY[i][0], holesXY[i][1], 0); dummy.updateMatrix(); cells.setMatrixAt(i, dummy.matrix); }
    cells.instanceMatrix.needsUpdate = true; cells.computeBoundingBox(); cells.computeBoundingSphere();
    group.add(border, cells);
  } else {
    for (const [hx, hy] of holesXY) shape.holes.push(new THREE.Path().absarc(hx, hy, holeR, 0, Math.PI * 2, true));
    const slab = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: t, bevelEnabled: false, curveSegments: 14 }), slabMat);
    slab.position.z = zBack; slab.name = 'fr4-slab';
    group.add(slab);
  }

  const padMat = new THREE.MeshStandardMaterial({ color: 0xd4a45a, metalness: 0.78, roughness: 0.3 });
  const stripMat = new THREE.MeshStandardMaterial({ color: 0xd68c4e, metalness: 0.78, roughness: 0.28, side: THREE.DoubleSide });
  const cutSpotMat = new THREE.MeshBasicMaterial({ color: 0x4a2f18, side: THREE.DoubleSide });
  const cutMarkMat = new THREE.MeshBasicMaterial({ color: 0xc22b22, side: THREE.DoubleSide });
  const cutFrontMat = new THREE.MeshBasicMaterial({ color: 0xc22b22, transparent: true, opacity: 0.55, side: THREE.DoubleSide });

  const padMeshes: Record<Side, THREE.InstancedMesh> = {} as Record<Side, THREE.InstancedMesh>;
  for (const face of ['front', 'back'] as Side[]) {
    const geo = new THREE.RingGeometry(holeR, padR, 20);
    if (face === 'back') geo.rotateX(Math.PI);
    const mesh = new THREE.InstancedMesh(geo, padMat, holesXY.length);
    mesh.name = `pads-${face}`;
    const pz = faceZ(board, face) + outward(face) * 0.015;
    for (let i = 0; i < holesXY.length; i++) {
      dummy.position.set(holesXY[i][0], holesXY[i][1], pz);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    padMeshes[face] = mesh;
    group.add(mesh);
  }

  const stripsGroup = new THREE.Group();
  stripsGroup.name = 'strips-back';
  group.add(stripsGroup);
  let lastBoardKey = '';

  const disposeStrips = () => {
    for (const ch of [...stripsGroup.children]) {
      if ((ch as THREE.Mesh).geometry) (ch as THREE.Mesh).geometry.dispose();
      stripsGroup.remove(ch);
    }
  };

  const perfColor = () => new THREE.Color(cssVar('--pcb', '#2f8a5f'));
  const stripSlabColor = new THREE.Color('#b88852');

  const syncBoardKind = (curBoard: Board, cuts: readonly string[] = []) => {
    const strips = isStripboard(curBoard);
    const curPads = strips ? 'none' : (boardX(curBoard).pads ?? DEFAULTS.pads);
    const cleanCuts = strips ? [...new Set(cuts)].sort() : [];
    const key = `${strips ? 'S' : 'P'}|${curPads}|${cleanCuts.join(',')}|${Array.isArray(curBoard.board.mounts) ? JSON.stringify(curBoard.board.mounts) : ''}`;
    if (key === lastBoardKey) return;
    lastBoardKey = key;

    slabMat.color.copy(strips ? stripSlabColor : perfColor());
    padMeshes.front.visible = !strips && (curPads === 'both' || curPads === 'front');
    padMeshes.back.visible = !strips && (curPads === 'both' || curPads === 'back');
    stripsGroup.visible = strips;
    disposeStrips();
    if (!strips) return;

    const stripGeos: THREE.BufferGeometry[] = [];
    const halfH = padR * 0.92;
    const pzBack = faceZ(curBoard, 'back') + outward('back') * 0.016;
    const pzFront = faceZ(curBoard, 'front') + outward('front') * 0.016;

    for (const seg of stripSegments(curBoard, cleanCuts)) {
      const [x0, y] = holeXY(curBoard, seg.c0, seg.r);
      const [x1] = holeXY(curBoard, seg.c1, seg.r);
      const s = new THREE.Shape()
        .moveTo(x0 - padR, y - halfH)
        .lineTo(x1 + padR, y - halfH)
        .lineTo(x1 + padR, y + halfH)
        .lineTo(x0 - padR, y + halfH)
        .closePath();
      for (let c = seg.c0; c <= seg.c1; c++) {
        const [hx] = holeXY(curBoard, c, seg.r);
        s.holes.push(new THREE.Path().absarc(hx, y, holeR * 1.04, 0, Math.PI * 2, true));
      }
      const sg = new THREE.ShapeGeometry(s, 12);
      sg.translate(0, 0, pzBack);
      stripGeos.push(sg);
    }
    if (stripGeos.length) {
      const merged = mergeGeometries(stripGeos, false);
      for (const g of stripGeos) g.dispose();
      if (merged) {
        const m = new THREE.Mesh(merged, stripMat);
        m.name = 'strip-copper';
        stripsGroup.add(m);
      }
    }

    const spotGeos: THREE.BufferGeometry[] = [];
    const crossGeos: THREE.BufferGeometry[] = [];
    const frontRingGeos: THREE.BufferGeometry[] = [];
    for (const h of cleanCuts) {
      const rc = parseHoleId(curBoard, h);
      if (!rc) continue;
      const [hx, hy] = holeXY(curBoard, rc[0], rc[1]);
      spotGeos.push(new THREE.RingGeometry(holeR * 1.02, padR * 1.06, 20).translate(hx, hy, pzBack - 0.004));
      const barLen = padR * 1.55, barW = 0.26 * scale;
      for (const ang of [Math.PI / 4, -Math.PI / 4]) {
        const bar = new THREE.PlaneGeometry(barLen, barW);
        bar.rotateZ(ang);
        bar.translate(hx, hy, pzBack - 0.008);
        crossGeos.push(bar);
      }
      frontRingGeos.push(new THREE.RingGeometry(holeR * 1.08, padR * 0.88, 18).translate(hx, hy, pzFront));
    }
    if (spotGeos.length) {
      const mg = mergeGeometries(spotGeos, false);
      for (const g of spotGeos) g.dispose();
      if (mg) stripsGroup.add(Object.assign(new THREE.Mesh(mg, cutSpotMat), { name: 'strip-cut-spots' }));
    }
    if (crossGeos.length) {
      const mg = mergeGeometries(crossGeos, false);
      for (const g of crossGeos) g.dispose();
      if (mg) stripsGroup.add(Object.assign(new THREE.Mesh(mg, cutMarkMat), { name: 'strip-cut-marks' }));
    }
    if (frontRingGeos.length) {
      const mg = mergeGeometries(frontRingGeos, false);
      for (const g of frontRingGeos) g.dispose();
      if (mg) stripsGroup.add(Object.assign(new THREE.Mesh(mg, cutFrontMat), { name: 'strip-cut-front' }));
    }
  };
  syncBoardKind(board);

  const silkPref = bx.silkscreen ?? 'both';
  const silkMats: THREE.MeshBasicMaterial[] = [];
  let texturePx: [number, number] | null = null;
  for (const face of ['front', 'back'] as Side[]) {
    if (silkPref === 'both' || silkPref === face) {
      const { mesh: plane, px } = makeSilkscreenPlane(board, sizeX, sizeY, gx, gy, padR, face, faceZ(board, face) + outward(face) * 0.028);
      texturePx ??= px;
      silkMats.push(plane.material as THREE.MeshBasicMaterial);
      group.add(plane);
    }
  }

  const normalLabelColor = '#ffffff';
  const xrayLabelColor = '#' + new THREE.Color(cssVar('--ink', '#1d2626')).getHexString();
  let currentLabelColor = normalLabelColor;

  const setXray = (on: boolean) => {
    slabMat.transparent = on;
    slabMat.opacity = on ? 0.25 : 1;
    slabMat.depthWrite = !on;
    slabMat.needsUpdate = true;
    currentLabelColor = on ? xrayLabelColor : normalLabelColor;
    for (const m of silkMats) m.color.set(currentLabelColor);
  };

  return { group, setXray, syncBoardKind, labelColor: () => currentLabelColor, sizeMm, center: [gx, gy], texturePx };
}
