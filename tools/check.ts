import fs from "node:fs";
import path from "node:path";
import { analyze, fittedParts, validateLayout } from "../src/core/access.ts";
import { defaultLayout, loadBoard } from "../src/core/board.ts";
import { applyExtras, type BoardExtras } from "../src/core/extras.ts";
import { benchSheet } from "../src/core/sheet.ts";
import type { Board, Layout } from "../src/core/types.ts";

const USAGE = "Usage: node tools/check.ts <board.js> [layout.json] [--sheet | --json]";

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

function fail(msg: string): never {
  process.stderr.write(`${msg}\n${USAGE}\n`);
  process.exit(2);
}

function isLayoutShape(val: unknown): val is Layout {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const o = val as Record<string, unknown>;
  return Boolean(o.placed && typeof o.placed === "object" && !Array.isArray(o.placed) && Array.isArray(o.wires));
}

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseArgs(argv: string[]): { boardPath: string; layoutPath: string | null; mode: "text" | "sheet" | "json" } {
  const pos: string[] = [];
  let mode: "text" | "sheet" | "json" = "text";
  for (const arg of argv) {
    if (arg === "--sheet" || arg === "--json") {
      const next = arg === "--sheet" ? "sheet" : "json";
      if (mode !== "text" && mode !== next) fail("cannot combine --sheet and --json");
      mode = next;
    } else if (arg.startsWith("-")) {
      fail(`unknown option: ${arg}`);
    } else {
      pos.push(arg);
    }
  }
  if (pos.length < 1) fail("missing board file");
  if (pos.length > 2) fail("too many arguments");
  return { boardPath: pos[0], layoutPath: pos[1] ?? null, mode };
}

function readBoard(boardPath: string): Board {
  let src: string;
  try { src = fs.readFileSync(boardPath, "utf8"); }
  catch (err) { fail(`cannot read board file "${boardPath}": ${errMsg(err)}`); }

  let board: Board;
  try { board = loadBoard(src); }
  catch (err) { fail(`invalid board file "${boardPath}": ${errMsg(err)}`); }

  const ext = path.extname(boardPath);
  const base = ext ? path.basename(boardPath, ext) : path.basename(boardPath);
  const sidecarPath = path.join(path.dirname(boardPath), `${base}.3d.json`);
  if (fs.existsSync(sidecarPath)) {
    try {
      const extras = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as BoardExtras;
      applyExtras(board, extras);
    } catch (err) {
      fail(`invalid sidecar "${sidecarPath}": ${errMsg(err)}`);
    }
  }
  return board;
}

function readLayout(board: Board, layoutPath: string | null): Layout {
  if (!layoutPath) return defaultLayout(board);
  let raw: string;
  try { raw = fs.readFileSync(layoutPath, "utf8"); }
  catch (err) { fail(`cannot read layout file "${layoutPath}": ${errMsg(err)}`); }

  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (err) { fail(`invalid JSON in layout file "${layoutPath}": ${errMsg(err)}`); }

  if (!isLayoutShape(parsed)) {
    fail(`invalid layout file "${layoutPath}": expected a JSON object with "placed" (object) and "wires" (array)`);
  }
  return { placed: parsed.placed, wires: parsed.wires };
}

const { boardPath, layoutPath, mode } = parseArgs(process.argv.slice(2));
const board = readBoard(boardPath);
const layout = readLayout(board, layoutPath);

const validationErrors = validateLayout(board, layout);
if (validationErrors.length) fail(validationErrors.join("\n"));

const an = analyze(board, layout);
const errors = an.problems.filter(p => p.level === "error");
const warnings = an.problems.filter(p => p.level === "warn");
const realSteps = errors.length ? 0 : an.order.steps.filter(s => s.n > 0).length;
const turns = errors.length ? 0 : an.order.steps.filter(s => s.kind === "turn").length;

if (mode === "sheet") {
  process.stdout.write(benchSheet(board, layout, todayISO()));
} else if (mode === "json") {
  const out = {
    board: board.name,
    rev: board.rev ?? null,
    layout: layoutPath,
    placed: Object.keys(layout.placed).length,
    parts: Object.keys(board.parts).length,
    fitted: fittedParts(board, layout),
    wires: layout.wires.length,
    errors: errors.map(({ code, at, text }) => ({ code, at, text })),
    warnings: warnings.map(({ code, at, text }) => ({ code, at, text })),
    nets: an.netStatus.map(({ net, state, missing, shortedWith }) => ({ net, state, missing, shortedWith })),
    steps: realSteps,
    turns,
    cycle: an.order.cycle,
  };
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
} else {
  const lines: string[] = [];
  const revPart = board.rev != null ? ` rev ${board.rev}` : "";
  lines.push(`${board.name}${revPart}, layout ${layoutPath ?? "(board default)"}`);
  lines.push(`parts placed ${Object.keys(layout.placed).length} of ${Object.keys(board.parts).length}, wires ${layout.wires.length}`);
  lines.push(`errors ${errors.length}, warnings ${warnings.length}`);
  for (const e of errors) lines.push(`  error ${e.code}: ${e.text}`);
  const warnCounts = new Map<string, number>();
  for (const w of warnings) warnCounts.set(w.code, (warnCounts.get(w.code) ?? 0) + 1);
  for (const [code, count] of warnCounts) lines.push(`  warn ${code} x${count}`);

  const okN = an.netStatus.filter(n => n.state === "ok").length;
  const openN = an.netStatus.filter(n => n.state === "open").length;
  const shortN = an.netStatus.filter(n => n.state === "short").length;
  lines.push(`nets ${okN} ok, ${openN} open, ${shortN} shorted`);
  for (const n of an.netStatus) {
    if (n.state === "short") lines.push(`  short ${n.net}: joined to ${n.shortedWith.join(", ")}`);
    else if (n.state === "open") lines.push(`  open ${n.net}: not joined: ${n.missing.join(", ")}`);
  }

  if (an.order.cycle) lines.push(`solder order: none (deadlock between ${an.order.cycle.join(", ")})`);
  else if (errors.length) lines.push("solder order: none (fix the errors first)");
  else lines.push(`solder order: ${plural(realSteps, "step")}, ${plural(turns, "board turn")}`);

  process.stdout.write(lines.join("\n") + "\n");
}

process.exit(errors.length > 0 ? 1 : 0);
