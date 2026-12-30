import * as THREE from 'three';
import { DEFAULTS, partX } from './core/extras.ts';
import { type LookEntry, type LookIndex, type LookScreen, type LookSolid, LOOK_PITCH_MM, triangulatePolygon2D, validateLookIndex } from './core/looks.ts';
import type { OnboardPart } from './core/types.ts';
import { type StepMeshData, getCachedStepMesh, getOrDecodeModelPbm, loadStepMesh } from './stepCache.ts';
import type { PwCatalog } from './third_party/perfwright/core/doc.mjs';
import type { PwSceneNode } from './third_party/perfwright/core/scene.mjs';

export type ResolvedPartLook =
  | { kind: 'step'; data: StepMeshData; step?: { offset: [number, number, number]; rotate: [number, number, number] } }
  | { kind: 'look'; entry: LookEntry; texture: THREE.Texture | null }
  | { kind: 'perfwright'; geo: THREE.BufferGeometry }
  | { kind: 'box' };

export const lookDebug: {
  indexLoaded: boolean;
  lastOpenMs: number;
  lastShapeMs: number | null;
  lastPreview: { entryId: string; kind: 'box' | 'step' | 'look' | 'perfwright'; sizeMm: [number, number, number] } | null;
} = { indexLoaded: false, lastOpenMs: 0, lastShapeMs: null, lastPreview: null };

let indexLoaded = false;
let indexMap: Map<string, LookEntry> | null = null;
let indexInflight: Promise<Map<string, LookEntry> | null> | null = null;
const textureCache = new Map<string, THREE.Texture>();
const textureInflight = new Map<string, Promise<THREE.Texture | null>>();
const lookGeoCache = new Map<string, { sidesGeo: THREE.BufferGeometry; topGeo: THREE.BufferGeometry }>();
const pwGeoCache = new Map<string, THREE.BufferGeometry>();

type PartNodeFn = (part: { id: string; ref: string; x: number; y: number; rot?: number; value?: string }, cat: Map<string, unknown>) => PwSceneNode | null;
let pwPartNodeFn: PartNodeFn | null = null;
let pwSceneInflight: Promise<PartNodeFn | null> | null = null;
let pwCat: PwCatalog | null = null;
let pwCatInflight: Promise<PwCatalog | null> | null = null;

const looksBaseUrl = () => {
  const base = import.meta.env.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}looks/`;
};

function loadLookIndex(): Promise<Map<string, LookEntry> | null> {
  if (indexLoaded) return Promise.resolve(indexMap);
  return (indexInflight ??= (async () => {
    try {
      const resp = await fetch(`${looksBaseUrl()}index.json`);
      const raw = resp.ok ? ((await resp.json()) as unknown) : null;
      if (!raw || validateLookIndex(raw) !== null) { indexMap = null; return null; }
      const map = new Map<string, LookEntry>();
      for (const entry of (raw as LookIndex).looks) {
        map.set(entry.id, entry);
        for (const sid of entry.shelf_ids) map.set(sid, entry);
      }
      indexMap = map;
      return map;
    } catch {
      indexMap = null;
      return null;
    } finally {
      indexLoaded = true;
      lookDebug.indexLoaded = true;
      indexInflight = null;
    }
  })());
}

function loadLookTexture(entry: LookEntry): Promise<THREE.Texture | null> {
  if (!entry.file) return Promise.resolve(null);
  const hit = textureCache.get(entry.id);
  if (hit) return Promise.resolve(hit);
  return (textureInflight.get(entry.id) ?? (() => {
    const task = (async (): Promise<THREE.Texture | null> => {
      try {
        const resp = await fetch(`${looksBaseUrl()}${entry.file}`);
        if (!resp.ok) return null;
        const bitmap = await createImageBitmap(await resp.blob(), { imageOrientation: 'flipY' });
        const tex = new THREE.Texture(bitmap);
        Object.assign(tex, {
          flipY: false, colorSpace: THREE.SRGBColorSpace, anisotropy: 4,
          minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
          generateMipmaps: true, needsUpdate: true,
        });
        tex.userData.cached = true;
        textureCache.set(entry.id, tex);
        return tex;
      } catch {
        return null;
      } finally {
        textureInflight.delete(entry.id);
      }
    })();
    textureInflight.set(entry.id, task);
    return task;
  })());
}

const partLookKey = (part: OnboardPart) => part.source ?? (typeof part.look === 'string' ? part.look : null);

/** Synchronous fast-path for resolving how a part is drawn (own model -> STEP -> picture -> Perfwright solid). */
export function getCachedPartLook(part: OnboardPart, bodyH: number): ResolvedPartLook | null {
  if (part.model?.pbm) {
    const data = getOrDecodeModelPbm(part.model.pbm);
    if (data) return { kind: 'step', data, step: part.model };
  }
  if (part.step?.url) {
    const data = getCachedStepMesh(part.step.url);
    return data ? { kind: 'step', data, step: part.step } : null;
  }
  const key = partLookKey(part);
  if (key) {
    if (!indexLoaded) return null;
    const entry = indexMap?.get(key) ?? null;
    if (entry?.file) {
      const texture = textureCache.get(entry.id);
      return texture ? { kind: 'look', entry, texture } : null;
    }
    if (entry?.step) {
      const data = getCachedStepMesh(entry.step.url);
      return data ? { kind: 'step', data, step: entry.step } : null;
    }
    if (entry?.solids?.length) return { kind: 'look', entry, texture: null };
  }
  const geo = getCachedPerfwrightGeometry(part, bodyH);
  return geo ? { kind: 'perfwright', geo } : null;
}

/** Single decision function (used by both board and picker) for how a part is drawn. */
export async function resolvePartLook(part: OnboardPart, bodyH: number): Promise<ResolvedPartLook> {
  if (part.model?.pbm) {
    const data = getOrDecodeModelPbm(part.model.pbm);
    if (data) return { kind: 'step', data, step: part.model };
  }
  if (part.step?.url) {
    const data = await loadStepMesh(part.step.url);
    if (data) return { kind: 'step', data, step: part.step };
  }
  const key = partLookKey(part);
  if (key) {
    const entry = (await loadLookIndex())?.get(key) ?? null;
    if (entry?.file) {
      const texture = await loadLookTexture(entry);
      return texture ? { kind: 'look', entry, texture } : { kind: 'box' };
    }
    if (entry?.step) {
      const data = await loadStepMesh(entry.step.url);
      return data ? { kind: 'step', data, step: entry.step } : { kind: 'box' };
    }
    if (entry?.solids?.length) return { kind: 'look', entry, texture: null };
  }
  const geo = await loadPerfwrightGeometry(part, bodyH);
  return geo ? { kind: 'perfwright', geo } : { kind: 'box' };
}

/** Free all GPU textures and cached look/Perfwright geometries (called on project change). */
export function releaseLookResources() {
  for (const tex of textureCache.values()) {
    try { (tex.image as { close?: () => void } | undefined)?.close?.(); } catch { /* ignore */ }
    tex.dispose();
  }
  textureCache.clear();
  for (const { sidesGeo, topGeo } of lookGeoCache.values()) { sidesGeo.dispose(); topGeo.dispose(); }
  lookGeoCache.clear();
  for (const geo of pwGeoCache.values()) geo.dispose();
  pwGeoCache.clear();
}

/** Return unique credit entries (name, licence) for looks currently loaded on the board. */
export function getLoadedLookCredits(sourceIds: Iterable<string>): Array<{ name: string; licence: string }> {
  if (!indexMap) return [];
  const seen = new Set<string>();
  const out: Array<{ name: string; licence: string }> = [];
  for (const sid of sourceIds) {
    const entry = indexMap.get(sid);
    if (!entry) continue;
    const src = entry.source.split(/[/:@]/)[0];
    const name = entry.author ? `${entry.author} (${src})` : src;
    const k = `${name}\0${entry.licence}`;
    if (!seen.has(k)) { seen.add(k); out.push({ name, licence: entry.licence }); }
  }
  return out;
}

// 2-draw-call 3D Look Geometry Builder (shared by partMesh.ts and picker.ts)
const hexColorRGB = (hex: string): [number, number, number] => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
function ensureCcwUp(ptsUp: [number, number][]): [number, number][] {
  let area2 = 0;
  for (let i = 0; i < ptsUp.length; i++) { const [x1, y1] = ptsUp[i], [x2, y2] = ptsUp[(i + 1) % ptsUp.length]; area2 += x1 * y2 - x2 * y1; }
  return area2 < 0 ? [...ptsUp].reverse() : ptsUp;
}
function pushColorPoly(pos: number[], norm: number[], col: number[], idx: number[], ptsUp: readonly [number, number][], tris: readonly number[], z: number, up: boolean, rgb: [number, number, number]) {
  const base = pos.length / 3, nz = up ? 1 : -1;
  for (const [x, y] of ptsUp) { pos.push(x, y, z); norm.push(0, 0, nz); col.push(rgb[0], rgb[1], rgb[2]); }
  for (let i = 0; i < tris.length; i += 3) idx.push(base + tris[i], base + tris[i + (up ? 1 : 2)], base + tris[i + (up ? 2 : 1)]);
}
function pushPolyWalls(pos: number[], norm: number[], col: number[], idx: number[], ptsUp: readonly [number, number][], z0: number, z1: number, rgb: [number, number, number]) {
  for (let i = 0; i < ptsUp.length; i++) {
    const [ax, ay] = ptsUp[i], [bx, by] = ptsUp[(i + 1) % ptsUp.length], len = Math.hypot(bx - ax, by - ay);
    if (len < 1e-6) continue;
    const nx = (by - ay) / len, ny = -(bx - ax) / len, base = pos.length / 3;
    for (const p of [[ax, ay, z0], [bx, by, z0], [bx, by, z1], [ax, ay, z1]]) { pos.push(p[0], p[1], p[2]); norm.push(nx, ny, 0); col.push(rgb[0], rgb[1], rgb[2]); }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}
function pushUvPoly(pos: number[], norm: number[], uv: number[], idx: number[], ptsUp: readonly [number, number][], tris: readonly number[], z: number, ox: number, oy: number, bw: number, bl: number) {
  const base = pos.length / 3, clamp = (v: number) => Math.max(0.001, Math.min(0.999, v));
  for (const [x, yUp] of ptsUp) { pos.push(x, yUp, z); norm.push(0, 0, 1); uv.push(clamp((x - ox) / bw), clamp(1 - (-yUp - oy) / bl)); }
  for (let i = 0; i < tris.length; i += 3) idx.push(base + tris[i], base + tris[i + 1], base + tris[i + 2]);
}
function solidPtsUp(s: LookSolid): [number, number][] {
  if (s.poly && s.poly.length >= 3) return ensureCcwUp(s.poly.map(([x, y]) => [x, -y]));
  const [rx0, ry0, rw, rl] = s.rect;
  if (s.round) {
    const cx = rx0 + rw / 2, cyUp = -(ry0 + rl / 2), rx = rw / 2, ry = rl / 2;
    return Array.from({ length: 32 }, (_, i) => [cx + Math.cos((i / 32) * Math.PI * 2) * rx, cyUp + Math.sin((i / 32) * Math.PI * 2) * ry]);
  }
  return [[rx0, -(ry0 + rl)], [rx0 + rw, -(ry0 + rl)], [rx0 + rw, -ry0], [rx0, -ry0]];
}
function finishCachedGeo(pos: number[], norm: number[], idx: number[], extra: ['color', number[]] | ['uv', number[]]): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geo.setAttribute(extra[0], new THREE.Float32BufferAttribute(extra[1], extra[0] === 'uv' ? 2 : 3));
  geo.setIndex(idx); geo.computeBoundingBox(); geo.computeBoundingSphere(); geo.userData.cached = true;
  return geo;
}

const scaleRgb = (rgb: [number, number, number], s: number): [number, number, number] => [rgb[0] * s, rgb[1] * s, rgb[2] * s];

/** Build (or retrieve cached) 2-mesh geometry for an SVG-look board (strictly clamped to bodyH). */
export function getSharedLookGeometries(
  look: LookEntry,
  bodyH: number,
): { sidesGeo: THREE.BufferGeometry; topGeo: THREE.BufferGeometry } {
  const clampedH = Math.max(0.4, bodyH);
  const key = `${look.id}|${clampedH.toFixed(2)}`;
  const cached = lookGeoCache.get(key);
  if (cached) return cached;

  const [ox, oy] = look.origin_mm;
  const [bw, bl] = look.size_mm;
  const liftZ = Math.min(look.lift_mm ?? 0, Math.max(0, clampedH - 0.2));
  const slabZ = Math.min(look.thick_mm ?? 1.6, Math.max(0.2, clampedH - liftZ));
  const slabTop = liftZ + slabZ, hasTex = Boolean(look.file);
  const pcbRgb = hexColorRGB(look.pcb);
  const rawOutline: [number, number][] = look.outline && look.outline.length >= 3
    ? look.outline.map(([x, y]) => [x, -y])
    : [[ox, -(oy + bl)], [ox + bw, -(oy + bl)], [ox + bw, -oy], [ox, -oy]];
  const pcbPts = ensureCcwUp(rawOutline);
  const pcbTris = triangulatePolygon2D(pcbPts);

  const sPos: number[] = [], sNorm: number[] = [], sCol: number[] = [], sIdx: number[] = [];
  const tPos: number[] = [], tNorm: number[] = [], tUv: number[] = [], tIdx: number[] = [];

  pushColorPoly(sPos, sNorm, sCol, sIdx, pcbPts, pcbTris, liftZ, false, scaleRgb(pcbRgb, 0.85));
  pushColorPoly(sPos, sNorm, sCol, sIdx, pcbPts, pcbTris, hasTex ? Math.max(liftZ, slabTop - 0.02) : slabTop, true, hasTex ? [0.09, 0.11, 0.13] : pcbRgb);
  pushPolyWalls(sPos, sNorm, sCol, sIdx, pcbPts, liftZ, slabTop, pcbRgb);
  if (hasTex) pushUvPoly(tPos, tNorm, tUv, tIdx, pcbPts, pcbTris, slabTop, ox, oy, bw, bl);

  for (const solid of look.solids ?? []) {
    const z0 = solid.z_mm !== undefined ? Math.min(solid.z_mm, clampedH) : slabTop;
    const sh = Math.min(solid.h, Math.max(0, clampedH - z0));
    if (sh < 0.06) continue;
    const pts = solidPtsUp(solid), tris = triangulatePolygon2D(pts), rgb = hexColorRGB(solid.color);
    pushColorPoly(sPos, sNorm, sCol, sIdx, pts, tris, z0, false, scaleRgb(rgb, 0.82));
    pushPolyWalls(sPos, sNorm, sCol, sIdx, pts, z0, z0 + sh, rgb);
    if (hasTex) pushUvPoly(tPos, tNorm, tUv, tIdx, pts, tris, z0 + sh, ox, oy, bw, bl);
    else pushColorPoly(sPos, sNorm, sCol, sIdx, pts, tris, z0 + sh, true, rgb);
  }

  const legRgb = hexColorRGB('#c7cfd6'), legBotRgb = scaleRgb(legRgb, 0.85), hw = 0.32;
  const legZ0 = Math.max(0.15, Math.min(slabZ - 0.64, slabZ * 0.5 - 0.32));
  const legZ1 = Math.min(slabZ, legZ0 + 0.64);
  const quadTris = [0, 1, 2, 0, 2, 3];
  for (const [x0, y0, x1, y1] of look.legs ?? []) {
    const px = x0, py = -y0, dx = x1 - px, dy = -y1 - py, len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    const ux = dx / len, uy = dy / len, nx = -uy * hw, ny = ux * hw;
    const sx = px - ux * hw, sy = py - uy * hw, tx = x1 + ux * 0.4, ty = -y1 + uy * 0.4;
    const barPts = ensureCcwUp([[sx - nx, sy - ny], [tx - nx, ty - ny], [tx + nx, ty + ny], [sx + nx, sy + ny]]);
    pushColorPoly(sPos, sNorm, sCol, sIdx, barPts, quadTris, legZ0, false, legBotRgb);
    pushColorPoly(sPos, sNorm, sCol, sIdx, barPts, quadTris, legZ1, true, legRgb);
    pushPolyWalls(sPos, sNorm, sCol, sIdx, barPts, legZ0, legZ1, legRgb);
    if (legZ0 > 0.02) {
      const postPts: [number, number][] = [[px - hw, py - hw], [px + hw, py - hw], [px + hw, py + hw], [px - hw, py + hw]];
      pushColorPoly(sPos, sNorm, sCol, sIdx, postPts, quadTris, 0, false, legBotRgb);
      pushPolyWalls(sPos, sNorm, sCol, sIdx, postPts, 0, legZ0, legRgb);
    }
  }

  const pair = { sidesGeo: finishCachedGeo(sPos, sNorm, sIdx, ['color', sCol]), topGeo: finishCachedGeo(tPos, tNorm, tIdx, ['uv', tUv]) };
  if (look.upright) {
    const yMax = Math.max(0, ...pcbPts.map(([, y]) => y)), shiftZ = yMax > clampedH ? clampedH - yMax : 0;
    for (const g of [pair.sidesGeo, pair.topGeo]) {
      g.rotateX(Math.PI / 2);
      g.translate(0, slabTop / 2, shiftZ);
      if (shiftZ < 0) {
        const p = g.getAttribute('position');
        for (let i = 0; i < p.count; i++) if (p.getZ(i) < 0) p.setZ(i, 0);
        p.needsUpdate = true;
      }
      g.computeBoundingBox(); g.computeBoundingSphere();
    }
  }
  lookGeoCache.set(key, pair);
  return pair;
}

// Perfwright partNode(part, cat) fallback solid builder (lazily imported).
function loadPerfwrightPartNode(): Promise<PartNodeFn | null> {
  if (pwPartNodeFn) return Promise.resolve(pwPartNodeFn);
  return (pwSceneInflight ??= import('./third_party/perfwright/core/scene.mjs')
    .then(m => (pwPartNodeFn = m.partNode))
    .catch(() => null)
    .finally(() => { pwSceneInflight = null; }));
}

export function loadPerfwrightCatalog(): Promise<PwCatalog | null> {
  if (pwCat) return Promise.resolve(pwCat);
  return (pwCatInflight ??= Promise.all([
    import('./third_party/perfwright/catalog/catalog.json?url'),
    import('./third_party/perfwright/core/doc.mjs'),
  ]).then(async ([{ default: url }, { makeCatalog }]) => {
    const resp = await fetch(url);
    return resp.ok ? (pwCat = makeCatalog((await resp.json()) as Parameters<typeof makeCatalog>[0])) : null;
  }).catch(() => null).finally(() => { pwCatInflight = null; }));
}

const SYNTH_RULES: ReadonlyArray<readonly [RegExp, string, string, number?]> = [
  [/\bds-(speaker-8r|vibration-motor)-/, 'sound', 'speaker-8r', 2], // round on-lead parts draw as Perfwright's round speaker disc (the oval as its inscribed circle)
  [/oled|ssd1306|sh1106/i, 'display', 'oled-screen'],
  [/st7789|st7735|tft|lcd|display|screen|nokia|epaper/i, 'display', 'tft-screen'],
  [/esp|wemos|nodemcu|pico-w|supermini/i, 'board', 'esp32-board'],
  [/devkit|pico|xiao|nano|mini|uno|feather|qt\s*py/i, 'board', 'mcu-board'],
  [/hc-?sr04|ultrasonic|sonar/i, 'sensor', 'hc-sr04'],
  [/pir|sr501/i, 'sensor', 'hc-sr501'],
  [/relay/i, 'relay', 'relay-module'],
  [/resistor|\b\d+(?:\.\d+)?[rkmg]\b|ohm/i, 'passive', 'res-quarter', 2],
  [/capacitor|cap\b|\bnf\b|\bpf\b/i, 'passive', 'cap-disc', 2],
  [/\bled\b/i, 'led', 'led-5mm', 4],
  [/diode|1n4\d\d\d|1n58/i, 'diode', '1n4007', 2],
  [/button|tact/i, 'switch', 'tact-6x6'],
  [/slide|switch|toggle/i, 'switch', 'slide-spdt'],
  [/pot|trimmer|encoder|ky-040|knob/i, 'passive', 'pot-rotary'],
  [/sensor|bme|bmp|mpu|dht|ds18|ina|bh1750/i, 'sensor', 'sensor-module'],
];

function partBodySpecMm(part: OnboardPart, bodyH: number) {
  const x = partX(part), holes = part.body ?? { w: part.w, h: part.h };
  const [bw, bl] = x.size_mm ?? [holes.w * LOOK_PITCH_MM, holes.h * LOOK_PITCH_MM, bodyH];
  const atX = x.pin1_at_mm ? -x.pin1_at_mm[0] : ((holes.w - 1) / 2) * LOOK_PITCH_MM;
  const atY = x.pin1_at_mm ? x.pin1_at_mm[1] : ((holes.h - 1) / 2) * LOOK_PITCH_MM;
  return { bw, bl, atX, atY };
}

/** Build the Perfwright catalog definition passed to partNode, replacing body & at with our shelf body. */
export function buildPerfwrightOverrideDef(
  part: OnboardPart,
  bodyH: number,
  catalogDef: Record<string, unknown> | null,
): { id: string; def: Record<string, unknown> } {
  const { bw, bl, atX, atY } = partBodySpecMm(part, bodyH);
  const gBody = { x: (atX - bw / 2) / LOOK_PITCH_MM, y: (atY - bl / 2) / LOOK_PITCH_MM, w: bw / LOOK_PITCH_MM, h: bl / LOOK_PITCH_MM };
  const gPins = part.pins.map(([dx, dy]) => [dx, dy]);
  const pins = part.pins.map(([, , name], i) => ({ n: i + 1, name }));
  if (part.stripOnly) {
    return { id: 'strip-header', def: { id: 'strip-header', name: part.label || 'Header', cat: 'connector', fp: 'hdr', pins, g: { body: gBody, h: bodyH, pins: gPins } } };
  }
  if (catalogDef) {
    const rawId = String(catalogDef.id);
    const isLedModulePcb = /^ky-/.test(rawId) && catalogDef.cat === 'led' && Math.max(bw, bl) >= 12;
    const id = isLedModulePcb ? `${rawId}-mod` : rawId;
    const prevG = (catalogDef.g && typeof catalogDef.g === 'object' ? catalogDef.g : {}) as Record<string, unknown>;
    return { id, def: { ...catalogDef, id, ...(isLedModulePcb ? { cat: 'module' } : {}), g: { ...prevG, body: gBody, h: bodyH, pins: gPins } } };
  }
  const lbl = `${part.label ?? ''} ${part.source ?? ''}`.toLowerCase();
  let cat = 'module', id = 'generic-module';
  const maxDim = Math.max(bw, bl);
  if (/electrolytic|\buf\b|\bµf\b/i.test(lbl) && part.pins.length === 2 && part.pins.some(p => p[2] === '+' || p[2] === '-')) {
    cat = 'passive'; id = 'cap-elec';
  } else {
    for (const [re, c, i, maxPins] of SYNTH_RULES) {
      if (!re.test(lbl) || (maxPins && part.pins.length > maxPins) || (i === 'led-5mm' && maxDim > 12)) continue;
      if (i === 'pot-rotary' && maxDim > 20) { cat = 'module'; id = 'rotary-encoder'; break; }
      cat = c; id = i; break;
    }
  }
  return { id, def: { id, name: part.label || id, cat, pins, g: { body: gBody, h: bodyH, pins: gPins } } };
}

function pwNodeToBufferGeometry(node: PwSceneNode, maxH: number): THREE.BufferGeometry | null {
  const pos: number[] = [], norm: number[] = [], col: number[] = [], idx: number[] = [];
  for (const m of node.meshes) {
    const isLead = m.role === 'lead', rgb = hexColorRGB(m.colour);
    const { positions: pArr, normals: nArr, indices: iArr } = m;
    for (let t = 0; t + 2 < iArr.length; t += 3) {
      const ia = iArr[t] * 3, ib = iArr[t + 1] * 3, ic = iArr[t + 2] * 3;
      if (isLead && pArr[ia + 1] <= -0.05 && pArr[ib + 1] <= -0.05 && pArr[ic + 1] <= -0.05) continue;
      const base = pos.length / 3;
      for (const k of [ia, ib, ic]) {
        pos.push(pArr[k], -pArr[k + 2], Math.max(0, Math.min(maxH, pArr[k + 1])));
        norm.push(nArr[k], -nArr[k + 2], nArr[k + 1]);
        col.push(rgb[0], rgb[1], rgb[2]);
      }
      idx.push(base, base + 1, base + 2);
    }
  }
  return idx.length ? finishCachedGeo(pos, norm, idx, ['color', col]) : null;
}

function pwCacheKey(part: OnboardPart, bodyH: number) {
  const clampedH = Math.max(0.5, bodyH);
  const { bw, bl, atX, atY } = partBodySpecMm(part, clampedH);
  const pwId = !part.stripOnly && part.source?.startsWith('pw-') ? part.source.slice(3) : null;
  const valStr = part.value ?? (/\b(\d+(?:\.\d+)?[rkmg]|red|green|blue|yellow|white)\b/i.exec(part.label ?? '')?.[1] ?? '');
  const geomTag = `${bw.toFixed(2)}x${bl.toFixed(2)}@${atX.toFixed(2)},${atY.toFixed(2)}|${clampedH.toFixed(2)}`;
  const key = part.stripOnly
    ? `strip|${part.pins.map(([dx, dy]) => `${dx},${dy}`).join(';')}|${geomTag}`
    : pwId ? `pw|${pwId}|${valStr}|${geomTag}` : `syn|${part.source ?? part.label}|${part.pins.length}|${valStr}|${geomTag}`;
  return { key, pwId, valStr, clampedH };
}

function buildPerfwrightWithFn(part: OnboardPart, key: string, pwId: string | null, valStr: string, clampedH: number, fn: PartNodeFn, cat: PwCatalog | null): THREE.BufferGeometry | null {
  const hit = pwGeoCache.get(key);
  if (hit) return hit;
  const catalogDef = pwId && cat ? ((cat.get(pwId) as Record<string, unknown> | undefined) ?? null) : null;
  const built = buildPerfwrightOverrideDef(part, clampedH, catalogDef);
  const node = fn({ id: built.id, ref: 'P', x: 0, y: 0, rot: 0, value: valStr || undefined }, new Map([[built.id, built.def]]));
  const geo = node ? pwNodeToBufferGeometry(node, clampedH) : null;
  if (geo) pwGeoCache.set(key, geo);
  return geo;
}

function getCachedPerfwrightGeometry(part: OnboardPart, bodyH: number): THREE.BufferGeometry | null {
  const { key, pwId, valStr, clampedH } = pwCacheKey(part, bodyH);
  return pwGeoCache.get(key) ?? (pwPartNodeFn && (!pwId || pwCat) ? buildPerfwrightWithFn(part, key, pwId, valStr, clampedH, pwPartNodeFn, pwCat) : null);
}

async function loadPerfwrightGeometry(part: OnboardPart, bodyH: number): Promise<THREE.BufferGeometry | null> {
  const { key, pwId, valStr, clampedH } = pwCacheKey(part, bodyH);
  const cached = pwGeoCache.get(key);
  if (cached) return cached;
  const fn = await loadPerfwrightPartNode();
  return fn ? buildPerfwrightWithFn(part, key, pwId, valStr, clampedH, fn, pwId ? await loadPerfwrightCatalog() : null) : null;
}

export function getPartScreenGlassMm(part: OnboardPart): LookScreen | null {
  if (part.stripOnly) return null;
  const x = partX(part), holes = part.body ?? { w: part.w, h: part.h };
  const [bw, bl, bh] = x.size_mm ?? [holes.w * LOOK_PITCH_MM, holes.h * LOOK_PITCH_MM, part.height_mm ?? DEFAULTS.height_mm];
  const entry = part.source && indexLoaded ? (indexMap?.get(part.source) ?? null) : null;
  if (entry?.screen) return { rect: entry.screen.rect, z_mm: Math.min(entry.screen.z_mm, bh) };
  const lbl = `${part.label ?? ''} ${part.source ?? ''}`;
  if (/oled|ssd1306|sh1106|st7789|st7735|tft|lcd|display|screen|nokia|matrix|max7219|7seg|sevenseg|tm1637/i.test(lbl) && bw >= 8 && bl >= 8) {
    const atX = x.pin1_at_mm ? -x.pin1_at_mm[0] : ((holes.w - 1) / 2) * LOOK_PITCH_MM;
    const atY = x.pin1_at_mm ? x.pin1_at_mm[1] : ((holes.h - 1) / 2) * LOOK_PITCH_MM;
    const full = /matrix|max7219|7seg|sevenseg|tm1637/i.test(lbl);
    return { rect: [atX - bw / 2 + bw * (full ? 0.04 : 0.08), atY - bl / 2 + bl * (full ? 0.04 : 0.20), bw * (full ? 0.92 : 0.84), bl * (full ? 0.92 : 0.68)], z_mm: bh };
  }
  return null;
}
