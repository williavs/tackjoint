import type { Pin } from "./types.ts";

export const LOOK_PITCH_MM = 2.54;
export const LOOK_MAX_PIN_ERR_MM = 0.35;
export const LOOK_MAX_SCALE_DRIFT = 0.02;
export const LOOK_BODY_TOL_MM = 1.5;

/** Open drawing-vs-body disagreements left unresolved (no single repo source settles both sides, or third-party art has wrong scale/crop). */
export const LOOK_BODY_ALLOW: Record<string, string> = {
  "fz-gs1011-breakout-v11": "picture draws the GS1011MIP radio module 3.67 mm short of the picture edge that the box uses (per SparkFun WRL-10505 v11 .brd)",
  "fz-nrf24l01-fix": "Fritzing footprint drawing (37.46 x 19.58 mm) and picture (33.58 x 16.67 mm) are two different board sizes; no maker dimensions found for this module",
  "fz-powerboost-500c-adafr": "drawing is the bare 35.56x21.59 mm PCB; box includes the USB-A jack that ships with it, per adafruit.com/product/1944 and .brd",
  "fz-shaft-encoder-1": "Fritzing footprint drawing spans the board plus both fork arms (34.77 x 28.17 mm), while the picture outline is the board and fork base only (24.56 x 19.16 mm); no maker dimensions found",
  "fz-si470x-eval-v11": "picture draws the 3.5 mm audio jack barrel 1.58 mm short of the picture edge that the box uses (per SparkFun WRL-10344 Si470x-Eval-v11.brd)",
  "fz-sparkfun-connecto-2": "SparkFun/4UCON 06542 gives 14.7x35.6x13.1 mm overall (drawing is a 10.2x18.4 mm side view), but rear-edge-to-pin offset is not dimensioned so position is not known",
};

/** Max per-side mm difference between a look's drawn box (outline, or outline+solids if closer) and shelf body box. */
export function lookBodyDiffMm(lk: Pick<LookEntry, "outline" | "solids" | "thick_mm" | "upright">, body: { w: number; l: number }, at: readonly [number, number]): number {
  if (!lk.outline || lk.outline.length < 3) return 0;
  let ox0 = Infinity, ox1 = -Infinity, oy0 = Infinity, oy1 = -Infinity;
  for (const [x, y] of lk.outline) { if (x < ox0) ox0 = x; if (x > ox1) ox1 = x; if (y < oy0) oy0 = y; if (y > oy1) oy1 = y; }
  const bx0 = at[0] - body.w / 2, bx1 = at[0] + body.w / 2, by0 = at[1] - body.l / 2, by1 = at[1] + body.l / 2;
  const maxD = (x0: number, x1: number, y0: number, y1: number) => Math.max(Math.abs(x0 - bx0), Math.abs(x1 - bx1), Math.abs(y0 - by0), Math.abs(y1 - by1));
  if (lk.upright) {
    const half = (lk.thick_mm ?? 1.6) / 2, sh = Math.max(0, ...(lk.solids ?? []).map(s => s.h));
    return maxD(ox0, ox1, -half, half + sh);
  }
  let ux0 = ox0, ux1 = ox1, uy0 = oy0, uy1 = oy1;
  for (const { rect: [sx, sy, sw, sl] } of lk.solids ?? []) {
    if (sx < ux0) ux0 = sx; if (sx + sw > ux1) ux1 = sx + sw; if (sy < uy0) uy0 = sy; if (sy + sl > uy1) uy1 = sy + sl;
  }
  return Math.min(maxD(ox0, ox1, oy0, oy1), maxD(ux0, ux1, uy0, uy1));
}

export type LookSolidKind = "usb" | "can" | "chip" | "header" | "screen" | "button" | "sensor" | "relay" | "box" | "cyl";

export interface LookSolid {
  kind: LookSolidKind;
  /** Axis-aligned [x0, y0, w, l] in mm relative to pin 1 (+x right, +y down) */
  rect: [number, number, number, number];
  /** Optional exact rotated/polygonal footprint [[x, y], ...] in mm (+x right, +y down) */
  poly?: [number, number][];
  /** Optional base Z in mm from part underside (default: PCB slab top face) */
  z_mm?: number;
  /** Height above base Z in mm (clamped to body height at render time) */
  h: number;
  /** Side-wall hex colour sampled just inside the picture edge (slightly darker) */
  color: string;
  /** Render as a vertical cylinder inscribed in rect */
  round?: true;
}

export interface LookScreen {
  rect: [number, number, number, number];
  z_mm: number;
}

export interface LookStepRef {
  url: string;
  offset: [number, number, number];
  rotate: [number, number, number];
}

export interface LookEntry {
  id: string;
  file?: string;
  step?: LookStepRef;
  size_mm: [number, number];
  origin_mm: [number, number];
  /** Simplified PCB board outline polygon [[x, y], ...] in mm relative to pin 1 (+x right, +y down), excluding overhanging plugs/legs */
  outline?: [number, number][];
  /** Bounding size [w, l] of the PCB outline polygon in mm (excluding overhanging plugs/legs) */
  pcb_size_mm?: [number, number];
  /** Header legs [pinX, pinY, edgeX, edgeY] in mm (+x right, +y down) for pins lying outside the PCB outline */
  legs?: [number, number, number, number][];
  px?: [number, number];
  pcb: string;
  lift_mm?: number;
  thick_mm?: number;
  upright?: true;
  solids?: LookSolid[];
  screen?: LookScreen;
  max_err_mm: number;
  scale: number;
  rot_deg: number;
  source: string;
  author?: string;
  licence: string;
  url: string;
  shelf_ids: string[];
}

export interface LookIndex { made: string; total_bytes: number; looks: LookEntry[]; }
export interface ArtPin { x: number; y: number; name: string; }
export interface PinNameDiff { shelfPin: string; artPin: string; hole: [number, number]; }
export interface PinDisagreement { hole: [number, number]; shelfPin: string; artPin: string; distMm: number; }
export interface SimilarityFit { scale: number; tx: number; ty: number; maxErrMm: number; rmsErrMm: number; errors: number[]; }

export type AlignResult =
  | {
      ok: true; rotDeg: 0 | 90 | 180 | 270; scale: number; tx: number; ty: number;
      maxErrMm: number; rmsErrMm: number; sizeMm: [number, number]; originMm: [number, number];
      matched: number; nameDiffs: PinNameDiff[]; orderDiff: boolean;
    }
  | {
      ok: false; reason: string; bestScale?: number; bestMaxErrMm?: number;
      bestRotDeg?: 0 | 90 | 180 | 270; matched?: number; disagreements: PinDisagreement[];
    };

export const ALLOWED_LOOK_LICENCES = [
  "MIT",
  "CC BY-SA 3.0",
  "CC BY-SA 4.0",
  "CC BY 3.0",
  "CC BY 4.0",
  "CC0",
  "GPL-3.0",
  "GPL-3.0-or-later",
  "Apache-2.0",
  "BSD",
] as const;

const ALLOWED_LICENCE_RE = /^(MIT|CC BY-SA (?:3\.0|4\.0)|CC BY (?:3\.0|4\.0)|CC0(?:-1\.0)?|GPL-3\.0(?:-or-later)?|Apache-2\.0|BSD(?:-[023]-Clause)?)(?:\s*\([^)]+\))?$/;

export function isAllowedLookLicence(licence: string): boolean {
  return ALLOWED_LICENCE_RE.test(licence.trim());
}

/** Ray-casting point-in-polygon test for a 2D simple polygon. */
export function pointInPolygon2D(px: number, py: number, poly: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Nearest point on the perimeter of a 2D polygon and its Euclidean distance from (px, py). */
export function nearestPointOnPolygon2D(
  px: number,
  py: number,
  poly: ReadonlyArray<readonly [number, number]>,
): { dist: number; pt: [number, number] } {
  let bestD = Infinity;
  let bestPt: [number, number] = [poly[0][0], poly[0][1]];
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
    const cx = ax + t * dx, cy = ay + t * dy;
    const d = Math.hypot(px - cx, py - cy);
    if (d < bestD) { bestD = d; bestPt = [cx, cy]; }
  }
  return { dist: bestD, pt: bestPt };
}

/** Ear-clipping triangulation for a simple 2D polygon (any winding; returns CCW index triples in +y-up or +y-down). */
export function triangulatePolygon2D(pts: ReadonlyArray<readonly [number, number]>): number[] {
  const n = pts.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % n];
    area2 += x1 * y2 - x2 * y1;
  }
  const verts = Array.from({ length: n }, (_, i) => i);
  if (area2 < 0) verts.reverse();

  const cross = (a: number, b: number, c: number) =>
    (pts[b][0] - pts[a][0]) * (pts[c][1] - pts[a][1]) - (pts[b][1] - pts[a][1]) * (pts[c][0] - pts[a][0]);
  const inside = (p: number, a: number, b: number, c: number) =>
    cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9;

  const tris: number[] = [];
  let guard = verts.length * verts.length;
  while (verts.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < verts.length; i++) {
      const a = verts[(i + verts.length - 1) % verts.length];
      const b = verts[i];
      const c = verts[(i + 1) % verts.length];
      if (cross(a, b, c) <= 1e-9) continue;
      let hasInside = false;
      for (let j = 0; j < verts.length; j++) {
        const p = verts[j];
        if (p === a || p === b || p === c) continue;
        if (inside(p, a, b, c)) { hasInside = true; break; }
      }
      if (hasInside) continue;
      tris.push(a, b, c);
      verts.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (verts.length === 3) tris.push(verts[0], verts[1], verts[2]);
  return tris;
}

/** Rotate a point in +y-down art space [0, artW] x [0, artH] clockwise by 0, 90, 180, or 270 degrees. */
export function rotateArtPoint(
  x: number,
  y: number,
  artW: number,
  artH: number,
  rotDeg: 0 | 90 | 180 | 270,
): [number, number] {
  if (rotDeg === 90) return [artH - y, x];
  if (rotDeg === 180) return [artW - x, artH - y];
  if (rotDeg === 270) return [y, artW - x];
  return [x, y];
}

export function rotatedArtSize(artW: number, artH: number, rotDeg: 0 | 90 | 180 | 270): [number, number] {
  return rotDeg === 90 || rotDeg === 270 ? [artH, artW] : [artW, artH];
}

/** Closed-form least-squares 2D similarity fit (uniform scale + translation, no rotation/shear). */
export function fitSimilarity2D(
  pairs: ReadonlyArray<{ u: number; v: number; sx: number; sy: number }>,
): SimilarityFit | null {
  const n = pairs.length;
  if (n < 2) return null;
  let uMean = 0;
  let vMean = 0;
  let sxMean = 0;
  let syMean = 0;
  for (const p of pairs) {
    uMean += p.u;
    vMean += p.v;
    sxMean += p.sx;
    syMean += p.sy;
  }
  uMean /= n;
  vMean /= n;
  sxMean /= n;
  syMean /= n;

  let num = 0;
  let den = 0;
  for (const p of pairs) {
    const du = p.u - uMean;
    const dv = p.v - vMean;
    const dsx = p.sx - sxMean;
    const dsy = p.sy - syMean;
    num += du * dsx + dv * dsy;
    den += du * du + dv * dv;
  }
  if (den < 1e-9) return null;

  const scale = num / den;
  const tx = sxMean - scale * uMean;
  const ty = syMean - scale * vMean;

  let maxErrMm = 0;
  let sqSum = 0;
  const errors: number[] = [];
  for (const p of pairs) {
    const err = Math.hypot(scale * p.u + tx - p.sx, scale * p.v + ty - p.sy);
    errors.push(err);
    if (err > maxErrMm) maxErrMm = err;
    sqSum += err * err;
  }
  return { scale, tx, ty, maxErrMm, rmsErrMm: Math.sqrt(sqSum / n), errors };
}

function stripPinSuffix(raw: string): string {
  let s = raw.trim();
  // Remove parenthetical header refs like "3V3 (J1-1)" or "(PWM)"
  s = s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  // Remove trailing Fritzing/shelf duplicate markers: "GND 2", "GND-1", "GND.2", "3V3_2"
  // Keep meaningful names like "TX2", "RX2", "IO2", "D2", "A2", "SPK_1", "SPK_2", "ADKEY_1", "IO_1"
  s = s.replace(/\s+\d+$/, "");
  s = s.replace(/^(GND|VCC|VDD|VIN|3V3|3\.3V|5V|RST|RESET|NC|RSV|AREF|RAW)[._-]\d+$/i, "$1");
  s = s.replace(/^[!~]+|[~]+$/g, "");
  return s.trim();
}

const PIN_SYNONYMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["3V3", ["3.3V", "3V3", "+3V3", "+3.3V", "3V", "3.3"]],
  ["5V", ["5V", "+5V", "5.0V"]],
  ["GND", ["GND", "GROUND", "VSS", "G"]],
  ["VCC", ["VCC", "VDD", "V+"]],
  ["RESET", ["RST", "RESET", "RES", "NRST", "MR"]],
  ["TX", ["TX", "TXD", "TX0", "TXO", "U0TXD", "TXD0"]],
  ["RX", ["RX", "RXD", "RX0", "RXI", "U0RXD", "RXD0"]],
  ["TX2", ["TX2", "TXD2"]],
  ["RX2", ["RX2", "RXD2"]],
  ["CS", ["CS", "CSB", "SS", "NCS", "CSN"]],
  ["SCK", ["SCK", "SCLK", "CLK"]],
  ["SCL", ["SCL", "SCLK", "CLK"]],
  ["SDA", ["SDA", "SDI", "MOSI", "DATA", "DIN"]],
  ["SDO", ["SDO", "MISO", "DOUT"]],
  ["USB-", ["USBNEG", "USBM", "DM", "USB-"]],
  ["USB+", ["USBPOS", "USBP", "DP", "USB+"]],
  ["VP", ["VP", "SVP", "SENSORVP"]],
  ["GPIO36", ["VP", "SVP", "SENSORVP"]],
  ["VN", ["VN", "SVN", "SENSORVN"]],
  ["GPIO39", ["VN", "SVN", "SENSORVN"]],
  ["EN", ["EN", "CHIPPU"]],
  ["BLK", ["BLK", "BL", "BACKLIGHT", "LITE", "LIT"]],
];
const SYN_MAP = new Map<string, string[]>();
for (const [canon, alts] of PIN_SYNONYMS) {
  for (const a of alts) {
    const arr = SYN_MAP.get(a);
    if (arr) arr.push(canon);
    else SYN_MAP.set(a, [canon]);
  }
}

function addTokenWithSynonyms(tok: string, out: Set<string>) {
  const up = tok.toUpperCase().replace(/[^A-Z0-9.+_-]/g, "");
  if (!up) return;
  out.add(up);
  const compact = up.replace(/[_-]/g, "");
  if (compact) out.add(compact);
  for (const c of SYN_MAP.get(compact) ?? []) out.add(c);
  const mGpio = /^(?:GPIO|IO|GP|D|P)?(\d{1,2})$/.exec(compact);
  if (mGpio) {
    const num = String(Number(mGpio[1]));
    out.add(`GPIO${num}`); out.add(`IO${num}`); out.add(`D${num}`); out.add(num);
  }
  const mAnalog = /^A(\d{1,2})$/.exec(compact);
  if (mAnalog) out.add(`A${Number(mAnalog[1])}`);
}

export interface PinTokenInfo {
  exact: string;
  base: string;
  aliases: Set<string>;
}

export function canonicalPinTokens(name: string): PinTokenInfo {
  const exact = name.trim().toUpperCase();
  const base = stripPinSuffix(name).toUpperCase();
  const aliases = new Set<string>();
  addTokenWithSynonyms(base, aliases);

  // Split composite names like "D1/TX", "D11 PWM/MOSI", "SCK/SCL", "GPIO9~/BOOT"
  const parts = base
    .replace(/\bPWM\b/gi, " ")
    .split(/[/,;|\s]+/)
    .map(p => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    addTokenWithSynonyms(part, aliases);
  }
  return { exact, base, aliases };
}

function pinNameMatchScore(sTok: PinTokenInfo, aTok: PinTokenInfo): number {
  if (sTok.exact === aTok.exact) return 3;
  if (sTok.base === aTok.base) return 2;
  for (const tok of sTok.aliases) {
    if (aTok.aliases.has(tok)) return 1;
  }
  return 0;
}

/**
 * Align art pins against shelf pins across 0/90/180/270 deg CW rotations using least squares.
 * Accepts ONLY when every shelf pin matches an art pin by name & position within 0.35 mm
 * and fitted uniform scale is within 2% of 1.0.
 */
export function alignArtToShelf(
  shelfPins: ReadonlyArray<Pin>,
  artPins: ReadonlyArray<ArtPin>,
  artW: number,
  artH: number,
  opts?: { maxPinErrMm?: number; maxScaleDrift?: number },
): AlignResult {
  const maxErrLimit = opts?.maxPinErrMm ?? LOOK_MAX_PIN_ERR_MM;
  const maxScaleDrift = opts?.maxScaleDrift ?? LOOK_MAX_SCALE_DRIFT;
  if (shelfPins.length < 2) return { ok: false, reason: "fewer than 2 shelf pins", disagreements: [] };
  if (artPins.length < shelfPins.length) return { ok: false, reason: `art has ${artPins.length} pins, shelf has ${shelfPins.length}`, disagreements: [] };

  const sPts = shelfPins.map(([dx, dy, name], idx) => ({ idx, hole: [dx, dy] as [number, number], sx: dx * LOOK_PITCH_MM, sy: dy * LOOK_PITCH_MM, name, tok: canonicalPinTokens(name) }));
  const aToks = artPins.map(p => canonicalPinTokens(p.name));
  const nameCands = sPts.map(sp => {
    const b: number[][] = [[], [], []];
    for (let j = 0; j < artPins.length; j++) {
      const sc = pinNameMatchScore(sp.tok, aToks[j]);
      if (sc > 0) b[3 - sc].push(j);
    }
    return [...b[0], ...b[1], ...b[2]];
  });
  const artRefCount = new Array<number>(artPins.length).fill(0);
  for (const cands of nameCands) for (const j of cands) artRefCount[j]++;

  let bestFail: Extract<AlignResult, { ok: false }> | null = null;
  let bestFailScore = Infinity;

  for (const rotDeg of [0, 90, 180, 270] as const) {
    const rotArt = artPins.map(p => {
      const [u, v] = rotateArtPoint(p.x, p.y, artW, artH, rotDeg);
      return { u, v, name: p.name };
    });

    const initFits: SimilarityFit[] = [];
    const uniquePairs = sPts
      .filter((sp, i) => nameCands[i].length === 1 && artRefCount[nameCands[i][0]] === 1)
      .map(sp => ({ u: rotArt[nameCands[sp.idx][0]].u, v: rotArt[nameCands[sp.idx][0]].v, sx: sp.sx, sy: sp.sy }));
    if (uniquePairs.length >= 2) {
      const f = fitSimilarity2D(uniquePairs);
      if (f && f.scale > 0.5 && f.scale < 2.0) initFits.push(f);
    }
    if (initFits.length === 0 || initFits[0].maxErrMm > maxErrLimit) {
      const withCands = sPts.filter((_, i) => nameCands[i].length > 0);
      let farA = -1, farB = -1, farD = -1;
      for (let a = 0; a < withCands.length; a++) {
        for (let b = a + 1; b < withCands.length; b++) {
          const d = Math.hypot(withCands[a].sx - withCands[b].sx, withCands[a].sy - withCands[b].sy);
          if (d > farD) { farD = d; farA = withCands[a].idx; farB = withCands[b].idx; }
        }
      }
      if (farA >= 0 && farB >= 0) {
        for (const ja of nameCands[farA].slice(0, 6)) {
          for (const jb of nameCands[farB].slice(0, 6)) {
            if (ja === jb) continue;
            const f = fitSimilarity2D([
              { u: rotArt[ja].u, v: rotArt[ja].v, sx: sPts[farA].sx, sy: sPts[farA].sy },
              { u: rotArt[jb].u, v: rotArt[jb].v, sx: sPts[farB].sx, sy: sPts[farB].sy },
            ]);
            if (f && Math.abs(f.scale - 1.0) <= 0.15) initFits.push(f);
          }
        }
      }
    }
    const diagFits = [...initFits];
    if (diagFits.length === 0) {
      const s0 = sPts[0];
      for (let j = 0; j < rotArt.length; j++) {
        const tx = s0.sx - rotArt[j].u, ty = s0.sy - rotArt[j].v;
        let hits = 0;
        for (const sp of sPts) if (rotArt.some(ap => Math.hypot(ap.u + tx - sp.sx, ap.v + ty - sp.sy) <= 0.6)) hits++;
        if (hits >= Math.max(2, Math.floor(sPts.length * 0.8))) diagFits.push({ scale: 1, tx, ty, maxErrMm: 0, rmsErrMm: 0, errors: [] });
      }
    }

    for (const init of diagFits) {
      const orderByDist: Array<{ sIdx: number; aIdx: number; dist: number; nameOk: boolean }> = [];
      for (let i = 0; i < sPts.length; i++) {
        for (let j = 0; j < rotArt.length; j++) {
          const dist = Math.hypot(init.scale * rotArt[j].u + init.tx - sPts[i].sx, init.scale * rotArt[j].v + init.ty - sPts[i].sy);
          if (dist <= 1.2) orderByDist.push({ sIdx: i, aIdx: j, dist, nameOk: pinNameMatchScore(sPts[i].tok, aToks[j]) > 0 });
        }
      }
      orderByDist.sort((a, b) => a.dist - b.dist || Number(b.nameOk) - Number(a.nameOk));
      const usedShelf = new Set<number>(), usedArt = new Set<number>();
      const assigned: typeof orderByDist = [];
      for (const item of orderByDist) {
        if (usedShelf.has(item.sIdx) || usedArt.has(item.aIdx)) continue;
        usedShelf.add(item.sIdx); usedArt.add(item.aIdx); assigned.push(item);
      }
      if (assigned.length < 2) continue;

      const nameMatched = assigned.filter(a => a.nameOk);
      const fit = fitSimilarity2D((nameMatched.length >= 2 ? nameMatched : assigned).map(a => ({ u: rotArt[a.aIdx].u, v: rotArt[a.aIdx].v, sx: sPts[a.sIdx].sx, sy: sPts[a.sIdx].sy })));
      if (!fit) continue;

      const disagreements: PinDisagreement[] = [];
      const nameDiffs: PinNameDiff[] = [];
      let maxErrMm = 0, sqSum = 0;
      const matchedArtIndices: number[] = [];
      assigned.sort((a, b) => a.sIdx - b.sIdx);
      for (const a of assigned) {
        const sp = sPts[a.sIdx], ap = rotArt[a.aIdx];
        const err = Math.hypot(fit.scale * ap.u + fit.tx - sp.sx, fit.scale * ap.v + fit.ty - sp.sy);
        if (err > maxErrMm) maxErrMm = err;
        sqSum += err * err;
        matchedArtIndices.push(a.aIdx);
        if (!a.nameOk) disagreements.push({ hole: sp.hole, shelfPin: sp.name, artPin: ap.name, distMm: Math.round(err * 1000) / 1000 });
        else if (sp.tok.exact !== aToks[a.aIdx].exact) nameDiffs.push({ shelfPin: sp.name, artPin: ap.name, hole: sp.hole });
      }

      const allMatched = assigned.length === sPts.length;
      const scaleOk = Math.abs(fit.scale - 1.0) <= maxScaleDrift;
      const errOk = maxErrMm <= maxErrLimit;
      if (allMatched && scaleOk && errOk && disagreements.length === 0) {
        const [rotW, rotH] = rotatedArtSize(artW, artH, rotDeg);
        const orderDiff = matchedArtIndices.some((v, k) => k > 0 && v < matchedArtIndices[k - 1]);
        return {
          ok: true, rotDeg, scale: Math.round(fit.scale * 1e5) / 1e5, tx: Math.round(fit.tx * 1e3) / 1e3, ty: Math.round(fit.ty * 1e3) / 1e3,
          maxErrMm: Math.round(maxErrMm * 1e3) / 1e3, rmsErrMm: Math.round(Math.sqrt(sqSum / assigned.length) * 1e3) / 1e3,
          sizeMm: [Math.round(fit.scale * rotW * 100) / 100, Math.round(fit.scale * rotH * 100) / 100],
          originMm: [Math.round(fit.tx * 100) / 100, Math.round(fit.ty * 100) / 100],
          matched: assigned.length, nameDiffs, orderDiff,
        };
      }
      const score = (sPts.length - assigned.length) * 100 + disagreements.length * 10 + Math.abs(fit.scale - 1) * 50 + maxErrMm;
      if (score < bestFailScore) {
        bestFailScore = score;
        const reasons: string[] = [];
        if (!allMatched) reasons.push(`only ${assigned.length}/${sPts.length} pins matched`);
        if (disagreements.length > 0) reasons.push(`pin name/order mismatch (${disagreements.length}: ${disagreements.slice(0, 4).map(d => `${d.shelfPin} vs ${d.artPin}`).join(", ")})`);
        if (!scaleOk) reasons.push(`scale ${fit.scale.toFixed(4)} outside 2%`);
        if (!errOk) reasons.push(`max pin error ${maxErrMm.toFixed(3)} mm > ${maxErrLimit} mm`);
        bestFail = { ok: false, reason: reasons.join("; "), bestScale: Math.round(fit.scale * 1e5) / 1e5, bestMaxErrMm: Math.round(maxErrMm * 1e3) / 1e3, bestRotDeg: rotDeg, matched: assigned.length, disagreements };
      }
    }
  }
  return bestFail ?? { ok: false, reason: "no matching pin transform found across 0/90/180/270 deg", disagreements: [] };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const ROTS = new Set([0, 90, 180, 270]);
const SOLID_KINDS = new Set(["usb", "can", "chip", "header", "screen", "button", "sensor", "relay", "box", "cyl"]);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isTuple = (v: unknown, len: number): v is number[] => Array.isArray(v) && v.length === len && v.every(isNum);
const isPoly = (v: unknown): v is [number, number][] =>
  Array.isArray(v) && v.length >= 3 && v.length <= 64 && v.every(p => isTuple(p, 2));

/** Validate a parsed public/looks/index.json object. Returns null if valid, else an error message. */
export function validateLookIndex(val: unknown, validShelfIds?: ReadonlySet<string>): string | null {
  if (!isObj(val)) return "Look index must be a JSON object.";
  if (typeof val.made !== "string" || !DATE_RE.test(val.made)) return "Look index made must be YYYY-MM-DD.";
  if (!isNum(val.total_bytes) || val.total_bytes < 0 || val.total_bytes > 4 * 1024 * 1024) {
    return `Look index total_bytes (${String(val.total_bytes)}) must be within 0..4 MB.`;
  }
  if (!Array.isArray(val.looks)) return "Look index looks must be an array.";

  const seenIds = new Set<string>();
  const seenShelf = new Set<string>();
  for (let i = 0; i < val.looks.length; i++) {
    const e = val.looks[i];
    if (!isObj(e) || typeof e.id !== "string" || !ID_RE.test(e.id)) return `Look #${i} has invalid id.`;
    if (seenIds.has(e.id)) return `Duplicate look id "${e.id}".`;
    seenIds.add(e.id);
    const tag = `Look "${e.id}"`;

    if (!e.file && !e.step && !(Array.isArray(e.solids) && e.solids.length > 0)) return `${tag} needs file, step or solids.`;
    if (e.file !== undefined) {
      if (typeof e.file !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}\.webp$/.test(e.file)) return `${tag} invalid file.`;
      if (!isTuple(e.px, 2) || e.px[0] < 8 || e.px[0] > 1000 || e.px[1] < 8 || e.px[1] > 1000) return `${tag} invalid px.`;
    }
    if (e.step !== undefined) {
      if (!isObj(e.step) || typeof e.step.url !== "string" || !e.step.url.startsWith("https://") || !isTuple(e.step.offset, 3) || !isTuple(e.step.rotate, 3)) {
        return `${tag} invalid step.`;
      }
    }
    if (!isTuple(e.size_mm, 2) || e.size_mm[0] < 1 || e.size_mm[0] > 200 || e.size_mm[1] < 1 || e.size_mm[1] > 200) return `${tag} invalid size_mm.`;
    if (!isTuple(e.origin_mm, 2) || Math.abs(e.origin_mm[0]) > 200 || Math.abs(e.origin_mm[1]) > 200) return `${tag} invalid origin_mm.`;
    if (e.outline !== undefined && !isPoly(e.outline)) return `${tag} invalid outline polygon.`;
    if (e.pcb_size_mm !== undefined && (!isTuple(e.pcb_size_mm, 2) || e.pcb_size_mm[0] < 1 || e.pcb_size_mm[1] < 1)) return `${tag} invalid pcb_size_mm.`;
    if (e.legs !== undefined) {
      if (!Array.isArray(e.legs) || e.legs.length > 200) return `${tag} invalid legs array.`;
      for (let k = 0; k < e.legs.length; k++) {
        const lg = e.legs[k];
        if (!isTuple(lg, 4) || Math.hypot(lg[2] - lg[0], lg[3] - lg[1]) <= 0.05) return `${tag} leg #${k} invalid.`;
      }
    }
    if (typeof e.pcb !== "string" || !HEX_RE.test(e.pcb)) return `${tag} invalid pcb color.`;
    if (e.lift_mm !== undefined && (!isNum(e.lift_mm) || e.lift_mm < 0 || e.lift_mm > 25)) return `${tag} invalid lift_mm.`;
    if (e.thick_mm !== undefined && (!isNum(e.thick_mm) || e.thick_mm <= 0 || e.thick_mm > 10)) return `${tag} invalid thick_mm.`;
    if (e.upright !== undefined && e.upright !== true) return `${tag} invalid upright.`;
    if (!isNum(e.max_err_mm) || e.max_err_mm < 0 || e.max_err_mm > LOOK_MAX_PIN_ERR_MM + 1e-6) return `${tag} max_err_mm exceeds ${LOOK_MAX_PIN_ERR_MM} mm.`;
    if (!isNum(e.scale) || Math.abs(e.scale - 1.0) > LOOK_MAX_SCALE_DRIFT + 1e-6) return `${tag} scale outside +-2%.`;
    if (!isNum(e.rot_deg) || !ROTS.has(e.rot_deg)) return `${tag} invalid rot_deg.`;
    if (typeof e.source !== "string" || !e.source.trim()) return `${tag} needs source.`;
    if (typeof e.licence !== "string" || !isAllowedLookLicence(e.licence)) {
      return `${tag} licence "${String(e.licence)}" is not in the allowed list (${ALLOWED_LOOK_LICENCES.join(", ")}).`;
    }
    if (typeof e.url !== "string" || !e.url.startsWith("https://")) return `${tag} needs https url.`;

    if (e.solids !== undefined) {
      if (!Array.isArray(e.solids)) return `${tag} solids must be array.`;
      for (let k = 0; k < e.solids.length; k++) {
        const s = e.solids[k];
        if (!isObj(s) || typeof s.kind !== "string" || !SOLID_KINDS.has(s.kind) || !isTuple(s.rect, 4) || s.rect[2] <= 0 || s.rect[3] <= 0 || !isNum(s.h) || s.h <= 0 || s.h > 50 || typeof s.color !== "string" || !HEX_RE.test(s.color)) {
          return `${tag} solid #${k} invalid.`;
        }
        if (s.z_mm !== undefined && (!isNum(s.z_mm) || s.z_mm < 0 || s.z_mm > 50)) return `${tag} solid #${k} invalid z_mm.`;
        if (s.poly !== undefined && !isPoly(s.poly)) return `${tag} solid #${k} invalid poly.`;
      }
    }
    if (e.screen !== undefined) {
      if (!isObj(e.screen) || !isTuple(e.screen.rect, 4) || e.screen.rect[2] <= 0 || e.screen.rect[3] <= 0 || !isNum(e.screen.z_mm) || e.screen.z_mm <= 0 || e.screen.z_mm > 50) {
        return `${tag} invalid screen.`;
      }
    }
    if (!Array.isArray(e.shelf_ids) || e.shelf_ids.length === 0) return `${tag} needs shelf_ids.`;
    for (const sid of e.shelf_ids) {
      if (typeof sid !== "string" || !sid.trim()) return `${tag} invalid shelf_id.`;
      if (seenShelf.has(sid)) return `Shelf id "${sid}" appears in more than one look.`;
      if (validShelfIds && !validShelfIds.has(sid)) return `${tag} references unknown shelf_id "${sid}".`;
      seenShelf.add(sid);
    }
  }
  return null;
}
