import * as THREE from 'three';
import type { Airwire, Thread, check } from './core/access.ts';
import { holeXY, parseHoleId } from './core/board.ts';
import { boardRectMm, faceZ, outward, thickness } from './core/extras.ts';
import type { Board, Side, Wire } from './core/types.ts';
import { cssVar, disposeObject } from './view.ts';

export type CheckResult = ReturnType<typeof check>;

export interface WiresMeshResult {
  group: THREE.Group;
  leadTails: number;
  setHighlightedNet: (netName: string | null) => void;
  setHighlightedWires: (ids: Set<string> | null) => void;
  setFarFaceFade: (viewedFace: Side | null, exempt?: Set<string> | null) => void;
  setVoltageColors: (colors: Map<string, string> | null) => void;
  fadedWires: () => string[];
  dispose: () => void;
}

export interface AirwiresMeshResult {
  group: THREE.Group;
  sync: (visible: boolean, selectedNet: string | null) => void;
  visibleCount: () => number;
  dispose: () => void;
}

export interface ThreadMarksMeshResult {
  group: THREE.Group;
  count: number;
  dispose: () => void;
}

const WIRE_RADIUS = 0.35;
const FOCUS_WIRE_SCALE = 1.6;
const FOCUS_EXTRA_LIFT = 0.25;
const FLYING_WIRE_RADIUS = WIRE_RADIUS * 0.6;
const WIRE_LIFT = 1.0;
const WIRE_DROP = 0.4;
const FLYING_LIFT = 6.0;
const LEAD_STUB_MM = 5.0;
const SOLDER_WIDTH = 1.2;
const SOLDER_THICK = 0.24;

const FIXED_NET_COLORS: Record<string, string> = {
  GND: '#22262a',
  '3V3': '#e64980',
  '5V': '#7e22ce',
  VCC: '#facc15',
  VBUS: '#0284c7',
};

const NET_PALETTE = [
  '#10d890', '#504818', '#88d810', '#e8b0a0',
  '#683078', '#a8b860', '#e8a0e8', '#e828c0',
  '#1068e8', '#709090', '#107810', '#101080',
  '#e06010', '#b068e0', '#505070', '#b0b8e8',
];

const GOLDEN_ANGLE = 137.50776405003785;
type Lab = [number, number, number];

function hexToLab(hex: string): Lab {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(parseInt(hex.slice(1, 3), 16));
  const G = lin(parseInt(hex.slice(3, 5), 16));
  const B = lin(parseInt(hex.slice(5, 7), 16));
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const y = (0.2126729 * R + 0.7151522 * G + 0.0721750 * B) / 1.00000;
  const z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE(a: Lab, b: Lab): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function overflowExclusionLabs(): Lab[] {
  return [
    ...Object.values(FIXED_NET_COLORS),
    cssVar('--bad', '#9f2f2d'),
    cssVar('--pcb', '#2f8a5f'),
    cssVar('--accent', '#4ecdc4'),
    cssVar('--warn', '#8a5a00'),
    '#d4a45a',
    cssVar('--bg', '#f7f6f3'),
  ].map(hexToLab);
}
const OVERFLOW_LIGHTNESS = [0.5, 0.35, 0.65];
const OVERFLOW_MAX_CANDIDATES = 200;

function hslHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hue < 60 ? [c, x, 0]
    : hue < 120 ? [x, c, 0]
    : hue < 180 ? [0, c, x]
    : hue < 240 ? [0, x, c]
    : hue < 300 ? [x, 0, c]
    : [c, 0, x];
  const byte = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function fixedNetColor(name: string): string | undefined {
  const key = name.trim().replace(/^\+/, '').toUpperCase().replace(/^3\.3V$/, '3V3');
  return Object.prototype.hasOwnProperty.call(FIXED_NET_COLORS, key) ? FIXED_NET_COLORS[key] : undefined;
}

export function netPalette(): { fixed: Record<string, string>; palette: string[] } {
  return { fixed: { ...FIXED_NET_COLORS }, palette: [...NET_PALETTE] };
}

function assignNetColors(names: Iterable<string>): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  const usedLabs: Lab[] = [];
  const sorted = [...new Set(names)].sort();
  const rest: string[] = [];
  for (const name of sorted) {
    const fixed = fixedNetColor(name);
    if (fixed) {
      map.set(name, fixed);
      const low = fixed.toLowerCase();
      if (!used.has(low)) {
        used.add(low);
        usedLabs.push(hexToLab(low));
      }
    } else {
      rest.push(name);
    }
  }
  const exclusionLabs = overflowExclusionLabs();
  let nextIdx = 0;
  let genIdx = 0;
  for (const name of rest) {
    if (nextIdx < NET_PALETTE.length) {
      const hex = NET_PALETTE[nextIdx++];
      map.set(name, hex);
      const low = hex.toLowerCase();
      used.add(low);
      usedLabs.push(hexToLab(low));
    } else {
      // overflow past the 16-entry palette searches up to 200 golden-angle HSL candidates (dE >= 20 from fixed/scene, >= 12 from used; else largest min distance)
      let picked: string | null = null;
      let bestHex: string | null = null;
      let bestScore = -1;
      let bestGen = genIdx;
      let tries = 0;
      outer: while (tries < OVERFLOW_MAX_CANDIDATES) {
        const hue = genIdx * GOLDEN_ANGLE;
        genIdx++;
        for (const l of OVERFLOW_LIGHTNESS) {
          if (tries >= OVERFLOW_MAX_CANDIDATES) break outer;
          tries++;
          const hex = hslHex(hue, 0.65, l);
          if (used.has(hex)) continue;
          const lab = hexToLab(hex);
          let minExcl = Infinity;
          for (const e of exclusionLabs) {
            const d = deltaE(lab, e);
            if (d < minExcl) minExcl = d;
          }
          let minUsed = Infinity;
          for (const u of usedLabs) {
            const d = deltaE(lab, u);
            if (d < minUsed) minUsed = d;
          }
          const score = Math.min(minExcl, minUsed);
          if (score > bestScore) {
            bestScore = score;
            bestHex = hex;
            bestGen = genIdx;
          }
          if (minExcl >= 20 && minUsed >= 12) {
            picked = hex;
            break outer;
          }
        }
      }
      const hex = picked ?? bestHex ?? hslHex(genIdx++ * GOLDEN_ANGLE, 0.65, 0.5);
      if (!picked) genIdx = bestGen;
      map.set(name, hex);
      used.add(hex);
      usedLabs.push(hexToLab(hex));
    }
  }
  return map;
}

export function netColorsFor(names: string[]): Record<string, string> {
  return Object.fromEntries(assignNetColors(names));
}

const boardColorMaps = new WeakMap<Board, Map<string, string>>();

export function netColorMap(board: Board): ReadonlyMap<string, string> {
  let map = boardColorMaps.get(board);
  if (map) return map;
  map = assignNetColors(Object.keys(board.nets));
  boardColorMaps.set(board, map);
  return map;
}

export function netColor(board: Board, netName: string): string {
  return netColorMap(board).get(netName) ?? fixedNetColor(netName) ?? NET_PALETTE[0];
}

type HoleNode = { kind: 'hole'; x: number; y: number };
type ResolvedNode = HoleNode | { kind: 'offboard'; pos: THREE.Vector3 };

function resolveNode(board: Board, offboardPosts: Map<string, THREE.Vector3>, nodeId: string): ResolvedNode {
  const cr = parseHoleId(board, nodeId);
  if (cr) {
    const [x, y] = holeXY(board, cr[0], cr[1]);
    return { kind: 'hole', x, y };
  }
  const post = offboardPosts.get(nodeId);
  if (post) return { kind: 'offboard', pos: post };
  throw new Error(`wireMesh: unknown wire node "${nodeId}"`);
}

function resolveViaHole(board: Board, id: string): HoleNode {
  const cr = parseHoleId(board, id);
  if (!cr) throw new Error(`wireMesh: via "${id}" is not a hole on this board`);
  const [x, y] = holeXY(board, cr[0], cr[1]);
  return { kind: 'hole', x, y };
}

function buildFilletedPath(pts: THREE.Vector3[], fillet = 0.35): THREE.CurvePath<THREE.Vector3> {
  const clean: THREE.Vector3[] = [];
  for (const p of pts) {
    if (clean.length === 0 || clean[clean.length - 1].distanceTo(p) > 1e-4) {
      clean.push(p.clone());
    }
  }
  const path = new THREE.CurvePath<THREE.Vector3>();
  if (clean.length < 2) return path;

  let prev = clean[0];
  for (let i = 1; i < clean.length - 1; i++) {
    const curr = clean[i];
    const next = clean[i + 1];
    const d1 = prev.distanceTo(curr);
    const d2 = curr.distanceTo(next);
    const f = Math.min(fillet, d1 * 0.4, d2 * 0.4);
    if (f > 0.02) {
      const pBefore = curr.clone().lerp(prev, f / d1);
      const pAfter = curr.clone().lerp(next, f / d2);
      if (prev.distanceTo(pBefore) > 1e-4) path.add(new THREE.LineCurve3(prev, pBefore));
      path.add(new THREE.QuadraticBezierCurve3(pBefore, curr, pAfter));
      prev = pAfter;
    } else {
      path.add(new THREE.LineCurve3(prev, curr));
      prev = curr;
    }
  }
  const last = clean[clean.length - 1];
  if (prev.distanceTo(last) > 1e-4) path.add(new THREE.LineCurve3(prev, last));
  return path;
}

function buildSolderStripGeometry(pts: [number, number][], zBase: number, dirZ: number, scale = 1): THREE.BufferGeometry {
  const hw = (SOLDER_WIDTH * scale) / 2;
  const thick = SOLDER_THICK * scale;
  const z0 = Math.min(zBase, zBase + dirZ * thick);
  const z1 = Math.max(zBase, zBase + dirZ * thick);
  const positions: number[] = [];

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  const pushQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
  ) => {
    pushTri(a, b, c);
    pushTri(a, c, d);
  };

  const addDisc = (cx: number, cy: number, segs = 12) => {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const x0 = cx + Math.cos(a0) * hw;
      const y0 = cy + Math.sin(a0) * hw;
      const x1 = cx + Math.cos(a1) * hw;
      const y1 = cy + Math.sin(a1) * hw;
      pushTri([cx, cy, z1], [x0, y0, z1], [x1, y1, z1]);
      pushTri([cx, cy, z0], [x1, y1, z0], [x0, y0, z0]);
      pushQuad([x0, y0, z0], [x1, y1, z0], [x1, y1, z1], [x0, y0, z1]);
    }
  };

  for (let i = 0; i < pts.length; i++) {
    addDisc(pts[i][0], pts[i][1]);
  }

  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    const nx = (-dy / len) * hw;
    const ny = (dx / len) * hw;

    const aL0: [number, number, number] = [ax + nx, ay + ny, z0];
    const aR0: [number, number, number] = [ax - nx, ay - ny, z0];
    const bR0: [number, number, number] = [bx - nx, by - ny, z0];
    const bL0: [number, number, number] = [bx + nx, by + ny, z0];
    const aL1: [number, number, number] = [ax + nx, ay + ny, z1];
    const aR1: [number, number, number] = [ax - nx, ay - ny, z1];
    const bR1: [number, number, number] = [bx - nx, by - ny, z1];
    const bL1: [number, number, number] = [bx + nx, by + ny, z1];

    pushQuad(aR1, bR1, bL1, aL1); // top (+z)
    pushQuad(aL0, bL0, bR0, aR0); // bottom (-z)
    pushQuad(aR0, bR0, bR1, aR1); // right side
    pushQuad(bL0, aL0, aL1, bL1); // left side
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

function nearestEdgeDir(board: Board, x: number, y: number): [number, number] {
  const r = boardRectMm(board);
  const dLeft = x - r.x0, dRight = r.x1 - x;
  const dBottom = y - r.y0, dTop = r.y1 - y;
  const dx = Math.min(dLeft, dRight), dy = Math.min(dBottom, dTop);
  if (dx <= dy) return dLeft <= dRight ? [-1, 0] : [1, 0];
  return dBottom <= dTop ? [0, -1] : [0, 1];
}

function buildWireGeometry(
  board: Board,
  offboardPosts: Map<string, THREE.Vector3>,
  wire: Wire,
  radiusScale = 1,
  extraLift = 0,
): { geo: THREE.BufferGeometry; invalidSolder: boolean; dashedEnd?: [THREE.Vector3, THREE.Vector3] } {
  const fz = faceZ(board, wire.side);
  const dirZ = outward(wire.side);
  const liftZ = fz + dirZ * (WIRE_LIFT + extraLift);
  const dropZ = fz - dirZ * WIRE_DROP;

  const first = resolveNode(board, offboardPosts, wire.a);
  const vias = (wire.via ?? []).map(id => resolveViaHole(board, id));
  const last = resolveNode(board, offboardPosts, wire.b);
  const allHoles = first.kind === 'hole' && last.kind === 'hole';

  if (wire.kind === 'solder' && allHoles) {
    const pts2d: [number, number][] = [[first.x, first.y], ...vias.map(h => [h.x, h.y] as [number, number]), [last.x, last.y]];
    return { geo: buildSolderStripGeometry(pts2d, fz + dirZ * (radiusScale > 1 ? 0.06 : 0.03), dirZ, radiusScale), invalidSolder: false };
  }

  const curvePath = new THREE.CurvePath<THREE.Vector3>();
  const makeArc = (from: THREE.Vector3, to: THREE.Vector3) => {
    const mid = from.clone().lerp(to, 0.5);
    mid.z = fz + dirZ * (WIRE_LIFT + extraLift + Math.max(3.0, Math.min(7.5, from.distanceTo(to) * 0.16)));
    return new THREE.QuadraticBezierCurve3(from, mid, to);
  };

  const isFlyingLead = (first.kind === 'offboard') !== (last.kind === 'offboard');
  let dashedEnd: [THREE.Vector3, THREE.Vector3] | undefined;

  if (isFlyingLead) {
    const flyZ = fz + dirZ * (FLYING_LIFT + extraLift);
    const pts: THREE.Vector3[] = [];
    const stubFrom = (anchor: HoleNode) => {
      const [ex, ey] = nearestEdgeDir(board, anchor.x, anchor.y);
      return new THREE.Vector3(anchor.x + ex * LEAD_STUB_MM, anchor.y + ey * LEAD_STUB_MM, flyZ);
    };
    if (first.kind === 'hole' && last.kind === 'offboard') {
      const anchor = vias.length ? vias[vias.length - 1] : first;
      const stubEnd = stubFrom(anchor);
      if (vias.length === 0) {
        pts.push(
          new THREE.Vector3(first.x, first.y, dropZ),
          new THREE.Vector3(first.x, first.y, flyZ),
          stubEnd,
        );
      } else {
        pts.push(new THREE.Vector3(first.x, first.y, dropZ), new THREE.Vector3(first.x, first.y, liftZ));
        for (const h of vias) pts.push(new THREE.Vector3(h.x, h.y, liftZ));
        pts.push(new THREE.Vector3(anchor.x, anchor.y, flyZ), stubEnd);
      }
      dashedEnd = [stubEnd.clone(), last.pos.clone()];
    } else if (first.kind === 'offboard' && last.kind === 'hole') {
      const anchor = vias.length ? vias[0] : last;
      const stubEnd = stubFrom(anchor);
      if (vias.length === 0) {
        pts.push(
          stubEnd,
          new THREE.Vector3(last.x, last.y, flyZ),
          new THREE.Vector3(last.x, last.y, dropZ),
        );
      } else {
        pts.push(stubEnd, new THREE.Vector3(anchor.x, anchor.y, flyZ));
        for (const h of vias) pts.push(new THREE.Vector3(h.x, h.y, liftZ));
        pts.push(new THREE.Vector3(last.x, last.y, liftZ), new THREE.Vector3(last.x, last.y, dropZ));
      }
      dashedEnd = [stubEnd.clone(), first.pos.clone()];
    }
    for (const c of buildFilletedPath(pts, 0.6).curves) curvePath.add(c);
  } else if (first.kind === 'offboard' && last.kind === 'offboard' && vias.length === 0) {
    curvePath.add(makeArc(first.pos.clone(), last.pos.clone()));
  } else {
    const holePts: THREE.Vector3[] = [];
    if (first.kind === 'hole') holePts.push(new THREE.Vector3(first.x, first.y, dropZ), new THREE.Vector3(first.x, first.y, liftZ));
    for (const h of vias) holePts.push(new THREE.Vector3(h.x, h.y, liftZ));
    if (last.kind === 'hole') holePts.push(new THREE.Vector3(last.x, last.y, liftZ), new THREE.Vector3(last.x, last.y, dropZ));

    if (first.kind === 'offboard') curvePath.add(makeArc(first.pos.clone(), holePts[0].clone()));
    if (holePts.length >= 2) {
      for (const c of buildFilletedPath(holePts).curves) curvePath.add(c);
    }
    if (last.kind === 'offboard') curvePath.add(makeArc(holePts[holePts.length - 1].clone(), last.pos.clone()));
  }

  const radius = (isFlyingLead ? FLYING_WIRE_RADIUS : WIRE_RADIUS) * radiusScale;
  const segs = Math.max(16, Math.round(curvePath.getLength() * 2.5));
  return {
    geo: new THREE.TubeGeometry(curvePath, segs, radius, 10, false),
    invalidSolder: wire.kind === 'solder' && !allHoles,
    dashedEnd,
  };
}

export function buildWiresMesh(
  board: Board,
  wires: Wire[],
  offboardPosts: Map<string, THREE.Vector3>,
  check: CheckResult,
  focusWires?: Set<string>,
): WiresMeshResult {
  const group = new THREE.Group();
  group.name = 'wires';

  const dangerHex = cssVar('--bad', '#b3261e');
  const accentColor = new THREE.Color(cssVar('--accent', '#4ecdc4'));
  const entries: { id: string; side: Side; faded: boolean; mat: THREE.MeshStandardMaterial; tailMat?: THREE.LineBasicMaterial; baseColor: THREE.Color; nets: string[] }[] = [];
  let leadTails = 0;

  for (const wire of wires) {
    const isFocus = Boolean(focusWires?.has(wire.id));
    const { geo, invalidSolder, dashedEnd } = buildWireGeometry(
      board,
      offboardPosts,
      wire,
      isFocus ? FOCUS_WIRE_SCALE : 1,
      isFocus ? FOCUS_EXTRA_LIFT : 0,
    );
    const meta = check.compMeta.get(check.find(wire.a));
    const isShort = Boolean(meta?.isShort || check.shortedNodes.has(wire.a) || check.shortedNodes.has(wire.b));
    const nets: string[] = meta?.nets ? [...meta.nets] : [];
    const isSolder = wire.kind === 'solder' && !invalidSolder;

    const addLeadTail = (color: THREE.Color, focus: boolean) => {
      if (!dashedEnd) return undefined;
      const tGeo = new THREE.BufferGeometry().setFromPoints(dashedEnd);
      const tMat = new THREE.LineBasicMaterial({
        color: color.clone(),
        transparent: true,
        opacity: focus ? 0.9 : 0.45,
      });
      const line = new THREE.Line(tGeo, tMat);
      line.name = `wire-lead-${wire.id}`;
      if (focus) line.renderOrder = 10;
      group.add(line);
      leadTails++;
      return tMat;
    };

    if (isFocus) {
      const mat = new THREE.MeshBasicMaterial({ color: accentColor });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `wire-${wire.id}`;
      mesh.renderOrder = 10;
      mesh.userData = { pickKind: 'wire', wireId: wire.id };
      group.add(mesh);
      addLeadTail(accentColor, true);
      continue;
    }

    const colorHex =
      isShort || invalidSolder ? dangerHex
      : wire.color ? wire.color
      : nets.length === 1 ? netColor(board, nets[0])
      : isSolder ? '#bfc6ce' : '#64748b';

    const baseColor = new THREE.Color(colorHex);
    const mat = new THREE.MeshStandardMaterial({
      color: baseColor,
      roughness: isSolder ? 0.25 : 0.48,
      metalness: isSolder ? 0.72 : 0.12,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `wire-${wire.id}`;
    mesh.userData = { pickKind: 'wire', wireId: wire.id };
    group.add(mesh);
    const tailMat = addLeadTail(baseColor, false);
    entries.push({ id: wire.id, side: wire.side, faded: false, mat, tailMat, baseColor, nets });
  }

  let activeNet: string | null = null;
  let activeWires: Set<string> | null = null;

  const syncHighlight = () => {
    for (const e of entries) {
      const hitWire = activeWires !== null && activeWires.has(e.id);
      const hitNet = activeNet !== null && e.nets.includes(activeNet);
      if (hitWire || hitNet) {
        e.mat.emissive.copy(accentColor);
        e.mat.emissiveIntensity = hitWire ? 0.95 : 0.75;
        if (e.tailMat) { e.tailMat.color.copy(accentColor); e.tailMat.opacity = e.faded ? 0.25 : 0.85; }
      } else {
        e.mat.emissive.setHex(0x000000);
        e.mat.emissiveIntensity = 0;
        if (e.tailMat) { e.tailMat.color.copy(e.baseColor); e.tailMat.opacity = e.faded ? 0.15 : 0.45; }
      }
    }
  };

  const setFarFaceFade = (viewedFace: Side | null, exempt?: Set<string> | null) => {
    for (const e of entries) {
      const fade = viewedFace !== null && e.side !== viewedFace && !(exempt?.has(e.id));
      e.faded = fade;
      const opacity = fade ? 0.25 : 1;
      if (e.mat.transparent !== fade || e.mat.opacity !== opacity || e.mat.depthWrite !== !fade) {
        e.mat.transparent = fade;
        e.mat.opacity = opacity;
        e.mat.depthWrite = !fade;
        e.mat.needsUpdate = true;
      }
    }
    syncHighlight();
  };

  const setVoltageColors = (colors: Map<string, string> | null) => {
    for (const e of entries) {
      const hex = colors?.get(e.id);
      if (hex) {
        e.mat.color.set(hex);
        if (e.tailMat) e.tailMat.color.set(hex);
      } else {
        e.mat.color.copy(e.baseColor);
        if (e.tailMat) e.tailMat.color.copy(e.baseColor);
      }
    }
  };

  return {
    group,
    leadTails,
    setHighlightedNet: netName => { activeNet = netName; syncHighlight(); },
    setHighlightedWires: ids => { activeWires = ids; syncHighlight(); },
    setFarFaceFade,
    setVoltageColors,
    fadedWires: () => entries.filter(e => e.faded).map(e => e.id),
    dispose: () => disposeObject(group),
  };
}

function pinWorldPos(
  board: Board,
  chk: CheckResult,
  offboardPosts: Map<string, THREE.Vector3>,
  pinRef: string,
  midZ: number,
): THREE.Vector3 | null {
  const node = chk.pinToNode.get(pinRef);
  if (!node) return null;
  const cr = parseHoleId(board, node);
  if (cr) {
    const [x, y] = holeXY(board, cr[0], cr[1]);
    return new THREE.Vector3(x, y, midZ);
  }
  return offboardPosts.get(node)?.clone() ?? null;
}

export function buildAirwiresMesh(
  board: Board,
  list: Airwire[],
  offboardPosts: Map<string, THREE.Vector3>,
  chk: CheckResult,
): AirwiresMeshResult {
  const group = new THREE.Group();
  group.name = 'airwires';
  const midZ = -thickness(board) / 2;
  const entries: { net: string; line: THREE.Line; mat: THREE.LineDashedMaterial }[] = [];

  for (const aw of list) {
    const a = pinWorldPos(board, chk, offboardPosts, aw.a, midZ);
    const b = pinWorldPos(board, chk, offboardPosts, aw.b, midZ);
    if (!a || !b) continue;
    const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
    const mat = new THREE.LineDashedMaterial({
      color: new THREE.Color(netColor(board, aw.net)),
      dashSize: 1.2,
      gapSize: 0.7,
      transparent: true,
      opacity: 0.65,
      depthTest: false,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.computeLineDistances();
    line.renderOrder = 12;
    line.name = `airwire-${aw.net}`;
    group.add(line);
    entries.push({ net: aw.net, line, mat });
  }

  return {
    group,
    sync: (visible, selectedNet) => {
      group.visible = visible;
      for (const e of entries) {
        if (!visible) { e.line.visible = false; continue; }
        e.line.visible = selectedNet === null || e.net === selectedNet;
        e.mat.opacity = selectedNet !== null ? 1 : 0.65;
      }
    },
    visibleCount: () => (group.visible ? entries.filter(e => e.line.visible).length : 0),
    dispose: () => disposeObject(group),
  };
}

export function buildThreadMarksMesh(board: Board, threads: Thread[]): ThreadMarksMeshResult {
  const group = new THREE.Group();
  group.name = 'thread-marks';
  const holes = [...new Set(threads.map(t => t.hole))];
  let count = 0;

  if (holes.length > 0) {
    const scale = board.board.pitch_mm / 2.54;
    const geo = new THREE.RingGeometry(0.98 * scale, 1.14 * scale, 24);
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(cssVar('--case', '#d5dae1')), side: THREE.DoubleSide });
    for (const holeId of holes) {
      const cr = parseHoleId(board, holeId);
      if (!cr) continue;
      const [x, y] = holeXY(board, cr[0], cr[1]);
      for (const face of ['front', 'back'] as const) {
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(x, y, faceZ(board, face) + outward(face) * 0.045);
        mesh.name = `thread-mark-${holeId}-${face}`;
        group.add(mesh);
      }
      count++;
    }
    if (!count) { geo.dispose(); mat.dispose(); }
  }

  return { group, count, dispose: () => disposeObject(group) };
}
