// Derive display glass rectangle and button/knob stem (body-centred own frame, mm, +y up) from a part's drawn 3D geometry.
import * as THREE from "three";
import { glassOf, run } from "shellsmith/src/kind.ts";
import { type CaseSettings, type PartGlass, type PartStem, classifyPart } from "./core/casePlan.ts";
import { DEFAULTS, partX } from "./core/extras.ts";
import { LOOK_PITCH_MM } from "./core/looks.ts";
import type { Board, Layout, OnboardPart } from "./core/types.ts";
import { type ResolvedPartLook, getCachedPartLook, getSharedLookGeometries, resolvePartLook } from "./lookCache.ts";
import { getSharedStepGeometry } from "./stepCache.ts";

const glassCache = new Map<string, PartGlass | null>(), glassInflight = new Map<string, Promise<PartGlass | null>>();
export const partBodyH = (part: OnboardPart): number => partX(part).size_mm?.[2] ?? part.height_mm ?? DEFAULTS.height_mm;

function partOwnFrame(part: OnboardPart, bodyH: number) {
  const x = partX(part), holes = part.body ?? { w: part.w, h: part.h };
  const [bw, bl] = x.size_mm ?? [holes.w * LOOK_PITCH_MM, holes.h * LOOK_PITCH_MM, bodyH];
  return { bw, bl, bcx: x.pin1_at_mm ? -x.pin1_at_mm[0] : ((holes.w - 1) / 2) * LOOK_PITCH_MM, bcy: -(x.pin1_at_mm ? x.pin1_at_mm[1] : ((holes.h - 1) / 2) * LOOK_PITCH_MM) };
}

function mergeGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  const pos: number[] = [], idx: number[] = [];
  for (const g of geos) {
    const p = g.attributes.position, gi = g.index;
    if (!p?.count) continue;
    const base = pos.length / 3;
    for (let i = 0; i < p.count; i++) pos.push(p.getX(i), p.getY(i), p.getZ(i));
    for (let i = 0; i < (gi ? gi.count : p.count); i++) idx.push(base + (gi ? gi.getX(i) : i));
  }
  return idx.length ? new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)).setIndex(idx) : null;
}

/** Upward plunger or shaft via shellsmith's kind.ts stem rule: stays under 1/3 of footprint from top down. */
function deriveStem(geo: THREE.BufferGeometry, bcx: number, bcy: number, allowShort: boolean): PartStem | undefined {
  const b = geo.boundingBox;
  if (!b) return undefined;
  const upRun = run(geo, 2, 1, ([u, w]) => u * w < 1 / 3);
  if (upRun <= 0.1) return undefined;
  const p = geo.attributes.position, edge = b.max.z;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < p.count; i++) {
    if (edge - p.getZ(i) < upRun - 0.01) {
      const x = p.getX(i), y = p.getY(i);
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  const w = x1 - x0, l = y1 - y0;
  if (!(w > 0.4 && l > 0.4 && w <= 2 * l && l <= 2 * w)) return undefined;
  if (upRun < 3 && (!allowShort || run(geo, 2, -1, ([u, v]) => u * v < 1 / 3) >= 0.05)) return undefined;
  return { cx: (x0 + x1) / 2 - bcx, cy: (y0 + y1) / 2 - bcy, w, l, lo: edge - upRun, hi: edge };
}

/** Extract glass rectangle or plunger/shaft stem from a resolved part look (same frame as partMesh.ts). */
export function deriveGlassFromLook(part: OnboardPart, bodyH: number, res: ResolvedPartLook): PartGlass | null {
  if (part.stripOnly || res.kind === "box") return null;
  let geo: THREE.BufferGeometry | null = null, disposeGeo = false;
  const { bcx, bcy } = partOwnFrame(part, bodyH);
  if (res.kind === "perfwright") geo = res.geo;
  else if (res.kind === "look") {
    const { sidesGeo, topGeo } = getSharedLookGeometries(res.entry, bodyH);
    geo = res.entry.file ? mergeGeos([sidesGeo, topGeo]) : sidesGeo;
    disposeGeo = Boolean(res.entry.file && geo);
  } else if (res.step ?? part.step) {
    const step = (res.step ?? part.step)!, d2r = Math.PI / 180;
    geo = getSharedStepGeometry(res.data).clone();
    disposeGeo = true;
    geo.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(step.rotate[0] * d2r, step.rotate[1] * d2r, step.rotate[2] * d2r, "ZYX")).setPosition(...step.offset));
  }
  if (!geo) return null;
  try {
    geo.computeBoundingBox();
    const cat = classifyPart(part.source ?? part.label, part).category;
    if (cat === "button" || cat === "knob") {
      const stem = deriveStem(geo, bcx, bcy, cat === "button");
      return stem ? { stem, ...(res.kind === "perfwright" ? { guess: true as const } : {}) } : null;
    }
    const tris = glassOf(geo, []);
    if (!tris || tris.length < 6) return null;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, zTop = -Infinity;
    for (let i = 0; i < tris.length; i += 2) { x0 = Math.min(x0, tris[i]); x1 = Math.max(x1, tris[i]); y0 = Math.min(y0, tris[i + 1]); y1 = Math.max(y1, tris[i + 1]); }
    if (x1 <= x0 || y1 <= y0) return null;
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) if (p.getX(i) >= x0 - 0.05 && p.getX(i) <= x1 + 0.05 && p.getY(i) >= y0 - 0.05 && p.getY(i) <= y1 + 0.05) zTop = Math.max(zTop, p.getZ(i));
    const round = res.kind === "look" && !res.entry.upright && Boolean(res.entry.solids?.some(s =>
      s.kind === "screen" && s.round && Math.abs(s.rect[0] - x0) < 0.5 && Math.abs(s.rect[0] + s.rect[2] - x1) < 0.5
      && Math.abs(-(s.rect[1] + s.rect[3]) - y0) < 0.5 && Math.abs(-s.rect[1] - y1) < 0.5));
    return { rect: [x0 - bcx, y0 - bcy, x1 - x0, y1 - y0], zTop: Number.isFinite(zTop) ? zTop : (geo.boundingBox?.max.z ?? bodyH), ...(round ? { round: true as const } : {}), ...(res.kind === "perfwright" ? { guess: true as const } : {}) };   // a generic catalogue drawing: the window follows the drawing, and says it is a guess
  } finally { if (disposeGeo) geo.dispose(); }
}

const glassKey = (part: OnboardPart, bodyH: number, f = partOwnFrame(part, bodyH)) =>
  `${part.source ?? part.look ?? part.step?.url ?? part.label}|${f.bw.toFixed(2)}x${f.bl.toFixed(2)}@${f.bcx.toFixed(2)},${f.bcy.toFixed(2)}|${bodyH.toFixed(2)}`;

export function getCachedPartGlass(part: OnboardPart, bodyH = partBodyH(part)): PartGlass | null | undefined {
  if (part.stripOnly) return null;
  const k = glassKey(part, bodyH);
  if (glassCache.has(k)) return glassCache.get(k)!;
  const look = getCachedPartLook(part, bodyH);
  if (!look) return undefined;
  const g = deriveGlassFromLook(part, bodyH, look);
  glassCache.set(k, g);
  return g;
}

export function loadPartGlass(part: OnboardPart, bodyH = partBodyH(part)): Promise<PartGlass | null> {
  const cached = getCachedPartGlass(part, bodyH);
  if (cached !== undefined) return Promise.resolve(cached);
  const k = glassKey(part, bodyH);
  let task = glassInflight.get(k);
  if (!task) {
    task = resolvePartLook(part, bodyH).then(l => { const g = deriveGlassFromLook(part, bodyH, l); glassCache.set(k, g); return g; }).finally(() => { glassInflight.delete(k); });
    glassInflight.set(k, task);
  }
  return task;
}

export function collectBoardGlass(board: Board, layout: Layout, settings: CaseSettings): { glass: Record<string, PartGlass>; missing: OnboardPart[] } {
  const glass: Record<string, PartGlass> = {}, missing: OnboardPart[] = [];
  for (const id of Object.keys(layout.placed)) {
    const part = board.parts[id];
    if (!part || part.kind !== "onboard") continue;
    const cls = classifyPart(id, part);
    const opening = settings.parts?.[id]?.opening ?? cls.defaultOpening;
    if (opening !== "window" && !(opening === "hole" && (cls.category === "button" || cls.category === "knob"))) continue;
    const g = getCachedPartGlass(part);
    if (g === undefined) missing.push(part); else if (g) glass[id] = g;
  }
  return { glass, missing };
}
