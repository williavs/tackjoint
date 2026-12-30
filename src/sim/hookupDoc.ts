// The Perfwright document that complete() plans a hook-up on. Built from toSimDoc, which stays exactly what the
// simulator gets; three things differ here, each because complete() reads the document differently from the simulator.
import { padsOwner } from '../core/extras.ts';
import type { Board, Layout } from '../core/types.ts';
import { boardOf, codeName } from '../third_party/perfwright/core/boards.mjs';
import type { PwCatalog, PwPartDef } from '../third_party/perfwright/core/doc.mjs';
import { type ToSimDocResult, toSimDoc } from './doc.ts';

export function toHookupDoc(board: Board, layout: Layout, cat: PwCatalog, pinNames?: Record<string, Record<string, string>>): ToSimDocResult & { fullCat: PwCatalog } {
  const sim = toSimDoc(board, layout, cat), doc = structuredClone(sim.doc);

  // 1. A net made only by a part's own joined legs (the two A legs of a button) is no connection to anything, and
  // complete() leaves every pin that is already on a net alone (smart.mjs:290).
  const sameGroup = (partId: string, pins: string[]): boolean => {
    const pairs = board.parts[partId]?.joined ?? [];
    const group = new Set([pins[0]]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [a, b] of pairs) if (group.has(a) !== group.has(b)) { group.add(a); group.add(b); grew = true; }
    }
    return pins.every(p => group.has(p));
  };
  doc.nets = doc.nets.filter(net => {
    const refs = sim.netPins[net.name] ?? [], owners = new Set(refs.map(r => r.slice(0, r.indexOf('.'))));
    if (owners.size !== 1) return true;
    const [partId] = owners;
    return !sameGroup(partId, refs.map(r => r.slice(partId.length + 1)));
  });

  // 2. An off-board part shows only the pins that have a lead (doc.mjs:49), so one not wired yet shows none. Every pin
  // without a lead gets one just below the board, where no other part can be put.
  let k = 0;
  const { cols, rows } = doc.board;
  for (const part of doc.parts) {
    if (!part.onCase) continue;
    const leads = { ...part.leads };
    for (const p of sim.cat.get(part.id)!.pins) leads[p.n] ??= [k % cols, rows + 2 + 2 * Math.floor(k++ / cols)];
    part.leads = leads;
  }

  for (const [partId, map] of Object.entries(pinNames ?? {})) {
    const rep = sim.parts[partId], pt = board.parts[partId], def = rep?.matchedId ? sim.cat.get(rep.matchedId) : undefined;
    if (!rep?.ref || !def || !pt) continue;
    const has = pt.kind === 'onboard' ? pt.pins.map(x => x[2]) : pt.pins;
    for (const [eng, ours] of Object.entries(map)) {
      const q = def.pins.find(p => p.name === eng && /^(power|power-io|ground)$/.test(p.role));
      if (!q || !has.includes(ours)) continue;
      const prev = rep.pinMap[ours];
      if (prev !== undefined && prev !== q.n) for (const n of doc.nets) n.pins = n.pins.map(p => (p === `${rep.ref}.${prev}` ? `${rep.ref}.${q.n}` : p));
      rep.pinMap[ours] = q.n;
    }
  }

  // 3. The controller has the pins of the board that was placed, not those of Perfwright's board of the same name. A
  // signal pin counts only when the placed board prints the engine's own name for it: "D5" on a Feather is not the
  // engine's IO5 just because doc.ts reads it so. Supply and ground pins keep their aliases (3.3V is 3V3).
  const usedById = new Map<string, Set<number>>(), own = new Map<string, PwPartDef>();
  const printed = (id: string, ours: string, n: number) => {
    const q = sim.cat.get(id)!.pins.find(p => p.n === n)!, said = ours.trim().toUpperCase().replace(/\s+\d+$/, '');
    return /^(power|power-io|ground)$/.test(q.role) || [said, ...said.split('/')].some(s => s === q.name.toUpperCase() || s === codeName(id, q.name).toUpperCase());
  };
  for (const [partId, rep] of Object.entries(sim.parts)) {
    if (!rep.ref || !rep.matchedId || !boardOf(rep.matchedId)) continue;
    const used = usedById.get(rep.matchedId) ?? new Set<number>();
    usedById.set(rep.matchedId, used);
    for (const [ours, n] of Object.entries(rep.pinMap)) if (printed(rep.matchedId, ours, n)) used.add(n);
    for (const [id, r] of Object.entries(sim.parts)) if (padsOwner(board, id) === partId) for (const n of Object.values(r.pinMap)) used.add(n);
  }
  for (const [id, used] of usedById) {
    const def = sim.cat.get(id)!, keep = def.pins.map((p, i) => (used.has(p.n) ? i : -1)).filter(i => i >= 0);
    if (keep.length < def.pins.length)
      own.set(id, { ...def, pins: keep.map(i => def.pins[i]), g: { ...def.g, pins: keep.map(i => def.g.pins[i]) } });
  }
  const hookCat: PwCatalog = own.size ? { ...sim.cat, get: (id: string) => own.get(id) ?? sim.cat.get(id) } : sim.cat;
  return { ...sim, doc, cat: hookCat, fullCat: sim.cat };
}
