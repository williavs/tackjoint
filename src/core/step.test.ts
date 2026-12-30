import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LED_LENS_COLORS,
  type StepMeshData,
  applyModelToPart,
  applyTurns,
  belowZeroAreaFraction,
  bytesToBase64,
  chooseModelFit,
  clearModelFromPart,
  decodePbm,
  fitPartModel,
  modelSummary,
  nudgePartModel,
  packPbm,
  pbmHeader,
  pinCenterMm,
  remapLedLensColors,
  rotatedBbox,
  turnRotate,
} from './pbm.ts';
import { type ShelfFile, shelfToPart } from './shelf.ts';
import type { OnboardPart } from './types.ts';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { bakeStepBytes, buildStepGeometry, parseGltfBytes, parseStepBytes } from '../stepCache.ts';

// The fixture is KiCad's own pin header model (CC BY-SA 4.0 with KiCad's design exception; its header says so).
const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const rel = 'Connector_PinHeader_2.54mm.3dshapes/PinHeader_1x02_P2.54mm_Vertical.step';
const stepPath = new URL('./fixtures/PinHeader_1x02_P2.54mm_Vertical.step', import.meta.url).pathname;

const idx = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/models/index.json'), 'utf8')) as {
  models: Record<string, { file: string; triangles: number }>;
};
const bakedEntry = Object.entries(idx.models).find(([u]) => decodeURIComponent(u).includes(rel))?.[1];
assert.ok(bakedEntry, `missing baked model index entry for ${rel}`);

const raw = fs.readFileSync(stepPath);
const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
const mesh = await parseStepBytes(ab);
assert.equal(mesh.triangles, bakedEntry.triangles, `parsed triangles (${mesh.triangles}) != baked (${bakedEntry.triangles})`);
assert.equal(mesh.idx.length, mesh.triangles * 3);
assert.equal(mesh.color.length, mesh.pos.length);

const geo = buildStepGeometry(mesh);
assert.ok(geo.boundingBox && !geo.boundingBox.isEmpty(), 'buildStepGeometry produced empty bounding box');
geo.dispose();

await assert.rejects(() => parseStepBytes(ab, mesh.triangles - 1), /triangles \(limit is/);
await assert.rejects(() => parseStepBytes(new ArrayBuffer(16)), /Could not read STEP file/);

// Shared packer must be byte-for-byte identical to the committed baked file
const committedPath = path.join(REPO_ROOT, 'public/models', bakedEntry.file);
const committedBytes = fs.readFileSync(committedPath);
const packedBytes = packPbm(mesh);
assert.equal(packedBytes.byteLength, committedBytes.byteLength, `packed length ${packedBytes.byteLength} != committed ${committedBytes.byteLength}`);
assert.equal(Buffer.compare(Buffer.from(packedBytes), committedBytes), 0, 'packed .pbm differs from committed file');

// pack -> decode round trip
const decoded = decodePbm(packedBytes);
assert.ok(decoded, 'decodePbm returned null on freshly packed bytes');
assert.equal(decoded.triangles, mesh.triangles);
assert.equal(decoded.idx.length, mesh.triangles * 3);
assert.equal(decoded.color.length, decoded.pos.length);
const hdr = pbmHeader(packedBytes);
assert.ok(hdr);
assert.equal(hdr.triCount, mesh.triangles);

// bakeStepBytes plain errors and recovery on the next valid file
await assert.rejects(() => bakeStepBytes(new ArrayBuffer(16)), /This file could not be read as a 3D model/);
const baked = await bakeStepBytes(ab);
assert.equal(Buffer.compare(Buffer.from(baked.pbm), committedBytes), 0);

// Auto-fit on KiCad PinHeader attached to its own shelf part: origin fit matches built-in body identically
const shelf = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/shelf.json'), 'utf8')) as ShelfFile;
const shelfHdrEntry = shelf.parts.find(e => e.id === 'kc-1x02-p2-54mm-vertical')!;
const shelfHdr = shelfToPart(shelfHdrEntry, { credit: shelf.credits[shelfHdrEntry.from] }) as OnboardPart;
const shelfHdrBefore = structuredClone(shelfHdr);
const [pinCx, pinCy] = pinCenterMm(shelfHdr, 2.54);
assert.ok(Math.abs(pinCx - 0) < 1e-6 && Math.abs(pinCy - (-1.27)) < 1e-6);

const fit0 = applyModelToPart(shelfHdr, packedBytes, 'header.step', [0, 0, 0], 2.54)!;
assert.equal(fit0.fit, 'origin');
assert.deepEqual(fit0.offset, [0, 0, 0]);
assert.ok(Math.abs(fit0.size_mm[0] - 2.54) < 0.02);
assert.ok(Math.abs(fit0.size_mm[1] - 5.08) < 0.02);
assert.ok(Math.abs(fit0.size_mm[2] - 8.54) < 0.02);
assert.ok(Math.abs(fit0.pin1_at_mm[0] - 0) < 0.01 && Math.abs(fit0.pin1_at_mm[1] - 1.27) < 0.01);
assert.ok(Math.abs(fit0.below_board_mm - 3) < 0.05);
assert.deepEqual(shelfHdr.size_mm, shelfHdrBefore.size_mm);
assert.deepEqual(shelfHdr.pin1_at_mm, JSON.parse(JSON.stringify(shelfHdrBefore.pin1_at_mm)));

// Explicit centre override lifts leads onto board
const fitC = fitPartModel(decoded, [0, 0, 0], shelfHdr, 2.54, [0, 0, 0], 'centre');
assert.equal(fitC.fit, 'centre');
assert.equal(fitC.below_board_mm, 0);
assert.ok(Math.abs(fitC.size_mm[2] - 11.54) < 0.02);

// 90-degree turn around X falls back to centre fit, swaps Y and Z sizes, keeps lowest point at z=0 over pins
const rotX = turnRotate([0, 0, 0], 'x');
const fitX = fitPartModel(decoded, rotX, shelfHdr, 2.54);
assert.equal(fitX.fit, 'centre');
const [xx0, xy0, xz0, xx1, xy1] = rotatedBbox(decoded, fitX.rotate);
assert.ok(Math.abs(xz0 + fitX.offset[2]) < 0.01, 'turned lowest z not at 0');
assert.ok(Math.abs((xx0 + xx1) / 2 + fitX.offset[0] - pinCx) < 0.01);
assert.ok(Math.abs((xy0 + xy1) / 2 + fitX.offset[1] - pinCy) < 0.01);
assert.ok(Math.abs(fitX.size_mm[0] - 2.54) < 0.02);
assert.ok(Math.abs(fitX.size_mm[1] - 11.54) < 0.02, 'turn X must swap Y and full Z');
assert.ok(Math.abs(fitX.size_mm[2] - 5.08) < 0.02, 'turn X must swap Y and Z');

// 90-degree turn around Z keeps origin fit around pin 1 and swaps X and Y sizes
const fitZ = fitPartModel(decoded, applyTurns([0, 0, 0], ['z']), shelfHdr, 2.54);
assert.equal(fitZ.fit, 'origin');
assert.deepEqual(fitZ.offset, [0, 0, 0]);
assert.ok(Math.abs(fitZ.size_mm[0] - 5.08) < 0.02, 'turn Z must swap X and Y');
assert.ok(Math.abs(fitZ.size_mm[1] - 2.54) < 0.02, 'turn Z must swap X and Y');
assert.ok(Math.abs(fitZ.size_mm[2] - 8.54) < 0.02);

// Nudge preserves fit mode, shifts offset and pin1_at_mm, summary omits base64
const nudged = nudgePartModel(decoded, shelfHdr.model!, [1.5, -0.5, 0.5]);
assert.equal(nudged.fit, 'origin');
assert.ok(Math.abs(nudged.offset[0] - 1.5) < 0.01);
assert.ok(Math.abs(nudged.pin1_at_mm[0] - (-1.5)) < 0.01);
assert.ok(Math.abs(nudged.size_mm[2] - 9.04) < 0.02);
assert.ok(Math.abs(nudged.below_board_mm - 2.5) < 0.05);
const sum = modelSummary(shelfHdr);
assert.ok(sum && sum.name === 'header.step' && sum.bytes === committedBytes.byteLength && sum.fit === 'origin');
assert.ok(Math.abs(sum.size_mm[2] - 8.54) < 0.02);
assert.ok(!('pbm' in sum));

// Restore on clear (shelf header + shelf resistor, single and double attach + guess/stripOnly restore)
clearModelFromPart(shelfHdr);
assert.deepEqual(shelfHdr, shelfHdrBefore);
const shelfResEntry = shelf.parts.find(e => e.id === 'kc-r-axial-din0207-l6-3m')!;
const shelfRes = shelfToPart(shelfResEntry, { credit: shelf.credits[shelfResEntry.from] }) as OnboardPart;
const shelfResBefore = structuredClone(shelfRes);
applyModelToPart(shelfRes, packedBytes, 'standin.step', [0, 0, 0], 2.54);
clearModelFromPart(shelfRes);
assert.deepEqual(shelfRes, shelfResBefore);
applyModelToPart(shelfRes, packedBytes, 'first.step', [0, 0, 0], 2.54);
applyModelToPart(shelfRes, packedBytes, 'second.step', [90, 0, 0], 2.54);
clearModelFromPart(shelfRes);
assert.deepEqual(shelfRes, shelfResBefore);

const guessPart: OnboardPart = { label: 'Guess', kind: 'onboard', w: 1, h: 2, pins: [[0, 0, '1'], [0, 1, '2']], stripOnly: true };
(guessPart as OnboardPart & { guess?: boolean }).guess = true;
const guessBefore = structuredClone(guessPart);
applyModelToPart(guessPart, packedBytes, 'g.step', [0, 0, 0], 2.54);
clearModelFromPart(guessPart);
assert.deepEqual(guessPart, guessBefore);

// Synthetic-mesh unit tests for default fit rule (chooseModelFit + fitPartModel)
function boxesMesh(boxes: [number, number, number, number, number, number][]): StepMeshData {
  const pos: number[] = [], idx: number[] = [];
  const faces = [[0, 2, 1, 0, 3, 2], [4, 5, 6, 4, 6, 7], [0, 1, 5, 0, 5, 4], [2, 3, 7, 2, 7, 6], [0, 4, 7, 0, 7, 3], [1, 2, 6, 1, 6, 5]];
  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const b = pos.length / 3;
    pos.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    for (const f of faces) for (const v of f) idx.push(b + v);
  }
  return { pos: new Float32Array(pos), idx: new Uint16Array(idx), color: new Float32Array(pos.length).fill(0.5), triangles: idx.length / 3 };
}
const synthPart: OnboardPart = { label: 'DIP', kind: 'onboard', w: 2, h: 2, pins: [[0, 0, '1'], [1, 0, '2'], [0, 1, '3'], [1, 1, '4']] };
// (1) Box body with four thin legs below z=0, zero point at leg 1 -> origin, offset [0,0,0], height = body top
const leggedMesh = boxesMesh([
  [-1, -3.54, 0, 3.54, 1, 6],
  [-0.2, -0.2, -3, 0.2, 0.2, 0], [2.34, -0.2, -3, 2.74, 0.2, 0],
  [-0.2, -2.74, -3, 0.2, -2.34, 0], [2.34, -2.74, -3, 2.74, -2.34, 0],
]);
assert.ok(belowZeroAreaFraction(leggedMesh) < 0.35);
assert.equal(chooseModelFit(leggedMesh, [0, 0, 0]), 'origin');
const f1 = fitPartModel(leggedMesh, [0, 0, 0], synthPart, 2.54);
assert.equal(f1.fit, 'origin');
assert.deepEqual(f1.offset, [0, 0, 0]);
assert.equal(f1.size_mm[2], 6);
assert.equal(f1.below_board_mm, 3);

// (2) Box centred on its zero point -> 50% below z=0 -> centre, lowest face on board, centred over pins
const centredBox = boxesMesh([[-5, -4, -3, 5, 4, 3]]);
assert.ok(Math.abs(belowZeroAreaFraction(centredBox) - 0.5) < 1e-6);
assert.equal(chooseModelFit(centredBox, [0, 0, 0]), 'centre');
const f2 = fitPartModel(centredBox, [0, 0, 0], synthPart, 2.54);
assert.equal(f2.fit, 'centre');
assert.deepEqual(f2.offset, [1.27, -1.27, 3]);
assert.equal(f2.size_mm[2], 6);
assert.equal(f2.below_board_mm, 0);

// (3) Case 1 with a tip turn about x -> centre
assert.equal(chooseModelFit(leggedMesh, [90, 0, 0]), 'centre');
const f3 = fitPartModel(leggedMesh, [90, 0, 0], synthPart, 2.54);
assert.equal(f3.fit, 'centre');
assert.equal(f3.below_board_mm, 0);

// (4) Legless flat box with zmin = 0 -> centre and z offset 0
const flatBox = boxesMesh([[-2, -2, 0, 6, 4, 2.5]]);
assert.equal(chooseModelFit(flatBox, [0, 0, 0]), 'centre');
const f4 = fitPartModel(flatBox, [0, 0, 0], synthPart, 2.54);
assert.equal(f4.fit, 'centre');
assert.equal(f4.offset[2], 0);
assert.equal(f4.size_mm[2], 2.5);
assert.equal(f4.below_board_mm, 0);

// LED lens colour remap: lens palette entry changes, metal legs stay untouched, unknown colour returns input unchanged
{
  const ledBytes = fs.readFileSync(path.join(REPO_ROOT, 'public/models/led-tht-led-d5-0mm.pbm'));
  const ledMesh = decodePbm(ledBytes)!;
  assert.ok(ledMesh && (ledMesh.palette?.length ?? 0) >= 3, 'LED pbm must decode with palette entries');
  const origSnapshot = new Float32Array(ledMesh.color);
  const legRgb = ledMesh.palette![2].rgb; // #a5a392 metal legs
  const lensRgb = ledMesh.palette![1].rgb; // #720301 baked red lens
  const legIndices: number[] = [];
  const lensIndices: number[] = [];
  for (let i = 0; i < ledMesh.color.length; i += 3) {
    if (Math.abs(ledMesh.color[i] - legRgb[0]) < 1e-4 && Math.abs(ledMesh.color[i + 1] - legRgb[1]) < 1e-4 && Math.abs(ledMesh.color[i + 2] - legRgb[2]) < 1e-4) legIndices.push(i);
    if (Math.abs(ledMesh.color[i] - lensRgb[0]) < 1e-4 && Math.abs(ledMesh.color[i + 1] - lensRgb[1]) < 1e-4 && Math.abs(ledMesh.color[i + 2] - lensRgb[2]) < 1e-4) lensIndices.push(i);
  }
  assert.ok(legIndices.length > 0 && lensIndices.length > 0, 'LED mesh must have both leg and lens vertices');

  for (const name of ['red', 'green', 'yellow', 'blue', 'white', 'orange'] as const) {
    const res = remapLedLensColors(ledMesh, name);
    assert.equal(res.hex, LED_LENS_COLORS[name], `expected hex for ${name}`);
    assert.notEqual(res.color, ledMesh.color, 'remapped colour must be a fresh array');
    for (const i of legIndices) {
      assert.equal(res.color[i], origSnapshot[i], `leg R changed for ${name}`);
      assert.equal(res.color[i + 1], origSnapshot[i + 1], `leg G changed for ${name}`);
      assert.equal(res.color[i + 2], origSnapshot[i + 2], `leg B changed for ${name}`);
    }
    const li = lensIndices[0];
    if (name === 'green') assert.ok(res.color[li + 1] > res.color[li] && res.color[li + 1] > res.color[li + 2], 'green lens must have G dominant');
    if (name === 'yellow') assert.ok(res.color[li] > 0.3 && res.color[li + 1] > 0.2 && res.color[li + 2] < 0.05, 'yellow lens must have high R+G and low B');
    if (name === 'blue') assert.ok(res.color[li + 2] > res.color[li] && res.color[li + 2] > res.color[li + 1], 'blue lens must have B dominant');
  }
  assert.deepEqual(ledMesh.color, origSnapshot, 'remapLedLensColors must not mutate shared mesh data');

  for (const unk of ['purple', '', undefined]) {
    const res = remapLedLensColors(ledMesh, unk);
    assert.equal(res.hex, null, `unknown colour ${String(unk)} should return hex=null`);
    assert.equal(res.color, ledMesh.color, `unknown colour ${String(unk)} should return original colour array unchanged`);
  }
}

// GLB (.glb) and self-contained glTF (.gltf): multi-colour meshes, +Y up metres -> +Z up mm, mirrored node winding, texture skip, external URI rejection, CLI
{
  const makeBoxVerts = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => ({
    pos: new Float32Array([
      x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
      x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
    ]),
    idx: new Uint16Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
      0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ]),
  });
  // glTF +Y up in metres: 12 mm wide (X), 1.6 mm tall (Y), 18 mm deep (Z) green PCB + 6x8x6 mm red cap on top (total Y = 9.6 mm -> +Z height = 9.6 mm)
  const pcb = makeBoxVerts(-0.006, 0, -0.009, 0.006, 0.0016, 0.009);
  const cap = makeBoxVerts(-0.003, 0.0016, -0.003, 0.003, 0.0096, 0.003);
  const binLen = pcb.pos.byteLength + pcb.idx.byteLength + cap.pos.byteLength + cap.idx.byteLength;
  const binPad = (binLen + 3) & ~3;
  const bin = new Uint8Array(binPad);
  let off = 0;
  const oPcbPos = off; bin.set(new Uint8Array(pcb.pos.buffer), off); off += pcb.pos.byteLength;
  const oPcbIdx = off; bin.set(new Uint8Array(pcb.idx.buffer), off); off += pcb.idx.byteLength;
  const oCapPos = off; bin.set(new Uint8Array(cap.pos.buffer), off); off += cap.pos.byteLength;
  const oCapIdx = off; bin.set(new Uint8Array(cap.idx.buffer), off); off += cap.idx.byteLength;

  const gltfObj = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0 }, { mesh: 1, scale: [-1, 1, 1] }], // node 1 has mirrored negative-det transform
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] },
      { primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: 1 }] },
    ],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [0.1, 0.6, 0.2, 1], baseColorTexture: { index: 0 } } },
      { pbrMetallicRoughness: { baseColorFactor: [0.85, 0.15, 0.12, 1] } },
    ],
    textures: [{ source: 0 }],
    images: [{ uri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }],
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: oPcbPos, byteLength: pcb.pos.byteLength },
      { buffer: 0, byteOffset: oPcbIdx, byteLength: pcb.idx.byteLength },
      { buffer: 0, byteOffset: oCapPos, byteLength: cap.pos.byteLength },
      { buffer: 0, byteOffset: oCapIdx, byteLength: cap.idx.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-0.006, 0, -0.009], max: [0.006, 0.0016, 0.009] },
      { bufferView: 1, componentType: 5123, count: 36, type: 'SCALAR' },
      { bufferView: 2, componentType: 5126, count: 8, type: 'VEC3', min: [-0.003, 0.0016, -0.003], max: [0.003, 0.0096, 0.003] },
      { bufferView: 3, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfObj));
  const jsonPad = (jsonBytes.byteLength + 3) & ~3;
  const glb = new Uint8Array(12 + 8 + jsonPad + 8 + binPad);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, glb.byteLength, true);
  dv.setUint32(12, jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPad; i++) glb[20 + i] = 0x20;
  dv.setUint32(20 + jsonPad, binPad, true);
  dv.setUint32(20 + jsonPad + 4, 0x004e4942, true);
  glb.set(bin, 20 + jsonPad + 8);

  const glbBaked = await bakeStepBytes(glb.buffer);
  assert.equal(glbBaked.triangles, 24);
  const glbDec = decodePbm(glbBaked.pbm)!;
  const activePal = glbDec?.palette?.filter(p => p.tris > 0) ?? [];
  assert.equal(activePal.length, 2, `expected 2 active palette colours, got ${JSON.stringify(glbDec?.palette)}`);
  const hdrCopy = structuredClone(shelfHdr);
  const glbFit = applyModelToPart(hdrCopy, glbBaked.pbm, 'module.glb', [0, 0, 0], 2.54)!;
  assert.ok(Math.abs(glbFit.size_mm[0] - 12) < 0.05, `expected X=12 mm, got ${glbFit.size_mm[0]}`);
  assert.ok(Math.abs(glbFit.size_mm[1] - 18) < 0.05, `expected Y=18 mm, got ${glbFit.size_mm[1]}`);
  assert.ok(Math.abs(glbFit.size_mm[2] - 9.6) < 0.05, `expected Z=9.6 mm, got ${glbFit.size_mm[2]}`);

  // Self-contained .gltf JSON with data: URI buffer
  const gltfInline = {
    ...gltfObj,
    buffers: [{ uri: 'data:application/octet-stream;base64,' + Buffer.from(bin.subarray(0, binLen)).toString('base64'), byteLength: binLen }],
  };
  const gltfBytes = new TextEncoder().encode(JSON.stringify(gltfInline));
  const gltfBaked = await bakeStepBytes(gltfBytes.buffer);
  assert.equal(gltfBaked.triangles, 24);

  // Rejects external buffer URIs (no network fetch) and triangle overflow
  const gltfExt = { ...gltfObj, buffers: [{ uri: 'https://example.invalid/mesh.bin', byteLength: binLen }] };
  await assert.rejects(() => bakeStepBytes(new TextEncoder().encode(JSON.stringify(gltfExt)).buffer), /This file could not be read as a 3D model/);
  await assert.rejects(() => parseGltfBytes(glb.buffer, 10), /triangles \(limit is/);
  await assert.rejects(() => bakeStepBytes(new TextEncoder().encode('{bad json').buffer), /This file could not be read as a 3D model/);

  // Zero network fetch and zero image decode across all hostile & valid glTF/GLB variants
  const buildGlb = (jObj: Record<string, unknown>) => {
    const jb = new TextEncoder().encode(JSON.stringify(jObj));
    const jp = (jb.byteLength + 3) & ~3;
    const buf = new Uint8Array(20 + jp + 8 + binPad);
    const v = new DataView(buf.buffer);
    v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, buf.byteLength, true);
    v.setUint32(12, jp, true); v.setUint32(16, 0x4e4f534a, true);
    buf.set(jb, 20); buf.fill(0x20, 20 + jb.byteLength, 20 + jp);
    v.setUint32(20 + jp, binPad, true); v.setUint32(20 + jp + 4, 0x004e4942, true);
    buf.set(bin, 20 + jp + 8);
    return buf.buffer;
  };
  const g = globalThis as Record<string, unknown>;
  const origFetch = g.fetch, origImage = g.Image, origBitmap = g.createImageBitmap;
  let spyCalls = 0;
  g.fetch = (...args: unknown[]) => { spyCalls++; throw new Error(`unexpected fetch(${String(args[0])})`); };
  g.Image = class FakeImage { constructor() { spyCalls++; } };
  g.createImageBitmap = async () => { spyCalls++; throw new Error('unexpected createImageBitmap'); };
  try {
    const dataBuf = gltfInline.buffers;
    const encode = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).buffer;
    const rejectCases: [string, ArrayBuffer][] = [
      ['https buffer', encode({ ...gltfObj, buffers: [{ uri: 'https://example.com/mesh.bin', byteLength: binLen }] })],
      ['protocol-relative', encode({ ...gltfObj, buffers: [{ uri: '//host/x.bin', byteLength: binLen }] })],
      ['relative path', encode({ ...gltfObj, buffers: [{ uri: '../x.bin', byteLength: binLen }] })],
      ['blob uri', encode({ ...gltfObj, buffers: [{ uri: 'blob:https://example.com/1234', byteLength: binLen }] })],
      ['EXT_texture_webp https image', encode({
        ...gltfInline,
        extensionsUsed: ['EXT_texture_webp'],
        textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }],
        images: [{ uri: 'https://example.com/leak.webp' }],
      })],
      ['KHR_texture_basisu https image', encode({
        ...gltfInline,
        extensionsUsed: ['KHR_texture_basisu'],
        textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
        images: [{ uri: 'https://example.com/leak.ktx2' }],
      })],
      ['glb https image', buildGlb({ ...gltfObj, images: [{ uri: 'https://example.com/leak.png' }] })],
      ['over 20 MB file', new ArrayBuffer(20 * 1024 * 1024 + 1)],
      ['over 60k triangles pre-parse', encode({
        ...gltfInline,
        accessors: [
          { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3' },
          { bufferView: 1, componentType: 5123, count: 180003, type: 'SCALAR' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
      })],
      ['over 200k vertices pre-parse', encode({
        ...gltfInline,
        accessors: [{ bufferView: 0, componentType: 5126, count: 200001, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
      })],
    ];
    for (const [label, buf] of rejectCases) {
      spyCalls = 0;
      await assert.rejects(() => parseGltfBytes(buf), `expected rejection for ${label}`);
      assert.equal(spyCalls, 0, `spy called during rejected case: ${label}`);
    }

    // EXT_texture_avif + embedded data: image -> loads, geometry present, zero decode/fetch
    spyCalls = 0;
    const avifGltf = encode({
      ...gltfInline,
      buffers: dataBuf,
      extensionsUsed: ['EXT_texture_avif'],
      textures: [{ extensions: { EXT_texture_avif: { source: 0 } } }],
      images: [{ uri: 'data:image/avif;base64,AAAA' }],
    });
    const avifMesh = await parseGltfBytes(avifGltf);
    assert.equal(spyCalls, 0, 'spy called on EXT_texture_avif embedded data: image');
    assert.equal(avifMesh.triangles, 24);

    // Plain coloured .glb -> loads, colours kept, zero decode/fetch
    spyCalls = 0;
    const plainGlb = buildGlb({
      ...gltfObj,
      materials: [
        { pbrMetallicRoughness: { baseColorFactor: [0.1, 0.6, 0.2, 1] } },
        { pbrMetallicRoughness: { baseColorFactor: [0.85, 0.15, 0.12, 1] } },
      ],
      textures: undefined,
      images: undefined,
    });
    const plainMesh = await parseGltfBytes(plainGlb);
    assert.equal(spyCalls, 0, 'spy called on plain coloured .glb');
    assert.equal(plainMesh.triangles, 24);
    const plainDec = decodePbm(packPbm(plainMesh))!;
    assert.equal(plainDec.palette?.filter(p => p.tris > 0).length, 2, 'plain coloured .glb lost colours');
  } finally {
    g.fetch = origFetch; g.Image = origImage; g.createImageBitmap = origBitmap;
  }

  // CLI perfboard.ts model attaches a .glb file end-to-end
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glb-cli-'));
  const glbPath = path.join(tmpDir, 'sensor.glb');
  const projPath = path.join(tmpDir, 'b.perfboard.json');
  fs.writeFileSync(glbPath, glb);
  const cli = (...a: string[]) => JSON.parse(execFileSync('node', [path.join(REPO_ROOT, 'tools/perfboard.ts'), ...a], { encoding: 'utf8' }));
  cli('new', projPath, '--board', '4x6');
  cli('add', projPath, 'kc-1x02-p2-54mm-vertical', '--id', 'j1');
  const mOut = cli('model', projPath, 'j1', glbPath);
  assert.equal(mOut.ok, true);
  assert.equal(mOut.model.name, 'sensor.glb');
  assert.equal(mOut.model.triangles, 24);
}

console.log(`step.test.ts ok: ${rel} triangles=${mesh.triangles} bytes=${packedBytes.byteLength} (byte-identical to ${bakedEntry.file})`);
