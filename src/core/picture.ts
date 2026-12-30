// A plain, true-to-Check drawing of one face of the board: bodies at their checked size, pins in their holes, wires by connection.
// Pure SVG text, so it works in Node (agent tool) and in a page (print).
import { isStripboard, stripSegments } from "./access.ts";
import { holeXY, parseHoleId, pinCoords } from "./board.ts";
import { bodyBoxMm, boardRectMm, gluedBoxMm } from "./extras.ts";
import { type Project, toBoard } from "./project.ts";
import type { Side } from "./types.ts";

const NET_COLOURS = ["#e5484d", "#3e63dd", "#30a46c", "#f5a524", "#8e4ec6", "#12a594", "#d6409f", "#6f6e77", "#978365", "#0090ff"];
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);

/** The board seen from `side`. The back is drawn as you see it when you flip the board over sideways, so columns run right to left. */
export function boardSvg(p: Project, side: Side): string {
  const board = toBoard(p), k = 8, rect = boardRectMm(board), pad = 5;
  const glued = Object.keys(p.parts).map(id => [id, gluedBoxMm(board, id)] as const)
    .filter((x): x is readonly [string, NonNullable<ReturnType<typeof gluedBoxMm>>] => x[1] !== null && x[1].side === side);
  const box = { x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rect.y1 };
  for (const [, b] of glued) {
    box.x0 = Math.min(box.x0, b.cx - b.w / 2); box.x1 = Math.max(box.x1, b.cx + b.w / 2);
    box.y0 = Math.min(box.y0, b.cy - b.l / 2); box.y1 = Math.max(box.y1, b.cy + b.l / 2);
  }
  const X = (x: number) => ((side === "front" ? x - box.x0 : box.x1 - x) + pad) * k;
  const Y = (y: number) => (box.y1 - y + pad) * k;
  const at = (hole: string): [number, number] | null => {
    const cr = parseHoleId(board, hole);
    if (!cr) return null;
    const [x, y] = holeXY(board, cr[0], cr[1]);
    return [X(x), Y(y)];
  };
  const netOf = new Map<string, number>();
  Object.entries(p.nets).forEach(([, refs], i) => refs.forEach(r => netOf.set(r, i)));
  const holeNet = new Map<string, number>();
  const out: string[] = [];
  const W = (box.x1 - box.x0 + 2 * pad) * k, H = (box.y1 - box.y0 + 2 * pad) * k;
  const bx0 = Math.min(X(rect.x0), X(rect.x1)), by0 = Y(rect.y1);
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="monospace" font-size="${k * 1.5}">`,
    `<rect width="${W}" height="${H}" fill="#fbfbfa"/>`,
    `<rect x="${bx0}" y="${by0}" width="${(rect.x1 - rect.x0) * k}" height="${(rect.y1 - rect.y0) * k}" rx="${k}" fill="#e9e4d4" stroke="#b9b29c"/>`,
    `<text x="${pad * k}" y="${k * 2}" fill="#2f3437">${esc(p.name)}: ${side} face</text>`);
  board.board.colLabels.forEach((l, c) => out.push(`<text x="${X(holeXY(board, c, 0)[0])}" y="${by0 - 0.6 * k}" text-anchor="middle" fill="#787774">${l}</text>`));
  board.board.rowLabels.forEach((l, r) => out.push(`<text x="${bx0 - k}" y="${Y(holeXY(board, 0, r)[1]) + k / 2}" text-anchor="end" fill="#787774">${l}</text>`));
  if (isStripboard(board)) {
    for (const s of stripSegments(board, p.layout.cuts)) {
      const [x0, y0] = holeXY(board, s.c0, s.r), [x1, y1] = holeXY(board, s.c1, s.r);
      out.push(`<line data-strip="${s.r}" x1="${X(x0)}" y1="${Y(y0)}" x2="${X(x1)}" y2="${Y(y1)}" stroke="#c9a54a" stroke-width="${k * 1.15}" stroke-linecap="round" stroke-opacity="${side === "back" ? 0.55 : 0.16}"/>`);
    }
  }
  for (let c = 0; c < board.board.cols; c++) for (let r = 0; r < board.board.rows; r++) {
    const [x, y] = holeXY(board, c, r);
    out.push(`<circle cx="${X(x)}" cy="${Y(y)}" r="${k * 0.45}" fill="#fff" stroke="#c9a54a"/>`);
  }
  if (isStripboard(board)) for (const h of p.layout.cuts ?? []) {
    const pt = at(h);
    if (!pt) continue;
    const d = k * 0.55;
    out.push(`<g stroke="#c62828" stroke-width="${k * 0.28}" stroke-opacity="${side === "back" ? 0.9 : 0.3}"><title>cut ${esc(h)}</title><line x1="${pt[0] - d}" y1="${pt[1] - d}" x2="${pt[0] + d}" y2="${pt[1] + d}"/><line x1="${pt[0] - d}" y1="${pt[1] + d}" x2="${pt[0] + d}" y2="${pt[1] - d}"/></g>`);
  }
  const bodies: string[] = [], pins: string[] = [], labels: string[] = [];
  for (const [id, pl] of Object.entries(p.layout.placed)) {
    const b = bodyBoxMm(board, id, pl), here = pl.side === side;
    bodies.push(`<rect x="${Math.min(X(b.cx - b.w / 2), X(b.cx + b.w / 2))}" y="${Y(b.cy + b.l / 2)}" width="${b.w * k}" height="${b.l * k}" rx="3" `
      + (here ? `fill="#2f3437" fill-opacity="0.16" stroke="#2f3437"/>` : `fill="none" stroke="#787774" stroke-dasharray="5 4"/>`));
    labels.push(`<text x="${X(b.cx)}" y="${Y(b.cy) + k / 2}" text-anchor="middle" fill="${here ? "#111" : "#787774"}" font-weight="${here ? 700 : 400}">${esc(id)}</text>`);
    for (const pc of pinCoords(board, id, pl)) {
      if (!pc.node) continue;
      const n = netOf.get(pc.pinRef), [x, y] = at(pc.node)!;
      if (n !== undefined) holeNet.set(pc.node, n);
      pins.push(`<circle cx="${x}" cy="${y}" r="${k * 0.7}" fill="${n === undefined ? "#fff" : NET_COLOURS[n % NET_COLOURS.length]}" stroke="#111"><title>${esc(pc.pinRef)}</title></circle>`);
    }
  }
  for (const [id, b] of glued) {
    bodies.push(`<rect x="${Math.min(X(b.cx - b.w / 2), X(b.cx + b.w / 2))}" y="${Y(b.cy + b.l / 2)}" width="${b.w * k}" height="${b.l * k}" rx="3" fill="#2f3437" fill-opacity="0.08" stroke="#2f3437" stroke-dasharray="6 4"/>`);
    labels.push(`<text x="${X(b.cx)}" y="${Y(b.cy) + k / 2}" text-anchor="middle" fill="#111" font-weight="700">${esc(id)}</text>`);
  }
  // a wire takes the colour of the connection at either end
  const wires = p.layout.wires.map(w => {
    const n = [w.a, w.b].map(e => netOf.get(e) ?? holeNet.get(e)).find(v => v !== undefined);
    const pts = [w.a, ...(w.via ?? []), w.b].map(at);
    const on = pts.filter((q): q is [number, number] => q !== null);
    // an end that is not a hole is an off-board lead: draw a stub off the board edge with the pin's name
    const off = [w.a, w.b].find(e => !at(e));
    const stub = off && on.length ? `<text x="${on[0][0] + k}" y="${on[0][1] - k}" fill="#111">${esc(off)}</text>` : "";
    const here = w.side === side, col = NET_COLOURS[(n ?? 7) % NET_COLOURS.length];
    return `<polyline points="${on.map(q => q.join(",")).join(" ")}" fill="none" stroke="${col}" stroke-linejoin="round" stroke-linecap="round" `
      + (here ? `stroke-width="${w.kind === "solder" ? k * 0.9 : k * 0.5}" stroke-opacity="${w.kind === "solder" ? 0.55 : 1}"/>` : `stroke-width="${k * 0.25}" stroke-dasharray="3 4" stroke-opacity="0.6"/>`) + stub;
  });
  out.push(...bodies, ...wires, ...pins, ...labels, "</svg>");
  return out.join("\n");
}
