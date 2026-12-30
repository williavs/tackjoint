// Small typed wrapper around vendored Perfwright route.mjs + wirepath.mjs (Apache-2.0).
import { bodyRect, holeIdAt, parseHoleId, pinCoords } from '../../core/board.ts';
import type { Board, Layout, Wire } from '../../core/types.ts';
import {
  type PerfwrightCatalog,
  type PerfwrightDoc,
  type PerfwrightPart,
  type PerfwrightPartDef,
  type PerfwrightProfile,
  type PerfwrightTrace,
  type PerfwrightWire,
  type RouteOptions,
  route,
} from './core/route.mjs';
import { wirePaths } from './core/wirepath.mjs';

export type { PerfwrightProfile, RouteOptions };

export interface PerfwrightRunResult {
  wires: Wire[];
  failedNets: string[];
}

/**
 * Run Perfwright's 2D perfboard router on the placed onboard parts of (board, layout),
 * preserving any existing onboard wires and internal `part.joined` pairs as manual copper.
 * Returns ONLY the newly routed raw wires (before two-face / body-standoff perfboard rules).
 */
export function runPerfwrightRouter(
  board: Board,
  layout: Layout,
  opts: RouteOptions & { netOrder?: string[] } = {},
): PerfwrightRunResult {
  const cat = new Map<string, PerfwrightPartDef>();
  const parts: PerfwrightPart[] = [];
  const refOf = new Map<string, string>();
  const pinIndex = new Map<string, number>();

  for (const [id, part] of Object.entries(board.parts)) {
    if (part.kind !== 'onboard') continue;
    const pl = layout.placed[id];
    if (!pl) continue;
    const holes = pinCoords(board, id, pl);
    if (holes.some(h => !h.inBounds)) continue;
    const body = bodyRect(board, id, pl);
    const ref = `P_${parts.length}`;
    refOf.set(id, ref);
    const def: PerfwrightPartDef = {
      id,
      cat: 'custom',
      fp: 'custom',
      name: part.label,
      pins: holes.map((h, i) => {
        pinIndex.set(h.pinRef, i + 1);
        return { n: i + 1, name: h.pinName, role: '' };
      }),
      g: {
        pins: holes.map(h => [h.c - body.c0, h.r - body.r0]),
        body: { x: 0, y: 0, w: body.c1 - body.c0 + 1, h: body.r1 - body.r0 + 1 },
      },
    };
    cat.set(id, def);
    parts.push({ ref, id, x: body.c0, y: body.r0, rot: 0 });
  }

  // Build pin -> net map including internal part.joined propagation
  const pinToNet = new Map<string, string>();
  for (const [netName, refs] of Object.entries(board.nets)) {
    for (const r of refs) pinToNet.set(r, netName);
  }

  const manualTraces: PerfwrightTrace[] = [];
  const manualWires: PerfwrightWire[] = [];

  // Feed part.joined pairs as manual zero-obstacle copper so Perfwright knows those holes are already joined
  for (const [id, part] of Object.entries(board.parts)) {
    if (part.kind !== 'onboard' || !part.joined?.length) continue;
    const pl = layout.placed[id];
    if (!pl) continue;
    const holes = new Map(pinCoords(board, id, pl).filter(p => p.inBounds).map(p => [p.pinName, p]));
    for (const [pa, pb] of part.joined) {
      const ha = holes.get(pa), hb = holes.get(pb);
      if (!ha || !hb) continue;
      const net = pinToNet.get(ha.pinRef) ?? pinToNet.get(hb.pinRef) ?? '';
      manualWires.push({ net, a: [ha.c, ha.r], b: [hb.c, hb.r], manual: true });
    }
  }

  // Feed existing onboard wires as manual copper so Perfwright routes only missing joins
  for (const w of layout.wires ?? []) {
    const a = parseHoleId(board, w.a);
    const b = parseHoleId(board, w.b);
    if (!a || !b) continue;
    if (w.kind === 'solder') {
      const pts = [w.a, ...(w.via ?? []), w.b]
        .map(h => parseHoleId(board, h))
        .filter((rc): rc is [number, number] => rc !== null);
      if (pts.length >= 2) {
        // Expand orthogonal segments cell by cell for Perfwright
        const cells: [number, number][] = [pts[0]];
        for (let i = 1; i < pts.length; i++) {
          let [cx, cy] = cells[cells.length - 1];
          const [tx, ty] = pts[i];
          while (cx !== tx) { cx += Math.sign(tx - cx); cells.push([cx, cy]); }
          while (cy !== ty) { cy += Math.sign(ty - cy); cells.push([cx, cy]); }
        }
        manualTraces.push({ net: '', cells, manual: true });
      }
    } else {
      const via = (w.via ?? [])
        .map(h => parseHoleId(board, h))
        .filter((rc): rc is [number, number] => rc !== null);
      manualWires.push({ net: '', a, b, ...(via.length ? { via } : {}), manual: true });
    }
  }

  const netKeys = opts.netOrder ?? Object.keys(board.nets);
  const nets = netKeys
    .filter(name => Object.hasOwn(board.nets, name))
    .map(name => ({
      name,
      pins: board.nets[name].flatMap(r => {
        const dot = r.indexOf('.');
        const partId = dot >= 0 ? r.slice(0, dot) : '';
        const ref = refOf.get(partId);
        const pNum = pinIndex.get(r);
        return ref && pNum ? [`${ref}.${pNum}`] : [];
      }),
    }));

  const doc: PerfwrightDoc = {
    board: { cols: board.board.cols, rows: board.board.rows, maxH: 0 },
    parts,
    nets,
    routes: { traces: manualTraces, wires: manualWires },
  };
  const catalog: PerfwrightCatalog = { get: id => cat.get(id) };

  const res = route(doc, catalog, opts);
  const newTraces = res.routes.traces.filter(t => !t.manual);
  const newWires = res.routes.wires.filter(w => !w.manual);
  const jumperPaths = newWires.length
    ? wirePaths({ ...doc, routes: { traces: res.routes.traces, wires: newWires } }, catalog)
    : [];

  const out: Wire[] = [];
  let seq = 0;
  for (const t of newTraces) {
    if (t.cells.length < 2) continue;
    const ids = t.cells.map(([c, r]) => holeIdAt(board, c, r));
    if (ids.some(id => !id)) continue;
    const clean = ids as string[];
    out.push({
      id: `pwt${seq++}`,
      a: clean[0],
      b: clean[clean.length - 1],
      side: 'back',
      kind: 'solder',
      ...(clean.length > 2 ? { via: clean.slice(1, -1) } : {}),
    });
  }
  for (let i = 0; i < newWires.length; i++) {
    const path = jumperPaths[i];
    if (!path || path.length < 2) continue;
    const ids = path.map(([c, r]) => holeIdAt(board, c, r));
    if (ids.some(id => !id)) continue;
    const clean = ids as string[];
    out.push({
      id: `pwj${seq++}`,
      a: clean[0],
      b: clean[clean.length - 1],
      side: 'front',
      kind: 'jumper',
      ...(clean.length > 2 ? { via: clean.slice(1, -1) } : {}),
    });
  }

  return { wires: out, failedNets: res.failed };
}
