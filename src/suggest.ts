// "Suggest connections": runs the Perfwright hook-up plan, applies it to a copy and words the result for review.
// The wording follows the plan's own structure only: which pins share a connection, which part the plan added or
// reused and for whom. It decides nothing electrical.
import { type Project, toBoard } from './core/project.ts';
import type { ShelfFile } from './core/shelf.ts';
import type { PwCatalog } from './third_party/perfwright/core/doc.mjs';
import { applyPlan, fmtVal, kindOf, partLabel, planHookup } from './sim/planHookup.ts';

export interface Suggestion { next: Project; title: string; status: string; count: number; lines: string[]; yours: string[]; warnings: string[]; notes: string[] }

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function suggest(project: Project, cat: PwCatalog, shelf: ShelfFile): Suggestion {
  const plan = planHookup(toBoard(project), { layout: project.layout, cat, shelf }), ids = new Map<string, string>();
  const next = applyPlan(project, plan, { shelf, cat }, ids);
  if (plan.refused) return { next, count: 0, title: 'Nothing to suggest', status: plan.refused, lines: [plan.refused], yours: [], warnings: [], notes: [] };
  const name = (id: string) => partLabel(next, id), owner = (p: string) => p.slice(0, p.indexOf('.')), pinOf = (p: string) => p.slice(p.indexOf('.') + 1);
  const ctrls = new Set(plan.controllers), conns = plan.connections.map(c => next.nets[c.name] ?? []).filter(ps => ps.length);
  const fresh = new Set(plan.connections.flatMap(c => (next.nets[c.name] ?? []).filter(p => !project.nets[c.name]?.includes(p))));
  const rails = new Set(plan.connections.filter(c => c.rail).map(c => next.nets[c.name])), folded = new Set<string>();
  const connOf = (p: string) => conns.find(ps => ps.includes(p)) ?? [];
  // where a connection goes, seen from the pins left out: the controller pin on it, else the other pins (ctx's by pin name)
  const dest = (ps: string[], skip: (p: string) => boolean, ctx = '') => {
    const rest = ps.filter(p => !skip(p)), c = rest.find(p => ctrls.has(owner(p)));
    if (!c && rails.has(ps)) return 'a supply you connect'; // the plan's note: no controller pin gives this supply
    if (c) return ctrls.size > 1 ? `${name(owner(c))} ${pinOf(c)}` : pinOf(c);
    return rest.map(p => (owner(p) === ctx ? pinOf(p) : `${name(owner(p))} ${pinOf(p)}`)).join(', ');
  };
  // parts the plan added or reused; a two-pin one between two connections can be told on its owner's line
  const extras = [...plan.helpers.filter(h => ids.has(h.id)).map(h => ({ ...h, id: ids.get(h.id)!, yours: false })), ...plan.reused.map(u => ({ ...u, id: u.partId, yours: true }))]
    .map(x => ({ ...x, words: `${x.yours ? 'your' : 'a'} ${fmtVal(x.engineId, x.value)} ${kindOf(x.engineId, cat.get(x.engineId)?.name)}`, pins: conns.flat().filter(p => owner(p) === x.id) }))
    .map(x => ({ ...x, two: x.pins.length === 2 && connOf(x.pins[0]) !== connOf(x.pins[1]) }));
  const ownLine = (id: string) => extras.some(x => x.id === id && !x.two);
  const bitsOf = (id: string, ctx = '') => {
    const part = next.parts[id], all = part.kind === 'onboard' ? part.pins.map(x => x[2]) : part.pins, mine = (p: string) => owner(p) === id;
    const pins = all.filter(pin => fresh.has(`${id}.${pin}`)).sort((a, b) => +rails.has(connOf(`${id}.${a}`)) - +rails.has(connOf(`${id}.${b}`)));
    const bits = pins.flatMap(pin => {
      const c = connOf(`${id}.${pin}`), x = extras.find(e => e.two && e.for === id && !folded.has(e.id) && e.pins.some(p => c.includes(p)));
      if (!ctx && c.every(p => mine(p) || ownLine(owner(p)))) return []; // told on the added part's own line
      if (!x || rails.has(c)) return [`${pin} to ${dest(c, mine, ctx)}`];
      const c2 = connOf(x.pins.find(p => !c.includes(p))!), xs = (p: string) => owner(p) === x.id;
      if (c.every(p => mine(p) || xs(p))) { folded.add(x.id); return [`${pin} to ${dest(c2, xs)} through ${x.words}`]; }
      if (!rails.has(c2)) return [`${pin} to ${dest(c, mine, ctx)}`];
      folded.add(x.id);
      return [`${pin} to ${dest(c, p => mine(p) || xs(p))} with ${x.words} to ${dest(c2, xs)}`];
    });
    for (const x of extras.filter(e => e.two && e.for === id && !folded.has(e.id))) {
      const ends = x.pins.map(p => connOf(p)), on = ends.map(c => c.filter(mine));
      if (ends.every(c => rails.has(c)) && on.every(ps => ps.length)) { folded.add(x.id); bits.push(`with ${x.words} across ${on.map((ps, i) => (ps.length === 1 ? pinOf(ps[0]) : dest(ends[i], mine))).join(' and ')}`); }
    }
    const open = plan.open.find(o => o.partId === id)?.pins;
    return bits.length ? `${bits.join(', ')}${open ? `. You connect ${open.join(', ')}.` : ''}` : '';
  };
  const lines = Object.keys(next.parts).filter(id => !ctrls.has(id) && !extras.some(x => x.id === id)).map(id => { const b = bitsOf(id); return b && `${name(id)}: ${b}`; });
  for (const x of extras.filter(e => !folded.has(e.id))) lines.push(`${x.yours ? 'Uses' : 'Adds'} ${x.words} for ${name(x.for)}: ${bitsOf(x.id, x.for)}`);
  const added = plan.connections.filter(c => !c.joins && next.nets[c.name]).length, extended = plan.connections.filter(c => c.joins && next.nets[c.name]).length;
  const more = `${extended ? `, ${extended} extended` : ''}${ids.size ? `, ${plural(ids.size, 'part')} to place` : ''}`;
  return {
    next, count: added + extended, lines: lines.filter(Boolean), warnings: plan.warnings, notes: plan.notes,
    title: added + extended ? `${plural(added, 'connection')} to add${extended ? `, ${extended} to extend` : ''}` : 'Nothing to suggest',
    status: `${plural(added, 'connection')} added${more}.`,
    yours: plan.untouched.map(u => `${name(u.partId)}: ${u.reason[0].toLowerCase()}${u.reason.slice(1)}`),
  };
}
