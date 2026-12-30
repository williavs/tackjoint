import assert from "node:assert/strict";
import fs from "node:fs";
import { loadBoard, pinCoords } from "./board.ts";
import { applyExtras } from "./extras.ts";
import type { BoardExtras } from "./extras.ts";
import { cutList } from "./access.ts";
import { benchSheet, orderedByBuild } from "./sheet.ts";
import { applyHomography, invertHomography, solveHomography } from "./homography.ts";
import type { Layout, Wire } from "./types.ts";

const PUB = import.meta.dirname + "/../../public/boards/";
const board = applyExtras(loadBoard(fs.readFileSync(PUB + "curator-radio.js", "utf8")), JSON.parse(fs.readFileSync(PUB + "curator-radio.3d.json", "utf8")) as BoardExtras);
const L: Layout = structuredClone({ placed: { mcu: board.placed!.mcu, tft: board.placed!.tft }, wires: [] });
const netOf = (pin: string) => Object.entries(board.nets).find(([, ps]) => ps.includes(pin))![0];
const lay = (wires: Wire[]): Layout => ({ placed: structuredClone(L.placed), wires });
const W = (id: string, a: string, b: string, side: "front" | "back"): Wire => ({ id, a, b, side });
const lines = (s: string) => s.split("\n");

// a. default layout
{
  const s = benchSheet(board, L);
  const heads = ["BEFORE YOU START", "BUILD STEPS", "CUT LIST", "CONTINUITY TEST, POWER OFF"].map(h => lines(s).indexOf(h));
  assert.ok(heads.every(i => i >= 0), String(heads));
  assert.deepEqual(heads, [...heads].sort((a, b) => a - b));
  const tests = ["Must beep (when the plan is complete):", "Must NOT beep:", "Power rails must NOT beep:"].map(h => lines(s).indexOf(h));   // heading changes while any net is open
  assert.ok(lines(s).includes("Wiring plan: 0 of 18 nets complete, 18 not wired yet."));
  const io12Net = netOf("mcu.IO12");
  assert.ok(lines(s).includes("Not wired yet:") && lines(s).includes(`  ${io12Net}: ${board.nets[io12Net].join(" - ")}`));
  assert.ok(tests.every(i => i > heads[3]) && tests[0] < tests[1] && tests[1] < tests[2]);
  assert.ok(lines(s).includes("Warning: pin 1 not checked against the real part: mcu (07T), tft (08T)."));
  assert.ok(lines(s).some(l => l.startsWith("1. Fit ")) && !s.includes("1.  Fit"));
  assert.ok(!s.includes("STOP:"));
  assert.ok(lines(s).every(l => l.length <= 96 && l === l.trimEnd()));
  assert.ok(/^[\x20-\x7e\n]*$/.test(s));
  assert.ok(s.endsWith("\n") && !s.endsWith("\n\n"));
  assert.equal(s, benchSheet(board, L));
  assert.ok(!s.includes("Date:") && benchSheet(board, L, "2026-12-23").includes("Date: 2026-12-23"));
  console.log("a. default sheet ok");
}

// b. two wires
const io13Net = netOf("mcu.IO13");
const io13TftPin = board.nets[io13Net].find(p => p.startsWith("tft."))!.split(".")[1];
const io13TftHole = pinCoords(board, "tft", L.placed.tft).find(p => p.pinName === io13TftPin)!.node!;
const two = lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", io13TftHole, "back")]);
{
  const s = benchSheet(board, two), build = lines(s).slice(lines(s).indexOf("BUILD STEPS"), lines(s).indexOf("CUT LIST")).join("\n");
  const at = [/Fit ESP32-S3 SuperMini HW-747 \(mcu\)/, /Lay it 07Q to 08Q \(front\)/, /Turn the board over/, /Fit Newxie ST7789 1.14in \(tft\)/, /Carry on with the piece pushed through 08Q in step \d+: lay it 08Q to \d+T \(back\)/].map(r => build.search(r));
  assert.ok(at.every(i => i >= 0), String(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  const cut = lines(s).slice(lines(s).indexOf("CUT LIST") + 2).filter(l => l && !l.startsWith("CONTINUITY")).slice(0, 2);
  assert.equal(cut[0], "Lengths include 3 mm at each end for stripping.");
  assert.equal(lines(s)[lines(s).indexOf("CUT LIST") + 3], "");
  assert.match(cut[1], new RegExp(`^07Q to 08Q \\(front\\) \\+ 08Q to ${io13TftHole} \\(back\\), one piece through 08Q, ${io13Net}: \\d+ mm$`));
  const cl = cutList(board, two);
  assert.equal(cl.length, 2);
  assert.ok(cut[1].endsWith(`: ${Math.ceil(cl[0].path_mm! + cl[1].path_mm! + 1.6 + 6)} mm`), cut[1]);
  assert.ok(!/\bw[34]\b/.test(s), "raw wire ids leaked into the sheet");
  assert.ok(lines(s).every(l => l.length <= 96));
  assert.ok(lines(s).includes("Wiring plan: 1 of 18 nets complete, 17 not wired yet."));
  const io13Line = `  ${io13Net}: ${board.nets[io13Net].join(" - ")}`;
  assert.ok(!lines(s).includes(io13Line) || lines(s).indexOf(io13Line) > lines(s).indexOf("CONTINUITY TEST, POWER OFF"));   // complete net is not in "Not wired yet"
  console.log("b. wired sheet ok");
}

// c. error layout (N3: errors omit build steps, cut list and continuity test)
{
  const s = benchSheet(board, lay([W("w1", "07Q", "06Q", "back")]));
  const ls = lines(s);
  assert.ok(ls.some(l => l.startsWith("STOP:")));
  assert.ok(ls.includes("BEFORE YOU START"));
  assert.ok(ls.some(l => l.startsWith("Wiring plan:")));
  assert.equal(ls[ls.length - 2], "Build steps, cut list and continuity test are left out until the STOP items are fixed.");
  assert.ok(!ls.includes("BUILD STEPS"));
  assert.ok(!ls.includes("CUT LIST"));
  assert.ok(!ls.includes("CONTINUITY TEST, POWER OFF"));
  assert.ok(!s.includes("The build steps below are not safe"));
  assert.ok(ls.every(l => l.length <= 96));
  console.log("c. error sheet ok");
}

// d. homography
{
  const near = (a: number[], b: number[], tol = 1e-9) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < tol, `${a} vs ${b}`));
  const H = [1.2, 0.3, 5, -0.2, 0.9, -3, 0.002, 0.001, 1];
  const src: [number, number][] = [[0, 0], [100, 0], [100, 60], [0, 60]];
  const dst = src.map(p => applyHomography(H, p));
  near(solveHomography(src, dst), H);
  for (const p of [[3, 4], [50, 30], [99, 1], [-10, 70]] as [number, number][]) near(applyHomography(invertHomography(H), applyHomography(H, p)), p);
  const inv = invertHomography(H);
  assert.equal(inv[8], 1);
  // rectangle to rectangle: scale 2 in x, 0.5 in y, translate (10, -4)
  const r = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], [[10, -4], [12, -4], [12, -3.5], [10, -3.5]]);
  near(r, [2, 0, 10, 0, 0.5, -4, 0, 0, 1]);
  near(applyHomography(r, [0.5, 0.5]), [11, -3.75]);
  assert.throws(() => solveHomography([[0, 0], [1, 1], [2, 2], [0, 5]], [[0, 0], [1, 0], [1, 1], [0, 1]]), /degenerate/);
  assert.throws(() => solveHomography([[0, 0], [1, 0], [1, 1]], [[0, 0], [1, 0], [1, 1]]), /4 point/);
  assert.throws(() => solveHomography([[0, 0], [1, 0], [1, 1], [0, 1], [2, 2]], [[0, 0], [1, 0], [1, 1], [0, 1], [2, 2]]), /4 point/);
  console.log("d. homography ok");
}

// e. round 14
{
  const ex = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-corrected.layout.json", "utf8")) as Layout;
  const s = benchSheet(board, ex, "2026-12-23"), ls = lines(s);
  const flat = s.replace(/\n {2,}/g, " ");
  assert.ok(flat.includes("\nNote: tft covers 9 joints and wires that must be done first. The build steps below are already in that order.\n"));
  assert.ok(!s.includes("before fitting tft, which covers it"));
  assert.equal(ls.filter(l => l.startsWith("Note:")).length, 1);
  assert.equal(ls.filter(l => l.includes("pin 1 not checked")).length, 1);
  assert.ok(flat.includes("\nWarning: pin 1 not checked against the real part: mcu (07T), tft (08T), rr (02J), er (07J), rl (02F), el (07F).\n"));
  assert.ok(ls.some(l => /^10\. /.test(l)) && ls.some(l => /^9\. /.test(l)));
  const cutAt = ls.indexOf("CUT LIST");
  assert.deepEqual(ls.slice(cutAt + 1, cutAt + 4), ["", "Lengths include 3 mm at each end for stripping.", ""]);
  const through = ls.filter(l => l.includes("one piece through"));
  assert.equal(through.length, 7);
  const stepsAt = (n: number) => { const i = ls.findIndex(l => l.startsWith(n + ". ")); return ls.slice(i, ls.findIndex((l, j) => j > i && /^\d+\. |^-{10}/.test(l))).join(" ").replace(/\s+/g, " "); };
  assert.ok(stepsAt(4).startsWith("4. One piece of wire does this step and step 21 (see the cut list). Lay it 07R to 14R (front), net 3V3: solder it at 07R and push the rest through 14R (strip it there if the insulation does not fit the hole). Solder on the front face: 07R"));
  assert.ok(stepsAt(4).endsWith("07R") && !stepsAt(4).includes("14R 07R") && !/Solder on the front face:.*14R/.test(stepsAt(4)));
  assert.ok(stepsAt(21).startsWith("21. Carry on with the piece pushed through 14R in step 4: lay it 14R to 14T (back), net 3V3 and solder it at 14T."));
  assert.ok(/Solder on the back face: 14T$/.test(stepsAt(21)));
  assert.ok(stepsAt(1).startsWith("1. Fit 470R left (rl) on the back face with pin 1 in 02F, then solder its 2 pins from the front face."));
  assert.ok(stepsAt(13).startsWith("13. Fit 220uF left (el) on the back face with pin 1 (+) in 07F, then solder its 2 pins from the front face. Pins: + in 07F, - in 08F."));
  assert.ok(through.every(l => /^\d+[A-T] to \d+[A-T] \(front\) \+ \d+[A-T] to \d+[A-T] \(back\), one piece through \d+[A-T](, \S+)?: \d+ mm$/.test(l)), through.join("\n"));
  assert.ok(through.some(l => l.startsWith("07R to 14R (front) + 14R to 14T (back), one piece through 14R, 3V3: ")));
  const beep = ls.slice(ls.indexOf("Must beep (when the plan is complete):"), ls.indexOf("Must NOT beep:")).join(" ");
  assert.ok(beep.includes("mcu.3V3 (07R, front)") && beep.includes("tft.V+ (14T, back)") && beep.includes("jack.TIP") && !beep.includes("jack.TIP ("));
  assert.ok(ls.every(l => l.length <= 96));
  assert.equal(s, benchSheet(board, ex, "2026-12-23"));

  const solo = structuredClone(board), only = netOf("mcu.IO13");
  solo.nets = { [only]: board.nets[only] };
  const s1 = benchSheet(solo, two);
  assert.ok(lines(s1).includes("Wiring plan: all 1 net complete."), "all 1 net");
  assert.ok(lines(benchSheet(solo, L)).includes("Wiring plan: 0 of 1 net complete, 1 not wired yet."));
  console.log("e. round 14 sheet ok");
}

// f. round 14c
{
  const ex = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-corrected.layout.json", "utf8")) as Layout;
  const s = benchSheet(board, ex, "2026-12-23"), ls = lines(s);
  const through = ls.find(l => l.startsWith("07N to 11N (front)"))!;
  assert.ok(through.endsWith(": 33 mm"), through);
  assert.ok(ls.some(l => l.includes("er.- (08J, front, under tft)")) || s.replace(/\n {2,}/g, " ").includes("er.- (08J, front, under tft)"));
  assert.ok(!s.includes("el.- (08F, front, under"));
  const bad: Layout = { placed: structuredClone(ex.placed), wires: [...structuredClone(ex.wires), { id: "bad", a: "08F", b: "10D", side: "back" }] };
  const sb = benchSheet(board, bad), flat = sb.replace(/\n {2,}/g, " ");
  assert.ok(sb.includes("STOP:") && !sb.includes("BUILD STEPS"));
  assert.ok(flat.includes("\nNote: tft covers 9 joints and wires that must be done first.\n") || /\nNote: tft covers \d+ joints and wires that must be done first\.\n/.test(flat), flat.split("\n").filter(l => l.startsWith("Note")).join("|"));
  assert.ok(!/Note:[^\n]*build steps below/.test(flat));
  assert.ok(/Note:[^\n]*The build steps below are already in that order\./.test(s.replace(/\n {2,}/g, " ")));
  console.log("f. round 14c sheet ok");
}

// g. round 20
{
  const done = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-complete.layout.json", "utf8")) as Layout;
  const s = benchSheet(board, done), flat = s.replace(/\n {2,}/g, " ");
  assert.equal(lines(s).filter(l => l.startsWith("Turn the board over")).length, 1);
  assert.ok(/\n1\. Fit /.test(s) && !/\n1\. Run a solder trail/.test(s));
  assert.ok(flat.includes("Run a solder trail 13R to 13L (back), net GND: lay a piece of bare wire along these pads and solder it to each one."));
  assert.ok(flat.includes("Solder a lead from 01R (front) to enc.CLK, net IO1_enc_CLK: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it."));
  assert.ok(lines(s).every(l => l.length <= 96));
  console.log("g. round 20 sheet ok");
}

// h. round 37
{
  const sNone = benchSheet(board, L);
  assert.equal(lines(sNone).some(l => l.startsWith("Already soldered:")), false);
  const withOne = structuredClone(L);
  (withOne.placed.mcu as any).fitted = true;
  const sOne = benchSheet(board, withOne);
  assert.ok(lines(sOne).includes("Already soldered: mcu"), sOne.slice(0, 300));
  const withTwo = structuredClone(L);
  (withTwo.placed.mcu as any).fitted = true;
  (withTwo.placed.tft as any).fitted = true;
  const sTwo = benchSheet(board, withTwo);
  assert.ok(lines(sTwo).includes("Already soldered: mcu, tft"), sTwo.slice(0, 300));
  assert.ok(lines(sTwo).indexOf("Already soldered: mcu, tft") < lines(sTwo).indexOf("BEFORE YOU START"));
  console.log("h. round 37 sheet ok");
}

{
  const step = (kind: "part" | "wire", id: string, holes: string[] = []) => ({ n: 0, kind, id, solderFace: "front" as const, holes, title: "", detail: "", text: "" });
  const note = (refs: { parts: string[]; wires: string[]; pins: string[] }, at = "05C") => ({ level: "warn" as const, code: "solder-first", at, items: [], refs: { ...refs, holes: [at] }, text: "" });
  const pinNote = note({ parts: ["m1"], wires: [], pins: ["u1.GP0"] });
  const wireNote = note({ parts: ["m1"], wires: ["w1"], pins: [] });
  assert.equal(orderedByBuild(pinNote, [step("part", "u1", ["05C"]), step("part", "m1")]), true);
  assert.equal(orderedByBuild(pinNote, [step("part", "m1"), step("part", "u1", ["05C"])]), false, "cover fitted before the joint");
  assert.equal(orderedByBuild(pinNote, [step("part", "u1"), step("part", "m1"), step("part", "u1", ["05C"])]), false, "the joint's own step counts, not the part's first");
  assert.equal(orderedByBuild(wireNote, [step("wire", "w1"), step("part", "m1")]), true);
  assert.equal(orderedByBuild(wireNote, [step("part", "m1")]), false, "a wire missing from the order is not handled");
}
