// "Plan it for me": Perfwright's complete() proposes the connections for every part it knows, in project order
// (as Perfwright itself runs complete() on each drop, smart.mjs:453). This file makes no electrical
// decision: it translates our board to the engine, calls it, translates the result back and reports.
import { padsOwner } from '../core/extras.ts';
import type { Project } from '../core/project.ts';
import { type ShelfFile, addShelfPart } from '../core/shelf.ts';
import type { Board, Layout } from '../core/types.ts';
import { boardOf, codeName } from '../third_party/perfwright/core/boards.mjs';
import { erc } from '../third_party/perfwright/core/checks.mjs';
import type { PwCatalog, PwDoc } from '../third_party/perfwright/core/doc.mjs';
import { isHookedUp } from '../third_party/perfwright/core/hookup.mjs';
import { busPin } from '../third_party/perfwright/core/i2c.mjs';
import { fmtF, fmtOhm, isResistor, parseValue } from '../third_party/perfwright/core/names.mjs';
import { mcuPinCheck } from '../third_party/perfwright/core/review.mjs';
import { complete } from '../third_party/perfwright/core/smart.mjs';
// Shelf controllers not matched verbatim to an engine board, checked against maker sources: an entry needs a maker
// source and holds only when logic voltage equals the engine entry's and every engine supply pin exists under the same printed name with the same meaning.
import checkedBoardsJson from './checkedBoards.json' with { type: 'json' };
import { toHookupDoc } from './hookupDoc.ts';
import startupPinsJson from './startupPins.json' with { type: 'json' };

type CheckedBoard = { engineId: string; logicV: number; pinNames?: Record<string, string>; supply: Record<string, string>; sources: string[]; note: string };
const CHECKED_BOARDS: Record<string, CheckedBoard> = checkedBoardsJson;
type StartupPin = { kind: 'boot' | 'usb' | 'serial'; does: string; quote: string; source: string };
type StartupFamily = { source: string; quote: string; pins: Record<string, StartupPin> };
const STARTUP_PINS: Record<string, StartupFamily> = startupPinsJson as Record<string, StartupFamily>;

export function chipFamily(id: string): string | null {
  if (/^esp32-dev/.test(id)) return 'esp32';
  const em = /esp32-?(s2|s3|c2|c3|c5|c61|c6|h2|p4)\b/.exec(id);
  if (em) return `esp32-${em[1]}`;
  if (/^(nodemcu|wemos-d1)/.test(id)) return 'esp8266';
  if (/^rpi-pico-2/.test(id)) return 'rp2350';
  if (/^(rpi-pico|seeed-xiao-rp2040)/.test(id)) return 'rp2040';
  if (/^rpi-(?!pico)/.test(id)) return 'rpi-gpio';
  if (/^(arduino-(nano|uno)|atmega328p|(sparkfun-)?pro-mini)$/.test(id)) return 'atmega328p';
  if (id === 'attiny85') return 'attiny85';
  if (/^(sparkfun-)?pro-micro$/.test(id)) return 'atmega32u4';
  return null;
}

export interface Plan {
  connections: { name: string; pins: string[]; why: string[]; joins?: true; rail?: true }[]; // pins: "partId.pin", or "+R1.1" for a part the engine adds; rail: the engine named it GND, 3V3 or VCC
  helpers: { id: string; engineId: string; value: string; for: string }[];
  untouched: { partId: string; reason: string }[];
  open: { partId: string; pins: string[] }[]; // pins of a planned part that the plan leaves unconnected
  reused: { partId: string; engineId: string; value: string; for: string }[]; // the user's own parts used as helpers
  warnings: string[]; // the engine's own check (errors and warnings) and pins already on a connection the user made
  controllers: string[];
  notes: string[];
  refused?: string;
}
const SKIPPED = ['passive', 'connector', 'regulator', 'power', 'transistor', 'mosfet', 'diode', 'switch']; // smart.mjs:214
// Placement-only check codes from checks.mjs (and breadboard.mjs via drc); a hook-up plan has no board placement.
const PLACEMENT_CODES = new Set([
  'pin-off-board', 'shared-hole', 'body-overhang', 'too-tall', 'body-overlap', 'hot-neighbour',
  'mount-off-board', 'mount-blocked', 'copper-off-board', 'mount-copper', 'mount-wire',
  'trace-short', 'strip-short', 'unrouted', 'net-short', 'missing-lead', 'pad-under-part',
  'no-hole', 'solder-on-breadboard', 'hole-taken', 'wire-under-part', 'bread-short', 'decoupling-far',
]);
// Engine helper id -> shelf part id (all four ids smart.mjs can add; res-quarter & cap-disc from doc.ts SOURCE_EXACT).
export const HELPER_SHELF: Record<string, string> = { 'res-quarter': 'kc-r-axial-din0207-l6-3m', 'cap-disc': 'kc-c-disc-d5-0mm-w2-5mm', 'pot-trimmer-3296': 'kc-bourns-3296w-vertical', 'hdr-1x2': 'kc-1x02-p2-54mm-vertical' };
const helperShelfId = (id: string, shelf?: ShelfFile) => { const sid = HELPER_SHELF[id] ?? (shelf?.parts.some(e => e.id === `pw-${id}`) ? `pw-${id}` : undefined); return sid && (!shelf || shelf.parts.some(e => e.id === sid)) ? sid : undefined; };
// Mirrors smart.mjs:160-163 for which controller pin carries each supply rail (checked against complete() in tests).
export const railOfPin = (boardId: string, q: { name: string; role: string }): 'GND' | '3V3' | 'VCC' | null =>
  q.role === 'ground' ? 'GND' : q.name === '3V3' ? '3V3' : q.name === '5V' || q.name === 'VBUS' || (q.name === 'VIN' && boardOf(boardId)?.esp) ? 'VCC' : null;
const valOf = (s?: string) => parseValue(s?.replace(/μ/g, 'µ').replace(/(\d)r(\d)/g, '$1R$2'), -1);
const sameVal = (a?: string, b?: string) => { const x = valOf(a), y = valOf(b); return x > 0 && y > 0 && Math.abs(x - y) <= 1e-6 * Math.max(x, y); };
export const fmtVal = (id: string, v: string) => { const x = valOf(v); return x <= 0 ? v : /^cap-/.test(id) ? fmtF(x).replace(/([pnu])$/, ' $1F') : isResistor(id) || /^pot-/.test(id) ? fmtOhm(x).replace(/([kMG])?$/, (_, u) => (u ? ` ${u}Ω` : ' Ω')) : v; };
export const kindOf = (id: string, n?: string) => (isResistor(id) ? 'resistor' : /^cap-/.test(id) ? 'capacitor' : /^pot-/.test(id) ? 'trimmer' : n?.toLowerCase() ?? 'part');

/** A part's label, with its id in brackets when another part has the same label. */
export const partLabel = (b: { parts: Record<string, { label: string }> }, id: string) => {
  const l = b.parts[id]?.label ?? id;
  return Object.entries(b.parts).some(([k, x]) => k !== id && x.label === l) ? `${l} (${id})` : l;
};

export function planHookup(board: Board, env: { layout: Layout; cat: PwCatalog; shelf?: ShelfFile }): Plan {
  const pinNamesByPart: Record<string, Record<string, string>> = {};
  for (const [id, pt] of Object.entries(board.parts)) if (pt.source && Object.hasOwn(CHECKED_BOARDS, pt.source) && CHECKED_BOARDS[pt.source].pinNames) pinNamesByPart[id] = CHECKED_BOARDS[pt.source].pinNames!;
  const sim = toHookupDoc(board, env.layout, env.cat, pinNamesByPart), availCat = sim.cat, cat = sim.fullCat, partIds = Object.keys(board.parts);
  const toPw = new Map<string, string>(), toOurs = new Map<string, string>();
  for (const id of partIds) {
    const r = sim.parts[id], ref = r?.ref ?? sim.partIdToRef[padsOwner(board, id) ?? ''], pns = pinNamesByPart[id];
    if (r && ref) for (const [pin, n] of Object.entries(r.pinMap)) {
      toPw.set(`${id}.${pin}`, `${ref}.${n}`);
      if (!toOurs.has(`${ref}.${n}`) || (r.ref && !toOurs.get(`${ref}.${n}`)!.startsWith(`${id}.`)) || (pns && Object.values(pns).includes(pin))) toOurs.set(`${ref}.${n}`, `${id}.${pin}`);
    }
  }
  let doc: PwDoc = structuredClone(sim.doc);
  // Canonicalise pre-existing nets so output is independent of layout.placed / board.nets key insertion order.
  doc.nets = doc.nets.map(n => ({ ...n, pins: [...n.pins].sort() })).sort((a, b) => a.name.localeCompare(b.name));
  const ctrls = doc.parts.filter(p => cat.get(p.id)!.cat === 'board' || boardOf(p.id)), brainPart = doc.parts.find(p => cat.get(p.id)!.cat === 'board');
  const ctrlPart = brainPart ?? ctrls[0], ctrlId = ctrlPart ? sim.refToPartId[ctrlPart.ref] : undefined;
  const ctrlRep = ctrlId ? sim.parts[ctrlId] : undefined, ctrlSrc = ctrlId ? board.parts[ctrlId]?.source : undefined;
  const checked = ctrlSrc && Object.hasOwn(CHECKED_BOARDS, ctrlSrc) && CHECKED_BOARDS[ctrlSrc].engineId === ctrlRep?.matchedId ? CHECKED_BOARDS[ctrlSrc] : undefined;
  if (ctrlPart && !ctrlRep?.exact && !checked)
    return { connections: [], helpers: [], untouched: [], open: [], reused: [], warnings: [], controllers: [], notes: [], refused: `${partLabel(board, ctrlId!)} is not a board the plan knows.` };
  const brain = brainPart && boardOf(brainPart.id), userPinNet = new Map<string, string>(), boardNetParts = new Set<string>();
  const usedNames = new Set(Object.keys(board.nets)), railAlias = new Map<string, string>(), locked = new Set<string>();
  for (const name of Object.keys(board.nets).sort()) for (const p of board.nets[name]) { userPinNet.set(p, name); boardNetParts.add(p.slice(0, p.indexOf('.'))); }
  for (const n of doc.nets) { const u = n.pins.map(p => userPinNet.get(toOurs.get(p) ?? '')).find(Boolean); if (/^(GND|3V3|VCC|SDA|SCL)$/.test(n.name)) { if (u) railAlias.set(n.name, u); } else locked.add(n.name); }
  const netRail = (pw: string, netName: string, netPins: string[]): string | null => {
    const q = brainPart && pw.startsWith(`${brainPart.ref}.`) ? cat.get(brainPart.id)!.pins.find(x => String(x.n) === pw.slice(brainPart.ref.length + 1)) : undefined;
    if (!q || !brainPart) return null;
    const r = railOfPin(brainPart.id, q); if (r) return r;
    const cn = codeName(brainPart.id, q.name), b = cn === brain?.bus.SDA ? 'SDA' : cn === brain?.bus.SCL ? 'SCL' : null;
    const isBus = (o: string) => { const [rf, pn] = o.split('.'), pt = doc.parts.find(x => x.ref === rf), df = pt && cat.get(pt.id), q2 = df?.pins.find(x => String(x.n) === pn); return !!q2 && busPin(df, q2.name) === b; };
    return b && (netName.toUpperCase() === b || netPins.some(o => o !== pw && isBus(o))) ? b : null;
  };
  // Seed user nets: shared rails/I2C buses alias onto engine rail names so new parts join them; signal nets stay locked.
  for (const name of Object.keys(board.nets).sort()) {
    const taken = new Set(doc.nets.flatMap(n => n.pins));
    const free = [...new Set(board.nets[name].map(p => toPw.get(p)).filter((p): p is string => !!p && !taken.has(p)))].sort();
    if (!free.length) continue;
    const rails = [...new Set(free.map(p => netRail(p, name, free)).filter((x): x is string => !!x))];
    const pins = free.length > 1 ? free : [...free, `__u:${name}`]; // pad 1-pin nets so smart.mjs:345 keeps them
    if (rails.length === 1 && !doc.nets.some(n => n.name === rails[0])) { doc.nets.push({ name: rails[0], pins }); railAlias.set(rails[0], name); }
    else { const dn = `declared:${name}`; doc.nets.push({ name: dn, pins }); locked.add(dn); }
  }
  doc.board = { ...doc.board, cols: Math.max(doc.board.cols, 120), rows: Math.max(doc.board.rows, 80) };
  const start = structuredClone(doc), startPins = new Set(start.nets.flatMap(n => n.pins));
  const why = new Map<string, Set<string>>(), notes: string[] = checked?.note && ctrlId ? [`${partLabel(board, ctrlId)}: ${checked.note}`] : [], untouched: Plan['untouched'] = [];
  const openOut: Plan['open'] = [], reusedOut: Plan['reused'] = [], warnings: string[] = [];
  const addedNotes: { id: string; ref: string; text: string }[] = [], reused = new Map<string, { partId: string; ref: string }>();
  const said = (ref: string) => reused.get(ref)?.partId ?? sim.refToPartId[ref] ?? `+${ref}`;
  const nm = (ref: string) => { const id = said(ref), h = id.startsWith('+') && doc.parts.find(x => x.ref === ref); return h ? `the new ${kindOf(h.id, cat.get(h.id)?.name)}` : partLabel(board, id); };
  const pinText = (p: string) => { const i = p.indexOf('.'), id = p.slice(0, i); return `${id.startsWith('+') ? nm(id.slice(1)) : partLabel(board, id)} ${p.slice(i + 1)}`; };
  const back = (p: string) => { const i = p.indexOf('.'), r = reused.get(p.slice(0, i)); return r ? toOurs.get(`${r.ref}.${p.slice(i + 1)}`)! : (toOurs.get(p) ?? `+${p}`); };
  if (ctrls.length > 1) notes.push(`${ctrls.length} controllers: the plan is for ${brainPart ? nm(brainPart.ref) : 'none of them'} only`);
  const rail = brain && (brain.high < 5 ? '3V3' : '5V'), has = (c: PwCatalog) => c.get(brainPart!.id)!.pins.some(q => q.name === rail);
  const stranger = rail && has(env.cat) && !has(availCat) ? `Your controller has no ${rail} pin; it may be another board.` : '';
  const userNameOf = (ln: string, ps: string[]) => (ln.startsWith('declared:') ? ln.slice(9) : (ps.map(p => userPinNet.get(back(p))).find(Boolean) ?? ln));
  const plannedIds: string[] = [];
  for (const id of partIds) {
    const r = sim.parts[id], def = r?.matchedId ? cat.get(r.matchedId) : undefined;
    if (!r?.ref || !def) { if (!padsOwner(board, id) || !Object.keys(r?.pinMap ?? {}).length) untouched.push({ partId: id, reason: 'Not on the list of known parts.' }); continue; }
    if (ctrls.some(c => c.ref === r.ref)) { if (r.ref !== brainPart?.ref) untouched.push({ partId: id, reason: 'The plan is for the other controller.' }); continue; }
    if (!brainPart || stranger) { untouched.push({ partId: id, reason: stranger || 'No controller the plan knows is on the board.' }); continue; }
    const prev = doc, was = new Set(doc.nets.flatMap(n => n.pins)), res = complete(doc, cat, r.ref), next = res.doc as PwDoc;
    // complete() assumes an unwired drop; if this part already has pins wired and complete() adds none of its pins (ignoring orphan buses), leave it alone.
    const addedReal = next.nets.some(n => !(/^(SDA|SCL)$/.test(n.name) && !n.pins.some(p => p.startsWith(`${brainPart.ref}.`))) && n.pins.some(p => !was.has(p) && p.startsWith(`${r.ref}.`)));
    if ([...was].some(p => p.startsWith(`${r.ref}.`)) && !addedReal) continue;
    const broken = [...locked].filter(ln => JSON.stringify(next.nets.find(n => n.name === ln)?.pins) !== JSON.stringify(doc.nets.find(n => n.name === ln)?.pins));
    if (broken.length) {
      for (const ln of broken) { const orig = doc.nets.find(n => n.name === ln)!.pins.filter(p => !p.startsWith('__u:')); warnings.push(`${pinText(back(orig.find(p => p.startsWith(`${r.ref}.`)) ?? orig[0]))} is already on your connection ${userNameOf(ln, orig)}; the plan wanted it for ${partLabel(board, id)}.`); }
      untouched.push({ partId: id, reason: 'Would change a connection you made.' }); continue;
    }
    const pinName = (p: string) => { const [ref, n] = p.split('.'); return `${nm(ref)} ${cat.get(next.parts.find(x => x.ref === ref)!.id)!.pins.find(q => String(q.n) === n)!.name}`; };
    const lacks = next.nets.flatMap(n => n.pins).filter(p => !was.has(p) && sim.refToPartId[p.split('.')[0]] && p.split('.')[0] !== brainPart.ref && !toOurs.has(p));
    if (lacks.length) { untouched.push({ partId: id, reason: `The plan wires ${lacks.map(pinName).join(', ')}; this part has no such pin.` }); continue; }
    doc = next; plannedIds.push(id);
    for (const n of doc.nets) if (n.pins.some(p => !was.has(p))) (why.get(n.name) ?? why.set(n.name, new Set()).get(n.name)!).add(id);
    const addedHere = res.added.map(text => ({ id, ref: r.ref!, text })), on = (pin: string) => doc.nets.some(x => x.pins.includes(`${r.ref}.${r.pinMap[pin]}`));
    const open = Object.keys(r.pinMap).filter(pin => !on(pin) && !(board.parts[id].joined ?? []).some(j => j.includes(pin) && j.some(o => o !== pin && on(o))));
    const orphanBus = doc.nets.filter(n => /^(SDA|SCL)$/.test(n.name) && n.pins.some(p => !was.has(p)) && !n.pins.some(p => p.startsWith(`${brainPart.ref}.`)));
    if (locked.size && (open.length || orphanBus.length)) {
      const probe = complete({ ...prev, nets: prev.nets.filter(n => !locked.has(n.name)) }, cat, r.ref).doc as PwDoc, owner = new Map<string, string>(), seenC = new Set<string>();
      for (const ln of locked) { const ps = prev.nets.find(n => n.name === ln)?.pins.filter(p => !p.startsWith('__u:')) ?? []; for (const p of ps) owner.set(p, userNameOf(ln, ps)); }
      for (const pw of [...open.map(p => `${r.ref}.${r.pinMap[p]}`), ...orphanBus.flatMap(n => n.pins.filter(p => p.startsWith(`${r.ref}.`)))]) {
        const hit = probe.nets.find(n => n.pins.includes(pw))?.pins.filter(p => owner.has(p)).sort((a, b) => +(b.startsWith(`${brainPart.ref}.`)) - +(a.startsWith(`${brainPart.ref}.`)))[0];
        if (!hit || seenC.has(hit)) continue; seenC.add(hit); warnings.push(`${pinText(back(hit))} is already on your connection ${owner.get(hit)}; the plan wanted it for ${partLabel(board, id)}.`);
      }
    }
    addedNotes.push(...addedHere);
  }
  // Drop after the fact any controller pin the placed board cannot offer (and any bus left without a controller pin),
  // plus helpers left dangling by those drops, so pin picks always match the engine's stand-in board.
  if (brainPart) {
    const availCtrl = new Set(availCat.get(brainPart.id)!.pins.map(p => `${brainPart.ref}.${p.n}`).filter(p => toOurs.has(p)));
    const ctrlPre = `${brainPart.ref}.`, dropHelpers = new Set<string>();
    const markHelpers = (pins: string[]) => { for (const p of pins) { const rf = p.slice(0, p.indexOf('.')); if (!sim.refToPartId[rf]) dropHelpers.add(rf); } };
    doc.nets = doc.nets.filter(n => {
      if (!n.pins.some(p => !startPins.has(p))) return true;
      const bad = n.pins.some(p => p.startsWith(ctrlPre) && !availCtrl.has(p));
      if (/^(GND|3V3|VCC)$/.test(n.name)) { if (bad) n.pins = n.pins.filter(p => !p.startsWith(ctrlPre) || availCtrl.has(p)); return n.pins.length > 1; }
      if (bad || (/^(SDA|SCL)$/.test(n.name) && !n.pins.some(p => p.startsWith(ctrlPre) && availCtrl.has(p)))) { markHelpers(n.pins); return false; }
      return true;
    });
    for (let grew = true; grew;) {
      grew = false;
      for (const n of doc.nets) {
        const kept = n.pins.filter(p => !dropHelpers.has(p.slice(0, p.indexOf('.'))));
        if (kept.length !== n.pins.length) { n.pins = kept; grew = true; if (kept.length < 2) markHelpers(kept); }
      }
      doc.nets = doc.nets.filter(n => n.pins.length > 1);
      for (const h of doc.parts) {
        if (sim.refToPartId[h.ref] || dropHelpers.has(h.ref)) continue;
        const ownerRef = (h as any).for as string | undefined;
        const stale = ownerRef && [...startPins].some(p => p.startsWith(`${ownerRef}.`)) && !doc.nets.some(n => n.pins.some(p => !startPins.has(p) && p.startsWith(`${ownerRef}.`)));
        if (stale || doc.nets.filter(n => n.pins.some(p => p.startsWith(`${h.ref}.`))).length < 2) { dropHelpers.add(h.ref); grew = true; }
      }
    }
    if (dropHelpers.size) {
      doc.parts = doc.parts.filter(p => !dropHelpers.has(p.ref));
      for (let i = addedNotes.length - 1; i >= 0; i--) if ((addedNotes[i].text.match(/\b[A-Z]+\d+\b/g) ?? []).some(rf => dropHelpers.has(rf))) addedNotes.splice(i, 1);
    }
  }
  for (const id of plannedIds) {
    const r = sim.parts[id], def = cat.get(r.matchedId!)!;
    const on = (pin: string) => doc.nets.some(x => x.pins.includes(`${r.ref}.${r.pinMap[pin]}`));
    const open = Object.keys(r.pinMap).filter(pin => !on(pin) && !(board.parts[id].joined ?? []).some(j => j.includes(pin) && j.some(o => o !== pin && on(o))));
    if (open.length === Object.keys(r.pinMap).length) { if (![...startPins].some(p => p.startsWith(`${r.ref}.`))) untouched.push({ partId: id, reason: SKIPPED.includes(def.cat) && !isHookedUp(def.id) ? 'Depends on your circuit.' : 'No standard hook-up for this part.' }); }
    else if (open.length && doc.nets.some(n => n.pins.some(p => !startPins.has(p) && p.startsWith(`${r.ref}.`)))) openOut.push({ partId: id, pins: open });
  }
  // Reuse unused user parts matching a helper's engine id + normalised value (project order, once each).
  // Pin remapping uses toOurs (matched by name in doc.ts): pin order does not matter for symmetric two-pin
  // passives (resistors, ceramic caps); polarised helpers (electrolytics +/-, diodes A/K) match pin names, never swap.
  const addedHelpers = doc.parts.filter(p => !sim.refToPartId[p.ref]), helperRefs = new Set(addedHelpers.map(p => p.ref));
  const usedPwRefs = new Set(doc.nets.flatMap(n => n.pins).map(p => p.split('.')[0])), claimed = new Set<string>();
  for (const h of addedHelpers) {
    const hPins = [...new Set(doc.nets.flatMap(n => n.pins).filter(p => p.startsWith(`${h.ref}.`)).map(p => p.slice(h.ref.length + 1)))];
    const uid = partIds.find(id => { const r = sim.parts[id]; return r?.ref && !claimed.has(id) && !usedPwRefs.has(r.ref) && !boardNetParts.has(id) && r.matchedId === h.id && sameVal(r.value ?? board.parts[id].value, h.value) && hPins.every(n => toOurs.has(`${r.ref}.${n}`)); });
    if (!uid) continue;
    claimed.add(uid); reused.set(h.ref, { partId: uid, ref: sim.parts[uid].ref! });
    const idx = untouched.findIndex(u => u.partId === uid); if (idx >= 0) untouched.splice(idx, 1);
    reusedOut.push({ partId: uid, engineId: h.id, value: h.value ?? '', for: said((h as any).for ?? (h as any).supply ?? '') });
  }
  const keptHelpers = addedHelpers.filter(h => !reused.has(h.ref));
  for (const h of keptHelpers) if (!helperShelfId(h.id, env.shelf)) notes.push(`No part on the shelf for ${nm(h.ref)}${h.value ? ` (${fmtVal(h.id, h.value)})` : ''}: add it yourself.`);
  const explained = new Set<string>();
  for (const h of keptHelpers) {
    if (!h.value || !(h as any).for) continue;
    const u = untouched.find(x => { const r = sim.parts[x.partId]; return !explained.has(x.partId) && r?.ref && r.matchedId === h.id && !usedPwRefs.has(r.ref) && !boardNetParts.has(x.partId); });
    if (!u) continue;
    explained.add(u.partId);
    const mine = sim.parts[u.partId].value ?? board.parts[u.partId].value;
    u.reason = mine ? `The plan needs ${fmtVal(h.id, h.value)}; yours is ${fmtVal(h.id, mine)}.` : `The plan needs ${fmtVal(h.id, h.value)}; yours has no value.`;
  }
  const pinOf = (ref: string, pwName: string) => { const p = doc.parts.find(x => x.ref === ref), q = p && cat.get(p.id)?.pins.find(x => x.name === pwName || codeName(p.id, x.name) === pwName), full = q && back(`${ref}.${q.n}`), pre = `${said(ref)}.`; return full?.startsWith(pre) ? full.slice(pre.length) : undefined; };
  const fmtAdded = (ref: string, text: string) => {
    const p = (n: string) => pinOf(ref, n) ?? n, c = (n: string) => (brainPart ? pinOf(brainPart.ref, n) ?? n : n), h = (s: string) => s.replace(/\b[A-Z]+\d+\b/g, m => (helperRefs.has(m) ? nm(m) : m)).replace(/the new (\w+) ([\d.]+ \S+) \1\b/g, 'the new $2 $1');
    const m1 = /^(\S+) to (\S+)( through a divider of .+)$/.exec(text); if (m1) return `${p(m1[1])} to ${c(m1[2])}${h(m1[3])}`;
    const m2 = /^([A-Z]+\d+) (.+?) from (\S+)( to GND, so that it reads as a voltage)$/.exec(text); if (m2) return `${h(m2[1])} ${m2[2]} from ${p(m2[3])}${m2[4]}`;
    return /^(motor supply tied to|VMOT is not wired)/.test(text) ? h(text) : '';
  };
  for (const a of addedNotes) { const t = fmtAdded(a.ref, a.text); if (t) notes.push(`${partLabel(board, a.id)}: ${t}`); }
  const allocName = (want: string) => { if (!usedNames.has(want)) { usedNames.add(want); return want; } let i = 1; while (usedNames.has(`N${i}`)) i++; usedNames.add(`N${i}`); return `N${i}`; };
  const connections: Plan['connections'] = [];
  const whyOf = (n: { name: string; pins: string[] }) => [...(why.get(n.name) ?? [])].filter(id => { const rf = sim.parts[id]?.ref; return !!rf && n.pins.some(p => { const o = p.slice(0, p.indexOf('.')); return o === rf || (doc.parts.find(x => x.ref === o) as any)?.for === rf; }); });
  for (const n of doc.nets) {
    const real = n.pins.filter(p => !p.startsWith('__u:')), added = real.filter(p => !startPins.has(p)); if (!added.length) continue;
    const uName = railAlias.get(n.name) ?? real.map(p => userPinNet.get(back(p))).find(Boolean);
    const rail = /^(GND|3V3|VCC)$/.test(n.name) ? { rail: true as const } : {};
    connections.push(uName ? { name: uName, pins: added.map(back), why: whyOf(n), joins: true, ...rail } : { name: allocName(n.name), pins: real.map(back), why: whyOf(n), ...rail });
  }
  for (const n of connections) if (!n.joins && brainPart && /^(VCC|3V3)$/.test(n.name) && !n.pins.some(p => toPw.get(p)?.startsWith(`${brainPart.ref}.`))) notes.push(`${n.pins.filter(p => !p.startsWith('+')).map(pinText).join(', ')}: no controller pin gives this supply; connect it yourself.`);
  const partRefs = new Set(doc.parts.map(p => p.ref));
  const fmtErc = (t: string) => t.replace(/\b([A-Z]+\d+)\.(\d+)\b|^([A-Z]+\d+) (\S+)|\b([A-Z]+\d+)\b/g, (m, r1, n1, r2, p2, r3) => r1 ? (partRefs.has(r1) ? pinText(back(`${r1}.${n1}`)) : m) : r2 ? (partRefs.has(r2) ? `${nm(r2)} ${pinOf(r2, p2) ?? (partRefs.has(p2) ? nm(p2) : p2)}` : m) : partRefs.has(r3) ? nm(r3) : m).replace(/\bdeclared:/g, '');
  const seen = new Set(erc(start, cat).map((f: { msg: string }) => f.msg));
  for (const f of erc(doc, cat)) if (!seen.has(f.msg) && !PLACEMENT_CODES.has(f.code)) warnings.push(fmtErc(f.msg));
  const warnedPw = new Set<string>(), startupMap = brainPart ? STARTUP_PINS[chipFamily(brainPart.id) ?? '']?.pins : undefined;
  if (brainPart && ctrlId && startupMap) {
    const def = cat.get(brainPart.id)!;
    for (const c of connections) for (const p of c.pins) {
      if (!p.startsWith(`${ctrlId}.`)) continue;
      const pw = toPw.get(p); if (!pw || warnedPw.has(pw)) continue;
      const q = def.pins.find(x => String(x.n) === pw.slice(brainPart.ref.length + 1));
      const sp = q && startupMap[codeName(brainPart.id, q.name)]; if (!sp) continue;
      warnedPw.add(pw);
      const ourPin = p.slice(ctrlId.length + 1), who = c.why.map(id => partLabel(board, id)).join(', '), tag = who ? ` (for ${who})` : '';
      warnings.push(
        sp.kind === 'usb' ? `${ourPin}${tag} carries USB data; a part on it can stop USB working or flashing. Move this one if you can.`
        : sp.kind === 'serial' ? `${ourPin}${tag} is used for uploading code; a part on it can block flashing. Move this one if you can.`
        : `${ourPin}${tag} is read by the chip at start-up (strapping); a part on it can stop the board starting. Move this one if you can.`,
      );
    }
  }
  const seenMcu = new Set(mcuPinCheck(start, cat).map((f: { msg: string }) => f.msg));
  for (const f of mcuPinCheck(doc, cat)) {
    if (seenMcu.has(f.msg)) continue;
    const m = /^([A-Z]+\d+)\.(\d+) \([^)]+\) is on [^:]+: (.+)$/.exec(f.msg);
    if (m) {
      const pw = `${m[1]}.${m[2]}`, pt = doc.parts.find(x => x.ref === m[1]);
      if (warnedPw.has(pw) || (pt && chipFamily(pt.id) !== 'esp32' && /boot strapping pin|input-only pin/.test(m[3]))) continue;
      warnedPw.add(pw); warnings.push(`${pinText(back(pw))}: ${m[3]}.`);
    } else warnings.push(fmtErc(f.msg));
  }
  const helpers = keptHelpers.map(p => ({ id: `+${p.ref}`, engineId: p.id, value: p.value ?? '', for: said((p as any).for ?? (p as any).supply ?? '') }));
  return { connections, helpers, untouched, open: openOut, reused: reusedOut, warnings, controllers: ctrls.map(c => sim.refToPartId[c.ref]).filter(Boolean), notes };
}

export function applyPlan(project: Project, plan: Plan, env: { shelf: ShelfFile; cat?: PwCatalog }, idMap = new Map<string, string>()): Project {
  const cur = structuredClone(project);
  for (const h of plan.helpers) {
    const sid = helperShelfId(h.engineId, env.shelf); if (!sid) continue;
    idMap.set(h.id, addShelfPart(cur, env.shelf, env.shelf.parts.find(e => e.id === sid)!, h.value ? { value: h.value } : {}));
  }
  for (const c of plan.connections) {
    const pins = c.pins.filter(p => !p.startsWith('+') || idMap.has(p.slice(0, p.indexOf('.')))).map(p => {
      if (!p.startsWith('+')) return p;
      const dot = p.indexOf('.'), hid = p.slice(0, dot), pid = idMap.get(hid)!, raw = p.slice(dot + 1);
      const part = cur.parts[pid], names = part.kind === 'onboard' ? part.pins.map(x => x[2]) : part.pins;
      return `${pid}.${names.includes(raw) ? raw : (env.cat?.get(plan.helpers.find(x => x.id === hid)?.engineId ?? '')?.pins.find(q => String(q.n) === raw)?.name ?? raw)}`;
    });
    const taken = pins.find(p => Object.entries(cur.nets).some(([n, ps]) => n !== c.name && ps.includes(p)));
    if (taken) throw new Error(`the plan would move ${taken} out of another connection`); // it never moves a pin the user connected
    if (pins.length >= (c.joins ? 1 : 2)) cur.nets[c.name] = [...new Set([...(cur.nets[c.name] ?? []), ...pins])];
  }
  return cur;
}
