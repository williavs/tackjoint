import type { Board, Layout } from "./types.ts";
import { holeIdAt, pinCoords } from "./board.ts";

// Deterministic union-find netlist checker for perfboard and stripboard layouts.
export function checkLayout(board: Board, layout: Layout) {
  const placed: Record<string, any> = (layout && layout.placed) || {}, wires: any = (layout && layout.wires) || {}, { cols, rows } = board.board;
  const pinToNet = new Map<string, string>();
  for (const [net, pins] of Object.entries(board.nets || {})) for (const p of pins) pinToNet.set(p, net);

  const parent = new Map<string, string>();
  const ensure = (x: string) => { if (!parent.has(x)) parent.set(x, x); };
  function find(x: string): string {
    ensure(x); let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(x) !== r) { const nx = parent.get(x)!; parent.set(x, r); x = nx; }
    return r;
  }
  const unite = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) ensure(holeIdAt(board, c, r)!);

  const pinToNode = new Map<string, string>(), nodeToPins = new Map<string, string[]>(), outOfBoundsPins: string[] = [];
  const addPin = (ref: string, node: string) => { ensure(node); pinToNode.set(ref, node); if (!nodeToPins.has(node)) nodeToPins.set(node, []); nodeToPins.get(node)!.push(ref); };
  for (const [id, part] of Object.entries(board.parts || {})) {
    if (part.kind === "offboard") for (const pin of part.pins) addPin(id + "." + pin, id + "." + pin);
  }
  for (const [id, pl] of Object.entries(placed)) {
    if (!board.parts[id] || board.parts[id].kind !== "onboard") continue;
    for (const pc of pinCoords(board, id, pl)) { if (pc.inBounds) addPin(pc.pinRef, pc.node!); else outOfBoundsPins.push(pc.pinRef); }
  }
  const activeNodes = new Set<string>(nodeToPins.keys());
  const joinedPeers = new Map<string, Set<string>>();
  for (const [id, part] of Object.entries(board.parts || {})) {
    const pairs = part?.joined;
    if (!Array.isArray(pairs) || pairs.length === 0) continue;
    const adj = new Map<string, Set<string>>();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const ra = `${id}.${pair[0]}`, rb = `${id}.${pair[1]}`;
      const na = pinToNode.get(ra), nb = pinToNode.get(rb);
      if (na && nb) {
        unite(na, nb);
        activeNodes.add(na);
        activeNodes.add(nb);
      }
      if (!adj.has(ra)) adj.set(ra, new Set());
      if (!adj.has(rb)) adj.set(rb, new Set());
      adj.get(ra)!.add(rb);
      adj.get(rb)!.add(ra);
    }
    const seen = new Set<string>();
    for (const start of adj.keys()) {
      if (seen.has(start)) continue;
      const group = new Set<string>([start]);
      const stack = [start];
      seen.add(start);
      while (stack.length) {
        const cur = stack.pop()!;
        for (const nx of adj.get(cur) ?? []) if (!seen.has(nx)) { seen.add(nx); group.add(nx); stack.push(nx); }
      }
      for (const ref of group) joinedPeers.set(ref, group);
    }
  }
  for (const w of wires) {
    const a = w.a ?? w.from ?? w[0], b = w.b ?? w.to ?? w[1];
    if (a && b) { unite(a, b); activeNodes.add(a); activeNodes.add(b); }
  }
  const compNodes = new Map<string, string[]>(), compPins = new Map<string, string[]>();
  for (const n of activeNodes) {
    const root = find(n);
    if (!compNodes.has(root)) compNodes.set(root, []);
    compNodes.get(root)!.push(n);
    const ps = nodeToPins.get(n);
    if (ps) { if (!compPins.has(root)) compPins.set(root, []); for (const p of ps) compPins.get(root)!.push(p); }
  }

  const shorts: any[] = [], shortedNets = new Set<string>(), shortedNodes = new Set<string>(), compMeta = new Map<string, any>();
  for (const [root, nodes] of compNodes.entries()) {
    const pins = (compPins.get(root) || []).slice().sort();
    const netsSet = new Set<string>(), unusedPins: string[] = [];
    for (const p of pins) {
      const net = pinToNet.get(p);
      if (net) netsSet.add(net);
      else {
        const peers = joinedPeers.get(p);
        const peerNetted = peers ? [...peers].some(q => q !== p && pinToNet.has(q)) : false;
        if (!peerNetted) unusedPins.push(p);
      }
    }
    const nets = [...netsSet].sort();
    const sameHoleCollisions: { node: string; pins: string[] }[] = [];
    for (const n of nodes) {
      const ps = nodeToPins.get(n);
      if (ps && ps.length >= 2) {
        const hNets = new Set(ps.map(p => pinToNet.get(p) || null));
        if (hNets.size > 1 || hNets.has(null)) sameHoleCollisions.push({ node: n, pins: ps.slice().sort() });
      }
    }
    const isMulti = nets.length >= 2, isUnused = !board.project && nets.length >= 1 && unusedPins.length >= 1, isOverlap = sameHoleCollisions.length > 0;
    const isShort = isMulti || isUnused || isOverlap;
    compMeta.set(root, { nets, unusedPins, pins, isShort });
    if (isShort) {
      for (const net of nets) shortedNets.add(net);
      for (const n of nodes) shortedNodes.add(n);
      const reason = isMulti && isUnused ? "nets-and-unused-short" : isMulti ? "nets-shorted" : isUnused ? "unused-pin-short" : "pin-overlap";
      const message = isMulti && isUnused ? `Nets [${nets.join(", ")}] shorted with unused [${unusedPins.join(", ")}] (pins: ${pins.join(", ")})`
        : isMulti ? `Nets [${nets.join(", ")}] shorted together (pins: ${pins.join(", ")})`
        : isUnused ? `Net [${nets[0]}] shorted to unused pin [${unusedPins.join(", ")}] (pins: ${pins.join(", ")})`
        : `Overlapping pins on same hole (${sameHoleCollisions.map(c => `${c.node}: ${c.pins.join(" + ")}`).join("; ")})`;
      shorts.push({ root, reason, nets, pins, unusedPins, nodes: nodes.slice().sort(), sameHoleCollisions, message });
    }
  }

  const ok: string[] = [], missing: any[] = [], netStatus: Record<string, any> = {};
  for (const [netName, reqPins] of Object.entries(board.nets || {})) {
    const unplaced: string[] = [], placedPins: string[] = [], byRoot = new Map<string, string[]>();
    for (const p of reqPins) {
      const node = pinToNode.get(p);
      if (!node) unplaced.push(p);
      else {
        placedPins.push(p);
        const root = find(node);
        if (!byRoot.has(root)) byRoot.set(root, []);
        byRoot.get(root)!.push(p);
      }
    }
    const clusters = [...byRoot.values()].map(g => g.slice().sort()).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
    const notJoined = clusters.length > 1 ? (clusters[0].length === 1 ? placedPins.slice().sort() : clusters.slice(1).flat().sort()) : [];
    const connected = unplaced.length === 0 && clusters.length <= 1;
    const shorted = shortedNets.has(netName);
    const state = shorted ? "short" : (connected ? "ok" : "missing");
    const info = { net: netName, state, shorted, connected, unplaced, notJoined, clusters, pins: reqPins.slice() };
    netStatus[netName] = info;
    if (state === "ok") ok.push(netName); else if (!connected) missing.push(info);
  }

  const warnings: any[] = outOfBoundsPins.map(p => ({ type: "out-of-bounds", pin: p, message: "Pin " + p + " is outside the board" }));
  const holeNet = new Map<string, string>();
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const h = holeIdAt(board, c, r)!;
    if (!activeNodes.has(h)) continue;
    const meta = compMeta.get(find(h));
    if (meta && meta.nets.length === 1) holeNet.set(h, meta.nets[0]);
  }
  const label = (h: string) => { const ps = nodeToPins.get(h) || []; const p = ps[0];
    const net = holeNet.get(h) || (p && !pinToNet.get(p) ? "unused " + p : null);
    return net && { net, part: p ? p.split(".")[0] : "wire" }; };
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const h = holeIdAt(board, c, r)!, A = label(h);
    if (!A) continue;
    for (const [nc, nr] of [[c + 1, r], [c, r + 1]]) {
      const h2 = holeIdAt(board, nc, nr), B = h2 && label(h2);
      if (B && B.net !== A.net && (A.part !== B.part || A.part === "wire")) warnings.push({ type: "bridge-risk", a: h, b: h2, netA: A.net, netB: B.net, message: h + " (" + A.net + ") <-> " + h2 + " (" + B.net + ")" });
    }
  }
  return { ok, missing, shorts, warnings, netStatus, pinToNode, nodeToPins, pinToNet, holeNet, compMeta, shortedNodes, find };
}
