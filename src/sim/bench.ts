// Simulator-backed bench verification: power-aware expected voltages and fault finder over vendored Perfwright bench.mjs.
import { analyze, check, cover, expandTrails, joints } from '../core/access.ts';
import { holeIdAt, parseHoleId } from '../core/board.ts';
import type { checkLayout } from '../core/check.ts';
import type { Board, Layout, Side } from '../core/types.ts';
import {
  chipSupplies,
  expected,
  faults as pwFaults,
  findFault,
  makeRunner,
  mismatch as pwMismatch,
  neighbours as pwNeighbours,
  nodeCount,
  sayVolts,
} from '../third_party/perfwright/core/bench.mjs';
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import { type PwCatalog, type PwDoc, netMap } from '../third_party/perfwright/core/doc.mjs';
import { isGround, isResistor, isSupply, parseValue, railVolts } from '../third_party/perfwright/core/names.mjs';
import { type PwSimNetlist, isSimulated, simNetlist } from '../third_party/perfwright/core/sim.mjs';
import {
  type MeterPlan,
  type MeterPowerCard,
  type ProbePoint,
  type RealNeighbour,
  type VoltageRow,
  formatProbeLabel,
  meterPlan,
  partHoles,
  realBoardNeighbours,
} from './benchPlan.ts';
import { type PowerOption, type ToSimDocOptions, type ToSimDocResult, toSimDoc, useSimTest } from './doc.ts';
import { applyBoardPower, boardPowerOf } from './power.ts';

useSimTest(isSimulated);

export {
  type MeterCardKind,
  type MeterCheckCard,
  type MeterPair,
  type MeterPairMode,
  type MeterPlan,
  type MeterPlanOptions,
  type MeterPowerCard,
  type ProbePoint,
  type RealNeighbour,
  type VoltageRow,
  classifyRails,
  formatProbeLabel,
  inspectPairPath,
  meterPlan,
  partHoles,
  realBoardNeighbours,
} from './benchPlan.ts';

export interface BenchSimOptions extends ToSimDocOptions {
  /** Switch/button states keyed by our partId (e.g. { slide: 1 }) or Perfwright ref. */
  state?: Record<string, number>;
}

export interface MeasuredVoltage {
  mean: number;
  min: number;
  max: number;
  period: number;
  duty?: number | null;
}

export interface ExpectedBoardResult {
  ok: boolean;
  reason?: string;
  ground: ProbePoint | null;
  powerOptions: PowerOption[];
  selectedPower: string | null;
  supplyVolts: number;
  powerSwitches: { partId: string; label: string }[];
  /** Raw simulated voltages keyed by translated Perfwright net name (for exact comparison with live engine). */
  netVolts: Record<string, MeasuredVoltage>;
  /** Predictable probe rows sorted supply-first, excluding code-driven, unfed, floating and skipped nets. */
  rows: VoltageRow[];
  /** Every reachable uncovered hole on every predictable net (for same-wire second probes & hole-keyed lookups). */
  holeRows: Record<string, VoltageRow>;
  /** Nets excluded because they are unfed supply rails or float without a DC path below ~1 Mohm. */
  excludedNets: string[];
  /** Nets whose voltages depend on MCU code (no number printed). */
  codePoints: { hole: string; label: string; netName: string }[];
  /** Labels of parts with no simulation model. */
  skippedParts: string[];
  translated: ToSimDocResult;
}

export type FaultKind =
  | 'open-joint'
  | 'broken-wire'
  | 'reversed-part'
  | 'solder-bridge'
  | 'wrong-resistor'
  | 'no-supply';

export interface FaultCandidate {
  kind: FaultKind;
  holes: string[];
  partIds: string[];
  wireIds: string[];
  line: string;
}

export interface FaultCause {
  id: string;
  kind: FaultKind;
  text: string;
  /** Up to 4 plain-English lines (1 per candidate, lowercase after "or"). */
  lines: string[];
  /** Exact structured candidates grouped into this cause (full group size, never truncated). */
  candidates: FaultCandidate[];
  holes: string[];
  face: Side;
  partIds: string[];
  wireIds: string[];
  score: number;
}

export interface FaultFinderResult {
  healthy: boolean;
  message: string;
  /** Short honest note of what a DC meter check cannot see on this specific board (when healthy). */
  blindSpotsNote: string | null;
  causes: FaultCause[];
  nextPoint: VoltageRow | null;
  chipsNote: string | null;
  skippedParts: string[];
  error?: string;
}

export type BenchReadingValue = number | 'moving';

/** Map user state keyed by partId -> Perfwright ref. */
function mapStateToPw(translated: ToSimDocResult, state?: Record<string, number>): Record<string, number> {
  const pwState: Record<string, number> = {};
  for (const [k, v] of Object.entries(state ?? {})) {
    const colon = k.indexOf(':');
    if (colon >= 0) {
      const pid = k.slice(0, colon);
      const ref = translated.partIdToRef[pid] ?? pid;
      pwState[`${ref}${k.slice(colon)}`] = v;
    } else {
      const ref = translated.partIdToRef[k] ?? k;
      pwState[ref] = v;
    }
  }
  return pwState;
}

/**
 * Patch switch lines (SPDT / tact / DIP) inside a simNetlist generated with state={} to match pwState.
 * Preserves line indices and node numbering identically.
 */
function patchSwitchesInPlace(lines: string[], net: PwSimNetlist, pwState: Record<string, number>): void {
  if (Object.keys(pwState).length === 0) return;
  for (const item of net.items) {
    if (item.kind === 'spdt') {
      const v = pwState[item.ref];
      if (v === undefined) continue;
      const side = v ? 1 : 0;
      const l0 = lines[item.index];
      const l1 = lines[item.index + 1];
      if (l0 && l0.startsWith('S ')) lines[item.index] = l0.replace(/\s+[01]$/, ` ${side ? 0 : 1}`);
      if (l1 && l1.startsWith('S ')) lines[item.index + 1] = l1.replace(/\s+[01]$/, ` ${side}`);
    } else if (item.kind === 'button') {
      const v = pwState[item.ref];
      if (v === undefined) continue;
      const l = lines[item.index];
      if (l && l.startsWith('S ')) lines[item.index] = l.replace(/\s+[01]$/, ` ${v ? 1 : 0}`);
    } else if (item.kind === 'dip') {
      const v = pwState[`${item.ref}:${item.way}`];
      if (v === undefined) continue;
      const l = lines[item.index];
      if (l && l.startsWith('S ')) lines[item.index] = l.replace(/\s+[01]$/, ` ${v ? 1 : 0}`);
    }
  }
}

/**
 * Apply our board power model (applyBoardPower + peripheral quiescent loads + switch state + dead-supply preservation)
 * to a Perfwright netlist generated for `activeDoc`.
 */
function buildPowerPatchedNetlist(
  activeDoc: PwDoc,
  rawText: string,
  translated: ToSimDocResult,
  board: Board,
  cat: PwCatalog,
  opts: BenchSimOptions,
): { text: string; maxNode: number; lines: string[]; net: PwSimNetlist } {
  const pwState = mapStateToPw(translated, opts.state);
  const net = simNetlist(activeDoc, cat, {}, { mcu: true });

  // Detect any V line that bench.findFault replaced with `R <node> 0 1` for a `dead` supply fault
  const rawLines = rawText ? rawText.split('\n') : [];
  const origLines = net.text ? net.text.split('\n') : [];
  const killedNodes = new Set<number>();
  for (let i = 0; i < Math.min(rawLines.length, origLines.length); i++) {
    if (rawLines[i] !== origLines[i] && origLines[i].startsWith('V ') && rawLines[i].startsWith('R ')) {
      const m = /^R\s+(\d+)\s+0\s+1$/.exec(rawLines[i]);
      if (m) killedNodes.add(Number(m[1]));
    }
  }

  // Apply board power model (regulators, board own load, neutralize USB V sources when not USB-powered)
  const powered = applyBoardPower(
    net,
    { ...translated, doc: activeDoc },
    board,
    cat,
    {
      selectedPower: opts.power ?? translated.selectedPower,
      supplyVolts: opts.supplyVolts,
    },
  );
  const lines = powered.lines.slice();

  // Apply switch state (e.g. battery/header power switch ON)
  patchSwitchesInPlace(lines, net, pwState);

  // Restore any killed supply node from bench.findFault `f.dead`
  if (killedNodes.size > 0) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^V\s+(\d+)\s+(\d+)\s+/.exec(lines[i]);
      if (m && killedNodes.has(Number(m[1]))) {
        lines[i] = `R ${m[1]} ${m[2]} 1`;
      }
    }
  }

  // Peripheral quiescent load matching PerfwrightSimEngine (live.ts)
  for (const mcu of net.mcus) {
    for (const d of [...(mcu.i2c || []), ...(mcu.lines || [])]) {
      if (d.vcc != null && d.gnd != null && d.vcc !== d.gnd) {
        lines.push(`R ${d.vcc} ${d.gnd} 10000`);
      }
    }
  }

  // Ensure maxNode covers every node index referenced in patched lines
  let maxNode = nodeCount(net);
  for (const l of lines) {
    const toks = l.split(/\s+/);
    const kind = toks[0];
    const idxs =
      kind === 'U' ? [1, 2, 4] : kind === 'R' || kind === 'V' || kind === 'D' || kind === 'S' ? [1, 2] : [];
    for (const k of idxs) {
      const n = Number(toks[k]);
      if (Number.isInteger(n) && n > maxNode) maxNode = n;
    }
  }

  return { text: lines.join('\n'), maxNode, lines, net };
}

/**
 * Wrap Perfwright's makeRunner() so every simNetlist text run by bench.expected() or bench.findFault()
 * passes through our board power model (applyBoardPower + switches + peripheral loads).
 */
export function createPowerAwareRunner(
  wasmExports: any,
  board: Board,
  translated: ToSimDocResult,
  cat: PwCatalog,
  opts: BenchSimOptions = {},
  activeDoc: PwDoc = translated.doc,
  faultDocs?: PwDoc[],
  rawFaultDocs?: PwDoc[],
): {
  run: (text: string, nCount: number, plan?: { dt?: number; seconds?: number }) => MeasuredVoltage[] | null;
  lastCurves: () => MeasuredVoltage[] | null;
  lastNet: () => PwSimNetlist | null;
  lastLines: () => string[];
} {
  const baseRun = makeRunner(wasmExports);
  let callIdx = 0;
  let prevCurves: MeasuredVoltage[] | null = null;
  let prevNet: PwSimNetlist | null = null;
  let prevLines: string[] = [];

  const matchesRaw = (cand: PwDoc, rawText: string): boolean => {
    const n = simNetlist(cand, cat, {}, { mcu: true });
    if (n.text === rawText) return true;
    const a = n.text.split('\n');
    const b = rawText.split('\n');
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i] && !(a[i].startsWith('V ') && b[i].startsWith('R '))) return false;
    }
    return true;
  };

  const resolveDocForText = (rawText: string): PwDoc => {
    if (callIdx === 0 && matchesRaw(activeDoc, rawText)) return activeDoc;
    const fIdx = callIdx - 1;
    if (faultDocs && fIdx >= 0 && fIdx < faultDocs.length) {
      const rawCand = rawFaultDocs?.[fIdx] ?? faultDocs[fIdx];
      if (matchesRaw(rawCand, rawText)) return faultDocs[fIdx];
    }
    if (matchesRaw(activeDoc, rawText)) return activeDoc;
    return activeDoc;
  };

  const run = (text: string, _nCount: number, plan?: { dt?: number; seconds?: number }) => {
    const docForCall = resolveDocForText(text);
    callIdx++;
    const patched = buildPowerPatchedNetlist(docForCall, text, translated, board, cat, opts);
    prevNet = patched.net;
    prevLines = patched.lines;
    const curves = baseRun(patched.text, patched.maxNode, plan);
    prevCurves = curves;
    return curves;
  };

  return {
    run,
    lastCurves: () => prevCurves,
    lastNet: () => prevNet,
    lastLines: () => prevLines,
  };
}

/** Find all netlist node indices whose voltages depend on MCU code (direct I/O pins or driven through non-rail parts from I/O). */
function findCodeDrivenNodes(net: PwSimNetlist, lines: string[]): Set<number> {
  // 1. Identify fixed rail nodes (ground 0, active V sources, regulator outputs)
  const fixedRail = new Set<number>([0]);
  for (const l of lines) {
    const toks = l.split(/\s+/);
    if (toks[0] === 'V') {
      const a = Number(toks[1]);
      const b = Number(toks[2]);
      if (Number.isInteger(a)) fixedRail.add(a);
      if (Number.isInteger(b)) fixedRail.add(b);
    } else if (toks[0] === 'U') {
      const out = Number(toks[2]);
      if (Number.isInteger(out)) fixedRail.add(out);
    }
  }

  // 2. Seed with all MCU GPIO / peripheral signal nodes (excluding fixed rail nodes)
  const seeds = new Set<number>();
  for (const mcu of net.mcus) {
    for (const p of mcu.pins ?? []) {
      if (typeof p.node === 'number' && !fixedRail.has(p.node)) seeds.add(p.node);
    }
    for (const s of mcu.sonars ?? []) {
      if (typeof s.trig === 'number' && !fixedRail.has(s.trig)) seeds.add(s.trig);
    }
    for (const l of mcu.lines ?? []) {
      if (typeof l.node === 'number' && !fixedRail.has(l.node)) seeds.add(l.node);
    }
    for (const d of mcu.i2c ?? []) {
      for (const n of [d.sda, d.scl]) if (typeof n === 'number' && !fixedRail.has(n)) seeds.add(n);
    }
    for (const d of mcu.listeners ?? []) {
      for (const [k, n] of Object.entries(d.pins ?? {})) {
        if (!/^(VCC|VDD|V\+|GND|G|VSS|VIN|3V3|5V)$/i.test(k) && typeof n === 'number' && !fixedRail.has(n)) {
          seeds.add(n);
        }
      }
    }
    for (const sv of mcu.servos ?? []) {
      if (typeof sv.signal === 'number' && !fixedRail.has(sv.signal)) seeds.add(sv.signal);
    }
  }
  if (seeds.size === 0) return seeds;

  // 3. Build undirected adjacency across passive/active elements, stopping at fixedRail nodes
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return;
    if (fixedRail.has(a) || fixedRail.has(b)) return;
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  };
  for (const l of lines) {
    const t = l.split(/\s+/);
    const kind = t[0];
    if (kind === 'R' || kind === 'D' || kind === 'C' || kind === 'L') {
      link(Number(t[1]), Number(t[2]));
    } else if (kind === 'S') {
      // Only propagate through closed switches? Even an open switch could be closed by the user; propagate conservatively only if closed or button
      if (t[3] === '1') link(Number(t[1]), Number(t[2]));
    } else if (kind === 'Q' || kind === 'M') {
      const [c, b, e] = [Number(t[1]), Number(t[2]), Number(t[3])];
      link(b, c);
      link(b, e);
    }
  }

  const codeNodes = new Set<number>(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nx of adj.get(cur) ?? []) {
      if (!codeNodes.has(nx)) {
        codeNodes.add(nx);
        queue.push(nx);
      }
    }
  }
  return codeNodes;
}

/** Find nets connected to an unmodelled (skipped or unknown) part that are NOT fixed modelled supply rails. */
function findSkippedNets(
  translated: ToSimDocResult,
  net: PwSimNetlist,
  lines: string[],
): { skippedNets: Set<string>; skippedPartIds: string[] } {
  const skippedPartIds = new Set<string>();
  for (const ref of net.skipped ?? []) {
    const pid = translated.refToPartId[ref];
    if (pid) skippedPartIds.add(pid);
  }
  for (const [pid, rep] of Object.entries(translated.parts)) {
    if (rep.status === 'unknown') skippedPartIds.add(pid);
  }

  const fixedRail = new Set<number>([0]);
  for (const l of lines) {
    const t = l.split(/\s+/);
    if (t[0] === 'V') fixedRail.add(Number(t[1]));
    else if (t[0] === 'U') fixedRail.add(Number(t[2]));
  }

  const skippedNets = new Set<string>();
  if (skippedPartIds.size > 0) {
    for (const [netName, ourPins] of Object.entries(translated.netPins)) {
      const touchesSkipped = ourPins.some(p => skippedPartIds.has(p.split('.')[0]));
      if (!touchesSkipped) continue;
      const node = net.nodes[netName];
      if (node !== undefined && fixedRail.has(node)) continue;
      skippedNets.add(netName);
    }
  }
  return { skippedNets, skippedPartIds: [...skippedPartIds] };
}

/** Pick an uncovered soldered probe hole on the completed board for a set of pinRefs / holes. */
function pickCompletedBoardProbe(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  candidateHoles: string[],
  preferFace: Side,
): ProbePoint | null {
  const allJoints = joints(board, layout);
  const holeFaces = new Map<string, Set<Side>>();
  const addFace = (h: string, f: Side) => {
    if (!parseHoleId(board, h)) return;
    let s = holeFaces.get(h);
    if (!s) {
      s = new Set();
      holeFaces.set(h, s);
    }
    s.add(f);
  };
  for (const j of allJoints) addFace(j.node, j.face);
  for (const w of layout.wires ?? []) {
    if (parseHoleId(board, w.a)) addFace(w.a, w.side);
    if (parseHoleId(board, w.b)) addFace(w.b, w.side);
  }

  const faces: Side[] = preferFace === 'back' ? ['back', 'front'] : ['front', 'back'];
  for (const face of faces) {
    let best: { pt: ProbePoint; score: number } | null = null;
    for (const h of candidateHoles) {
      if (!holeFaces.get(h)?.has(face)) continue;
      const info = formatProbeLabel(board, chk, h);
      const covered = (covMap[face].get(h) ?? []).some(e => e.partId !== info.partId);
      if (covered) continue;
      let score = info.partId ? 10 : 1;
      if (info.pinName && /^(5V|3V3|VIN|VCC|GND|\+|-)$/i.test(info.pinName)) score += 3;
      if (!best || score > best.score) {
        best = { pt: { hole: h, label: info.label, face, partId: info.partId, pinName: info.pinName }, score };
      }
    }
    if (best) return best.pt;
  }
  // Fallback: even if covered, return first soldered hole so nothing disappears silently
  for (const h of candidateHoles) {
    const f = [...(holeFaces.get(h) ?? [])][0];
    if (!f) continue;
    const info = formatProbeLabel(board, chk, h);
    return { hole: h, label: info.label, face: f, partId: info.partId, pinName: info.pinName };
  }
  return null;
}

interface NetlistRegulator {
  inNode: number;
  outNode: number;
  outVolts: number;
  drop: number;
  inPinRef?: string;
  outPinRef?: string;
}

interface NetlistPowerAnalysis {
  activeSourceNodes: Set<number>;
  fedNodes: Set<number>;
  supplyRailNodes: Set<number>;
  unfedRegInputNodes: Set<number>;
  dcAnchoredNodes: Set<number>;
  minSourceVolts: number;
  regulators: NetlistRegulator[];
}

/**
 * Determine fed rails, unfed regulator inputs, supply rails, and DC-anchored nodes (< 1 Mohm to active source or ground)
 * strictly from the patched netlist and the board power model — never from part names.
 */
function analyzeNetlistPower(
  lines: string[],
  net: PwSimNetlist,
  translated: ToSimDocResult,
  cat: PwCatalog,
): NetlistPowerAnalysis {
  const dcAdj = new Map<number, number[]>();
  const addDc = (a: number, b: number) => {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return;
    (dcAdj.get(a) ?? dcAdj.set(a, []).get(a)!).push(b);
    (dcAdj.get(b) ?? dcAdj.set(b, []).get(b)!).push(a);
  };

  const fwdAdj = new Map<number, number[]>();
  const addFwd = (a: number, b: number) => {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b || a === 0 || b === 0) return;
    (fwdAdj.get(a) ?? fwdAdj.set(a, []).get(a)!).push(b);
  };
  const addUndirNonGnd = (a: number, b: number) => {
    addFwd(a, b);
    addFwd(b, a);
  };

  const vSources: Array<{ a: number; b: number; volts: number }> = [];
  const gatedByW = new Map<number, Array<{ out: number; ctrl: number }>>();
  const wInternalSources = new Set<number>();
  const regulators: NetlistRegulator[] = [];
  const supplyRailNodes = new Set<number>();

  for (const l of lines) {
    const t = l.trim().split(/\s+/);
    const kind = t[0];
    if (kind === 'V') {
      const a = Number(t[1]);
      const b = Number(t[2]);
      const volts = Number(t[3]);
      if (Number.isInteger(a) && Number.isInteger(b) && Number.isFinite(volts)) {
        vSources.push({ a, b, volts });
        if (a !== 0) supplyRailNodes.add(a);
      }
    } else if (kind === 'R') {
      const a = Number(t[1]);
      const b = Number(t[2]);
      const ohms = Number(t[3]);
      if (Number.isFinite(ohms) && ohms < 1e6) {
        addDc(a, b);
        addUndirNonGnd(a, b);
      }
    } else if (kind === 'L') {
      const a = Number(t[1]);
      const b = Number(t[2]);
      addDc(a, b);
      addUndirNonGnd(a, b);
    } else if (kind === 'S') {
      if (t[3] !== '0') {
        const a = Number(t[1]);
        const b = Number(t[2]);
        addDc(a, b);
        addUndirNonGnd(a, b);
      }
    } else if (kind === 'D') {
      addFwd(Number(t[1]), Number(t[2]));
    } else if (kind === 'U') {
      const inN = Number(t[1]);
      const outN = Number(t[2]);
      const volts = Number(t[3]);
      const drop = Number(t[5]);
      if (Number.isInteger(inN) && Number.isInteger(outN)) {
        regulators.push({ inNode: inN, outNode: outN, outVolts: volts, drop: Number.isFinite(drop) ? drop : 0 });
        if (inN !== 0) supplyRailNodes.add(inN);
        if (outN !== 0) supplyRailNodes.add(outN);
      }
    } else if (kind === 'W') {
      // Controlled switch used by converter(volts): W made out input common ...
      const made = Number(t[1]);
      const out = Number(t[2]);
      const ctrl = Number(t[3]);
      if (Number.isInteger(made) && Number.isInteger(out) && Number.isInteger(ctrl)) {
        wInternalSources.add(made);
        (gatedByW.get(made) ?? gatedByW.set(made, []).get(made)!).push({ out, ctrl });
        if (out !== 0) supplyRailNodes.add(out);
      }
    }
  }

  // Add onboard regulators and rail pins from boardPowerOf() + boardOf() for every MCU (even when USB is selected)
  const nm = netMap(translated.doc);
  const pinNodeOf = (ref: string, pwId: string, pinName: string): { node: number | null; ourPinRef?: string } => {
    const def = cat.get(pwId);
    if (!def) return { node: null };
    const partId = translated.refToPartId[ref];
    const rep = partId ? translated.parts[partId] : null;
    for (const q of def.pins) {
      if (q.name !== pinName) continue;
      const pwPin = `${ref}.${q.n}`;
      const netName = nm.get(pwPin);
      const node = (netName !== undefined ? net.nodes[netName] : undefined) ?? net.holes[pwPin];
      if (node !== undefined) {
        const ourPin = rep ? Object.entries(rep.pinMap).find(([, n]) => n === q.n)?.[0] : undefined;
        return { node, ourPinRef: partId && ourPin ? `${partId}.${ourPin}` : undefined };
      }
    }
    return { node: null };
  };

  for (const mcu of net.mcus) {
    const partId = translated.refToPartId[mcu.ref];
    const rep = partId ? translated.parts[partId] : null;
    const matchedId = rep?.matchedId;
    if (!matchedId) continue;
    const bSpec = boardOf(matchedId);
    if (bSpec) {
      for (const railName of Object.keys(bSpec.rails)) {
        const p = pinNodeOf(mcu.ref, matchedId, railName);
        if (p.node !== null && p.node !== 0) supplyRailNodes.add(p.node);
      }
    }
    const pSpec = boardPowerOf(matchedId);
    if (pSpec) {
      for (const reg of pSpec.regulators) {
        const inP = pinNodeOf(mcu.ref, matchedId, reg.inPin);
        const outP = pinNodeOf(mcu.ref, matchedId, reg.outPin);
        if (inP.node !== null && inP.node !== 0) supplyRailNodes.add(inP.node);
        if (outP.node !== null && outP.node !== 0) supplyRailNodes.add(outP.node);
        if (inP.node !== null && outP.node !== null && inP.node !== outP.node) {
          const existing = regulators.find(r => r.inNode === inP.node && r.outNode === outP.node);
          if (existing) {
            existing.inPinRef ??= inP.ourPinRef;
            existing.outPinRef ??= outP.ourPinRef;
          } else {
            regulators.push({
              inNode: inP.node,
              outNode: outP.node,
              outVolts: reg.volts,
              drop: reg.drop,
              inPinRef: inP.ourPinRef,
              outPinRef: outP.ourPinRef,
            });
          }
        }
      }
    }
  }

  // Mark every non-ground pin of every PowerOption (header, battery, USB MCU) as a supply rail node
  for (const po of translated.powerOptions) {
    const ref = translated.partIdToRef[po.partId];
    const rep = translated.parts[po.partId];
    if (!ref || !rep?.matchedId) continue;
    if (po.kind === 'usb') continue; // already added MCU rails + regulator inputs above
    const def = cat.get(rep.matchedId);
    if (!def) continue;
    for (const q of def.pins) {
      const pwPin = `${ref}.${q.n}`;
      const netName = nm.get(pwPin);
      const node = (netName !== undefined ? net.nodes[netName] : undefined) ?? net.holes[pwPin];
      if (node !== undefined && node !== 0) supplyRailNodes.add(node);
    }
  }

  // 1. Nodes with DC path (< 1 Mohm) to ground node 0
  const grounded = new Set<number>([0]);
  const gQueue = [0];
  while (gQueue.length > 0) {
    const cur = gQueue.shift()!;
    for (const nx of dcAdj.get(cur) ?? []) {
      if (!grounded.has(nx)) {
        grounded.add(nx);
        gQueue.push(nx);
      }
    }
  }

  // 2. Active grounded voltage sources (excluding internal W-gated converter sources)
  const activeSourceNodes = new Set<number>();
  let minSourceVolts = Infinity;
  for (const vs of vSources) {
    if (Math.abs(vs.volts) <= 1e-6) continue;
    if (wInternalSources.has(vs.a) || wInternalSources.has(vs.b)) continue;
    const driven = vs.volts >= 0 ? vs.a : vs.b;
    const ret = vs.volts >= 0 ? vs.b : vs.a;
    if (grounded.has(ret) && driven !== 0) {
      activeSourceNodes.add(driven);
      if (vs.volts < minSourceVolts) minSourceVolts = vs.volts;
    }
  }
  if (!Number.isFinite(minSourceVolts)) minSourceVolts = 0;

  // 3. Forward BFS for fedNodes: from activeSourceNodes through conducting paths, closed switches, forward diodes, forward regulators
  const fedNodes = new Set<number>(activeSourceNodes);
  let changed = true;
  while (changed) {
    changed = false;
    const q = [...fedNodes];
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const nx of fwdAdj.get(cur) ?? []) {
        if (!fedNodes.has(nx)) {
          fedNodes.add(nx);
          q.push(nx);
          changed = true;
        }
      }
    }
    for (const reg of regulators) {
      if (fedNodes.has(reg.inNode) && reg.outNode !== 0 && !fedNodes.has(reg.outNode)) {
        fedNodes.add(reg.outNode);
        changed = true;
      }
    }
    for (const [, list] of gatedByW) {
      for (const w of list) {
        if (fedNodes.has(w.ctrl) && w.out !== 0 && !fedNodes.has(w.out)) {
          fedNodes.add(w.out);
          changed = true;
        }
      }
    }
  }

  // 4. Unfed regulator inputs whose output IS powered (back-feeding hazard on real hardware!)
  const unfedRegInputNodes = new Set<number>();
  for (const reg of regulators) {
    if (fedNodes.has(reg.outNode) && !fedNodes.has(reg.inNode) && reg.inNode !== 0) {
      const q = [reg.inNode];
      unfedRegInputNodes.add(reg.inNode);
      while (q.length > 0) {
        const cur = q.shift()!;
        for (const nx of dcAdj.get(cur) ?? []) {
          if (nx === 0 || fedNodes.has(nx) || unfedRegInputNodes.has(nx)) continue;
          unfedRegInputNodes.add(nx);
          q.push(nx);
        }
      }
    }
  }

  // 5. DC-anchored nodes: DC path (< 1 Mohm) to ground 0 OR active grounded source OR fed regulator output
  const dcAnchoredNodes = new Set<number>([0, ...activeSourceNodes]);
  for (const reg of regulators) {
    if (fedNodes.has(reg.inNode) && reg.outNode !== 0) dcAnchoredNodes.add(reg.outNode);
  }
  const aQueue = [...dcAnchoredNodes];
  while (aQueue.length > 0) {
    const cur = aQueue.shift()!;
    for (const nx of dcAdj.get(cur) ?? []) {
      if (!dcAnchoredNodes.has(nx)) {
        dcAnchoredNodes.add(nx);
        aQueue.push(nx);
      }
    }
  }
  // Forward diodes whose anode is fed also anchor their cathode if the cathode has a DC load (already via dcAdj above);
  // if a diode's anode is in fedNodes and cathode is non-zero, check if it's in dcAnchoredNodes already.

  return {
    activeSourceNodes,
    fedNodes,
    supplyRailNodes,
    unfedRegInputNodes,
    dcAnchoredNodes,
    minSourceVolts,
    regulators,
  };
}

/**
 * Compute honest blind-spots note for "Your readings look right.", naming ONLY what applies to this specific board:
 *  - pins your code drives (up to three points)
 *  - an LED resistor value (only when a fixed-rail LED sits in series with a resistor)
 *  - a capacitor's joint (only when a capacitor exists on the board)
 */
function computeBlindSpotsNote(
  exp: ExpectedBoardResult,
  net: PwSimNetlist,
  lines: string[],
  codeNodes: Set<number>,
  cat: PwCatalog,
): string | null {
  const items: string[] = [];

  // 1. Pins driven by MCU code
  if (exp.codePoints.length > 0) {
    const pts = exp.codePoints.slice(0, 3).map(c => c.hole);
    items.push(`pins your code drives (${pts.join(', ')})`);
  }

  // 2. Fixed-rail LED in series with a resistor (Vf stays ~flat across 10x R change)
  const nm = netMap(exp.translated.doc);
  let hasFixedLedResistor = false;
  const resistorNodes = new Set<number>();
  for (const p of exp.translated.doc.parts) {
    if (!isResistor(p.id)) continue;
    for (const pin of ['1', '2']) {
      const nName = nm.get(`${p.ref}.${pin}`);
      const node = nName !== undefined ? net.nodes[nName] : undefined;
      if (node !== undefined && node !== 0) resistorNodes.add(node);
    }
  }
  for (const p of exp.translated.doc.parts) {
    const def = cat.get(p.id);
    if (!def || def.cat !== 'led' || def.pins.length !== 2) continue;
    const n1 = nm.get(`${p.ref}.1`);
    const n2 = nm.get(`${p.ref}.2`);
    const node1 = n1 !== undefined ? net.nodes[n1] : undefined;
    const node2 = n2 !== undefined ? net.nodes[n2] : undefined;
    const onCode = (node1 !== undefined && codeNodes.has(node1)) || (node2 !== undefined && codeNodes.has(node2));
    if (onCode) continue;
    if ((node1 !== undefined && resistorNodes.has(node1)) || (node2 !== undefined && resistorNodes.has(node2))) {
      hasFixedLedResistor = true;
      break;
    }
  }
  if (hasFixedLedResistor) {
    items.push('an LED resistor value');
  }

  // 3. Capacitor joint (open cap has zero DC current so steady-state voltage looks unchanged)
  const hasCap = lines.some(l => l.startsWith('C '));
  if (hasCap) {
    items.push("a capacitor's joint");
  }

  if (items.length === 0) return null;
  if (items.length === 1) return `A DC voltage check cannot see ${items[0]}.`;
  if (items.length === 2) return `A DC voltage check cannot see ${items[0]} or ${items[1]}.`;
  return `A DC voltage check cannot see ${items[0]}, ${items[1]}, or ${items[2]}.`;
}

function findPowerSwitches(board: Board, translated: ToSimDocResult): { partId: string; label: string }[] {
  const out: { partId: string; label: string }[] = [];
  for (const [partId, rep] of Object.entries(translated.parts)) {
    if (!rep.matchedId || !/^(slide-spdt|toggle-spdt|ss-12d00)$/.test(rep.matchedId)) continue;
    const part = board.parts[partId];
    if (!part) continue;
    out.push({ partId, label: part.label });
  }
  return out;
}

function voltageTolerance(v: MeasuredVoltage): { low: number; high: number } {
  // Matches bench.mjs mismatch(): 0.15 + |mean| * 0.06
  const tol = 0.15 + Math.abs(v.mean) * 0.06;
  return {
    low: +(v.min - tol).toFixed(2),
    high: +(v.max + tol).toFixed(2),
  };
}

/** Collect all reachable, uncovered, soldered board holes in a connected component. */
function reachableComponentHoles(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  compRoot: string,
  preferFace: Side,
): ProbePoint[] {
  const expanded = expandTrails(board, layout);
  const allJoints = joints(board, layout);
  const holeFaces = new Map<string, Set<Side>>();
  const addFace = (h: string, f: Side) => {
    if (!parseHoleId(board, h)) return;
    let s = holeFaces.get(h);
    if (!s) {
      s = new Set();
      holeFaces.set(h, s);
    }
    s.add(f);
  };
  for (const j of allJoints) addFace(j.node, j.face);
  for (const w of expanded.wires ?? []) {
    if (parseHoleId(board, w.a)) addFace(w.a, w.side);
    if (parseHoleId(board, w.b)) addFace(w.b, w.side);
  }

  const out: ProbePoint[] = [];
  const faces: Side[] = preferFace === 'back' ? ['back', 'front'] : ['front', 'back'];
  for (const [h, fs] of holeFaces) {
    if (chk.find(h) !== compRoot) continue;
    const info = formatProbeLabel(board, chk, h);
    let chosenFace: Side | null = null;
    for (const f of faces) {
      if (!fs.has(f)) continue;
      const covered = (covMap[f].get(h) ?? []).some(e => e.partId !== info.partId);
      if (!covered) {
        chosenFace = f;
        break;
      }
    }
    if (!chosenFace) continue;
    out.push({ hole: h, label: info.label, face: chosenFace, partId: info.partId, pinName: info.pinName });
  }
  return out;
}

/**
 * Predict expected voltages on a completed board using our board power model (regulators, USB/header/battery, switches).
 * Excludes code-driven nets, unfed supply rails (incl. inputs of powered regulators), floating nodes (> ~1 Mohm), and skipped parts.
 */
export function expectedBoardVolts(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  wasmExports: any,
  opts: BenchSimOptions = {},
): ExpectedBoardResult {
  const translated = toSimDoc(board, layout, cat, opts);
  const chk = check(board, layout);
  const covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>> = {
    front: cover(board, layout, 'front'),
    back: cover(board, layout, 'back'),
  };
  const preferFace: Side = analyze(board, layout).order.steps.at(-1)?.solderFace ?? 'back';
  const supplyVolts = opts.supplyVolts ?? 5;
  const powerSwitches = findPowerSwitches(board, translated);

  // Locate ground probe hole
  const gndNet = translated.doc.nets.find(n => isGround(n.name));
  const gndHoles: string[] = [];
  if (gndNet) {
    for (const p of translated.netPins[gndNet.name] ?? []) {
      const h = chk.pinToNode.get(p);
      if (h && parseHoleId(board, h)) gndHoles.push(h);
    }
  }
  const ground = pickCompletedBoardProbe(board, layout, chk, covMap, gndHoles, preferFace);

  if (!gndNet) {
    return {
      ok: false,
      reason: 'No ground is wired on this board, so voltages cannot be predicted.',
      ground: null,
      powerOptions: translated.powerOptions,
      selectedPower: translated.selectedPower,
      supplyVolts,
      powerSwitches,
      netVolts: {},
      rows: [],
      holeRows: {},
      excludedNets: [],
      codePoints: [],
      skippedParts: [],
      translated,
    };
  }

  const runnerWrap = createPowerAwareRunner(wasmExports, board, translated, cat, opts);
  const exp = expected(translated.doc, cat, runnerWrap.run);
  const lastNet = runnerWrap.lastNet();
  const lastCurves = runnerWrap.lastCurves();
  const lastLines = runnerWrap.lastLines();

  if (!exp || !lastNet || !lastCurves) {
    return {
      ok: false,
      reason: 'No power source is wired on this board, so voltages cannot be predicted.',
      ground,
      powerOptions: translated.powerOptions,
      selectedPower: translated.selectedPower,
      supplyVolts,
      powerSwitches,
      netVolts: {},
      rows: [],
      holeRows: {},
      excludedNets: [],
      codePoints: [],
      skippedParts: [],
      translated,
    };
  }

  const powerAnalysis = analyzeNetlistPower(lastLines, lastNet, translated, cat);
  if (powerAnalysis.activeSourceNodes.size === 0) {
    return {
      ok: false,
      reason: 'No power source is wired to ground on this board, so voltages cannot be predicted.',
      ground,
      powerOptions: translated.powerOptions,
      selectedPower: translated.selectedPower,
      supplyVolts,
      powerSwitches,
      netVolts: {},
      rows: [],
      holeRows: {},
      excludedNets: [],
      codePoints: [],
      skippedParts: [],
      translated,
    };
  }

  const codeNodes = findCodeDrivenNodes(lastNet, lastLines);
  const { skippedNets, skippedPartIds } = findSkippedNets(translated, lastNet, lastLines);
  const skippedParts = skippedPartIds.map(pid => board.parts[pid]?.label ?? pid);

  const netVolts: Record<string, MeasuredVoltage> = {};
  for (const [netName, v] of Object.entries(exp.volts as Record<string, MeasuredVoltage>)) {
    netVolts[netName] = v;
  }
  for (const [netName, nodeIdx] of Object.entries(lastNet.nodes)) {
    if (!(netName in netVolts) && lastCurves[nodeIdx]) {
      netVolts[netName] = lastCurves[nodeIdx];
    }
  }

  const isNodeExcluded = (nodeIdx: number | undefined, v: MeasuredVoltage | undefined): boolean => {
    if (nodeIdx === undefined || !v) return true;
    // Unfed input side of a regulator whose output is powered
    if (powerAnalysis.unfedRegInputNodes.has(nodeIdx)) return true;
    // Supply rail not fed by the active source through closed switches & forward regulators
    if (powerAnalysis.supplyRailNodes.has(nodeIdx) && !powerAnalysis.fedNodes.has(nodeIdx)) return true;
    // Floating node (no DC path < 1 Mohm to active source or ground)
    if (!powerAnalysis.dcAnchoredNodes.has(nodeIdx)) return true;
    // Never show spurious negative voltage on a positive-only board
    if (powerAnalysis.minSourceVolts >= 0 && v.mean < -0.05) return true;
    return false;
  };

  const rows: VoltageRow[] = [];
  const holeRows: Record<string, VoltageRow> = {};
  const excludedNets: string[] = [];
  const codePoints: { hole: string; label: string; netName: string }[] = [];
  const usedHoles = new Set<string>();

  for (const net of translated.doc.nets) {
    if (isGround(net.name)) continue;
    const ourPins = translated.netPins[net.name] ?? [];
    const holes = ourPins
      .map(p => chk.pinToNode.get(p))
      .filter((h): h is string => Boolean(h && parseHoleId(board, h)));
    // Also include board wire ends in this component if no pin is on-board
    if (holes.length === 0) {
      for (const w of layout.wires ?? []) {
        for (const h of [w.a, w.b]) {
          if (parseHoleId(board, h) && ourPins.some(p => chk.find(chk.pinToNode.get(p) ?? '') === chk.find(h))) {
            holes.push(h);
          }
        }
      }
    }
    const probe = pickCompletedBoardProbe(board, layout, chk, covMap, [...new Set(holes)], preferFace);
    if (!probe) continue;

    const nodeIdx = lastNet.nodes[net.name];
    if (skippedNets.has(net.name)) {
      excludedNets.push(net.name);
      continue;
    }
    if (nodeIdx !== undefined && codeNodes.has(nodeIdx)) {
      codePoints.push({ hole: probe.hole, label: probe.label, netName: net.name });
      continue;
    }

    const v = netVolts[net.name];
    if (isNodeExcluded(nodeIdx, v)) {
      excludedNets.push(net.name);
      continue;
    }

    const sup = powerAnalysis.supplyRailNodes.has(nodeIdx);
    const tol = voltageTolerance(v);
    usedHoles.add(probe.hole);
    const row: VoltageRow = {
      key: probe.hole,
      netName: net.name,
      hole: probe.hole,
      label: probe.label,
      face: probe.face,
      isSupply: sup,
      expectedMean: v.mean,
      expectedMin: v.min,
      expectedMax: v.max,
      period: v.period,
      expectedText: sayVolts(v),
      tolLow: tol.low,
      tolHigh: tol.high,
    };
    rows.push(row);
    holeRows[probe.hole] = row;

    // Populate holeRows for ALL reachable uncovered holes on this same wire run
    const compRoot = chk.find(probe.hole);
    for (const pt of reachableComponentHoles(board, layout, chk, covMap, compRoot, preferFace)) {
      if (pt.hole in holeRows) continue;
      holeRows[pt.hole] = {
        ...row,
        key: pt.hole,
        hole: pt.hole,
        label: pt.label,
        face: pt.face,
      };
    }
  }

  // Include each MCU's own mainRail pin (e.g. Nano 5V on night-light) even if nothing else is wired to it,
  // ONLY when it is actually fed by the active source!
  for (const mcu of lastNet.mcus) {
    const partId = translated.refToPartId[mcu.ref];
    if (!partId) continue;
    const rep = translated.parts[partId];
    if (!rep?.matchedId) continue;
    const spec = boardPowerOf(rep.matchedId);
    if (!spec) continue;
    const pwDef = cat.get(rep.matchedId);
    const pwPinObj = pwDef?.pins.find(q => q.name === spec.mainRail);
    if (!pwPinObj) continue;
    const pwPinId = `${mcu.ref}.${pwPinObj.n}`;
    const ourPin = Object.entries(rep.pinMap).find(([, n]) => n === pwPinObj.n)?.[0];
    if (!ourPin) continue;
    const hole = chk.pinToNode.get(`${partId}.${ourPin}`);
    if (!hole || !parseHoleId(board, hole) || usedHoles.has(hole)) continue;
    const nodeIdx = lastNet.holes[pwPinId];
    if (nodeIdx === undefined || !lastCurves[nodeIdx]) continue;
    // Skip if that hole already belongs to a net we emitted
    if (Object.values(lastNet.nodes).includes(nodeIdx)) continue;
    const v = lastCurves[nodeIdx];
    if (isNodeExcluded(nodeIdx, v)) continue;
    const probe = pickCompletedBoardProbe(board, layout, chk, covMap, [hole], preferFace);
    if (!probe) continue;
    const tol = voltageTolerance(v);
    usedHoles.add(probe.hole);
    const pinRow: VoltageRow = {
      key: probe.hole,
      netName: `pin:${partId}.${ourPin}`,
      hole: probe.hole,
      label: probe.label,
      face: probe.face,
      isSupply: true,
      expectedMean: v.mean,
      expectedMin: v.min,
      expectedMax: v.max,
      period: v.period,
      expectedText: sayVolts(v),
      tolLow: tol.low,
      tolHigh: tol.high,
    };
    rows.push(pinRow);
    holeRows[probe.hole] = pinRow;
  }

  // Sort: supply rails first (highest voltage first), then other predictable nets (highest voltage first)
  rows.sort((a, b) => Number(b.isSupply) - Number(a.isSupply) || Math.abs(b.expectedMean) - Math.abs(a.expectedMean));

  let reason: string | undefined;
  if (skippedParts.length > 0) {
    reason = `${skippedParts.join(', ')} ${skippedParts.length === 1 ? 'has' : 'have'} no electrical model, so ${skippedParts.length === 1 ? 'its' : 'their'} voltages are left out.`;
  }

  return {
    ok: true,
    reason,
    ground,
    powerOptions: translated.powerOptions,
    selectedPower: translated.selectedPower,
    supplyVolts,
    powerSwitches,
    netVolts,
    rows,
    holeRows,
    excludedNets,
    codePoints,
    skippedParts,
    translated,
  };
}

/** Enrich meterPlan() with simulator-computed power rows and netlist-derived < 50 ohm edges. */
export function meterPlanWithSim(
  board: Board,
  layout: Layout,
  cat: PwCatalog,
  wasmExports: any,
  opts: BenchSimOptions = {},
): { plan: MeterPlan; expected: ExpectedBoardResult } {
  const exp = expectedBoardVolts(board, layout, cat, wasmExports, opts);
  const chk = check(board, layout);

  // Extract any < 50 ohm passive edges directly from simNetlist (catches modules/coils/speakers/shunts)
  const extraOhmsEdges: Array<{ rootA: string; rootB: string; ohms: number; label?: string }> = [];
  const net = simNetlist(exp.translated.doc, cat, {}, { mcu: true });
  const nodeToRoot = new Map<number, string>();
  for (const [netName, nodeIdx] of Object.entries(net.nodes)) {
    const firstPin = exp.translated.netPins[netName]?.[0];
    const hole = firstPin ? chk.pinToNode.get(firstPin) : null;
    if (hole) nodeToRoot.set(nodeIdx, chk.find(hole));
  }
  const lines = net.text ? net.text.split('\n') : [];
  for (const item of net.items) {
    const line = lines[item.index];
    if (!line) continue;
    const t = line.split(/\s+/);
    const pid = exp.translated.refToPartId[item.ref];
    const label = pid ? board.parts[pid]?.label : undefined;
    if (t[0] === 'R') {
      const a = nodeToRoot.get(Number(t[1]));
      const b = nodeToRoot.get(Number(t[2]));
      const ohms = Number(t[3]);
      if (a && b && a !== b && ohms > 0 && ohms < 50) {
        extraOhmsEdges.push({ rootA: a, rootB: b, ohms, label });
      }
    } else if (t[0] === 'L') {
      const a = nodeToRoot.get(Number(t[1]));
      const b = nodeToRoot.get(Number(t[2]));
      if (a && b && a !== b) {
        extraOhmsEdges.push({ rootA: a, rootB: b, ohms: 0.5, label });
      }
    }
  }

  const plan = meterPlan(board, layout, { extraOhmsEdges });
  if (plan.power) {
    const pCard: MeterPowerCard = {
      ...plan.power,
      ground: exp.ground ?? plan.power.ground,
      rows: exp.rows,
      codePoints: exp.codePoints.map(c => ({ hole: c.hole, label: c.label })),
      how: exp.ground
        ? `Turn power on. Set the meter to DC volts. Put the black probe on ${exp.ground.hole} (${exp.ground.label}).`
        : plan.power.how,
      ...(exp.reason ? { note: exp.reason } : {}),
    };
    plan.power = pCard;
  }
  return { plan, expected: exp };
}

// ---- Fault finder: wraps bench.findFault and adds plain connectivity + hole-keyed readings ----

interface RealNetPairSpot {
  holes: [string, string];
  labels: [string, string];
}

/** Ensure every real board adjacent-pad pair (netA, netB) is present in doc.routes, and inject 1-pin REG_* nets for unwired MCU rail pins. */
function prepareFaultSearchDoc(
  board: Board,
  layout: Layout,
  translated: ToSimDocResult,
  exp: ExpectedBoardResult,
  cat: PwCatalog,
): {
  doc: PwDoc;
  realByNetPair: Map<string, RealNetPairSpot[]>;
  pinKeyToSearchNet: Map<string, string>;
  searchNetToPinKey: Map<string, string>;
} {
  const chk = check(board, layout);
  const rootToNet = new Map<string, string>();
  for (const [netName, ourPins] of Object.entries(translated.netPins)) {
    for (const p of ourPins) {
      const h = chk.pinToNode.get(p);
      if (h) rootToNet.set(chk.find(h), netName);
    }
  }

  const doc: PwDoc = structuredClone(translated.doc);
  const pinKeyToSearchNet = new Map<string, string>();
  const searchNetToPinKey = new Map<string, string>();

  // Inject 1-pin search nets for every unwired MCU mainRail row (`pin:partId.pinName`) so Perfwright's findFault
  // scores regulator outputs like any other reading. Name avoids railVolts() / isSupply()!
  let regIdx = 0;
  const usedNames = new Set(doc.nets.map(n => n.name));
  for (const row of exp.rows) {
    if (!row.netName.startsWith('pin:')) continue;
    const pinRef = row.netName.slice(4);
    const dot = pinRef.indexOf('.');
    if (dot < 0) continue;
    const partId = pinRef.slice(0, dot);
    const ourPin = pinRef.slice(dot + 1);
    const ref = translated.partIdToRef[partId];
    const pwNum = translated.parts[partId]?.pinMap[ourPin];
    if (!ref || pwNum === undefined) continue;
    let name = `REG_${regIdx++}`;
    while (usedNames.has(name) || isSupply(name) || isGround(name) || railVolts(name) !== null) {
      name = `REG_${regIdx++}`;
    }
    usedNames.add(name);
    doc.nets.push({ name, pins: [`${ref}.${pwNum}`] });
    pinKeyToSearchNet.set(row.netName, name);
    searchNetToPinKey.set(name, row.netName);
    rootToNet.set(chk.find(row.hole), name);
  }

  const realNbrs = realBoardNeighbours(board, layout, chk);
  const realByNetPair = new Map<string, RealNetPairSpot[]>();
  for (const n of realNbrs) {
    const netA = rootToNet.get(n.rootA);
    const netB = rootToNet.get(n.rootB);
    if (!netA || !netB || netA === netB) continue;
    const key = [netA, netB].sort().join('|');
    const list = realByNetPair.get(key) ?? [];
    if (!list.some(s => (s.holes[0] === n.holeA && s.holes[1] === n.holeB) || (s.holes[0] === n.holeB && s.holes[1] === n.holeA))) {
      list.push({ holes: [n.holeA, n.holeB], labels: [n.labelA, n.labelB] });
      realByNetPair.set(key, list);
    }
  }

  const existingPairs = new Set(
    pwNeighbours(doc, cat).map(p => [...p.nets].sort().join('|')),
  );

  // Inject synthetic non-overlapping adjacent trace cells outside the board footprint ONLY for any pair bench.neighbours missed
  let syntheticRow = 0;
  const syntheticCol = board.board.cols + 6;
  for (const [pairKey] of realByNetPair) {
    if (existingPairs.has(pairKey)) continue;
    const [netA, netB] = pairKey.split('|');
    doc.routes.traces.push({ net: netA, cells: [[syntheticCol, syntheticRow]], manual: true });
    doc.routes.traces.push({ net: netB, cells: [[syntheticCol + 1, syntheticRow]], manual: true });
    syntheticRow += 2;
  }

  return { doc, realByNetPair, pinKeyToSearchNet, searchNetToPinKey };
}

interface PhysicalEdge {
  to: string;
  wireId: string | null;
  face: Side;
}

/** Build plain physical connectivity graph from core/access.ts (expandTrails, joints) and core/check.ts (joined pins). */
function buildPhysicalGraph(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
): Map<string, PhysicalEdge[]> {
  const adj = new Map<string, PhysicalEdge[]>();
  const add = (a: string, b: string, wireId: string | null, face: Side) => {
    if (!a || !b || a === b) return;
    (adj.get(a) ?? adj.set(a, []).get(a)!).push({ to: b, wireId, face });
    (adj.get(b) ?? adj.set(b, []).get(b)!).push({ to: a, wireId, face });
  };

  const expanded = expandTrails(board, layout);
  for (const w of expanded.wires ?? []) {
    const origId = w.id.includes('#') ? w.id.slice(0, w.id.indexOf('#')) : w.id;
    add(w.a, w.b, origId, w.side);
  }
  for (const [id, part] of Object.entries(board.parts ?? {})) {
    const pairs = part?.joined;
    if (!Array.isArray(pairs)) continue;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const na = chk.pinToNode.get(`${id}.${pair[0]}`);
      const nb = chk.pinToNode.get(`${id}.${pair[1]}`);
      if (na && nb) add(na, nb, null, 'back');
    }
  }
  return adj;
}

function shortestPhysicalPath(
  adj: Map<string, PhysicalEdge[]>,
  start: string,
  goal: string,
): { nodes: string[]; edges: Array<{ from: string; to: string; wireId: string | null; face: Side }> } | null {
  if (start === goal) return { nodes: [start], edges: [] };
  const prev = new Map<string, { from: string; edge: PhysicalEdge }>();
  const visited = new Set<string>([start]);
  const q: string[] = [start];
  while (q.length > 0) {
    const cur = q.shift()!;
    if (cur === goal) break;
    for (const edge of adj.get(cur) ?? []) {
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      prev.set(edge.to, { from: cur, edge });
      q.push(edge.to);
    }
  }
  if (!visited.has(goal)) return null;
  const nodes: string[] = [goal];
  const edges: Array<{ from: string; to: string; wireId: string | null; face: Side }> = [];
  let cur = goal;
  while (cur !== start) {
    const step = prev.get(cur)!;
    edges.push({ from: step.from, to: cur, wireId: step.edge.wireId, face: step.edge.face });
    nodes.push(step.from);
    cur = step.from;
  }
  nodes.reverse();
  edges.reverse();
  return { nodes, edges };
}

/** BFS distance (in hops) from active power source holes across wires and parts, so same-wire probes pick nearest-to-source first. */
function computeSourceDistances(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  physAdj: Map<string, PhysicalEdge[]>,
  sourceHoles: string[],
): Map<string, number> {
  const fullAdj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!a || !b || a === b) return;
    (fullAdj.get(a) ?? fullAdj.set(a, new Set()).get(a)!).add(b);
    (fullAdj.get(b) ?? fullAdj.set(b, new Set()).get(b)!).add(a);
  };
  for (const [u, edges] of physAdj) {
    for (const e of edges) link(u, e.to);
  }
  // Link pins of the same part (weight 1 hop) so distance propagates through switches/regulators/resistors
  for (const [pid, part] of Object.entries(board.parts)) {
    const pins = part.kind === 'onboard' ? part.pins.map(([, , n]) => n) : part.pins;
    const nodes = pins
      .map(n => chk.pinToNode.get(`${pid}.${n}`))
      .filter((x): x is string => Boolean(x));
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) link(nodes[i], nodes[j]);
    }
  }

  const dist = new Map<string, number>();
  const q: string[] = [];
  for (const h of sourceHoles) {
    if (!dist.has(h)) {
      dist.set(h, 0);
      q.push(h);
    }
  }
  while (q.length > 0) {
    const cur = q.shift()!;
    const d = dist.get(cur)!;
    for (const nx of fullAdj.get(cur) ?? []) {
      if (!dist.has(nx)) {
        dist.set(nx, d + 1);
        q.push(nx);
      }
    }
  }
  return dist;
}

function readingsDiffer(a: BenchReadingValue, b: BenchReadingValue): boolean {
  if (a === 'moving' || b === 'moving') return a !== b;
  const tol = 0.15 + Math.max(Math.abs(a), Math.abs(b)) * 0.06;
  return Math.abs(a - b) > tol;
}

function isReadingInRange(row: VoltageRow, val: BenchReadingValue): boolean {
  const moves = row.expectedMax - row.expectedMin > 0.3 && !(row.period && row.period < 0.2);
  if (val === 'moving') return moves;
  return val >= row.tolLow && val <= row.tolHigh;
}

function lowercaseFirst(s: string): string {
  if (!s) return s;
  return s[0].toLowerCase() + s.slice(1);
}

/** Format up to 4 candidates into one line each, lower case after "or", with exact 1-to-1 holes <-> text correspondence. */
function finalizeCause(
  id: string,
  candidates: FaultCandidate[],
  face: Side,
  score: number,
): FaultCause {
  // Deduplicate identical candidates
  const deduped: FaultCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = `${c.kind}|${c.holes.join(',')}|${c.partIds.join(',')}|${c.wireIds.join(',')}|${c.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
  }

  const display = deduped.slice(0, 4);
  const lines = display.map((c, i) => (i === 0 ? c.line : `or ${lowercaseFirst(c.line)}`));
  const holes = [...new Set(display.flatMap(c => c.holes))];
  const partIds = [...new Set(display.flatMap(c => c.partIds))];
  const wireIds = [...new Set(display.flatMap(c => c.wireIds))];
  const kind: FaultKind = display[0]?.kind ?? 'open-joint';

  return {
    id,
    kind,
    text: lines.length > 0 ? lines.join('\n') : 'Check the solder joints around the measured points.',
    lines,
    candidates: deduped,
    holes,
    face,
    partIds,
    wireIds,
    score,
  };
}

function pinHoleInfo(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  translated: ToSimDocResult,
  ref: string,
  pwPinNum: number,
): { partId: string; partLabel: string; pinName: string; hole: string | null; face: Side; coveredBy?: string; leadWireId?: string } | null {
  const partId = translated.refToPartId[ref];
  if (!partId) return null;
  const part = board.parts[partId];
  const rep = translated.parts[partId];
  if (!part || !rep) return null;
  const ourPin = Object.entries(rep.pinMap).find(([, n]) => n === pwPinNum)?.[0] ?? String(pwPinNum);
  const pinRef = `${partId}.${ourPin}`;
  let hole = chk.pinToNode.get(pinRef) ?? null;
  let face: Side = 'back';
  let leadWireId: string | undefined;

  if (hole && parseHoleId(board, hole)) {
    const j = joints(board, layout).find(x => x.pinRef === pinRef);
    face = j?.face ?? 'back';
  } else {
    // Off-board part pin: find the board hole at the other end of its lead wire
    const lead = (layout.wires ?? []).find(w => w.a === pinRef || w.b === pinRef);
    if (lead) {
      const other = lead.a === pinRef ? lead.b : lead.a;
      hole = parseHoleId(board, other) ? other : null;
      face = lead.side;
      leadWireId = lead.id;
    } else {
      hole = null;
    }
  }

  let coveredBy: string | undefined;
  if (hole) {
    const cov = (covMap[face].get(hole) ?? []).find(e => e.partId !== partId);
    if (cov) coveredBy = board.parts[cov.partId]?.label ?? cov.partId;
  }

  return { partId, partLabel: part.label, pinName: ourPin, hole, face, coveredBy, leadWireId };
}

function formatPinPartName(partLabel: string, pinName: string): string {
  return /^\d+[ab]?$/i.test(pinName) ? `${partLabel}, pin ${pinName}` : `${partLabel} ${pinName}`;
}

/** Build structured FaultCause(s) for a confirmed or inferred split between two holes on the same planned wire run. */
function buildSplitCauses(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  physAdj: Map<string, PhysicalEdge[]>,
  hGood: string,
  hBad: string,
  defaultFace: Side,
): { causes: FaultCause[]; midHole: string | null } {
  const path = shortestPhysicalPath(physAdj, hGood, hBad);
  if (!path || path.edges.length === 0) return { causes: [], midHole: null };

  // Collapse consecutive trail segments that belong to the same original wireId into one logical hop
  const hops: Array<{ from: string; to: string; wireId: string | null; face: Side; viaHoles: string[] }> = [];
  for (const e of path.edges) {
    const prev = hops.at(-1);
    if (prev && e.wireId && prev.wireId === e.wireId) {
      if (parseHoleId(board, prev.to) && !prev.viaHoles.includes(prev.to)) prev.viaHoles.push(prev.to);
      prev.to = e.to;
    } else {
      hops.push({ from: e.from, to: e.to, wireId: e.wireId, face: e.face, viaHoles: [] });
    }
  }

  const jointAtNode = (nodeId: string, face: Side): FaultCandidate | null => {
    if (parseHoleId(board, nodeId)) {
      const info = formatProbeLabel(board, chk, nodeId);
      const cov = (covMap[face].get(nodeId) ?? []).find(e => e.partId !== info.partId);
      const covNote = cov ? `, under ${board.parts[cov.partId]?.label ?? cov.partId}` : '';
      const pIds = info.partId ? [info.partId] : [];
      return {
        kind: 'open-joint',
        holes: [nodeId],
        partIds: pIds,
        wireIds: [],
        line: `Bad joint at ${nodeId} (${info.label}${covNote})`,
      };
    }
    if (nodeId.includes('.')) {
      const dot = nodeId.indexOf('.');
      const pid = nodeId.slice(0, dot);
      const pn = nodeId.slice(dot + 1);
      const label = board.parts[pid]?.label ?? pid;
      return {
        kind: 'open-joint',
        holes: [],
        partIds: [pid],
        wireIds: [],
        line: `Loose lead on ${formatPinPartName(label, pn)}`,
      };
    }
    return null;
  };

  // Order hops from bad end back towards good end (so the closest wire/joint to the dead measurement comes first!)
  const orderedHops = [...hops].reverse();
  const causes: FaultCause[] = [];
  for (let i = 0; i < Math.min(3, orderedHops.length); i++) {
    const hop = orderedHops[i];
    const cands: FaultCandidate[] = [];
    const jTo = jointAtNode(hop.to, hop.face);
    const jFrom = jointAtNode(hop.from, hop.face);
    if (jTo) cands.push(jTo);
    if (jFrom) cands.push(jFrom);
    if (hop.wireId) {
      const wHoles = [hop.from, hop.to].filter(n => Boolean(parseHoleId(board, n)));
      const fromText = parseHoleId(board, hop.from) ? hop.from : hop.from.split('.')[0];
      const toText = parseHoleId(board, hop.to) ? hop.to : hop.to.split('.')[0];
      cands.push({
        kind: 'broken-wire',
        holes: wHoles,
        partIds: [],
        wireIds: [hop.wireId],
        line: `Broken wire between ${fromText} and ${toText}`,
      });
    }
    causes.push(finalizeCause(`cause:split:${i}:${hop.from}:${hop.to}`, cands, hop.face || defaultFace, i * 0.01));
  }

  // Pick an unmeasured intermediate board hole along the path to bisect if > 1 hop
  let midHole: string | null = null;
  if (hops.length >= 2) {
    const midIdx = Math.floor(hops.length / 2);
    const candidate = hops[midIdx].from;
    if (parseHoleId(board, candidate) && candidate !== hGood && candidate !== hBad) {
      midHole = candidate;
    }
  }

  return { causes, midHole };
}

function translateFaultGroup(
  group: { texts: string[]; refs: string[]; cells?: [[number, number], [number, number]]; score: number },
  idx: number,
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  translated: ToSimDocResult,
  realByNetPair: Map<string, RealNetPairSpot[]>,
  rowsByNet: Map<string, VoltageRow>,
  defaultFace: Side,
): FaultCause {
  let face: Side = defaultFace;
  const candidates: FaultCandidate[] = [];
  const badJointInfos: Array<{
    partId: string;
    partLabel: string;
    pinName: string;
    hole: string | null;
    face: Side;
    coveredBy?: string;
    leadWireId?: string;
  }> = [];

  const wiresTouchingHole = (h: string): string[] =>
    (layout.wires ?? []).filter(w => w.a === h || w.b === h).map(w => w.id);

  for (const raw of group.texts) {
    // 1. Bad joint at R1.2 (NET)
    const mJoint = /^Bad joint at ([A-Z]+\d+)\.(\d+)\s+\(([^)]+)\)/.exec(raw);
    if (mJoint) {
      const info = pinHoleInfo(board, layout, chk, covMap, translated, mJoint[1], Number(mJoint[2]));
      if (info) {
        badJointInfos.push(info);
        face = info.face;
        const name = formatPinPartName(info.partLabel, info.pinName);
        const cov = info.coveredBy ? `, under ${info.coveredBy}` : '';
        const wIds: string[] = [];
        if (info.leadWireId) wIds.push(info.leadWireId);
        else if (info.hole) {
          const wt = wiresTouchingHole(info.hole);
          if (wt.length === 1) wIds.push(wt[0]);
        }
        candidates.push({
          kind: 'open-joint',
          holes: info.hole ? [info.hole] : [],
          partIds: [info.partId],
          wireIds: wIds,
          line: info.hole ? `Bad joint at ${info.hole} (${name}${cov})` : `Loose lead on ${name}`,
        });
        continue;
      }
    }

    // 2. Backwards LED/diode: D1 is in backwards
    const mBack = /^([A-Z]+\d+) is in backwards$/.exec(raw);
    if (mBack) {
      const pid = translated.refToPartId[mBack[1]];
      if (pid) {
        const label = board.parts[pid]?.label ?? pid;
        const hs = partHoles(board, layout, pid);
        const j = joints(board, layout).find(x => x.partId === pid);
        if (j) face = j.face;
        candidates.push({
          kind: 'reversed-part',
          holes: hs,
          partIds: [pid],
          wireIds: [],
          line: hs.length > 0 ? `Part in backwards: ${label} at ${hs.join(' and ')}` : `Part in backwards: ${label}`,
        });
        continue;
      }
    }

    // 3. Solder blob: Solder joins A and B, look at (x1,y1) and (x2,y2)
    const mBlob = /^Solder joins (\S+) and (\S+), look at \((\d+),(\d+)\) and \((\d+),(\d+)\)/.exec(raw);
    if (mBlob) {
      const [, netA, netB, x1s, y1s, x2s, y2s] = mBlob;
      const key = [netA, netB].sort().join('|');
      const spots = realByNetPair.get(key);
      if (spots && spots.length > 0) {
        for (const sp of spots.slice(0, 2)) {
          candidates.push({
            kind: 'solder-bridge',
            holes: [sp.holes[0], sp.holes[1]],
            partIds: [],
            wireIds: [],
            line: `Solder bridge between ${sp.holes[0]} (${sp.labels[0]}) and ${sp.holes[1]} (${sp.labels[1]})`,
          });
        }
        continue;
      }
      const h1 = holeIdAt(board, Number(x1s), Number(y1s));
      const h2 = holeIdAt(board, Number(x2s), Number(y2s));
      if (h1 && h2) {
        const l1 = formatProbeLabel(board, chk, h1).label;
        const l2 = formatProbeLabel(board, chk, h2).label;
        candidates.push({
          kind: 'solder-bridge',
          holes: [h1, h2],
          partIds: [],
          wireIds: [],
          line: `Solder bridge between ${h1} (${l1}) and ${h2} (${l2})`,
        });
        continue;
      }
      candidates.push({
        kind: 'solder-bridge',
        holes: [],
        partIds: [],
        wireIds: [],
        line: 'Solder bridge between two neighbouring pads',
      });
      continue;
    }

    // 4. Wrong resistor value: R1 is ten times too big (check its colour bands)
    const mRes = /^([A-Z]+\d+) is (ten times too big|ten times too small)/.exec(raw);
    if (mRes) {
      const pid = translated.refToPartId[mRes[1]];
      if (pid) {
        const label = board.parts[pid]?.label ?? pid;
        const hs = partHoles(board, layout, pid);
        const j = joints(board, layout).find(x => x.partId === pid);
        if (j) face = j.face;
        const loc = hs.length > 0 ? ` at ${hs.join(' and ')}` : '';
        candidates.push({
          kind: 'wrong-resistor',
          holes: hs,
          partIds: [pid],
          wireIds: [],
          line: `Wrong resistor: ${label}${loc} is ${mRes[2]} (check its colour bands)`,
        });
        continue;
      }
    }

    // 5. No supply: No supply on +9V: the lead is off, or +9V is shorted to ground
    const mDead = /^No supply on (\S+):/.exec(raw);
    if (mDead) {
      const netName = mDead[1];
      const row = rowsByNet.get(netName);
      if (row) face = row.face;
      candidates.push({
        kind: 'no-supply',
        holes: row ? [row.hole] : [],
        partIds: [],
        wireIds: [],
        line: row
          ? `No power at ${row.hole} (${row.label}): loose power lead, switch off, or power shorted to ground`
          : 'No power on the board: loose power lead, switch off, or power shorted to ground',
      });
      // Also surface any real adjacent supply-to-ground bridge spot (Perfwright folds supply-GND blobs into "No supply")
      const gndNet = translated.doc.nets.find(n => isGround(n.name))?.name;
      if (gndNet) {
        const pairKey = [netName, gndNet].sort().join('|');
        const supSpots = realByNetPair.get(pairKey) ?? [];
        for (const sp of supSpots.slice(0, 2)) {
          candidates.push({
            kind: 'solder-bridge',
            holes: [sp.holes[0], sp.holes[1]],
            partIds: [],
            wireIds: [],
            line: `Solder bridge between ${sp.holes[0]} (${sp.labels[0]}) and ${sp.holes[1]} (${sp.labels[1]})`,
          });
        }
      }
      continue;
    }
  }

  // If 2 bad joints in the same group are the exact endpoints of a single wire w, include the wire too (if <= 4 total)
  if (badJointInfos.length === 2 && candidates.length < 4) {
    const [a, b] = badJointInfos;
    if (a.hole && b.hole && a.hole !== b.hole) {
      const directWire = (layout.wires ?? []).find(
        w => (w.a === a.hole && w.b === b.hole) || (w.a === b.hole && w.b === a.hole),
      );
      if (directWire) {
        candidates.push({
          kind: 'broken-wire',
          holes: [a.hole, b.hole],
          partIds: [],
          wireIds: [directWire.id],
          line: `Broken wire between ${a.hole} and ${b.hole}`,
        });
      }
    }
  }

  const holeTag = [...new Set(candidates.slice(0, 4).flatMap(c => c.holes))].join(',');
  return finalizeCause(`cause:${idx}:${holeTag}`, candidates, face, group.score);
}

function translateChipSuppliesNote(
  board: Board,
  layout: Layout,
  chk: ReturnType<typeof checkLayout>,
  covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>>,
  translated: ToSimDocResult,
  chips: Array<{ ref: string; pins: string[] }>,
): string | null {
  const parts: string[] = [];
  for (const c of chips) {
    const pid = translated.refToPartId[c.ref];
    if (!pid) continue;
    const label = board.parts[pid]?.label ?? pid;
    const pinTexts: string[] = [];
    for (const pStr of c.pins) {
      const m = /^([A-Z]+\d+)\.(\d+)/.exec(pStr);
      if (!m) continue;
      const info = pinHoleInfo(board, layout, chk, covMap, translated, m[1], Number(m[2]));
      if (!info) continue;
      pinTexts.push(info.hole ? `${info.hole} (${info.pinName})` : info.pinName);
    }
    if (pinTexts.length > 0) parts.push(`${label}: ${pinTexts.slice(0, 3).join(', ')}`);
  }
  if (parts.length === 0) return null;
  return `Also check power and ground joints on ${parts.join('; ')}.`;
}

/**
 * Generator around Perfwright bench.findFault().
 * Accepts readings keyed by board hole ID (preferred, supports 2+ points on the same wire) or legacy net/`pin:` key.
 * Yields progress 0..1 and returns up to 3 structured, plain-English causes with exact hole/part/wire IDs.
 */
export function* findBoardFault(
  board: Board,
  layout: Layout,
  readings: Record<string, BenchReadingValue>,
  cat: PwCatalog,
  wasmExports: any,
  opts: BenchSimOptions = {},
): Generator<number, FaultFinderResult, void> {
  const exp = expectedBoardVolts(board, layout, cat, wasmExports, opts);
  if (!exp.ok) {
    return {
      healthy: false,
      message: exp.reason ?? 'Voltages cannot be checked on this board.',
      blindSpotsNote: null,
      causes: [],
      nextPoint: null,
      chipsNote: null,
      skippedParts: exp.skippedParts,
      error: exp.reason,
    };
  }

  const translated = exp.translated;
  const chk = check(board, layout);
  const covMap: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>> = {
    front: cover(board, layout, 'front'),
    back: cover(board, layout, 'back'),
  };
  const defaultFace: Side = exp.ground?.face ?? analyze(board, layout).order.steps.at(-1)?.solderFace ?? 'back';

  // Run one fast reference pass to get lastNet / lastLines for regulator info + blind-spots note
  const refWrap = createPowerAwareRunner(wasmExports, board, translated, cat, opts);
  refWrap.run(simNetlist(translated.doc, cat, {}, { mcu: true }).text, 0);
  const refNet = refWrap.lastNet()!;
  const refLines = refWrap.lastLines();
  const powerAnalysis = analyzeNetlistPower(refLines, refNet, translated, cat);
  const codeNodes = findCodeDrivenNodes(refNet, refLines);
  const blindSpotsNote = computeBlindSpotsNote(exp, refNet, refLines, codeNodes, cat);

  const rowsByNet = new Map<string, VoltageRow>(exp.rows.map(r => [r.netName, r]));
  const excludedSet = new Set(exp.excludedNets);

  // Build physical graph & source distances (for same-wire split detection and nearest-to-source nextPoint)
  const physAdj = buildPhysicalGraph(board, layout, chk);
  const activeSourceHoles: string[] = [];
  for (const [netName, nodeIdx] of Object.entries(refNet.nodes)) {
    if (!powerAnalysis.activeSourceNodes.has(nodeIdx)) continue;
    for (const pr of translated.netPins[netName] ?? []) {
      const h = chk.pinToNode.get(pr);
      if (h && parseHoleId(board, h)) activeSourceHoles.push(h);
    }
  }
  for (const row of exp.rows) {
    if (row.netName.startsWith('pin:') && row.isSupply) activeSourceHoles.push(row.hole);
  }
  const sourceDist = computeSourceDistances(board, layout, chk, physAdj, activeSourceHoles);

  // Normalize incoming readings strictly by board hole (keeping multiple holes on the same wire run!)
  // Any reading on an excluded (unfed / floating / skipped / code) net is ignored.
  const holeReadings = new Map<string, BenchReadingValue>();
  for (const [rawKey, val] of Object.entries(readings)) {
    if (val !== 'moving' && (typeof val !== 'number' || !Number.isFinite(val))) continue;
    if (rawKey in exp.holeRows) {
      holeReadings.set(rawKey, val);
    } else if (rowsByNet.has(rawKey)) {
      const row = rowsByNet.get(rawKey)!;
      if (!holeReadings.has(row.hole)) holeReadings.set(row.hole, val);
    } else if (parseHoleId(board, rawKey)) {
      // Only keep if hole belongs to a predictable (non-excluded) row
      const compRoot = chk.find(rawKey);
      const matchingRow = exp.rows.find(r => chk.find(r.hole) === compRoot);
      if (matchingRow && !excludedSet.has(matchingRow.netName)) {
        holeReadings.set(rawKey, val);
      }
    }
  }

  const pickSameWireNext = (wrongCompRoots: Set<string>, goodSupplyRoots: Set<string>, allNonSupplyDead: boolean): VoltageRow | null => {
    // If a rail or net reads wrong, suggest another reachable joint on the SAME wire run (nearest to source first).
    // Also, if a supply rail reads good at one point while ALL measured downstream non-supply nets read ~0 V,
    // check another joint on that supply wire run first to catch a downstream break in the supply bus.
    const tryRoots = (roots: Iterable<string>): VoltageRow | null => {
      let best: { row: VoltageRow; dist: number } | null = null;
      for (const compRoot of roots) {
        const measuredInComp = [...holeReadings.keys()].filter(h => chk.find(h) === compRoot);
        if (measuredInComp.length !== 1) continue;
        const candidates = Object.values(exp.holeRows).filter(
          r => chk.find(r.hole) === compRoot && !holeReadings.has(r.hole),
        );
        for (const cand of candidates) {
          const d = sourceDist.get(cand.hole) ?? 9999;
          if (!best || d < best.dist) best = { row: cand, dist: d };
        }
      }
      return best?.row ?? null;
    };

    const wrongSupply = new Set([...wrongCompRoots].filter(r => exp.rows.some(row => row.isSupply && chk.find(row.hole) === r)));
    const hitWrongSupply = tryRoots(wrongSupply);
    if (hitWrongSupply) return hitWrongSupply;

    if (allNonSupplyDead && goodSupplyRoots.size > 0) {
      const hitBusBreak = tryRoots(goodSupplyRoots);
      if (hitBusBreak) return hitBusBreak;
    }

    return tryRoots(wrongCompRoots);
  };

  const pickNextUnmeasured = (preferredSearchNet: string | null, searchNetToPinKey: Map<string, string>): VoltageRow | null => {
    if (preferredSearchNet) {
      const mapped = searchNetToPinKey.get(preferredSearchNet) ?? preferredSearchNet;
      const hit = rowsByNet.get(mapped);
      if (hit && !holeReadings.has(hit.hole)) return hit;
    }
    return exp.rows.find(r => !holeReadings.has(r.hole)) ?? null;
  };

  if (holeReadings.size === 0) {
    return {
      healthy: false,
      message: 'Enter at least two readings to search for the fault.',
      blindSpotsNote: null,
      causes: [],
      nextPoint: exp.rows[0] ?? null,
      chipsNote: null,
      skippedParts: exp.skippedParts,
    };
  }

  // Group measured holes by planned connected component
  const byComp = new Map<string, Array<{ hole: string; val: BenchReadingValue; row: VoltageRow }>>();
  const wrongCompRoots = new Set<string>();
  let anyOutOfRange = false;

  for (const [hole, val] of holeReadings) {
    const row = exp.holeRows[hole] ?? exp.rows.find(r => chk.find(r.hole) === chk.find(hole));
    if (!row) continue;
    const compRoot = chk.find(hole);
    const list = byComp.get(compRoot) ?? [];
    list.push({ hole, val, row });
    byComp.set(compRoot, list);
    if (!isReadingInRange(row, val)) {
      anyOutOfRange = true;
      wrongCompRoots.add(compRoot);
    }
  }

  // ---- Check 1: Plain-connectivity SAME-WIRE SPLIT ----
  const splitCauses: FaultCause[] = [];
  let splitNextPoint: VoltageRow | null = null;
  const splitComps = new Set<string>();

  for (const [compRoot, list] of byComp) {
    if (list.length < 2) continue;
    // Find differing pair with fewest physical hops (so measuring a midpoint immediately narrows to 1 hop!)
    let bestPair: { good: string; bad: string; hops: number } | null = null;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (!readingsDiffer(list[i].val, list[j].val)) continue;
        const p = shortestPhysicalPath(physAdj, list[i].hole, list[j].hole);
        if (!p) continue;
        const iOk = isReadingInRange(list[i].row, list[i].val);
        const jOk = isReadingInRange(list[j].row, list[j].val);
        // Prefer putting the in-range (or closer-to-source) end as `good` and out-of-range end as `bad`
        let gH = list[i].hole;
        let bH = list[j].hole;
        if (jOk && !iOk) {
          gH = list[j].hole;
          bH = list[i].hole;
        } else if (!iOk && !jOk) {
          const dI = sourceDist.get(list[i].hole) ?? 9999;
          const dJ = sourceDist.get(list[j].hole) ?? 9999;
          if (dJ < dI) {
            gH = list[j].hole;
            bH = list[i].hole;
          }
        }
        if (!bestPair || p.edges.length < bestPair.hops) {
          bestPair = { good: gH, bad: bH, hops: p.edges.length };
        }
      }
    }
    if (bestPair) {
      splitComps.add(compRoot);
      const { causes, midHole } = buildSplitCauses(
        board,
        layout,
        chk,
        covMap,
        physAdj,
        bestPair.good,
        bestPair.bad,
        defaultFace,
      );
      splitCauses.push(...causes);
      if (midHole && !holeReadings.has(midHole) && exp.holeRows[midHole] && !splitNextPoint) {
        splitNextPoint = exp.holeRows[midHole];
      }
    }
  }

  // ---- Check 1b: Regulator output reads GOOD => regulator input MUST have power ----
  if (splitCauses.length === 0) {
    for (const reg of powerAnalysis.regulators) {
      if (!reg.inPinRef || !reg.outPinRef) continue;
      const outHole = chk.pinToNode.get(reg.outPinRef);
      const inHole = chk.pinToNode.get(reg.inPinRef);
      if (!outHole || !inHole || !parseHoleId(board, outHole) || !parseHoleId(board, inHole)) continue;
      // Check whether any measured hole on the regulator's output component reads GOOD (and > 0.5 V)
      const outList = byComp.get(chk.find(outHole)) ?? [];
      const outGood = outList.some(
        x => typeof x.val === 'number' && x.val > 0.5 && isReadingInRange(x.row, x.val),
      );
      if (!outGood) continue;
      // Check whether a measured hole on the regulator's input component reads LOW (below what the regulator needs)
      const inComp = chk.find(inHole);
      const inList = byComp.get(inComp) ?? [];
      const minIn = reg.outVolts + reg.drop - (0.15 + Math.abs(reg.outVolts + reg.drop) * 0.06);
      const badIn = inList.find(
        x => x.hole !== inHole && typeof x.val === 'number' && x.val < minIn && !isReadingInRange(x.row, x.val),
      );
      if (!badIn || holeReadings.has(inHole)) continue;
      splitComps.add(inComp);
      const { causes } = buildSplitCauses(board, layout, chk, covMap, physAdj, inHole, badIn.hole, defaultFace);
      splitCauses.push(...causes);
      if (!splitNextPoint && exp.holeRows[inHole]) {
        splitNextPoint = exp.holeRows[inHole];
      }
    }
  }

  // ---- Healthy shortcut when ALL measured holes are within tolerance and no split exists ----
  if (!anyOutOfRange && splitCauses.length === 0) {
    return {
      healthy: true,
      message: 'Your readings look right.',
      blindSpotsNote,
      causes: [],
      nextPoint: pickNextUnmeasured(null, new Map()),
      chipsNote: null,
      skippedParts: exp.skippedParts,
    };
  }

  // Prepare Perfwright search doc (with real neighbour blobs + 1-pin REG_* nets for unwired MCU rail outputs)
  const { doc, realByNetPair, pinKeyToSearchNet, searchNetToPinKey } = prepareFaultSearchDoc(
    board,
    layout,
    translated,
    exp,
    cat,
  );

  // Map hole readings -> Perfwright search net readings.
  // On a split component, pass the reading closest to expected so the isolated dead pad doesn't fool Perfwright into blaming an upstream switch!
  const pwReadings: Record<string, BenchReadingValue> = {};
  for (const [compRoot, list] of byComp) {
    const netName = list[0].row.netName;
    const searchNet = pinKeyToSearchNet.get(netName) ?? netName;
    if (splitComps.has(compRoot)) {
      const best = [...list].sort((a, b) => {
        const errA = typeof a.val === 'number' ? Math.abs(a.val - a.row.expectedMean) : 99;
        const errB = typeof b.val === 'number' ? Math.abs(b.val - b.row.expectedMean) : 99;
        return errA - errB;
      })[0];
      pwReadings[searchNet] = best.val;
    } else {
      pwReadings[searchNet] = list[0].val;
    }
  }

  // If a plain-connectivity split already explains ALL out-of-range readings (every other net & the good side of the split are in range),
  // return the split cause(s) directly — ranked first, no spurious upstream blame!
  const allOtherNetsHealthy = [...byComp.entries()].every(([compRoot, list]) => {
    if (splitComps.has(compRoot)) {
      return list.some(x => isReadingInRange(x.row, x.val)) || !list.every(x => holeReadings.has(x.hole));
    }
    return list.every(x => isReadingInRange(x.row, x.val));
  });
  if (splitCauses.length > 0 && allOtherNetsHealthy) {
    const topSplit = splitCauses.slice(0, 3);
    return {
      healthy: false,
      message: `Most likely ${topSplit.length === 1 ? 'cause' : 'causes'} from your readings:`,
      blindSpotsNote: null,
      causes: topSplit,
      nextPoint: splitNextPoint,
      chipsNote: null,
      skippedParts: exp.skippedParts,
    };
  }

  const faultList = pwFaults(doc, cat);
  const rawFaultDocs = faultList.map((f: any) => f.doc || doc);
  // Repair upstream bench.mjs bug where resistors on a named supply rail get value='NaN'
  // (bench.mjs splits simNetlist({ ...doc, parts: [p] }).text on ' ' without stripping a second '\nV ...' line).
  const faultDocs = faultList.map((f: any) => {
    if (!f.doc) return doc;
    const mRes = /^([A-Z]+\d+) is (ten times too big|ten times too small)/.exec(f.text);
    if (!mRes) return f.doc;
    const ref = mRes[1];
    const mult = mRes[2] === 'ten times too big' ? 10 : 0.1;
    const origPart = doc.parts.find(p => p.ref === ref);
    const faultPart = f.doc.parts.find((p: any) => p.ref === ref);
    if (!origPart || !faultPart || faultPart.value !== 'NaN') return f.doc;
    const repaired: PwDoc = structuredClone(f.doc);
    const baseOhms = parseValue(origPart.value ?? '', 1000);
    const rp = repaired.parts.find(p => p.ref === ref);
    if (rp) rp.value = String(baseOhms * mult);
    return repaired;
  });
  const runnerWrap = createPowerAwareRunner(wasmExports, board, translated, cat, opts, doc, faultDocs, rawFaultDocs);

  const gen = findFault(doc, cat, pwReadings, runnerWrap.run);
  let step = gen.next();
  while (!step.done) {
    yield step.value;
    step = gen.next();
  }
  const verdict = step.value;

  if (verdict.error) {
    if (splitCauses.length > 0) {
      return {
        healthy: false,
        message: `Most likely ${splitCauses.length === 1 ? 'cause' : 'causes'} from your readings:`,
        blindSpotsNote: null,
        causes: splitCauses.slice(0, 3),
        nextPoint: splitNextPoint,
        chipsNote: null,
        skippedParts: exp.skippedParts,
      };
    }
    return {
      healthy: false,
      message: 'Voltages cannot be checked on this board. It needs power and ground.',
      blindSpotsNote: null,
      causes: [],
      nextPoint: null,
      chipsNote: null,
      skippedParts: exp.skippedParts,
      error: verdict.error,
    };
  }

  // Build rowsBySearchNet so translateFaultGroup resolves both normal nets and injected REG_* nets
  const rowsBySearchNet = new Map<string, VoltageRow>(rowsByNet);
  for (const [pinKey, searchNet] of pinKeyToSearchNet) {
    const r = rowsByNet.get(pinKey);
    if (r) rowsBySearchNet.set(searchNet, r);
  }

  let pwCauses: FaultCause[] = [];
  if (verdict.healthy && anyOutOfRange && splitCauses.length === 0) {
    // bench.mjs returned healthy only because 0 < RMS < 0.05 while at least one reading IS outside tolerance!
    // Evaluate faults directly against pwReadings with no 0.05 floor so out-of-range readings are NEVER called healthy.
    const fbWrap = createPowerAwareRunner(wasmExports, board, translated, cat, opts, doc, faultDocs, rawFaultDocs);
    const good = expected(doc, cat, fbWrap.run);
    if (good) {
      const baseScore = pwMismatch(pwReadings, good.volts);
      const groups = new Map<string, { texts: string[]; refs: string[]; cells?: any; score: number }>();
      for (let i = 0; i < faultList.length; i++) {
        const f = faultList[i];
        const fNet = simNetlist(f.doc || doc, cat, {}, { mcu: true });
        const fText = f.dead
          ? fNet.text
              .split('\n')
              .map((l: string) => (l.startsWith(`V ${fNet.nodes[f.dead]} 0 `) ? `R ${fNet.nodes[f.dead]} 0 1` : l))
              .join('\n')
          : fNet.text;
        const s = fbWrap.run(fText, nodeCount(fNet), { dt: 1e-3, seconds: 2 });
        if (!s) continue;
        const volts: Record<string, MeasuredVoltage> = Object.fromEntries(
          Object.entries(fNet.nodes).map(([n, k]) => [n, s[k as number]]),
        );
        for (const [gone, keep] of Object.entries(f.alias || {})) volts[gone] = volts[keep as string];
        for (const n of Object.keys(good.volts)) volts[n] ??= { mean: 0, min: 0, max: 0, period: 0 };
        const sc = pwMismatch(pwReadings, volts);
        if (sc < baseScore) {
          const sig = Object.keys(good.volts)
            .map(n => (volts[n] ? `${volts[n].mean.toFixed(1)}/${(volts[n].max - volts[n].min).toFixed(0)}` : '-'))
            .join();
          const g = groups.get(sig);
          if (g) {
            g.texts.push(f.text);
            g.refs.push(...f.refs);
            g.score = Math.min(g.score, sc);
          } else {
            groups.set(sig, { texts: [f.text], refs: [...f.refs], cells: f.cells, score: sc });
          }
        }
      }
      const bestGroups = [...groups.values()]
        .sort((a, b) => a.score - b.score)
        .filter((g, _i, all) => g.score < all[0].score + 0.25)
        .slice(0, 3);
      pwCauses = bestGroups.map((g, i) =>
        translateFaultGroup(g, i, board, layout, chk, covMap, translated, realByNetPair, rowsBySearchNet, defaultFace),
      );
    }
  } else if (!verdict.healthy) {
    const rawFound: any[] = Array.isArray(verdict.found) ? verdict.found : [];
    pwCauses = rawFound
      .slice(0, 3)
      .map((g, i) =>
        translateFaultGroup(g, i, board, layout, chk, covMap, translated, realByNetPair, rowsBySearchNet, defaultFace),
      );
  }

  // Rank plain-connectivity split causes FIRST, followed by Perfwright causes (up to 3 total)
  const causes = [...splitCauses, ...pwCauses].slice(0, 3);

  // Mirror of regulator physics: if a regulator's input net reads good (>= outVolts + drop)
  // while its output pin reads dead/low and no cause matched (Perfwright skips chip power pins),
  // name the regulator's own input and output joints directly.
  if (causes.length === 0) {
    for (const reg of powerAnalysis.regulators) {
      if (!reg.inPinRef || !reg.outPinRef) continue;
      const inHole = chk.pinToNode.get(reg.inPinRef);
      const outHole = chk.pinToNode.get(reg.outPinRef);
      if (!inHole || !outHole || !parseHoleId(board, inHole) || !parseHoleId(board, outHole)) continue;
      const inList = byComp.get(chk.find(inHole)) ?? [];
      const outList = byComp.get(chk.find(outHole)) ?? [];
      const minIn = reg.outVolts + reg.drop - (0.15 + Math.abs(reg.outVolts + reg.drop) * 0.06);
      const inHasPower = inList.some(x => typeof x.val === 'number' && x.val >= minIn);
      const outDead = outList.some(x => typeof x.val === 'number' && !isReadingInRange(x.row, x.val) && x.val < reg.outVolts * 0.5);
      if (!inHasPower || !outDead) continue;
      const inInfo = formatProbeLabel(board, chk, inHole);
      const outInfo = formatProbeLabel(board, chk, outHole);
      const regCands: FaultCandidate[] = [
        {
          kind: 'open-joint',
          holes: [inHole],
          partIds: inInfo.partId ? [inInfo.partId] : [],
          wireIds: [],
          line: `Bad joint at ${inHole} (${inInfo.label})`,
        },
        {
          kind: 'open-joint',
          holes: [outHole],
          partIds: outInfo.partId ? [outInfo.partId] : [],
          wireIds: [],
          line: `Bad joint at ${outHole} (${outInfo.label})`,
        },
      ];
      causes.push(finalizeCause(`cause:reg:${inHole}:${outHole}`, regCands, defaultFace, 0));
      break;
    }
  }
  const chipsList = verdict.chips ?? chipSupplies(doc, cat);
  const chipsNote = translateChipSuppliesNote(board, layout, chk, covMap, translated, chipsList);

  // Next suggested point priority:
  // 1. Midpoint / regulator-input for a split wire
  // 2. Another reachable joint on the SAME wire run of any wrong-reading net (nearest to source first)
  // 3. Perfwright's best separating unmeasured net
  // 4. First unmeasured row
  const goodSupplyRoots = new Set<string>();
  let measuredNonSupply = 0;
  let deadNonSupply = 0;
  for (const [compRoot, list] of byComp) {
    const isSup = list[0].row.isSupply;
    if (isSup && list.every(x => isReadingInRange(x.row, x.val))) {
      goodSupplyRoots.add(compRoot);
    } else if (!isSup && list[0].row.expectedMean > 0.5) {
      measuredNonSupply++;
      if (list.every(x => typeof x.val === 'number' && Math.abs(x.val) < 0.2)) deadNonSupply++;
    }
  }
  const allNonSupplyDead = measuredNonSupply >= 2 && deadNonSupply === measuredNonSupply;

  const nextPoint =
    splitNextPoint ??
    pickSameWireNext(wrongCompRoots, goodSupplyRoots, allNonSupplyDead) ??
    pickNextUnmeasured(verdict.next ?? null, searchNetToPinKey);

  return {
    healthy: false,
    message:
      causes.length > 0
        ? `Most likely ${causes.length === 1 ? 'cause' : 'causes'} from your readings:`
        : 'No single fault matched these readings closely. Take one more reading or check power and ground joints.',
    blindSpotsNote: null,
    causes,
    nextPoint,
    chipsNote,
    skippedParts: exp.skippedParts,
  };
}
