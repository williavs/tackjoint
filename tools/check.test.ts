import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "tools/check.ts");
const BOARD = "public/boards/curator-radio.js";
const CORRECTED = "examples/curator-radio.rev2-corrected.layout.json";
const FITTED = "examples/curator-radio.rev2-fitted.layout.json";

function run(...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });
}

function assertNoStack(stderr: string) {
  assert.ok(stderr.trim().length > 0, "expected non-empty stderr");
  const stackLine = stderr.split("\n").find(l => l.startsWith("    at "));
  assert.equal(stackLine, undefined, `unexpected stack trace in stderr:\n${stderr}`);
}

{
  const r = run(BOARD);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stdout.includes("errors 22"), r.stdout);
  const errorLines = r.stdout.split("\n").filter(l => l.startsWith("  error "));
  assert.equal(errorLines.length, 22, `expected 22 error lines, got ${errorLines.length}`);
  assert.ok(r.stdout.includes("layout (board default)"), r.stdout);
  assert.ok(r.stdout.includes("solder order: none (fix the errors first)"), r.stdout);
}

{
  const r = run(BOARD, CORRECTED);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("errors 0, warnings 19"), r.stdout);
  assert.ok(r.stdout.includes("nets 11 ok, 7 open, 0 shorted"), r.stdout);
  assert.ok(r.stdout.includes("solder order: 28 steps, 1 board turn"), r.stdout);
}

{
  const r = run(BOARD, CORRECTED, "--json");
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.board, "curator-radio");
  assert.equal(data.rev, 2);
  assert.equal(data.errors.length, 0);
  assert.equal(data.steps, 28);
  assert.equal(data.turns, 1);
  assert.equal(data.cycle, null);
  assert.deepEqual(data.fitted, []);
  const openNets = data.nets.filter((n: { state: string }) => n.state === "open");
  assert.equal(openNets.length, 7);
}

{
  const r = run(BOARD, CORRECTED, "--sheet");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith("BENCH SHEET: curator-radio"), r.stdout.slice(0, 80));
  assert.ok(r.stdout.includes("One piece of wire does this step"), "expected threaded wire step");
}

{
  const r = run(BOARD, FITTED);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("errors 0, warnings 24"), r.stdout);
  assert.ok(r.stdout.includes("nets 18 ok, 0 open, 0 shorted"), r.stdout);
  assert.ok(r.stdout.includes("solder order: 35 steps, 1 board turn"), r.stdout);

  const rJson = run(BOARD, FITTED, "--json");
  assert.equal(rJson.status, 0, rJson.stderr);
  const data = JSON.parse(rJson.stdout);
  assert.equal(data.errors.length, 0);
  assert.deepEqual(data.fitted, ["mcu", "tft"]);
  assert.equal(data.nets.filter((n: { state: string }) => n.state === "ok").length, 18);
  assert.equal(data.steps, 35);
  assert.equal(data.turns, 1);
  assert.equal(data.cycle, null);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perfboard-check-test-"));
try {
  const badJson = path.join(tmpDir, "bad.json");
  fs.writeFileSync(badJson, "{ not valid json", "utf8");
  const rBad = run(BOARD, badJson);
  assert.equal(rBad.status, 2);
  assertNoStack(rBad.stderr);

  const missing = path.join(tmpDir, "does-not-exist.json");
  const rMissing = run(BOARD, missing);
  assert.equal(rMissing.status, 2);
  assertNoStack(rMissing.stderr);

  const rNoArgs = run();
  assert.equal(rNoArgs.status, 2);
  assertNoStack(rNoArgs.stderr);

  const dupWire = path.join(tmpDir, "dup-wire.layout.json");
  fs.writeFileSync(dupWire, JSON.stringify({
    placed: {},
    wires: [
      { id: "w1", a: "01A", b: "02A", side: "front" },
      { id: "w1", a: "03A", b: "04A", side: "front" },
    ],
  }), "utf8");
  const rDup = run(BOARD, dupWire);
  assert.equal(rDup.status, 2);
  assertNoStack(rDup.stderr);

  const fittedLayout = JSON.parse(fs.readFileSync(path.join(ROOT, CORRECTED), "utf8"));
  fittedLayout.placed.mcu.fitted = true;
  const fittedPath = path.join(tmpDir, "fitted-mcu.layout.json");
  fs.writeFileSync(fittedPath, JSON.stringify(fittedLayout), "utf8");
  const rFitted = run(BOARD, fittedPath, "--json");
  assert.equal(rFitted.status, 0, rFitted.stderr);
  const fittedData = JSON.parse(rFitted.stdout);
  assert.deepEqual(fittedData.fitted, ["mcu"]);
  assert.equal(fittedData.steps, 27);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("check cli ok");
