// Compact .pbm 3D model format (PBM1), strict base64 helpers, and pure auto-fit math.
import { partX } from "./extras.ts";
import type { ModelFit, Part, PartModel, PartModelWas } from "./types.ts";
export type { ModelFit };

export const MAX_PBM_TRIANGLES = 60_000, MAX_PBM_BYTES = 250_000, MAX_STEP_FILE_BYTES = 20 * 1024 * 1024;
export const TOO_DETAILED_MSG = "This model is too detailed. Export it with fewer faces.";
export const UNREADABLE_MODEL_MSG = "This file could not be read as a 3D model.";
export type Bbox6 = [number, number, number, number, number, number];
export type Vec3 = [number, number, number];
export type TurnAxis = "x" | "y" | "z";

export interface OcctMeshLike {
  attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } };
  index: { array: ArrayLike<number> };
  color?: ArrayLike<number>;
  brep_faces?: readonly { first: number; last: number; color?: ArrayLike<number> | null }[];
}
export interface PbmPaletteEntry { rgb: Vec3; tris: number }
export interface StepMeshData {
  pos: Float32Array; idx: Uint16Array | Uint32Array; color: Float32Array; triangles: number;
  palette?: readonly PbmPaletteEntry[];
  occtMeshes?: readonly OcctMeshLike[];
}
export interface PbmHeader {
  vertCount: number; triCount: number; palCount: number; use32: boolean; bbox: Bbox6;
  groupOff: number; posOff: number; idxOff: number;
}
export interface FittedModelBox { fit: ModelFit; offset: Vec3; rotate: Vec3; size_mm: Vec3; pin1_at_mm: [number, number]; below_board_mm: number }

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export function base64DecodedLength(s: string): number {
  if (typeof s !== "string" || !s.length || (s.length & 3) !== 0 || !B64_RE.test(s)) return -1;
  const eq = s.indexOf("=");
  if (eq !== -1 && eq < s.length - 2) return -1;
  return (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
}
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  return btoa(chunks.join(""));
}
export function base64ToBytes(s: string, maxBytes?: number): Uint8Array | null {
  const len = base64DecodedLength(s);
  if (len <= 0 || (maxBytes !== undefined && len > maxBytes)) return null;
  if (typeof Buffer !== "undefined") {
    const b = Buffer.from(s, "base64");
    return b.byteLength === len ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : null;
  }
  try {
    const bin = atob(s), out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return bin.length === len ? out : null;
  } catch { return null; }
}

export function pbmHeader(raw: ArrayBuffer | Uint8Array, maxTriangles = MAX_PBM_TRIANGLES): PbmHeader | null {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < 40) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint8(0) !== 0x50 || dv.getUint8(1) !== 0x42 || dv.getUint8(2) !== 0x4d || dv.getUint8(3) !== 0x31) return null;
  const vertCount = dv.getUint32(4, true), triCount = dv.getUint32(8, true);
  const palCount = dv.getUint16(12, true), use32 = (dv.getUint16(14, true) & 1) !== 0;
  if (!vertCount || triCount <= 0 || triCount > maxTriangles || !palCount) return null;
  const bbox: Bbox6 = [dv.getFloat32(16, true), dv.getFloat32(20, true), dv.getFloat32(24, true), dv.getFloat32(28, true), dv.getFloat32(32, true), dv.getFloat32(36, true)];
  if (!bbox.every(Number.isFinite)) return null;
  const groupOff = 40 + ((palCount * 3 + 3) & ~3), posOff = groupOff + palCount * 4, posBytes = vertCount * 6;
  const idxOff = posOff + (use32 ? ((posBytes + 3) & ~3) : posBytes);
  return u8.byteLength < idxOff + triCount * 3 * (use32 ? 4 : 2) ? null : { vertCount, triCount, palCount, use32, bbox, groupOff, posOff, idxOff };
}

export function decodePbm(raw: ArrayBuffer | Uint8Array, maxTriangles = MAX_PBM_TRIANGLES): StepMeshData | null {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw), h = pbmHeader(u8, maxTriangles);
  if (!h) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const [minX, minY, minZ, maxX, maxY, maxZ] = h.bbox, sx = maxX - minX, sy = maxY - minY, sz = maxZ - minZ;
  const pos = new Float32Array(h.vertCount * 3), idxLen = h.triCount * 3;
  for (let i = 0, o = h.posOff; i < pos.length; i += 3, o += 6) {
    pos[i] = minX + (dv.getUint16(o, true) / 65535) * sx;
    pos[i + 1] = minY + (dv.getUint16(o + 2, true) / 65535) * sy;
    pos[i + 2] = minZ + (dv.getUint16(o + 4, true) / 65535) * sz;
  }
  const idx = h.use32 ? new Uint32Array(idxLen) : new Uint16Array(idxLen);
  for (let i = 0, o = h.idxOff; i < idxLen; i++, o += h.use32 ? 4 : 2) idx[i] = h.use32 ? dv.getUint32(o, true) : dv.getUint16(o, true);
  const color = new Float32Array(h.vertCount * 3);
  const palette: PbmPaletteEntry[] = [];
  for (let p = 0, cursor = 0; p < h.palCount; p++) {
    const tris = dv.getUint32(h.groupOff + p * 4, true), count = tris * 3;
    const r = u8[40 + p * 3] / 255, g = u8[40 + p * 3 + 1] / 255, b = u8[40 + p * 3 + 2] / 255;
    palette.push({ rgb: [r, g, b], tris });
    for (let k = 0; k < count && cursor < idxLen; k++, cursor++) { const vi = idx[cursor] * 3; color[vi] = r; color[vi + 1] = g; color[vi + 2] = b; }
  }
  return { pos, idx, color, triangles: h.triCount, palette };
}

export const LED_LENS_COLORS: Readonly<Record<string, string>> = {
  red: "#9c1c18", green: "#1e8a36", yellow: "#c49a16", amber: "#c87a14",
  orange: "#c85814", blue: "#1c4fb8", white: "#cfd6dc",
};

const srgbToLin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** Map an LED colour string (from part value or label) to an unlit lens tint hex, or null if unknown. */
export function ledLensTintHex(colorName: string | null | undefined): string | null {
  if (!colorName) return null;
  const m = /\b(red|green|yellow|amber|blue|white|orange)\b/i.exec(colorName);
  return m ? (LED_LENS_COLORS[m[1].toLowerCase()] ?? null) : null;
}

/** Remap an LED mesh's lens palette entry to a tinted linear vertex colour, leaving metal legs untouched. */
export function remapLedLensColors(
  data: StepMeshData,
  colorName: string | null | undefined,
): { color: Float32Array; hex: string | null } {
  const hex = ledLensTintHex(colorName);
  const active = data.palette?.filter(e => e.tris > 0) ?? [];
  if (!hex || active.length < 2) return { color: data.color, hex: null };
  const [lr, lg, lb] = active.reduce((best, e) => (e.tris > best.tris ? e : best), active[0]).rgb;
  const n = parseInt(hex.slice(1), 16);
  const tr = srgbToLin(((n >> 16) & 255) / 255), tg = srgbToLin(((n >> 8) & 255) / 255), tb = srgbToLin((n & 255) / 255);
  const out = new Float32Array(data.color);
  for (let i = 0; i < out.length; i += 3) {
    if (Math.abs(out[i] - lr) < 1e-4 && Math.abs(out[i + 1] - lg) < 1e-4 && Math.abs(out[i + 2] - lb) < 1e-4) {
      out[i] = tr; out[i + 1] = tg; out[i + 2] = tb;
    }
  }
  return { color: out, hex };
}

function meshesOf(input: { meshes: readonly OcctMeshLike[] } | StepMeshData): readonly OcctMeshLike[] {
  if ("meshes" in input) return input.meshes;
  if (input.occtMeshes?.length) return input.occtMeshes;
  const nTri = Math.floor(input.idx.length / 3), faces: { first: number; last: number; color: Vec3 }[] = [];
  for (let t = 0; t < nTri; t++) {
    const v = input.idx[t * 3] * 3, r = input.color[v], g = input.color[v + 1], b = input.color[v + 2], prev = faces[faces.length - 1];
    if (prev && prev.color[0] === r && prev.color[1] === g && prev.color[2] === b) prev.last = t;
    else faces.push({ first: t, last: t, color: [r, g, b] });
  }
  return [{ attributes: { position: { array: input.pos } }, index: { array: input.idx }, brep_faces: faces }];
}

export function packPbmDetailed(input: { meshes: readonly OcctMeshLike[] } | StepMeshData, mergePosOnly = false): { bytes: Uint8Array; triangles: number; bbox: Bbox6 } {
  const meshes = meshesOf(input);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const g of meshes) {
    const p = g.attributes.position.array;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i];
      if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1];
      if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2];
    }
  }
  const sx = maxX - minX || 1, sy = maxY - minY || 1, sz = maxZ - minZ || 1;
  const q = (v: number, lo: number, s: number) => Math.max(0, Math.min(65535, Math.round(((v - lo) / s) * 65535)));
  const palMap = new Map<number, number>(), palette: number[] = [], vertMap = new Map<string, number>(), qPos: number[] = [], groupBuckets: (number[] | undefined)[] = [];
  const c8 = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  const getPal = (rgb: ArrayLike<number>) => {
    const r = c8(rgb[0]), g = c8(rgb[1]), b = c8(rgb[2]), k = (r << 16) | (g << 8) | b;
    let idx = palMap.get(k);
    if (idx === undefined) { idx = palette.length / 3; palMap.set(k, idx); palette.push(r, g, b); }
    return idx;
  };
  for (const g of meshes) {
    const p = g.attributes.position.array, n = g.attributes.normal?.array, gi = g.index.array, nTri = Math.floor(gi.length / 3), triPal = new Uint16Array(nTri);
    triPal.fill(getPal(g.color ?? [0.46, 0.5, 0.55]));
    for (const f of g.brep_faces ?? []) if (f.color) { const fp = getPal(f.color); for (let t = f.first; t <= f.last && t < nTri; t++) triPal[t] = fp; }
    const getVert = (vi: number, pi: number) => {
      const qx = q(p[vi * 3], minX, sx), qy = q(p[vi * 3 + 1], minY, sy), qz = q(p[vi * 3 + 2], minZ, sz);
      const key = !mergePosOnly && n ? `${qx},${qy},${qz},${pi},${Math.round(n[vi * 3] * 8)},${Math.round(n[vi * 3 + 1] * 8)},${Math.round(n[vi * 3 + 2] * 8)}` : `${qx},${qy},${qz},${pi}`;
      let id = vertMap.get(key);
      if (id === undefined) { id = qPos.length / 3; vertMap.set(key, id); qPos.push(qx, qy, qz); }
      return id;
    };
    for (let t = 0; t < nTri; t++) {
      const pi = triPal[t], a = getVert(gi[t * 3], pi), b = getVert(gi[t * 3 + 1], pi), c = getVert(gi[t * 3 + 2], pi);
      if (a !== b && b !== c && a !== c) (groupBuckets[pi] ??= []).push(a, b, c);
    }
  }
  const vertCount = qPos.length / 3, palCount = palette.length / 3, triCount = groupBuckets.reduce((s, b) => s + (b?.length ?? 0) / 3, 0);
  const use32 = vertCount > 65535, palPad = (palCount * 3 + 3) & ~3, posBytes = vertCount * 6, posPad = use32 ? ((posBytes + 3) & ~3) : posBytes;
  const bytes = new Uint8Array(40 + palPad + palCount * 4 + posPad + triCount * 3 * (use32 ? 4 : 2)), dv = new DataView(bytes.buffer);
  bytes.set([0x50, 0x42, 0x4d, 0x31], 0);
  dv.setUint32(4, vertCount, true); dv.setUint32(8, triCount, true); dv.setUint16(12, palCount, true); dv.setUint16(14, use32 ? 1 : 0, true);
  const bbox = [minX, minY, minZ, maxX, maxY, maxZ].map(v => Math.round(v * 1000) / 1000) as Bbox6;
  bbox.forEach((v, i) => dv.setFloat32(16 + i * 4, v, true));
  let off = 40;
  for (let i = 0; i < palette.length; i++) bytes[off + i] = palette[i];
  off += palPad;
  for (let i = 0; i < palCount; i++, off += 4) dv.setUint32(off, (groupBuckets[i]?.length ?? 0) / 3, true);
  for (let i = 0; i < qPos.length; i++, off += 2) dv.setUint16(off, qPos[i], true);
  off = 40 + palPad + palCount * 4 + posPad;
  for (const b of groupBuckets) for (const v of b ?? []) { if (use32) { dv.setUint32(off, v, true); off += 4; } else { dv.setUint16(off, v, true); off += 2; } }
  return { bytes, triangles: triCount, bbox };
}
export function packPbm(input: { meshes: readonly OcctMeshLike[] } | StepMeshData): Uint8Array {
  let packed = packPbmDetailed(input, false);
  if (packed.bytes.byteLength > MAX_PBM_BYTES) packed = packPbmDetailed(input, true);
  return packed.bytes;
}

// Auto-fit in the part's 3D frame: origin at pin 1 pivot on the board face (+ standoff), +x right, +y UP (-dy * pitch), +z off board.
const r3 = (v: number) => Math.round(v * 1000) / 1000 || 0, rad = (d: number) => d * (Math.PI / 180);
const isZeroDeg = (d: number) => { const n = ((d % 360) + 360) % 360; return n < 1e-3 || 360 - n < 1e-3; };
function matFromZyx([rx, ry, rz]: Vec3): number[] {
  const cx = Math.cos(rad(rx)), sx = Math.sin(rad(rx)), cy = Math.cos(rad(ry)), sy = Math.sin(rad(ry)), cz = Math.cos(rad(rz)), sz = Math.sin(rad(rz));
  return [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx, sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx, -sy, cy * sx, cy * cx];
}
export function turnRotate(rotate: Vec3, axis: TurnAxis): Vec3 {
  const a = matFromZyx(axis === "x" ? [90, 0, 0] : axis === "y" ? [0, 90, 0] : [0, 0, 90]), b = matFromZyx(rotate), m = new Array<number>(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  const sy = Math.max(-1, Math.min(1, -m[6])), y = Math.asin(sy);
  const x = Math.abs(sy) < 0.999999 ? Math.atan2(m[7], m[8]) : 0, z = Math.abs(sy) < 0.999999 ? Math.atan2(m[3], m[0]) : Math.atan2(-m[1], m[4]);
  const deg = (v: number) => { const n = (((v * 180) / Math.PI) % 360 + 360) % 360, s = Math.round(n / 90) * 90; return Math.abs(n - s) < 1e-4 ? s % 360 : r3(n); };
  return [deg(x), deg(y), deg(z)];
}
export const applyTurns = (rotate: Vec3, axes: readonly TurnAxis[]): Vec3 => axes.reduce<Vec3>((cur, ax) => turnRotate(cur, ax), [...rotate] as Vec3);

export function rotatedBbox(source: StepMeshData | Bbox6, rotate: Vec3): Bbox6 {
  const m = matFromZyx(rotate);
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  const hit = (vx: number, vy: number, vz: number) => {
    const x = m[0] * vx + m[1] * vy + m[2] * vz, y = m[3] * vx + m[4] * vy + m[5] * vz, z = m[6] * vx + m[7] * vy + m[8] * vz;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z;
  };
  if (Array.isArray(source)) { const [a0, b0, c0, a1, b1, c1] = source; for (const x of [a0, a1]) for (const y of [b0, b1]) for (const z of [c0, c1]) hit(x, y, z); }
  else { const p = source.pos; for (let i = 0; i < p.length; i += 3) hit(p[i], p[i + 1], p[i + 2]); }
  return [x0, y0, z0, x1, y1, z1];
}
export function pinCenterMm(part: Part, pitchMm = 2.54): [number, number] {
  if (part.kind !== "onboard" || !part.pins.length) return [0, 0];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [dx, dy] of part.pins) { if (dx < x0) x0 = dx; if (dx > x1) x1 = dx; if (dy < y0) y0 = dy; if (dy > y1) y1 = dy; }
  return [((x0 + x1) / 2) * pitchMm, -((y0 + y1) / 2) * pitchMm];
}
export function belowZeroAreaFraction(mesh: StepMeshData): number {
  const { pos: p, idx } = mesh;
  let total = 0, below = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
    const ax = p[i0], ay = p[i0 + 1], az = p[i0 + 2];
    const bx = p[i1] - ax, by = p[i1 + 1] - ay, bz = p[i1 + 2] - az;
    const cx = p[i2] - ax, cy = p[i2 + 1] - ay, cz = p[i2 + 2] - az;
    const area = Math.hypot(by * cz - bz * cy, bz * cx - bx * cz, bx * cy - by * cx);
    total += area;
    let z0 = az, z1 = p[i1 + 2], z2 = p[i2 + 2];
    if (z0 > z1) { const s = z0; z0 = z1; z1 = s; } if (z1 > z2) { const s = z1; z1 = z2; z2 = s; } if (z0 > z1) { const s = z0; z0 = z1; z1 = s; }
    if (z2 <= 0) below += area;
    else if (z0 < 0) below += z1 >= 0 ? area * (-z0 / (z1 - z0)) * (-z0 / (z2 - z0)) : area * (1 - (z2 / (z2 - z0)) * (z2 / (z2 - z1)));
  }
  return total > 0 ? below / total : 1;
}
export function chooseModelFit(source: StepMeshData | Bbox6, rotate: Vec3): ModelFit {
  if (Array.isArray(source) || !isZeroDeg(rotate[0]) || !isZeroDeg(rotate[1])) return "centre";
  const [x0, y0, z0, x1, y1, z1] = rotatedBbox(source, rotate);
  return z0 < -0.2 && z1 > 0.2 && x0 <= 0.5 && x1 >= -0.5 && y0 <= 0.5 && y1 >= -0.5 && belowZeroAreaFraction(source) < 0.35 ? "origin" : "centre";
}
function boxFrom(source: StepMeshData | Bbox6, rotate: Vec3, offset: Vec3, fit: ModelFit): FittedModelBox {
  const [x0, y0, z0, x1, y1, z1] = rotatedBbox(source, rotate);
  const size_mm: Vec3 = [r3(Math.max(0.1, x1 - x0)), r3(Math.max(0.1, y1 - y0)), r3(Math.max(0.1, z1 + offset[2]))];
  // pin1_at_mm is pin 1 from body centre in the part's own frame (+y UP), matching extras.ts bodyBoxMm
  return { fit, offset, rotate: [...rotate] as Vec3, size_mm, pin1_at_mm: [r3(-((x0 + x1) / 2 + offset[0])), r3(-((y0 + y1) / 2 + offset[1]))], below_board_mm: r3(Math.max(0, -(z0 + offset[2]))) };
}
export function fitPartModel(source: StepMeshData | Bbox6, rotate: Vec3, part: Part, pitchMm = 2.54, move: Vec3 = [0, 0, 0], fit?: ModelFit): FittedModelBox {
  const mode = fit ?? chooseModelFit(source, rotate);
  if (mode === "origin") return boxFrom(source, rotate, [r3(move[0]), r3(move[1]), r3(move[2])], "origin");
  const [x0, y0, z0, x1, y1] = rotatedBbox(source, rotate), [pcx, pcy] = pinCenterMm(part, pitchMm);
  return boxFrom(source, rotate, [r3(pcx - (x0 + x1) / 2 + move[0]), r3(pcy - (y0 + y1) / 2 + move[1]), r3(-z0 + move[2])], "centre");
}
export const nudgePartModel = (source: StepMeshData | Bbox6, model: PartModel, delta: Vec3): FittedModelBox =>
  boxFrom(source, model.rotate, [r3(model.offset[0] + delta[0]), r3(model.offset[1] + delta[1]), r3(model.offset[2] + delta[2])], model.fit ?? "centre");

function snapshotWas(part: Part): PartModelWas {
  const px = partX(part), was: PartModelWas = {};
  if (px.size_mm !== undefined) was.size_mm = [...px.size_mm] as Vec3;
  if (part.kind === "onboard") {
    if (px.pin1_at_mm !== undefined) was.pin1_at_mm = [...px.pin1_at_mm] as [number, number];
    if (px.guess !== undefined) was.guess = px.guess;
    if (part.stripOnly !== undefined) was.stripOnly = part.stripOnly;
  }
  return was;
}

/** Fit and write part.model + body size fields in place; returns the fitted box or null if pbm is invalid. */
export function applyModelToPart(part: Part, pbmBytes: Uint8Array, name: string, rotate: Vec3, pitchMm = 2.54, move: Vec3 = [0, 0, 0], fitMode?: ModelFit): FittedModelBox | null {
  const dec = decodePbm(pbmBytes);
  if (!dec) return null;
  const was = part.model ? part.model.was : snapshotWas(part);
  const fit = fitPartModel(dec, rotate, part, pitchMm, move, fitMode);
  part.model = { name: name.slice(0, 120) || "model.step", pbm: bytesToBase64(pbmBytes), offset: fit.offset, rotate: fit.rotate, fit: fit.fit, ...(was !== undefined ? { was } : {}) };
  partX(part).size_mm = fit.size_mm;
  if (part.kind === "onboard") { partX(part).pin1_at_mm = fit.pin1_at_mm; delete partX(part).guess; delete part.stripOnly; }
  return fit;
}
export function clearModelFromPart(part: Part): void {
  const was = part.model?.was;
  delete part.model;
  if (!was) return;
  const px = partX(part);
  if (was.size_mm !== undefined) px.size_mm = [...was.size_mm] as Vec3; else delete px.size_mm;
  if (part.kind === "onboard") {
    if (was.pin1_at_mm !== undefined) px.pin1_at_mm = [...was.pin1_at_mm] as [number, number]; else delete px.pin1_at_mm;
    if (was.guess !== undefined) px.guess = was.guess; else delete px.guess;
    if (was.stripOnly !== undefined) part.stripOnly = was.stripOnly; else delete part.stripOnly;
  }
}
export function modelSummary(part: Part): { name: string; bytes: number; fit: ModelFit; size_mm: Vec3 } | null {
  const m = part.model;
  if (!m) return null;
  const raw = base64ToBytes(m.pbm, MAX_PBM_BYTES), hdr = raw ? pbmHeader(raw) : null;
  if (!raw || !hdr) return null;
  const [x0, y0, , x1, y1, z1] = rotatedBbox(hdr.bbox, m.rotate);
  return { name: m.name, bytes: raw.byteLength, fit: m.fit ?? "centre", size_mm: [r3(Math.max(0.1, x1 - x0)), r3(Math.max(0.1, y1 - y0)), r3(Math.max(0.1, z1 + m.offset[2]))] };
}
