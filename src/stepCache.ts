import * as THREE from 'three';
import {
  MAX_PBM_BYTES,
  MAX_PBM_TRIANGLES,
  MAX_STEP_FILE_BYTES,
  type StepMeshData,
  TOO_DETAILED_MSG,
  UNREADABLE_MODEL_MSG,
  base64ToBytes,
  decodePbm,
  packPbm,
} from './core/pbm.ts';

export type { StepMeshData };
export const MAX_BOARD_TRIANGLES = MAX_PBM_TRIANGLES;

interface ModelIndexEntry {
  file: string;
  triangles: number;
}

// Static baked models under public/models/ rely on the browser's own HTTP cache (no IndexedDB or WASM worker needed).
const resolvedMem = new Map<string, StepMeshData>();
const modelMem = new Map<string, StepMeshData>();
const inflight = new Map<string, Promise<StepMeshData | null>>();
let modelIndex: Map<string, ModelIndexEntry> | null = null;
let modelIndexLoaded = false;
let modelIndexInflight: Promise<Map<string, ModelIndexEntry> | null> | null = null;

const modelsBaseUrl = () => {
  const base = import.meta.env.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}models/`;
};

function loadModelIndex(): Promise<Map<string, ModelIndexEntry> | null> {
  if (modelIndexLoaded) return Promise.resolve(modelIndex);
  return (modelIndexInflight ??= (async () => {
    try {
      const resp = await fetch(`${modelsBaseUrl()}index.json`);
      const raw = resp.ok ? ((await resp.json()) as { models?: Record<string, ModelIndexEntry> }) : null;
      if (!raw?.models || typeof raw.models !== 'object') { modelIndex = null; return null; }
      const map = new Map<string, ModelIndexEntry>();
      for (const [url, entry] of Object.entries(raw.models)) {
        if (entry && typeof entry.file === 'string' && typeof entry.triangles === 'number') map.set(url, entry);
      }
      modelIndex = map;
      return map;
    } catch {
      modelIndex = null;
      return null;
    } finally {
      modelIndexLoaded = true;
      modelIndexInflight = null;
    }
  })());
}

/** Decode and cache an inline part.model.pbm base64 string synchronously. */
export function getOrDecodeModelPbm(pbmBase64: string): StepMeshData | null {
  const hit = modelMem.get(pbmBase64);
  if (hit) return hit;
  const raw = base64ToBytes(pbmBase64, MAX_PBM_BYTES);
  const parsed = raw ? decodePbm(raw, MAX_BOARD_TRIANGLES) : null;
  if (!parsed) return null;
  if (modelMem.size >= 64) modelMem.clear();
  modelMem.set(pbmBase64, parsed);
  return parsed;
}

/** Synchronously return an already-loaded baked STEP mesh from memory, if present. */
export function getCachedStepMesh(url: string): StepMeshData | null {
  return resolvedMem.get(url) ?? null;
}

/** Load a baked STEP model from public/models/ by its shelf step.url, returning null if absent or over limit. */
export function loadStepMesh(url: string, maxTriangles = MAX_BOARD_TRIANGLES): Promise<StepMeshData | null> {
  const hit = resolvedMem.get(url);
  if (hit) return Promise.resolve(hit.triangles <= maxTriangles ? hit : null);
  const existing = inflight.get(url);
  if (existing) return existing;

  const task = (async (): Promise<StepMeshData | null> => {
    const idx = await loadModelIndex();
    const entry = idx?.get(url);
    if (!entry || entry.triangles > maxTriangles) return null;
    try {
      const resp = await fetch(`${modelsBaseUrl()}${entry.file}`);
      if (!resp.ok) return null;
      const parsed = decodePbm(await resp.arrayBuffer(), maxTriangles);
      if (!parsed) return null;
      resolvedMem.set(url, parsed);
      return parsed;
    } catch {
      return null;
    }
  })().finally(() => {
    inflight.delete(url);
  });

  inflight.set(url, task);
  return task;
}

type OcctReader = Awaited<ReturnType<(typeof import('occt-import-js'))['default']>>;
let occtReader: Promise<OcctReader> | null = null;

function getOcctReader(): Promise<OcctReader> {
  return (occtReader ??= (async () => {
    const { default: occt } = await import('occt-import-js');
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
    if (!isNode) {
      const { default: wasm } = await import('occt-import-js/dist/occt-import-js.wasm?url');
      return occt({ locateFile: () => wasm });
    }
    return occt();
  })().catch(err => { occtReader = null; throw err; }));
}

/** Parse user-supplied STEP bytes on demand; loads occt-import-js wasm only when called. */
export async function parseStepBytes(bytes: ArrayBuffer, maxTriangles = MAX_BOARD_TRIANGLES): Promise<StepMeshData> {
  let res;
  try {
    res = (await getOcctReader()).ReadStepFile(new Uint8Array(bytes), null);
  } catch {
    throw new Error('Could not read STEP file.');
  }
  if (!res?.success || !res.meshes?.length) throw new Error('Could not read STEP file.');

  let totalIdx = 0, totalVerts = 0;
  for (const g of res.meshes) {
    totalIdx += g.index.array.length;
    totalVerts += g.attributes.position.array.length;
  }
  const triangles = Math.floor(totalIdx / 3);
  if (triangles <= 0) throw new Error('STEP model has no triangles.');
  if (triangles > maxTriangles) {
    throw new Error(`STEP model has ${triangles.toLocaleString('en-US')} triangles (limit is ${maxTriangles.toLocaleString('en-US')}).`);
  }

  const pos = new Float32Array(totalVerts);
  const color = new Float32Array(totalVerts);
  const idx = totalVerts / 3 <= 65535 ? new Uint16Array(totalIdx) : new Uint32Array(totalIdx);

  let at = 0, ii = 0;
  for (const g of res.meshes) {
    const p = g.attributes.position.array;
    const c = g.color ?? [0.46, 0.5, 0.55];
    pos.set(p, at);
    for (let k = 0; k < p.length; k += 3) { color[at + k] = c[0]; color[at + k + 1] = c[1]; color[at + k + 2] = c[2]; }
    for (const f of g.brep_faces ?? []) {
      if (!f.color) continue;
      for (let q = f.first * 3; q < (f.last + 1) * 3; q++) color.set(f.color, at + g.index.array[q] * 3);
    }
    const base = at / 3, gi = g.index.array;
    for (let k = 0; k < gi.length; k++) idx[ii++] = gi[k] + base;
    at += p.length;
  }
  return { pos, idx, color, triangles, occtMeshes: res.meshes };
}

function detectModelKind(u8: Uint8Array): 'glb' | 'gltf' | 'step' {
  if (u8.byteLength >= 20 && new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true) === 0x46546c67) return 'glb';
  let i = 0;
  while (i < u8.byteLength && i < 64 && (u8[i] === 0x20 || u8[i] === 0x09 || u8[i] === 0x0a || u8[i] === 0x0d)) i++;
  return i < u8.byteLength && u8[i] === 0x7b ? 'gltf' : 'step';
}

const MAX_GLTF_VERTICES = 200_000;

function walkGltf(val: unknown, stripTex = false): void {
  if (!val || typeof val !== 'object') return;
  if (Array.isArray(val)) { for (const x of val) walkGltf(x, stripTex); return; }
  const rec = val as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k === 'uri' && typeof rec[k] === 'string' && !(rec[k] as string).startsWith('data:')) throw new Error('Could not read glTF file.');
    if (stripTex && /texture/i.test(k)) delete rec[k];
    else walkGltf(rec[k], stripTex);
  }
}

function assertInlineGltfBuffers(jsonText: string, maxTriangles: number): Record<string, unknown> {
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(jsonText); } catch { throw new Error('Could not read glTF file.'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof (obj.asset as { version?: unknown })?.version !== 'string') throw new Error('Could not read glTF file.');
  walkGltf(obj);
  const accs = Array.isArray(obj.accessors) ? (obj.accessors as { count?: unknown }[]) : [];
  for (const a of accs) { const c = Number(a?.count ?? 0); if (!Number.isFinite(c) || c < 0 || c > MAX_GLTF_VERTICES) throw new Error(`glTF vertex limit is ${MAX_GLTF_VERTICES}.`); }
  const meshes = Array.isArray(obj.meshes) ? (obj.meshes as { primitives?: { attributes?: { POSITION?: number }; indices?: number; mode?: number }[] }[]) : [];
  const refs = new Array<number>(meshes.length).fill(0);
  for (const n of (Array.isArray(obj.nodes) ? obj.nodes : []) as { mesh?: unknown }[]) if (typeof n?.mesh === 'number' && n.mesh >= 0 && n.mesh < refs.length) refs[n.mesh]++;
  let tris = 0, verts = 0;
  for (let i = 0; i < meshes.length; i++) {
    const mult = Math.max(1, refs[i]);
    for (const p of meshes[i]?.primitives ?? []) {
      const vc = typeof p?.attributes?.POSITION === 'number' ? Number(accs[p.attributes.POSITION]?.count ?? 0) : 0;
      const ic = typeof p?.indices === 'number' ? Number(accs[p.indices]?.count ?? 0) : vc, m = p?.mode ?? 4;
      tris += (m === 4 ? Math.floor(ic / 3) : m === 5 || m === 6 ? Math.max(0, ic - 2) : 0) * mult; verts += vc * mult;
    }
  }
  if (tris > maxTriangles) throw new Error(`glTF model has ${tris} triangles (limit is ${maxTriangles}).`);
  if (verts > MAX_GLTF_VERTICES) throw new Error(`glTF model has ${verts} vertices (limit is ${MAX_GLTF_VERTICES}).`);
  delete obj.images; delete obj.textures; delete obj.samplers; walkGltf(obj.materials, true);
  for (const k of ['extensionsUsed', 'extensionsRequired']) if (Array.isArray(obj[k])) obj[k] = (obj[k] as unknown[]).filter(e => typeof e !== 'string' || !/texture/i.test(e));
  return obj;
}

function packGlb(obj: Record<string, unknown>, tail: Uint8Array): ArrayBuffer {
  const j = new TextEncoder().encode(JSON.stringify(obj)), jp = (j.byteLength + 3) & ~3, out = new Uint8Array(20 + jp + tail.byteLength), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.byteLength, true); dv.setUint32(12, jp, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(j, 20); out.fill(0x20, 20 + j.byteLength, 20 + jp); out.set(tail, 20 + jp);
  return out.buffer;
}

/** Parse binary .glb or self-contained .gltf bytes into StepMeshData (converts glTF +Y up / metres to +Z up / mm). */
export async function parseGltfBytes(bytes: ArrayBuffer, maxTriangles = MAX_BOARD_TRIANGLES): Promise<StepMeshData> {
  if (bytes.byteLength > MAX_STEP_FILE_BYTES) throw new Error(`glTF size limit is ${MAX_STEP_FILE_BYTES}.`);
  const u8 = new Uint8Array(bytes), kind = detectModelKind(u8);
  let parseInput: ArrayBuffer;
  if (kind === 'glb') {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), jsonLen = dv.getUint32(12, true);
    if (dv.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > u8.byteLength) throw new Error('Could not read GLB file.');
    parseInput = packGlb(assertInlineGltfBuffers(new TextDecoder().decode(u8.subarray(20, 20 + jsonLen)), maxTriangles), u8.subarray(20 + jsonLen));
  } else if (kind === 'gltf') {
    const obj = assertInlineGltfBuffers(new TextDecoder().decode(u8), maxTriangles), chunks: Uint8Array[] = [], offs: number[] = [];
    let total = 0;
    for (const b of (Array.isArray(obj.buffers) ? obj.buffers : []) as { uri?: string }[]) {
      const uri = typeof b?.uri === 'string' ? b.uri : '', ci = uri.indexOf(',');
      const c = ci < 0 ? null : /;base64$/i.test(uri.slice(5, ci)) ? base64ToBytes(uri.slice(ci + 1), MAX_STEP_FILE_BYTES) : new TextEncoder().encode(decodeURIComponent(uri.slice(ci + 1)));
      if (!c) throw new Error('Could not read glTF file.');
      offs.push(total); chunks.push(c); total = (total + c.byteLength + 3) & ~3;
    }
    if (total > MAX_STEP_FILE_BYTES) throw new Error(`glTF size limit is ${MAX_STEP_FILE_BYTES}.`);
    for (const bv of (Array.isArray(obj.bufferViews) ? obj.bufferViews : []) as { buffer?: number; byteOffset?: number }[]) if (typeof bv?.buffer === 'number' && bv.buffer >= 0 && bv.buffer < offs.length) { bv.byteOffset = (bv.byteOffset ?? 0) + offs[bv.buffer]; bv.buffer = 0; }
    const binTail = total ? new Uint8Array(8 + total) : new Uint8Array(0);
    if (total) { const bdv = new DataView(binTail.buffer); bdv.setUint32(0, total, true); bdv.setUint32(4, 0x004e4942, true); chunks.forEach((c, i) => binTail.set(c, 8 + offs[i])); }
    obj.buffers = total ? [{ byteLength: total }] : []; parseInput = packGlb(obj, binTail);
  } else throw new Error('Could not read glTF file.');

  if (typeof globalThis.ProgressEvent === 'undefined') (globalThis as Record<string, unknown>).ProgressEvent = class ProgressEvent extends Event {};
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(url => (/^(?:data|blob):/i.test(url) ? url : 'about:invalid'));
  const loader = new GLTFLoader(manager);
  loader.register(() => ({ name: 'skip-textures', loadTexture: () => Promise.resolve(new THREE.Texture()) }));
  const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
    loader.parse(parseInput, '', g => resolve(g), err => reject(err instanceof Error ? err : new Error('Could not read glTF file.')));
  });

  gltf.scene.updateMatrixWorld(true);
  const yUpToZUp = new THREE.Matrix4().makeRotationX(Math.PI / 2);

  interface Slice {
    posAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    colAttr?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
    indexArr: ArrayLike<number> | null;
    start: number;
    count: number;
    rgb: [number, number, number];
    mat: THREE.Matrix4;
    flip: boolean;
  }
  const slices: Slice[] = [];
  let totalTris = 0;

  gltf.scene.traverse(obj => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geo = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return;
    const colAttr = geo.getAttribute('color');
    const indexArr = geo.index ? geo.index.array : null;
    const totalCount = indexArr ? indexArr.length : posAttr.count;
    const mat = new THREE.Matrix4().multiplyMatrices(yUpToZUp, mesh.matrixWorld);
    const flip = mat.determinant() < 0;
    const groups = Array.isArray(mesh.material) && geo.groups.length > 0
      ? geo.groups
      : [{ start: 0, count: totalCount, materialIndex: 0 }];
    for (const g of groups) {
      const m = Array.isArray(mesh.material) ? mesh.material[g.materialIndex ?? 0] : mesh.material;
      const mc = (m as THREE.MeshStandardMaterial | undefined)?.color;
      const rgb: [number, number, number] = mc ? [mc.r, mc.g, mc.b] : [0.46, 0.5, 0.55];
      const count = Math.max(0, Math.min(g.count, totalCount - g.start)) - (Math.max(0, Math.min(g.count, totalCount - g.start)) % 3);
      if (count < 3) continue;
      totalTris += count / 3;
      slices.push({ posAttr, colAttr, indexArr, start: g.start, count, rgb, mat, flip });
    }
  });

  if (totalTris <= 0) throw new Error('glTF model has no triangles.');
  if (totalTris > maxTriangles) {
    throw new Error(`glTF model has ${totalTris.toLocaleString('en-US')} triangles (limit is ${maxTriangles.toLocaleString('en-US')}).`);
  }

  const vPos: number[] = [], vCol: number[] = [], vIdx: number[] = [];
  const tmpV = new THREE.Vector3();
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (const s of slices) {
    const remap = new Map<number, number>();
    const emitVert = (srcIdx: number): number => {
      const hit = remap.get(srcIdx);
      if (hit !== undefined) return hit;
      tmpV.set(s.posAttr.getX(srcIdx), s.posAttr.getY(srcIdx), s.posAttr.getZ(srcIdx)).applyMatrix4(s.mat);
      const id = vPos.length / 3;
      vPos.push(tmpV.x, tmpV.y, tmpV.z);
      if (tmpV.x < minX) minX = tmpV.x; if (tmpV.x > maxX) maxX = tmpV.x;
      if (tmpV.y < minY) minY = tmpV.y; if (tmpV.y > maxY) maxY = tmpV.y;
      if (tmpV.z < minZ) minZ = tmpV.z; if (tmpV.z > maxZ) maxZ = tmpV.z;
      const cr = s.colAttr ? s.rgb[0] * s.colAttr.getX(srcIdx) : s.rgb[0];
      const cg = s.colAttr ? s.rgb[1] * s.colAttr.getY(srcIdx) : s.rgb[1];
      const cb = s.colAttr ? s.rgb[2] * s.colAttr.getZ(srcIdx) : s.rgb[2];
      vCol.push(cr, cg, cb);
      remap.set(srcIdx, id);
      return id;
    };
    for (let k = 0; k < s.count; k += 3) {
      const i0 = s.indexArr ? s.indexArr[s.start + k] : s.start + k;
      const i1 = s.indexArr ? s.indexArr[s.start + k + 1] : s.start + k + 1;
      const i2 = s.indexArr ? s.indexArr[s.start + k + 2] : s.start + k + 2;
      const a = emitVert(i0), b = emitVert(s.flip ? i2 : i1), c = emitVert(s.flip ? i1 : i2);
      vIdx.push(a, b, c);
    }
  }

  const pos = new Float32Array(vPos);
  const maxSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  if (maxSpan > 0 && maxSpan < 1.0) {
    for (let i = 0; i < pos.length; i++) pos[i] *= 1000;   // glTF 2.0 standard units are metres -> convert to mm
  }
  const color = new Float32Array(vCol);
  const vertCount = pos.length / 3;
  const idx = vertCount <= 65535 ? new Uint16Array(vIdx) : new Uint32Array(vIdx);
  return { pos, idx, color, triangles: vIdx.length / 3 };
}

/** Parse STEP, GLB or glTF bytes and pack to PBM1 in-process, returning plain user-facing errors. */
export async function bakeStepBytes(bytes: ArrayBuffer): Promise<{ pbm: Uint8Array; triangles: number }> {
  if (!bytes || bytes.byteLength === 0) throw new Error(UNREADABLE_MODEL_MSG);
  if (bytes.byteLength > MAX_STEP_FILE_BYTES) throw new Error(TOO_DETAILED_MSG);
  const kind = detectModelKind(new Uint8Array(bytes));
  let mesh: StepMeshData;
  try {
    mesh = kind === 'step' ? await parseStepBytes(bytes, MAX_PBM_TRIANGLES) : await parseGltfBytes(bytes, MAX_PBM_TRIANGLES);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    throw new Error(/limit is/i.test(msg) ? TOO_DETAILED_MSG : UNREADABLE_MODEL_MSG);
  }
  const pbm = packPbm(mesh);
  if (pbm.byteLength > MAX_PBM_BYTES) throw new Error(TOO_DETAILED_MSG);
  return { pbm, triangles: mesh.triangles };
}

let stepWorker: Worker | null = null;
let stepReqId = 0;
const stepPending = new Map<number, { ok: (v: { pbm: Uint8Array; triangles: number }) => void; fail: (e: Error) => void }>();

/** Parse and pack STEP bytes in a Web Worker when available, or in-process in Node. */
export function bakeStepInWorker(bytes: ArrayBuffer): Promise<{ pbm: Uint8Array; triangles: number }> {
  if (!bytes || bytes.byteLength === 0) return Promise.reject(new Error(UNREADABLE_MODEL_MSG));
  if (bytes.byteLength > MAX_STEP_FILE_BYTES) return Promise.reject(new Error(TOO_DETAILED_MSG));
  if (typeof Worker === 'undefined') return bakeStepBytes(bytes);
  if (!stepWorker) {
    stepWorker = new Worker(new URL('./stepWorker.ts', import.meta.url), { type: 'module' });
    const resetWorker = (failPending = false) => {
      if (failPending) { for (const p of stepPending.values()) p.fail(new Error(UNREADABLE_MODEL_MSG)); stepPending.clear(); }
      stepWorker?.terminate(); stepWorker = null;
    };
    stepWorker.onmessage = (e: MessageEvent<{ id: number; pbm?: ArrayBuffer; triangles?: number; error?: string }>) => {
      const p = stepPending.get(e.data.id);
      if (!p) return;
      stepPending.delete(e.data.id);
      if (e.data.error || !e.data.pbm) { p.fail(new Error(e.data.error || UNREADABLE_MODEL_MSG)); if (!stepPending.size) resetWorker(); }
      else p.ok({ pbm: new Uint8Array(e.data.pbm), triangles: e.data.triangles ?? 0 });
    };
    stepWorker.onerror = stepWorker.onmessageerror = () => resetWorker(true);
  }
  const id = ++stepReqId;
  const copy = bytes.slice(0);
  return new Promise((ok, fail) => {
    stepPending.set(id, { ok, fail });
    stepWorker!.postMessage({ id, bytes: copy }, [copy]);
  });
}

const stepGeoCache = new WeakMap<StepMeshData, Map<string, THREE.BufferGeometry>>();

/** Build a fresh Three.js BufferGeometry from cached or parsed STEP mesh data. Caller must dispose it. */
export function buildStepGeometry(data: StepMeshData, colorOverride?: Float32Array): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(data.pos), 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colorOverride ?? data.color), 3));
  geo.setIndex(new THREE.BufferAttribute(
    data.idx instanceof Uint32Array ? new Uint32Array(data.idx) : new Uint16Array(data.idx),
    1,
  ));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** Return a cached BufferGeometry shared across identical STEP parts (keyed by optional tintKey). */
export function getSharedStepGeometry(data: StepMeshData, tintKey = '', colorOverride?: Float32Array): THREE.BufferGeometry {
  let byTint = stepGeoCache.get(data);
  if (!byTint) { byTint = new Map(); stepGeoCache.set(data, byTint); }
  let geo = byTint.get(tintKey);
  if (!geo) {
    geo = buildStepGeometry(data, colorOverride);
    geo.userData.cached = true;
    byTint.set(tintKey, geo);
  }
  return geo;
}
