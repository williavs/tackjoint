// Static + live fault detection using Perfwright's limits.mjs, explain.mjs, cause.mjs, and erc.
import { checkLayout } from '../core/check.ts';
import type { Board, Layout } from '../core/types.ts';
import { boardOf } from '../third_party/perfwright/core/boards.mjs';
import { causeOf } from '../third_party/perfwright/core/cause.mjs';
import { erc } from '../third_party/perfwright/core/checks.mjs';
import { type PwCatalog, netMap } from '../third_party/perfwright/core/doc.mjs';
import { explain } from '../third_party/perfwright/core/explain.mjs';
import { pinLimits } from '../third_party/perfwright/core/limits.mjs';
import { fmtOhm, isGround, isSupply, ledVolts, nearestE12, railVolts } from '../third_party/perfwright/core/names.mjs';
import type { ToSimDocResult } from './doc.ts';
import type { SimFault, SimFaultSeverity } from './engine.ts';

const SWITCH_ID_RE = /^(tact-|slide-spdt|toggle-spdt|ss-12d00|dipsw-|relay-|srd-)/;

const PRIORITY: Record<string, number> = {
  'program-crash': 100,
  'supply-short': 95,
  'diode-across-supply': 92,
  'led-burnout': 88,
  'pin-overvoltage': 85,
  'reversed-polarity': 82,
  'pin-overload': 78,
  'led-without-resistor': 75,
  'resistor-overload': 72,
  'cap-overvoltage': 70,
  'supply-pin-open': 65,
  'no-power': 60,
  'pins-overload': 55,
  'no-supply-source': 45,
};

function priorityOf(f: SimFault): number {
  const base = PRIORITY[f.code] ?? 30;
  const sevBoost = f.severity === 'critical' ? 10 : f.severity === 'error' ? 5 : 0;
  return base + sevBoost;
}

function replaceRefsWithLabels(msg: string, board: Board, translated: ToSimDocResult): string {
  // Replace Perfwright refs (e.g. "M1.16", "D1", "R1") with our readable part labels
  let out = msg;
  const entries = Object.entries(translated.refToPartId).sort((a, b) => b[0].length - a[0].length);
  for (const [ref, partId] of entries) {
    const label = board.parts[partId]?.label ?? partId;
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${escaped}\\.(\\d+)\\b`, 'g'), label);
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'g'), label);
  }
  return out;
}

function holesForParts(board: Board, layout: Layout, partIds: string[]): { holes: string[]; pins: string[] } {
  const chk = checkLayout(board, layout);
  const holes = new Set<string>();
  const pins = new Set<string>();
  for (const pid of partIds) {
    const part = board.parts[pid];
    if (!part) continue;
    const pNames = part.kind === 'onboard' ? part.pins.map(([, , n]) => n) : part.pins;
    for (const pn of pNames) {
      const ref = `${pid}.${pn}`;
      const node = chk.pinToNode.get(ref);
      if (node && !node.includes('.')) holes.add(node);
      pins.add(ref);
    }
  }
  return { holes: [...holes], pins: [...pins] };
}

function hasSwitchInCircuit(translated: ToSimDocResult): boolean {
  return translated.doc.parts.some(p => SWITCH_ID_RE.test(p.id));
}

function titleForCode(code: string, partLabel: string | null): string {
  const who = partLabel || 'Part';
  switch (code) {
    case 'supply-short':
      return 'Short between power and ground';
    case 'diode-across-supply':
      return `${who} shorts power to ground`;
    case 'reversed-polarity':
      return `${who} is backwards`;
    case 'pin-overvoltage':
      return `Voltage is too high on ${who}`;
    case 'pin-overload':
      return `${who} draws too much current`;
    case 'pins-overload':
      return `${who} pins draw too much together`;
    case 'led-without-resistor':
      return `${who} has no resistor`;
    case 'resistor-overload':
      return `${who} gets too hot`;
    case 'cap-overvoltage':
      return `Voltage is too high for ${who}`;
    case 'supply-pin-open':
      return `${who} has no power or ground`;
    case 'no-supply-source':
      return `${who} has no power source`;
    default:
      return `${who} has a wiring problem`;
  }
}

/**
 * Compute static electrical faults using Perfwright's limits.mjs, explain.mjs, cause.mjs and erc.
 * Deliberately excludes review.mjs score, mcuPinCheck, and no-supply-source when a switch is in the way.
 */
export function staticSimFaults(
  board: Board,
  layout: Layout,
  translated: ToSimDocResult,
  cat: PwCatalog,
): SimFault[] {
  const faults: SimFault[] = [];
  const doc = translated.doc;
  const nm = netMap(doc);
  const chk = checkLayout(board, layout);

  // 1. Direct supply-to-ground short on any real wired group
  for (const [netName, pinRefs] of Object.entries(translated.netPins)) {
    if (pinRefs.length < 2) continue;
    let hasSup = false;
    let hasGnd = false;
    const involvedParts = new Set<string>();
    const supNames = new Set<string>();
    for (const pr of pinRefs) {
      const dot = pr.indexOf('.');
      const pid = pr.slice(0, dot);
      const pn = pr.slice(dot + 1);
      const rep = translated.parts[pid];
      const def = rep?.matchedId ? cat.get(rep.matchedId) : undefined;
      const pwNum = rep?.pinMap[pn];
      const pwPin = pwNum !== undefined ? def?.pins.find(q => q.n === pwNum) : undefined;
      const role = pwPin?.role ?? '';
      const name = pwPin?.name ?? pn;
      if (role === 'ground' || isGround(name)) {
        hasGnd = true;
        involvedParts.add(pid);
      } else if (
        role === 'power-out' ||
        role === 'power-io' ||
        (def?.cat === 'board' && /^(5V|3V3|3\.3V|VBUS|VCC)$/i.test(name)) ||
        (def?.cat === 'power' && name === '+')
      ) {
        hasSup = true;
        involvedParts.add(pid);
        supNames.add(name);
      }
    }
    if (hasSup && hasGnd) {
      const pIds = [...involvedParts];
      const loc = holesForParts(board, layout, pIds);
      faults.push({
        id: `supply-short:${netName}`,
        severity: 'critical',
        code: 'supply-short',
        partId: pIds[0] ?? null,
        partIds: pIds,
        title: 'Short between power and ground',
        detail: `${[...supNames].join(' / ')} is wired straight to GND. Remove the wire joining them before powering the board.`,
        holes: loc.holes,
        pins: pinRefs.slice(),
      });
    }
  }

  // 2. Perfwright erc + pinLimits (filtered as instructed)
  const switchPresent = hasSwitchInCircuit(translated);
  const rawFindings = [...erc(doc, cat), ...pinLimits(doc, cat, nm)];
  const ALLOWED_CODES = new Set([
    'diode-across-supply',
    'reversed-polarity',
    'pin-overvoltage',
    'pin-overload',
    'pins-overload',
    'led-without-resistor',
    'resistor-overload',
    'cap-overvoltage',
    'supply-pin-open',
    'no-supply-source',
  ]);

  for (let i = 0; i < rawFindings.length; i++) {
    const f = rawFindings[i];
    if (!ALLOWED_CODES.has(f.code)) continue;
    // Skip no-supply-source when a switch is in the way (known false positive on switched rails)
    if (f.code === 'no-supply-source' && switchPresent) continue;

    const cause = causeOf(doc, cat, f);
    const allRefs: string[] = [...new Set([...(f.refs ?? []), ...(cause?.refs ?? [])])];
    const partIds = allRefs.map(r => translated.refToPartId[r]).filter((x): x is string => Boolean(x));
    // Prefer the load/victim part over the MCU for pin-overload so the user sees "LED 5 mm"
    let primaryPartId = partIds[0] ?? null;
    if ((f.code === 'pin-overload' || f.code === 'led-without-resistor') && partIds.length > 1) {
      const nonMcu = partIds.find(pid => {
        const mid = translated.parts[pid]?.matchedId;
        return !mid || !boardOf(mid);
      });
      if (nonMcu) primaryPartId = nonMcu;
    }

    const primaryLabel = primaryPartId ? (board.parts[primaryPartId]?.label ?? primaryPartId) : null;
    const loc = holesForParts(board, layout, primaryPartId ? [primaryPartId] : partIds);

    // Map any Perfwright pins from causeOf to our pinRefs
    const pinRefs = new Set<string>(loc.pins);
    for (const cp of cause?.pins ?? []) {
      const [ref, numStr] = String(cp.id ?? '').split('.');
      const pid = translated.refToPartId[ref];
      if (!pid) continue;
      const rep = translated.parts[pid];
      for (const [ourPin, pwNum] of Object.entries(rep?.pinMap ?? {})) {
        if (String(pwNum) === numStr) {
          const pr = `${pid}.${ourPin}`;
          pinRefs.add(pr);
          const n = chk.pinToNode.get(pr);
          if (n && !n.includes('.') && !loc.holes.includes(n)) loc.holes.push(n);
        }
      }
    }

    // Use explain() context if helpful, plus cleaned Perfwright message
    let detail = replaceRefsWithLabels(f.msg || '', board, translated).trim();
    if (detail && !/[.!?]$/.test(detail)) detail += '.';
    if (primaryPartId && translated.partIdToRef[primaryPartId] && f.code === 'supply-pin-open') {
      const ex = explain(doc, cat, translated.partIdToRef[primaryPartId]);
      if (ex) detail = `${detail} ${replaceRefsWithLabels(ex, board, translated)}`;
    }

    const severity: SimFaultSeverity =
      f.code === 'diode-across-supply' || f.code === 'pin-overvoltage' || f.code === 'reversed-polarity'
        ? 'critical'
        : f.sev === 'error'
          ? 'error'
          : 'warning';

    faults.push({
      id: `${f.code}:${primaryPartId ?? i}`,
      severity,
      code: f.code,
      partId: primaryPartId,
      partIds,
      title: titleForCode(f.code, primaryLabel),
      detail: detail.charAt(0).toUpperCase() + detail.slice(1),
      holes: loc.holes,
      pins: [...pinRefs],
      burned: f.code === 'led-without-resistor' ? false : undefined,
    });
  }

  return sortFaults(faults);
}

export interface LiveFaultInput {
  board: Board;
  layout: Layout;
  translated: ToSimDocResult;
  cat: PwCatalog;
  partCurrentMa: Record<string, number>;
  mcuPinCurrentMa: Record<string, { codePin: string; mA: number; limitMa: number; highV: number }>;
  unpoweredDevices: { partId: string; reason: string }[];
  mcuPowerFault?: SimFault | null;
  crashed?: { message: string; line?: number };
  burnedParts: Set<string>;
}

/**
 * Combine static faults with live runtime faults (burnout, over-current, unpowered devices, program crash).
 * Mutates `burnedParts` to record parts that drew destructive current so they keep a burn mark until restart.
 */
export function combineFaults(staticList: SimFault[], live: LiveFaultInput): SimFault[] {
  const out: SimFault[] = [...staticList];
  const { board, layout, translated, cat, partCurrentMa, mcuPinCurrentMa, unpoweredDevices, mcuPowerFault, crashed, burnedParts } = live;

  // 0. Unpowered microcontroller (not a burn fault; suppresses duplicate static no-supply-source / supply-pin-open for the same MCU)
  if (mcuPowerFault) {
    out.push(mcuPowerFault);
  }

  // 1. Program crash
  if (crashed) {
    const mcuId = Object.entries(translated.parts).find(([, r]) => r.matchedId && boardOf(r.matchedId))?.[0] ?? null;
    const loc = mcuId ? holesForParts(board, layout, [mcuId]) : { holes: [], pins: [] };
    out.push({
      id: 'program-crash',
      severity: 'critical',
      code: 'program-crash',
      partId: mcuId,
      partIds: mcuId ? [mcuId] : [],
      title: crashed.line ? `Program stopped at line ${crashed.line}` : 'Program stopped',
      detail: crashed.message,
      holes: loc.holes,
      pins: loc.pins,
      line: crashed.line,
    });
  }

  // 2. Live LED over-current / burnout (> 25 mA on a standard LED)
  const burnedNow = new Set<string>();
  const nm = netMap(translated.doc);
  for (const [partId, rep] of Object.entries(translated.parts)) {
    if (!rep.matchedId || !rep.ref) continue;
    const def = cat.get(rep.matchedId);
    if (!def || def.cat !== 'led') continue;
    const mA = Math.abs(partCurrentMa[partId] ?? 0);
    if (mA <= 25) continue;

    burnedParts.add(partId);
    burnedNow.add(partId);
    const part = board.parts[partId];
    const label = part?.label ?? partId;
    const loc = holesForParts(board, layout, [partId]);

    // Find driving MCU pin if any
    let pinText = '';
    let limitText = '';
    let highV = 5;
    let pinOhms = 25;
    for (const q of def.pins) {
      const net = nm.get(`${rep.ref}.${q.n}`);
      if (!net) continue;
      for (const p of translated.doc.parts) {
        const spec = boardOf(p.id);
        if (!spec) continue;
        const mDef = cat.get(p.id);
        if (!mDef) continue;
        for (const mp of mDef.pins) {
          if (nm.get(`${p.ref}.${mp.n}`) === net && spec.io.test(mp.name)) {
            pinText = ` from ${mp.name}`;
            limitText = `The pin gives ${spec.each ?? 20} mA at most. `;
            highV = spec.high;
            pinOhms = spec.ohms;
          }
        }
      }
      const rv = railVolts(net);
      if (!pinText && rv && rv > 0) highV = rv;
    }

    const vf = ledVolts(`${rep.value ?? ''} ${def.name}`);
    const targetMa = Math.min(15, highV <= 3.5 ? 10 : 15);
    const recOhms = fmtOhm(nearestE12(Math.max(47, (Math.max(0.5, highV - vf) / (targetMa / 1000)) - pinOhms), true));

    out.push({
      id: `led-burnout:${partId}`,
      severity: 'critical',
      code: 'led-burnout',
      partId,
      partIds: [partId],
      title: `${label} is burning out`,
      detail: `It draws ${Math.round(mA)} mA${pinText}. ${limitText}Add a resistor of about ${recOhms} ohm.`,
      holes: loc.holes,
      pins: loc.pins,
      burned: true,
    });
  }

  // 3. Live MCU pin over-current (not already covered by an LED burnout)
  for (const [, info] of Object.entries(mcuPinCurrentMa)) {
    if (info.mA <= info.limitMa * 1.15) continue;
    const mcuId = Object.entries(translated.parts).find(([, r]) => r.matchedId && boardOf(r.matchedId))?.[0] ?? null;
    if (burnedNow.size > 0) continue; // LED burnout message is clearer
    const label = mcuId ? (board.parts[mcuId]?.label ?? mcuId) : 'Controller';
    const loc = mcuId ? holesForParts(board, layout, [mcuId]) : { holes: [], pins: [] };
    out.push({
      id: `pin-overload-live:${info.codePin}`,
      severity: 'critical',
      code: 'pin-overload',
      partId: mcuId,
      partIds: mcuId ? [mcuId] : [],
      title: `Pin ${info.codePin} draws too much current`,
      detail: `${label} pin ${info.codePin} gives ${Math.round(info.mA)} mA, above its ${info.limitMa} mA limit. Add a resistor or use a transistor.`,
      holes: loc.holes,
      pins: loc.pins,
    });
  }

  // 4. Live unpowered peripherals (chip/screen without power or ground)
  for (const dev of unpoweredDevices) {
    const label = board.parts[dev.partId]?.label ?? dev.partId;
    const loc = holesForParts(board, layout, [dev.partId]);
    out.push({
      id: `no-power:${dev.partId}`,
      severity: 'error',
      code: 'no-power',
      partId: dev.partId,
      partIds: [dev.partId],
      title: `${label} has no power`,
      detail: `${label} ${dev.reason}. Wire its VCC and GND pins to power and ground.`,
      holes: loc.holes,
      pins: loc.pins,
    });
  }

  // Deduplicate: if a part has live led-burnout, drop static pin-overload / led-without-resistor for that same part;
  // if the MCU has no power, drop duplicate static no-supply-source / supply-pin-open for that MCU.
  const filtered = out.filter(f => {
    if (f.code === 'led-burnout') return true;
    if ((f.code === 'pin-overload' || f.code === 'led-without-resistor') && f.partId && burnedNow.has(f.partId)) {
      return false;
    }
    if (
      mcuPowerFault &&
      (f.code === 'no-supply-source' || f.code === 'supply-pin-open') &&
      (f.partId === mcuPowerFault.partId || (mcuPowerFault.partId !== null && f.partIds.includes(mcuPowerFault.partId)))
    ) {
      return false;
    }
    return true;
  });

  // Deduplicate by id
  const seen = new Set<string>();
  const uniq: SimFault[] = [];
  for (const f of sortFaults(filtered)) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    uniq.push(f);
  }
  return uniq;
}

export function sortFaults(list: SimFault[]): SimFault[] {
  return [...list].sort((a, b) => priorityOf(b) - priorityOf(a));
}
