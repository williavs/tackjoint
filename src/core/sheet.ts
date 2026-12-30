// The printable bench sheet: plain ASCII text built only from the access.ts analyses.
import { parseHoleId } from "./board.ts";
import { analyze, cover, fittedParts, isStripboard, joints, wireLabel, wireNetName } from "./access.ts";
import type { Problem, SolderStep } from "./access.ts";
import { thickness } from "./extras.ts";
import type { Board, Layout, Side } from "./types.ts";

const WIDTH = 96;

/** A solder-first note the Build order already obeys: its joint or wire comes before the covering part is fitted. */
export function orderedByBuild(p: Problem, steps: readonly SolderStep[]): boolean {
  const at = (kind: string, id?: string, hole?: string | null) => steps.findIndex(s => s.kind === kind && s.id === id && (!hole || s.holes.includes(hole)));
  const jp = p.refs.pins[0]?.split(".")[0];
  const atHole = at("part", jp, p.at);
  const joint = p.refs.wires[0] ? at("wire", p.refs.wires[0]) : atHole >= 0 ? atHole : at("part", jp);
  const cov = at("part", p.refs.parts[0]);
  return joint >= 0 && cov > joint;
}
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Word-wrap `text` to WIDTH; continuation lines get `hang` spaces. Words longer than a line are kept whole. */
function wrap(text: string, indent = "", hang = indent): string[] {
  const out: string[] = [];
  let line = indent, base = indent.length;
  for (const w of text.split(/\s+/).filter(Boolean)) {
    if (line.length > base && line.length + 1 + w.length > WIDTH) { out.push(line); line = hang + w; base = hang.length; }
    else line += (line.length > base ? " " : "") + w;
  }
  out.push(line);
  return out;
}

/** Holes in reading order for a face: rows top to bottom; columns left to right on the front, right to left on the back (board turned over). */
function readingOrder(board: Board, holes: string[], face: Side): string[] {
  const key = (h: string) => { const rc = parseHoleId(board, h)!; return [rc[1], face === "front" ? rc[0] : -rc[0]]; };
  return [...new Set(holes)].sort((a, b) => { const ka = key(a), kb = key(b); return ka[0] - kb[0] || ka[1] - kb[1]; });
}

export function benchSheet(board: Board, layout: Layout, date?: string): string {
  const L: string[] = [];
  const g = board.board;
  L.push(`BENCH SHEET: ${board.name}`, `Board: ${g.cols} columns x ${g.rows} rows${isStripboard(board) ? " (stripboard)" : ""}`);
  if (date) L.push(`Date: ${date}`);
  const already = fittedParts(board, layout);
  if (already.length) L.push(...wrap(`Already soldered: ${already.join(", ")}`, "", "                  "));

  const a = analyze(board, layout);
  const ps = a.problems, errors = ps.filter(p => p.level === "error"), warns = ps.filter(p => p.level === "warn");
  L.push("", "BEFORE YOU START", "");
  if (!ps.length) L.push("Nothing to flag.");
  for (const p of errors) L.push(...wrap(`STOP: ${p.text}`, "", "      "));
  const covered = new Map<string, number>();
  for (const p of warns) if (p.code === "solder-first") covered.set(p.refs.parts[0], (covered.get(p.refs.parts[0]) ?? 0) + 1);
  const pin1 = warns.filter(p => p.code === "pin1").map(p => `${p.refs.parts[0]}${p.at ? ` (${p.at})` : ""}`), done = new Set<string>();
  for (const p of warns) {
    const key = p.code === "solder-first" ? "note:" + p.refs.parts[0] : p.code;
    if (p.code === "solder-first" || p.code === "pin1") { if (done.has(key)) continue; done.add(key); }
    if (p.code === "solder-first") {
      const n = covered.get(p.refs.parts[0])!;
      L.push(...wrap(`Note: ${p.refs.parts[0]} covers ${n === 1 ? "1 joint or wire" : `${n} joints and wires`} that must be done first.${errors.length ? "" : " The build steps below are already in that order."}`, "", "      "));
    } else if (p.code === "pin1") L.push(...wrap(`Warning: pin 1 not checked against the real part: ${pin1.join(", ")}.`, "", "         "));
    else L.push(...wrap(`Warning: ${p.text}`, "", "         "));
  }

  const ns = a.netStatus, okN = ns.filter(n => n.state === "ok").length, open = ns.filter(n => n.state === "open"), shorted = ns.filter(n => n.state === "short").length;
  if (ns.length) {
    L.push("");
    if (okN === ns.length) L.push(`Wiring plan: all ${count(ns.length, "net")} complete.`);
    else L.push(`Wiring plan: ${okN} of ${count(ns.length, "net")} complete${open.length ? `, ${open.length} not wired yet` : ""}${shorted ? `, ${shorted} shorted` : ""}.`);
    if (open.length) {
      L.push("Not wired yet:");
      for (const n of open) L.push(...wrap(`${n.net}: ${n.pins.slice().sort().join(" - ")}`, "  ", "      "));
    }
  }

  if (errors.length) {
    L.push("", "Build steps, cut list and continuity test are left out until the STOP items are fixed.");
    return L.map(l => l.trimEnd()).join("\n") + "\n";
  }

  L.push("", "BUILD STEPS", "");
  const { steps } = a.order;
  const wireById = new Map((layout.wires ?? []).map(w => [w.id, w]));
  if (!steps.length) L.push("Nothing to build.");
  for (const s of steps) {
    if (s.kind === "turn") { L.push("-".repeat(60), ...wrap(s.text), "-".repeat(60)); continue; }
    const lead = `${s.n}. `;
    L.push(...wrap(s.text, lead, " ".repeat(lead.length)));
    const holes = readingOrder(board, s.holes, s.solderFace);
    if (holes.length) L.push(...wrap(`${s.kind === "cut" ? "Cut" : "Solder"} on the ${s.solderFace} face: ${holes.join(" ")}`, "     ", "     "));
  }

  L.push("", "CUT LIST", "");
  const chk = a.check, cuts = a.cutList;
  if (!cuts.length) L.push("No wires to cut.");
  else L.push("Lengths include 3 mm at each end for stripping.", "");
  const cutById = new Map(cuts.map(c => [c.id, c])), threaded = new Map(a.threads.flatMap(t => [[t.front, t], [t.back, t]] as const)), printed = new Set<string>();
  for (const c of cuts) {
    const w = wireById.get(c.id)!, t = threaded.get(c.id);
    const netName = wireNetName(chk, a.unusableWires, w);
    const net = netName ? `, ${netName}` : "";
    if (!t) { L.push(...wrap(`${wireLabel(w)}${net}: ${c.length_mm === null ? "measure in the case" : c.length_mm + " mm"}`)); continue; }
    if (printed.has(t.hole)) continue;
    printed.add(t.hole);
    const f = cutById.get(t.front)!, k = cutById.get(t.back)!, wf = wireById.get(t.front)!, wk = wireById.get(t.back)!;
    const len = f.length_mm === null || k.length_mm === null ? "measure in the case" : Math.ceil(f.path_mm! + k.path_mm! + thickness(board) + 6) + " mm";
    const fNet = wireNetName(chk, a.unusableWires, wf);
    L.push(...wrap(`${wireLabel(wf)} + ${wireLabel(wk)}, one piece through ${t.hole}${fNet ? `, ${fNet}` : ""}: ${len}`));
  }

  const t = a.testSheet;
  L.push("", "CONTINUITY TEST, POWER OFF", "", open.length ? "Must beep (when the plan is complete):" : "Must beep:");
  const nets = new Map<string, string[]>();
  for (const m of t.mustBeep) {
    const chain = nets.get(m.net) ?? [m.from];
    chain.push(m.to);
    nets.set(m.net, chain);
  }
  if (!nets.size) L.push("  (none)");
  const jointOf = new Map(joints(board, layout).map(j => [j.pinRef, j]));
  const covers = { front: cover(board, layout, "front"), back: cover(board, layout, "back") };
  const probe = (pin: string) => {
    const j = jointOf.get(pin);
    if (!j) return pin;
    const over = (covers[j.face].get(j.node) ?? []).find(e => e.partId !== j.partId);
    return `${pin} (${j.node}, ${j.face}${over ? `, under ${over.partId}` : ""})`;
  };
  for (const [net, chain] of nets) L.push(...wrap(`${net}: ${chain.map(probe).join(" - ")}`, "  ", "      "));
  L.push("", "Must NOT beep:");
  if (!t.mustNotBeep.length) L.push("  (none)");
  for (const m of t.mustNotBeep) L.push(...wrap(`${m.a} (${m.netA}) / ${m.b} (${m.netB})`, "  ", "      "));
  L.push("", "Power rails must NOT beep:");
  if (!t.power.length) L.push("  (none)");
  for (const p of t.power) L.push(`  ${p.a} / ${p.b}`);
  if (t.power.length) L.push("  (A short chirp from a capacitor is normal; a steady beep means a short.)");

  return L.map(l => l.trimEnd()).join("\n") + "\n";
}
