// Plain-logic meter check planner for perfboard builds. Pure, no DOM, no catalog/wasm/perfwright imports.
import { type Analysis, analyze, check, cover, fittedParts, joints } from '../core/access.ts';
import { holeIdAt, makeLayout, parseHoleId, pinCoords } from '../core/board.ts';
import type { checkLayout } from '../core/check.ts';
import type { Board, Layout, Part, Side, Wire } from '../core/types.ts';

const isGroundName = (net?: string) => /^(GND|0V|VSS)$/i.test(net || '');
const hasRailVolts = (net?: string) =>
  Boolean(net && (/^\+?(\d+)V(\d+)?$/i.test(net) || /(\d+(?:[.,]\d+)?)\s*v/i.test(net)));
const isSupplyName = (net?: string) =>
  Boolean(net && (hasRailVolts(net) || /^(VCC|VDD|V\+|VIN|VBUS)$/i.test(net)));

function parseOhmsValue(text: string | undefined, fallback: number): number {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([pnuµmkKMG]|R)?(\d*)/.exec(text || '');
  if (!m) return fallback;
  const scales: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, µ: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1 };
  const scale = (m[2] && scales[m[2]]) || 1;
  const numStr = m[1].replace(',', '.') + (m[3] && !/[.,]/.test(m[1]) ? '.' + m[3] : '');
  const x = parseFloat(numStr) * scale;
  return x > 0 ? x : fallback;
}

export type MeterCardKind = 'short' | 'covered' | 'power';
export type MeterPairMode = 'beep' | 'ohms';

export interface ProbePoint {
  hole: string;
  label: string;
  face: Side;
  partId?: string;
  pinName?: string;
}

export interface MeterPair {
  id: string;
  kind: 'short' | 'covered';
  mode: MeterPairMode;
  holeA: string;
  labelA: string;
  holeB: string;
  labelB: string;
  face: Side;
  expect: string;
  note?: string;
  help: string;
  helpHoles: string[];
  /** Optional internal resistance estimate in ohms when < 50 ohm. */
  lowOhms?: number;
}

export interface MeterCheckCard {
  id: string;
  kind: 'short' | 'covered';
  /** Attached right after this solder step id (in analyze().order.steps). */
  afterStepId: string;
  afterStepIndex: number;
  isBeforePower: boolean;
  title: string;
  how: string;
  face: Side;
  pairs: MeterPair[];
  note?: string;
}

export interface VoltageRow {
  key: string;
  netName: string;
  hole: string;
  label: string;
  face: Side;
  isSupply: boolean;
  expectedMean: number;
  expectedMin: number;
  expectedMax: number;
  period: number;
  expectedText: string;
  tolLow: number;
  tolHigh: number;
}

export interface MeterPowerCard {
  id: string;
  kind: 'power';
  afterStepId: string;
  afterStepIndex: number;
  title: string;
  how: string;
  ground: ProbePoint | null;
  rows: VoltageRow[];
  codePoints: { hole: string; label: string }[];
  note?: string;
}

export interface MeterPlan {
  cards: MeterCheckCard[];
  power: MeterPowerCard | null;
  issues: string[];
  groundHole: ProbePoint | null;
}

export interface RealNeighbour {
  holeA: string;
  holeB: string;
  rootA: string;
  rootB: string;
  labelA: string;
  labelB: string;
}

const SUPPLY_NET_RE = /^(5V|3V3|3\.3V|VIN|VBUS|VSYS|VBAT|VCC|VDD|V\+|PWR)([_\-\s].*)?$/i;
const GROUND_NET_RE = /^(GND|0V|VSS|AGND|DGND|PGND)([_\-\s].*)?$/i;
const SUPPLY_PIN_RE = /^(5V|\+5V|3V3|3\.3V|VIN|VBUS|VSYS|VBAT|VCC|VDD|V\+|RAW)$/i;
const GROUND_PIN_RE = /^(GND|0V|VSS|AGND|DGND|PGND)$/i;
const BATTERY_RE = /\b(battery|coin|18650|cr2032|9v|aa\s*holder|lipo)\b|battery-|coin-holder/i;
const CAP_RE = /\b(cap|capacitor|electrolytic|ceramic|supercap)\b|\b\d+(?:\.\d+)?\s*[pnuµ]f\b|^kc-cp?-|^pw-cap-/i;
const IND_RE = /\b(inductor|coil|choke|ferrite)\b|^pw-ind-|^kc-l-/i;
const SPEAKER_RE = /\bspeaker\b|speaker-8r/i;
const MOTOR_RE = /\b(dc\s*motor|motor)\b|motor-dc/i;
const FUSE_RE = /\b(fuse|shunt|ina219)\b/i;
const MODULE_RE = /\b(arduino|esp32|esp8266|pico|nano|uno|pro\s*mini|oled|ssd1306|st7789|tft|lcd|display|strip|ws2812|neopixel|sensor|bme|mpu|module|driver)\b/i;

function partText(part: Part): string {
  return `${part.label ?? ''} ${part.source ?? ''} ${part.value ?? ''}`;
}

function parseResistorOhms(part: Part): number | null {
  const txt = partText(part);
  if (CAP_RE.test(txt) || IND_RE.test(txt)) return null;
  const isResSource = /kc-r-axial|pw-res-|res-(eighth|quarter|half|1w|2w)/i.test(part.source ?? '');
  const isResLabel = /\bresistor\b|\b\d+(?:\.\d+)?\s*(?:r\b|ohm|ohms|Ω)/i.test(part.label ?? '');
  if (!isResSource && !isResLabel) return null;

  if (typeof part.value === 'string' && part.value.trim()) {
    const v = parseOhmsValue(part.value.trim(), -1);
    if (v > 0) return v;
  }
  const cleaned = (part.label ?? '')
    .replace(/\b\d+\s*\/\s*\d+\s*w\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:w|watt|mm|cm|v|volt|mv|a|ma)\b/gi, ' ')
    .replace(/\b(?:din\d+|sip-?\d+)\b/gi, ' ');
  const m = /\b(\d+(?:[.,]\d+)?\s*[kKmMgGrR]\d*|\d+(?:[.,]\d+)?\s*(?:ohm|ohms|Ω))\b/.exec(cleaned);
  if (m) {
    const raw = m[1].replace(/\s*(?:ohms?|Ω)\s*$/i, '').replace(/\s+/g, '');
    const v = parseOhmsValue(raw, -1);
    if (v > 0) return v;
  }
  const bare = /\bresistor\s+(\d+(?:[.,]\d+)?)\b/i.exec(part.label ?? '');
  if (bare) {
    const after = (part.label ?? '').slice(bare.index + bare[0].length);
    if (!/^\s*(?:\/|\s*w\b|\s*mm\b)/i.test(after)) {
      const v = Number(bare[1].replace(',', '.'));
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return null;
}

/** Human-friendly pin description for a board hole, with no internal net names or jargon. */
export function formatProbeLabel(board: Board, chk: ReturnType<typeof checkLayout>, hole: string): {
  label: string;
  partId?: string;
  pinName?: string;
} {
  const pins = chk.nodeToPins.get(hole) ?? [];
  if (pins.length > 0) {
    const ref = pins[0];
    const dot = ref.indexOf('.');
    const partId = dot >= 0 ? ref.slice(0, dot) : ref;
    const pinName = dot >= 0 ? ref.slice(dot + 1) : '';
    const part = board.parts[partId];
    const partLabel = part?.label?.trim() || partId;
    if (!pinName) return { label: partLabel, partId };
    if (/^\d+[ab]?$/i.test(pinName)) return { label: `${partLabel}, pin ${pinName}`, partId, pinName };
    return { label: `${partLabel} ${pinName}`, partId, pinName };
  }
  return { label: 'solder pad' };
}

/** All board holes that carry a solder joint (part pins, wire ends, solder trail pads). */
function wireBoardHoles(board: Board, w: Wire): string[] {
  const out: string[] = [];
  const push = (h: string) => {
    if (!out.includes(h) && parseHoleId(board, h)) out.push(h);
  };
  if (w.kind === 'solder') {
    const pts = [w.a, ...(w.via ?? []), w.b]
      .map(id => parseHoleId(board, id))
      .filter((x): x is [number, number] => x !== null);
    for (let i = 0; i + 1 < pts.length; i++) {
      const [c0, r0] = pts[i];
      const [c1, r1] = pts[i + 1];
      const steps = Math.max(Math.abs(c1 - c0), Math.abs(r1 - r0));
      for (let k = 0; k <= steps; k++) {
        const c = steps === 0 ? c0 : Math.round(c0 + ((c1 - c0) * k) / steps);
        const r = steps === 0 ? r0 : Math.round(r0 + ((r1 - r0) * k) / steps);
        const id = holeIdAt(board, c, r);
        if (id) push(id);
      }
    }
  } else {
    push(w.a);
    push(w.b);
  }
  return out;
}

/** Orthogonally adjacent soldered holes belonging to different wired components on our real board. */
export function realBoardNeighbours(
  board: Board,
  layout: Layout,
  chk = check(board, layout),
  allowedHoles?: Set<string>,
): RealNeighbour[] {
  const carry = new Set<string>();
  for (const j of joints(board, layout)) carry.add(j.node);
  for (const w of layout.wires ?? []) for (const h of wireBoardHoles(board, w)) carry.add(h);

  const out: RealNeighbour[] = [];
  const { cols, rows } = board.board;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = holeIdAt(board, c, r);
      if (!a || !carry.has(a) || (allowedHoles && !allowedHoles.has(a))) continue;
      const rootA = chk.find(a);
      for (const [nc, nr] of [
        [c + 1, r],
        [c, r + 1],
      ]) {
        const b = holeIdAt(board, nc, nr);
        if (!b || !carry.has(b) || (allowedHoles && !allowedHoles.has(b))) continue;
        const rootB = chk.find(b);
        if (rootA === rootB) continue;
        out.push({
          holeA: a,
          holeB: b,
          rootA,
          rootB,
          labelA: formatProbeLabel(board, chk, a).label,
          labelB: formatProbeLabel(board, chk, b).label,
        });
      }
    }
  }
  return out;
}

interface SupplyClassification {
  groundRoot: string | null;
  supplyRoots: string[];
  rootName: Map<string, string>;
}

/** Classify wired components into ground and supply rails from real wiring + part pins (no catalog needed). */
export function classifyRails(
  board: Board,
  layout: Layout,
  chk = check(board, layout),
): SupplyClassification {
  const rootPins = new Map<string, string[]>();
  const rootPlanned = new Map<string, string[]>();
  const rootWires = new Map<string, number>();

  for (const [root, meta] of chk.compMeta.entries()) {
    rootPins.set(root, meta.pins ?? []);
    rootPlanned.set(root, meta.nets ?? []);
  }
  for (const w of layout.wires ?? []) {
    const r = chk.find(w.a);
    rootWires.set(r, (rootWires.get(r) ?? 0) + 1);
  }

  const pinParts = (ref: string) => {
    const dot = ref.indexOf('.');
    return { partId: dot >= 0 ? ref.slice(0, dot) : ref, pinName: dot >= 0 ? ref.slice(dot + 1) : '' };
  };

  // 1. Find primary ground root
  let groundRoot: string | null = null;
  let groundScore = -1;
  for (const [root, pins] of rootPins) {
    if (pins.length === 0 && (rootWires.get(root) ?? 0) === 0) continue;
    const planned = rootPlanned.get(root) ?? [];
    let score = 0;
    if (planned.some(n => isGroundName(n) || GROUND_NET_RE.test(n))) score += 10;
    for (const p of pins) {
      const { partId, pinName } = pinParts(p);
      const part = board.parts[partId];
      if (!part) continue;
      if (GROUND_PIN_RE.test(pinName.replace(/\s+\d+$/, ''))) score += 5;
      if (BATTERY_RE.test(partText(part)) && (pinName === '-' || pinName === 'NEG')) score += 8;
      if (pinName === 'G' && part.kind === 'onboard' && part.pins.some(([, , n]) => /^V\+|VCC$/i.test(n))) score += 3;
    }
    if (score > groundScore && score > 0) {
      groundScore = score;
      groundRoot = root;
    }
  }

  // 2. Find supply roots (must be wired — >= 2 pins or at least 1 wire — and not ground)
  const supplyRoots: string[] = [];
  const rootName = new Map<string, string>();
  if (groundRoot) rootName.set(groundRoot, 'ground');

  // Detect 2-pin power headers/connectors whose other pin sits on ground
  const powerHeaderOtherRoots = new Set<string>();
  if (groundRoot) {
    for (const [partId, part] of Object.entries(board.parts)) {
      const pNames = part.kind === 'onboard' ? part.pins.map(([, , n]) => n) : part.pins;
      if (pNames.length !== 2) continue;
      const isConn = /\b(header|terminal|jack|barrel|power|supply|usb|connector|jst|screw)\b|kc-1x02|hdr-1x2|dc-jack/i.test(
        partText(part),
      );
      if (!isConn && !BATTERY_RE.test(partText(part))) continue;
      const n0 = chk.pinToNode.get(`${partId}.${pNames[0]}`);
      const n1 = chk.pinToNode.get(`${partId}.${pNames[1]}`);
      if (!n0 || !n1) continue;
      const r0 = chk.find(n0);
      const r1 = chk.find(n1);
      if (r0 === groundRoot && r1 !== groundRoot) powerHeaderOtherRoots.add(r1);
      else if (r1 === groundRoot && r0 !== groundRoot) powerHeaderOtherRoots.add(r0);
    }
  }

  for (const [root, pins] of rootPins) {
    if (root === groundRoot) continue;
    const wireCount = rootWires.get(root) ?? 0;
    if (pins.length < 2 && wireCount === 0) continue;
    const planned = rootPlanned.get(root) ?? [];
    let isSup = false;
    let label = 'power';

    const supplyPlan = planned.find(n => isSupplyName(n) || SUPPLY_NET_RE.test(n));
    if (supplyPlan) {
      isSup = true;
      label = supplyPlan;
    }

    for (const p of pins) {
      const { partId, pinName } = pinParts(p);
      const part = board.parts[partId];
      if (!part) continue;
      const cleanPin = pinName.replace(/\s+\d+$/, '');
      if (SUPPLY_PIN_RE.test(cleanPin)) {
        isSup = true;
        if (label === 'power') label = cleanPin;
      }
      if (BATTERY_RE.test(partText(part)) && (cleanPin === '+' || cleanPin === 'POS')) {
        isSup = true;
        label = part.label;
      }
    }

    if (!isSup && powerHeaderOtherRoots.has(root)) {
      isSup = true;
      label = 'power input';
    }

    if (isSup) {
      supplyRoots.push(root);
      rootName.set(root, label);
    }
  }

  return { groundRoot, supplyRoots, rootName };
}

interface PairElectricalInfo {
  /** Lowest DC passive path resistance in ohms between rootA and rootB (Infinity if none). */
  lowOhms: number;
  lowPartLabel?: string;
  hasCapacitor: boolean;
  hasModule: boolean;
}

/**
 * Estimate whether two wired components have a low-resistance (< 50 ohm) path, capacitor, or module between them
 * using only the parts currently fitted. Optionally accepts extra netlist resistive edges from simNetlist().
 */
export function inspectPairPath(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  fittedPartSet: Set<string>,
  rootA: string,
  rootB: string,
  extraEdges?: Array<{ rootA: string; rootB: string; ohms: number; label?: string }>,
): PairElectricalInfo {
  if (rootA === rootB) return { lowOhms: 0, hasCapacitor: false, hasModule: false };

  const adj = new Map<string, Array<{ to: string; ohms: number; label: string }>>();
  const addEdge = (u: string, v: string, ohms: number, label: string) => {
    if (u === v || ohms < 0 || !Number.isFinite(ohms)) return;
    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);
    adj.get(u)!.push({ to: v, ohms, label });
    adj.get(v)!.push({ to: u, ohms, label });
  };

  let hasCapacitor = false;
  let hasModule = false;

  for (const [partId, part] of Object.entries(board.parts)) {
    if (part.kind === 'onboard' && !fittedPartSet.has(partId)) continue;
    const pinNames = part.kind === 'onboard' ? part.pins.map(([, , n]) => n) : part.pins;
    const roots = new Set<string>();
    for (const pn of pinNames) {
      const node = chk.pinToNode.get(`${partId}.${pn}`);
      if (node) roots.add(chk.find(node));
    }
    if (roots.size < 2) continue;

    const txt = partText(part);
    const touchesBoth = roots.has(rootA) && roots.has(rootB);

    if (CAP_RE.test(txt)) {
      if (touchesBoth) hasCapacitor = true;
      continue;
    }
    if (MODULE_RE.test(txt) && touchesBoth) {
      hasModule = true;
    }

    if (pinNames.length === 2) {
      const [u, v] = [...roots];
      const rOhms = parseResistorOhms(part);
      if (rOhms !== null) {
        addEdge(u, v, rOhms, part.label);
      } else if (IND_RE.test(txt)) {
        addEdge(u, v, 0.5, part.label);
      } else if (SPEAKER_RE.test(txt)) {
        addEdge(u, v, 8, part.label);
      } else if (MOTOR_RE.test(txt)) {
        addEdge(u, v, 20, part.label);
      } else if (FUSE_RE.test(txt)) {
        addEdge(u, v, 0.1, part.label);
      }
    } else if (FUSE_RE.test(txt)) {
      // INA219 VIN+ to VIN- shunt (0.1 ohm)
      const nPlus = chk.pinToNode.get(`${partId}.VIN+`);
      const nMinus = chk.pinToNode.get(`${partId}.VIN-`);
      if (nPlus && nMinus) addEdge(chk.find(nPlus), chk.find(nMinus), 0.1, part.label);
    }
  }

  for (const e of extraEdges ?? []) {
    addEdge(e.rootA, e.rootB, e.ohms, e.label ?? 'part');
  }

  // Dijkstra shortest resistive path from rootA to rootB
  const dist = new Map<string, number>([[rootA, 0]]);
  const viaLabel = new Map<string, string>();
  const visited = new Set<string>();
  while (true) {
    let bestNode: string | null = null;
    let bestDist = Infinity;
    for (const [k, d] of dist) {
      if (!visited.has(k) && d < bestDist) {
        bestDist = d;
        bestNode = k;
      }
    }
    if (bestNode === null || bestDist >= 50) break;
    if (bestNode === rootB) {
      return { lowOhms: bestDist, lowPartLabel: viaLabel.get(rootB), hasCapacitor, hasModule };
    }
    visited.add(bestNode);
    for (const edge of adj.get(bestNode) ?? []) {
      const nd = bestDist + edge.ohms;
      if (nd < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, nd);
        viaLabel.set(edge.to, edge.label);
      }
    }
  }

  return { lowOhms: Infinity, hasCapacitor, hasModule };
}

interface StepBuildState {
  fittedPartSet: Set<string>;
  fittedWireSet: Set<string>;
  /** Holes soldered on each face up to this step. */
  solderedByFace: Record<Side, Set<string>>;
  /** All soldered holes (either face) up to this step. */
  solderedAll: Set<string>;
  partialChk: ReturnType<typeof checkLayout>;
}

function buildStateAt(board: Board, layout: Layout, analysis: Analysis, stepIndex: number): StepBuildState {
  const steps = analysis.order.steps;
  const initFitted = fittedParts(board, layout);
  const fittedPartSet = new Set<string>(initFitted);
  const fittedWireSet = new Set<string>();
  const fittedCutSet = new Set<string>();
  const solderedByFace: Record<Side, Set<string>> = { front: new Set(), back: new Set() };
  const solderedAll = new Set<string>();

  for (const j of joints(board, layout)) {
    if (fittedPartSet.has(j.partId)) {
      solderedByFace[j.face].add(j.node);
      solderedAll.add(j.node);
    }
  }
  for (let i = 0; i <= stepIndex && i < steps.length; i++) {
    const s = steps[i];
    if (s.kind === 'part') fittedPartSet.add(s.id);
    else if (s.kind === 'wire') fittedWireSet.add(s.id);
    else if (s.kind === 'cut') fittedCutSet.add(s.id);
    for (const h of s.holes) {
      if (parseHoleId(board, h)) {
        solderedByFace[s.solderFace].add(h);
        solderedAll.add(h);
      }
    }
  }

  const placed: Layout['placed'] = {};
  for (const [id, pl] of Object.entries(layout.placed)) {
    if (fittedPartSet.has(id)) placed[id] = pl;
  }
  const wires = (layout.wires ?? []).filter(w => fittedWireSet.has(w.id));
  const partialChk = check(board, makeLayout(placed, wires, layout.cuts?.filter(h => fittedCutSet.has(h))));
  return { fittedPartSet, fittedWireSet, solderedByFace, solderedAll, partialChk };
}

function isHoleCoveredOnFace(
  hole: string,
  face: Side,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  fittedPartSet: Set<string>,
  ownPartId?: string,
): boolean {
  const entries = covMap[face].get(hole);
  if (!entries) return false;
  return entries.some(e => fittedPartSet.has(e.partId) && e.partId !== ownPartId);
}

/** Pick the best soldered, uncovered board hole belonging to a target component at a given step. */
export function pickReachableProbe(
  board: Board,
  chk: ReturnType<typeof checkLayout>,
  state: StepBuildState,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  targetHoles: string[],
  preferFace: Side,
  avoidHole?: string,
): ProbePoint | null {
  const faces: Side[] = preferFace === 'back' ? ['back', 'front'] : ['front', 'back'];
  for (const face of faces) {
    let best: { pt: ProbePoint; score: number } | null = null;
    for (const h of targetHoles) {
      if (h === avoidHole) continue;
      if (!state.solderedByFace[face].has(h)) continue;
      const info = formatProbeLabel(board, chk, h);
      if (isHoleCoveredOnFace(h, face, covMap, state.fittedPartSet, info.partId)) continue;
      let score = 0;
      if (info.partId) {
        score += 10;
        const p = board.parts[info.partId];
        if (p && /\b(header|terminal|jack|battery)\b/i.test(partText(p))) score += 3;
        if (info.pinName && /^(5V|3V3|VIN|VCC|GND|\+|-)$/i.test(info.pinName)) score += 2;
      }
      if (!best || score > best.score) {
        best = { pt: { hole: h, label: info.label, face, partId: info.partId, pinName: info.pinName }, score };
      }
    }
    if (best) return best.pt;
  }
  return null;
}

function holesOfComp(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  compRoot: string,
): string[] {
  const out = new Set<string>();
  const { cols, rows } = board.board;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const h = holeIdAt(board, c, r);
      if (h && chk.find(h) === compRoot) out.add(h);
    }
  }
  // Ensure wire holes are included even if not active pins
  for (const w of layout.wires ?? []) {
    for (const h of wireBoardHoles(board, w)) {
      if (chk.find(h) === compRoot) out.add(h);
    }
  }
  return [...out];
}

function buildShortHelp(
  board: Board,
  layout: Layout,
  fullChk: ReturnType<typeof checkLayout>,
  state: StepBuildState,
  supplyRoot: string,
  groundRoot: string,
  supplyHoles: string[],
  hasCapacitor: boolean,
): { help: string; helpHoles: string[] } {
  const nbrs = realBoardNeighbours(board, layout, fullChk, state.solderedAll).filter(
    n =>
      (n.rootA === supplyRoot && n.rootB === groundRoot) ||
      (n.rootA === groundRoot && n.rootB === supplyRoot),
  );
  const capTail = hasCapacitor
    ? ' If it only chirped briefly and then stopped, that is the capacitor charging and is normal.'
    : '';
  if (nbrs.length > 0) {
    const spots = nbrs.slice(0, 3);
    const spotText = spots.map(s => `${s.holeA} and ${s.holeB}`).join(', ');
    const helpHoles = [...new Set(spots.flatMap(s => [s.holeA, s.holeB]))];
    return {
      help: `Look closely between ${spotText} for a tiny solder bridge joining power to ground.${capTail}`,
      helpHoles,
    };
  }
  const solderedSup = supplyHoles.filter(h => state.solderedAll.has(h)).slice(0, 4);
  return {
    help: `Look closely at the joints at ${solderedSup.join(', ') || 'power'} for a stray wire strand, solder bridge, or a part put in backwards.${capTail}`,
    helpHoles: solderedSup,
  };
}

export interface MeterPlanOptions {
  /** Optional extra resistive edges from simNetlist() to catch modelled < 50 ohm paths. */
  extraOhmsEdges?: Array<{ rootA: string; rootB: string; ohms: number; label?: string }>;
}

/**
 * Build the unpowered meter check plan attached to solder steps ("short" and "covered"),
 * plus a seed for the final "power" card. Pure and fast; requires no simulator or catalog.
 */
export function meterPlan(board: Board, layout: Layout, opts: MeterPlanOptions = {}): MeterPlan {
  const analysis = analyze(board, layout);
  const steps = analysis.order.steps;
  const issues: string[] = [];

  if (analysis.order.cycle || steps.length === 0) {
    return { cards: [], power: null, issues, groundHole: null };
  }

  const fullChk = analysis.check;
  const covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>> = {
    front: cover(board, layout, 'front'),
    back: cover(board, layout, 'back'),
  };
  const { groundRoot, supplyRoots } = classifyRails(board, layout, fullChk);

  const wireById = new Map<string, Wire>((layout.wires ?? []).map(w => [w.id, w]));
  const stepIndexById = new Map<string, number>();
  steps.forEach((s, i) => stepIndexById.set(`${s.kind}:${s.id}`, i));

  // Precompute ground holes & first step where a ground hole is soldered
  const groundHoles = groundRoot ? holesOfComp(board, layout, fullChk, groundRoot) : [];
  const initFittedSet = new Set(fittedParts(board, layout));
  const initSolderedHoles = new Set<string>(
    joints(board, layout)
      .filter(j => initFittedSet.has(j.partId))
      .map(j => j.node),
  );
  let firstGroundStep = groundHoles.some(h => initSolderedHoles.has(h)) ? 0 : -1;
  if (firstGroundStep < 0 && groundRoot) {
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].holes.some(h => fullChk.find(h) === groundRoot)) {
        firstGroundStep = i;
        break;
      }
    }
  }

  if (!groundRoot) issues.push('No ground is wired on this board, so power and voltage checks are skipped.');
  if (supplyRoots.length === 0) issues.push('No power rail is wired on this board, so power checks are skipped.');

  const lastStepIdx = steps.length - 1;
  const finalState = buildStateAt(board, layout, analysis, lastStepIdx);
  const finalFace = steps[lastStepIdx].solderFace;
  const groundProbeFinal = groundRoot
    ? pickReachableProbe(board, fullChk, finalState, covMap, groundHoles, finalFace)
    : null;

  // Helper to build a single short-check pair at stepIndex
  const makeShortPair = (
    stepIdx: number,
    supplyRoot: string,
    suffix: string,
  ): { pair: MeterPair | null; omittedNote?: string } => {
    if (!groundRoot) return { pair: null };
    const st = buildStateAt(board, layout, analysis, stepIdx);
    const face = steps[stepIdx].solderFace;
    const supHoles = holesOfComp(board, layout, fullChk, supplyRoot);
    const info = inspectPairPath(
      board,
      layout,
      fullChk,
      st.fittedPartSet,
      supplyRoot,
      groundRoot,
      opts.extraOhmsEdges,
    );

    // Extremely low DC path (< 2 ohm, e.g. inductor/coil/shunt across rail): beep test would always false-alarm
    if (info.lowOhms < 2) {
      return {
        pair: null,
        omittedNote: `Skipped one beep test because ${info.lowPartLabel ?? 'a coil or low-resistance part'} sits across it and would beep normally.`,
      };
    }

    // Try to pick both probes on the same face (preferring current solder face)
    let ptA: ProbePoint | null = null;
    let ptB: ProbePoint | null = null;
    for (const tryFace of (face === 'back' ? ['back', 'front'] : ['front', 'back']) as Side[]) {
      const a = pickReachableProbe(board, fullChk, st, covMap, supHoles, tryFace);
      const b = pickReachableProbe(board, fullChk, st, covMap, groundHoles, tryFace, a?.hole);
      if (a && b && a.face === tryFace && b.face === tryFace) {
        ptA = a;
        ptB = b;
        break;
      }
    }
    if (!ptA || !ptB) {
      ptA = pickReachableProbe(board, fullChk, st, covMap, supHoles, face);
      ptB = pickReachableProbe(board, fullChk, st, covMap, groundHoles, face, ptA?.hole);
    }
    if (!ptA || !ptB) return { pair: null };

    const { help, helpHoles } = buildShortHelp(
      board,
      layout,
      fullChk,
      st,
      supplyRoot,
      groundRoot,
      supHoles,
      info.hasCapacitor,
    );

    if (info.lowOhms < 50) {
      const approx = Math.max(2, Math.round(info.lowOhms));
      return {
        pair: {
          id: `short:${suffix}:${ptA.hole}:${ptB.hole}`,
          kind: 'short',
          mode: 'ohms',
          holeA: ptA.hole,
          labelA: ptA.label,
          holeB: ptB.hole,
          labelB: ptB.label,
          face: ptA.face,
          expect: `about ${approx} ohms, not 0`,
          note: `${info.lowPartLabel ?? 'A part'} sits between these points, so a beep test would give a false alarm. Use ohms instead.`,
          help,
          helpHoles,
          lowOhms: info.lowOhms,
        },
      };
    }

    const note = info.hasCapacitor
      ? 'A short chirp is normal while the capacitor charges. A steady beep means a short.'
      : info.hasModule
        ? 'A brief chirp is normal through a board or display. A steady beep means a short.'
        : undefined;

    return {
      pair: {
        id: `short:${suffix}:${ptA.hole}:${ptB.hole}`,
        kind: 'short',
        mode: 'beep',
        holeA: ptA.hole,
        labelA: ptA.label,
        holeB: ptB.hole,
        labelB: ptB.label,
        face: ptA.face,
        expect: 'must not stay beeping',
        ...(note ? { note } : {}),
        help,
        helpHoles,
      },
    };
  };

  const cards: MeterCheckCard[] = [];

  // ---- 1. Mid-build "short" cards: as soon as the last joint of each supply rail is soldered ----
  if (groundRoot && firstGroundStep >= 0) {
    const midShortByStep = new Map<number, string[]>();
    for (const sRoot of supplyRoots) {
      let lastAny = -1;
      let lastOnboard = -1;
      const onboardHolesSeen = new Set<string>();
      for (const h of holesOfComp(board, layout, fullChk, sRoot)) {
        if (initSolderedHoles.has(h)) onboardHolesSeen.add(h);
      }
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const touches = s.holes.some(h => fullChk.find(h) === sRoot);
        if (!touches) continue;
        lastAny = i;
        const isOffLead =
          s.kind === 'wire' &&
          (() => {
            const w = wireById.get(s.id);
            return Boolean(w && (w.a.includes('.') || w.b.includes('.')));
          })();
        if (!isOffLead) {
          lastOnboard = i;
          for (const h of s.holes) if (fullChk.find(h) === sRoot) onboardHolesSeen.add(h);
        }
      }
      // Schedule mid-build check only if it finishes at least 2 steps before the final "Before power" check
      let trigger = -1;
      if (lastAny >= 0 && lastAny <= lastStepIdx - 2) {
        trigger = Math.max(lastAny, firstGroundStep);
      } else if (lastOnboard >= 0 && lastOnboard <= lastStepIdx - 2 && onboardHolesSeen.size >= 2) {
        trigger = Math.max(lastOnboard, firstGroundStep);
      }
      if (trigger >= 0 && trigger <= lastStepIdx - 2) {
        // Merge with an adjacent mid-build short card within 1 step so cards stay sparse
        const existingNear = [...midShortByStep.keys()].find(k => Math.abs(k - trigger) <= 1);
        const bucket = existingNear !== undefined ? Math.max(existingNear, trigger) : trigger;
        if (existingNear !== undefined && existingNear !== bucket) {
          const prev = midShortByStep.get(existingNear)!;
          midShortByStep.delete(existingNear);
          midShortByStep.set(bucket, [...prev, sRoot]);
        } else {
          midShortByStep.set(bucket, [...(midShortByStep.get(bucket) ?? []), sRoot]);
        }
      }
    }

    for (const [stepIdx, roots] of [...midShortByStep.entries()].sort((a, b) => a[0] - b[0])) {
      const pairs: MeterPair[] = [];
      const notes: string[] = [];
      for (const r of roots) {
        const res = makeShortPair(stepIdx, r, `mid-${stepIdx}`);
        if (res.pair) pairs.push(res.pair);
        if (res.omittedNote) notes.push(res.omittedNote);
      }
      if (pairs.length === 0) continue;
      const allOhms = pairs.every(p => p.mode === 'ohms');
      const mixed = pairs.some(p => p.mode === 'ohms') && pairs.some(p => p.mode === 'beep');
      cards.push({
        id: `check:short:${steps[stepIdx].id}`,
        kind: 'short',
        afterStepId: steps[stepIdx].id,
        afterStepIndex: stepIdx,
        isBeforePower: false,
        title: 'Check before you go on',
        how: allOhms
          ? 'Unplug power. Set the meter to ohms.'
          : mixed
            ? 'Unplug power. Set the meter to beep, or ohms where noted.'
            : 'Unplug power. Set the meter to beep.',
        face: pairs[0].face,
        pairs,
        ...(notes.length ? { note: notes.join(' ') } : {}),
      });
    }
  }

  // ---- 2. Mid-build "covered" cards: just BEFORE a part covers soldered joints/wires ----
  const coveredByPart = new Map<string, { wires: Set<string>; holes: Set<string> }>();
  for (const p of analysis.problems) {
    if (p.code !== 'solder-first') continue;
    const covPartId = p.refs.parts[0];
    if (!covPartId) continue;
    let entry = coveredByPart.get(covPartId);
    if (!entry) {
      entry = { wires: new Set(), holes: new Set() };
      coveredByPart.set(covPartId, entry);
    }
    for (const wid of p.refs.wires) entry.wires.add(wid);
    if (p.at && parseHoleId(board, p.at)) entry.holes.add(p.at);
    for (const pinRef of p.refs.pins) {
      const h = fullChk.pinToNode.get(pinRef);
      if (h && parseHoleId(board, h)) entry.holes.add(h);
    }
  }

  for (const [covPartId, covInfo] of coveredByPart) {
    const covStepIdx = stepIndexById.get(`part:${covPartId}`);
    if (covStepIdx === undefined || covStepIdx <= 0) continue;
    const pl = layout.placed[covPartId];
    if (!pl) continue;
    const coverFace: Side = pl.side; // the face where the covering part's body sits
    const covPartLabel = board.parts[covPartId]?.label ?? covPartId;

    // Attach right before the covering step (or before a turn directly preceding it)
    const attachIdx =
      steps[covStepIdx - 1].kind === 'turn' && covStepIdx >= 2 ? covStepIdx - 2 : covStepIdx - 1;
    const st = buildStateAt(board, layout, analysis, attachIdx);

    const pairs: MeterPair[] = [];
    const seenPairs = new Set<string>();
    const addCoveredPair = (hA: string, hB: string) => {
      if (hA === hB) return;
      const key = [hA, hB].sort().join('|');
      if (seenPairs.has(key)) return;
      if (!st.solderedByFace[coverFace].has(hA) || !st.solderedByFace[coverFace].has(hB)) return;
      const infoA = formatProbeLabel(board, fullChk, hA);
      const infoB = formatProbeLabel(board, fullChk, hB);
      if (isHoleCoveredOnFace(hA, coverFace, covMap, st.fittedPartSet, infoA.partId)) return;
      if (isHoleCoveredOnFace(hB, coverFace, covMap, st.fittedPartSet, infoB.partId)) return;
      // Must actually be connected in the partial circuit built so far
      if (st.partialChk.find(hA) !== st.partialChk.find(hB)) return;

      seenPairs.add(key);
      pairs.push({
        id: `covered:${covPartId}:${hA}:${hB}`,
        kind: 'covered',
        mode: 'beep',
        holeA: hA,
        labelA: infoA.label,
        holeB: hB,
        labelB: infoB.label,
        face: coverFace,
        expect: 'must beep',
        note: `${covPartLabel} goes over this joint next, so test it while you can still reach it.`,
        help: `Look at the solder joints at ${hA} and ${hB} on the ${coverFace} face. Reheat any dull or cracked joint so solder flows onto both pin and pad before fitting ${covPartLabel}.`,
        helpHoles: [hA, hB],
      });
    };

    // Prefer covered wires that have two soldered board holes on coverFace
    for (const wid of covInfo.wires) {
      const wStepIdx = stepIndexById.get(`wire:${wid}`);
      if (wStepIdx === undefined || wStepIdx > attachIdx) continue;
      const wStep = steps[wStepIdx];
      const solderedEnds = wStep.holes.filter(h => st.solderedByFace[coverFace].has(h));
      if (solderedEnds.length >= 2) {
        addCoveredPair(solderedEnds[0], solderedEnds[solderedEnds.length - 1]);
      }
    }

    // Also check covered pin joints connected to another soldered uncovered hole on coverFace
    for (const h of covInfo.holes) {
      if (!st.solderedByFace[coverFace].has(h)) continue;
      const root = st.partialChk.find(h);
      const peers = [...st.solderedByFace[coverFace]].filter(
        other => other !== h && st.partialChk.find(other) === root,
      );
      if (peers.length > 0) {
        addCoveredPair(h, peers[0]);
      }
    }

    if (pairs.length > 0) {
      // At most one card per covering step; cap pairs at 3 so the card stays scannable
      cards.push({
        id: `check:covered:${covPartId}`,
        kind: 'covered',
        afterStepId: steps[attachIdx].id,
        afterStepIndex: attachIdx,
        isBeforePower: false,
        title: 'Check before you go on',
        how: 'Unplug power. Set the meter to beep.',
        face: coverFace,
        pairs: pairs.slice(0, 3),
      });
    }
  }

  // ---- 3. End-of-build "Before power" short check for EVERY supply rail ----
  if (groundRoot && supplyRoots.length > 0) {
    const pairs: MeterPair[] = [];
    const notes: string[] = [];
    for (const r of supplyRoots) {
      const res = makeShortPair(lastStepIdx, r, 'final');
      if (res.pair) pairs.push(res.pair);
      if (res.omittedNote) notes.push(res.omittedNote);
    }
    if (pairs.length > 0) {
      const allOhms = pairs.every(p => p.mode === 'ohms');
      const mixed = pairs.some(p => p.mode === 'ohms') && pairs.some(p => p.mode === 'beep');
      cards.push({
        id: `check:before-power:${steps[lastStepIdx].id}`,
        kind: 'short',
        afterStepId: steps[lastStepIdx].id,
        afterStepIndex: lastStepIdx,
        isBeforePower: true,
        title: 'Before power',
        how: allOhms
          ? 'Keep power off. Set the meter to ohms.'
          : mixed
            ? 'Keep power off. Set the meter to beep, or ohms where noted.'
            : 'Keep power off. Set the meter to beep.',
        face: pairs[0].face,
        pairs,
        ...(notes.length ? { note: notes.join(' ') } : {}),
      });
    } else if (notes.length > 0) {
      issues.push(...notes);
    }
  }

  // Sort cards cleanly by solder step order (covered before short if on the same step, final last)
  cards.sort(
    (a, b) =>
      a.afterStepIndex - b.afterStepIndex ||
      Number(a.isBeforePower) - Number(b.isBeforePower) ||
      (a.kind === 'covered' ? -1 : 1) - (b.kind === 'covered' ? -1 : 1),
  );

  // Seed for the final "Power on" card (rows get filled lazily by the worker when reached)
  const powerCard: MeterPowerCard | null = {
    id: `check:power:${steps[lastStepIdx].id}`,
    kind: 'power',
    afterStepId: steps[lastStepIdx].id,
    afterStepIndex: lastStepIdx,
    title: 'Power on',
    how: groundProbeFinal
      ? `Turn power on. Set the meter to DC volts. Put the black probe on ${groundProbeFinal.hole} (${groundProbeFinal.label}).`
      : 'Turn power on. Set the meter to DC volts.',
    ground: groundProbeFinal,
    rows: [],
    codePoints: [],
    ...(issues.length ? { note: issues[0] } : {}),
  };

  return { cards, power: powerCard, issues, groundHole: groundProbeFinal };
}

/** Find holes for a part id on the board. */
export function partHoles(board: Board, layout: Layout, partId: string): string[] {
  const part = board.parts[partId];
  if (!part || part.kind !== 'onboard') return [];
  const pl = layout.placed[partId];
  if (!pl) return [];
  return pinCoords(board, partId, pl)
    .filter(p => p.inBounds && p.node)
    .map(p => p.node!);
}
