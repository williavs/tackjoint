import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { loadBoard, pinCoords } from "./board.ts";
import { applyExtras, boardRectMm, looseOffboardIds, partX } from "./extras.ts";
import type { BoardExtras } from "./extras.ts";
import { airwires, analyze, check, cover, glueLiftMm, netStatus, threads, validateLayout, fittedAt, fittedParts, wireLabel, cutList, expandTrails, joints, problems, solderOrder, testSheet } from "./access.ts";
import { caseToml } from "./caseExport.ts";
import { benchSheet } from "./sheet.ts";
import type { Board, Layout, Placement, Wire } from "./types.ts";

const PUB = import.meta.dirname + "/../../public/boards/";
const fresh = (): Board => applyExtras(loadBoard(fs.readFileSync(PUB + "curator-radio.js", "utf8")), JSON.parse(fs.readFileSync(PUB + "curator-radio.3d.json", "utf8")) as BoardExtras);
const board = fresh(), L: Layout = structuredClone({ placed: { mcu: board.placed!.mcu, tft: board.placed!.tft }, wires: [] });
const netOf = (pin: string) => Object.entries(board.nets).find(([, ps]) => ps.includes(pin))![0];
const tftPeerHole = (mcuPin: string) => {
  const peer = board.nets[netOf("mcu." + mcuPin)].find(p => p.startsWith("tft."))!.split(".")[1];
  return pinCoords(board, "tft", L.placed.tft).find(p => p.pinName === peer)!.node!;
};
const W = (id: string, a: string, b: string, side: "front" | "back", extra: Partial<Wire> = {}): Wire => ({ id, a, b, side, ...extra });
const lay = (wires: Wire[] = [], placed: Record<string, Placement> = {}): Layout => ({ placed: { ...structuredClone(L.placed), ...placed }, wires });
const codes = (b: Board, l: Layout) => problems(b, l).map(p => p.code);
const find = (b: Board, l: Layout, code: string) => problems(b, l).filter(p => p.code === code);
const errorCodes = (b: Board, l: Layout) => [...new Set(problems(b, l).filter(p => p.level === "error").map(p => p.code))].sort();

// a. joints: through-hole parts have joints on the far face
{
  const js = joints(board, L);
  assert.equal(js.length, 18 + 7);
  for (const j of js) assert.equal(j.face, j.partId === "mcu" ? "front" : "back", j.pinRef);
  assert.deepEqual(js.find(j => j.pinRef === "mcu.TX"), { pinRef: "mcu.TX", partId: "mcu", node: "01T", face: "front" });
  console.log("a. joints ok");
}

// b. problems
{
  const ps = problems(board, L);
  assert.deepEqual(ps.filter(p => p.level === "error"), [], "default layout has errors");
  const flagged = Object.entries(board.parts).filter(([, p]) => (p as any).guess).map(([id]) => id).sort();
  assert.deepEqual(flagged, ["el", "er", "mcu", "rl", "rr", "tft"]);
  const gp = ps.filter(p => p.code === "guess");
  assert.equal(gp.length, 1); assert.equal(gp[0].level, "warn"); assert.deepEqual(gp[0].items.slice().sort(), flagged); assert.deepEqual(gp[0].refs.parts.slice().sort(), flagged);
  assert.equal(gp[0].text, "6 parts have sizes that were never measured (mcu, tft, rl, rr, el, er): clearance results that involve them are provisional.");
  assert.deepEqual(ps.filter(p => p.code === "pin1").map(p => p.items[0]).sort(), ["mcu", "tft"]);
  assert.ok(ps.every(p => p.level === "warn"));
  assert.deepEqual(new Set(codes(board, L)), new Set(["guess", "pin1", "tight"]));

  // mcu is on the back, tht: its joints are on the FRONT. A back wire on its pin 07Q (IO13) is the wrong face.
  let l = lay([W("w1", "07Q", "06Q", "back")]);
  let ps1 = find(board, l, "wire-wrong-face");
  assert.equal(ps1.length, 1);
  assert.equal(ps1[0].level, "error"); assert.equal(ps1[0].at, "07Q"); assert.deepEqual(ps1[0].items, ["w1", "mcu.IO13"]);
  assert.match(ps1[0].text, /front face/);
  assert.deepEqual(errorCodes(board, l), ["wire-wrong-face"]);
  // the same wire on the front is fine
  assert.deepEqual(errorCodes(board, lay([W("w1", "07Q", "06Q", "front")])), []);

  // front wire at 08S (tft body covers it: standoff 2.5 >= 1) -> solder-first, naming tft
  l = lay([W("w1", "08S", "10S", "front")]);
  const sf = find(board, l, "solder-first");
  assert.equal(sf.length, 1); assert.equal(sf[0].level, "warn"); assert.deepEqual(sf[0].items, ["w1", "tft"]); assert.equal(sf[0].at, "08S");
  assert.deepEqual(errorCodes(board, l), []);
  // tft standoff 0 on a clone -> no room for a wire
  const flat = fresh(); (flat.parts.tft as any).standoff_mm = 0;
  const wt = find(flat, l, "wire-through-body");
  assert.equal(wt.length, 1); assert.equal(wt[0].level, "error"); assert.deepEqual(wt[0].items, ["w1", "tft"]);
  assert.equal(find(flat, l, "solder-first").length, 0);

  // rl on the front at 08R, under the tft. rl box z = 0..2.5 (standoff 0, height 2.5), tft box z = 2.5..6.5: x/y overlap but the
  // z ranges only touch (2.5 < 2.5 is false) -> NO body-overlap. With rl standoff 1 -> z 1..3.5 overlaps 2.5..6.5 -> body-overlap.
  l = lay([], { rl: { side: "front", col: "08", row: "R" } });
  assert.equal(find(board, l, "body-overlap").length, 0);
  assert.deepEqual(errorCodes(board, l), []);
  const raised = fresh(); (raised.parts.rl as any).standoff_mm = 1;
  const bo = find(raised, l, "body-overlap");
  assert.equal(bo.length, 1); assert.equal(bo[0].level, "error"); assert.deepEqual(bo[0].items, ["rl", "tft"]);

  // rl front at 03T: its pin 1 (4 holes along) lands on mcu 5V (07T); with the 6.5 mm body (U5) centered at 05T, the body no longer covers 07T, so only pin-clash and unused-pin fire
  l = lay([], { rl: { side: "front", col: "03", row: "T" } });
  const pc = find(board, l, "pin-clash");
  assert.equal(pc.length, 1); assert.equal(pc[0].level, "error"); assert.equal(pc[0].at, "07T"); assert.deepEqual(pc[0].items, ["mcu.5V", "rl.Pin 1"]);
  assert.deepEqual(errorCodes(board, l), ["pin-clash", "unused-pin"]);

  // no-pad: pads only on the front -> mcu joints (front) fine, tft joints (back) have no pad
  const frontOnly = fresh(); frontOnly.board.pads = "front";
  const np = find(frontOnly, L, "no-pad");
  assert.equal(np.length, 7); assert.ok(np.every(p => p.items[0].startsWith("tft.")));
  assert.equal(find(frontOnly, lay([W("w1", "02A", "03A", "back")]), "no-pad").filter(p => p.items[0] === "w1").length, 2);

  // joint-covered: mcu moved so the tft body (front, standoff 2.5) covers its front joints -> warn solder-first mcu before tft;
  // with tft standoff 0 the joints cannot be reached -> joint-covered error (and pin-hits-body, 0 < 1.5 protrusion)
  const cl = lay([], { mcu: { side: "back", col: "12", row: "T" } });
  assert.ok(find(board, cl, "solder-first").some(p => p.items[1] === "tft" && p.items[0].startsWith("mcu.")));
  assert.ok(find(flat, cl, "joint-covered").every(p => p.level === "error" && p.items[1] === "tft"));
  assert.ok(find(flat, cl, "joint-covered").length > 0);
  assert.ok(find(flat, cl, "pin-hits-body").length > 0);

  // tight: el (11.5 mm tall, 6.3 mm square) on the back at 04H covers cols 01..05 (hole centre inside body + 0.9); a back wire end at 06H is one hole away
  const t2 = lay([W("w1", "06H", "06G", "back")], { el: { side: "back", col: "04", row: "H" } });
  const tt = find(board, t2, "tight");
  assert.ok(tt.some(p => p.level === "warn" && p.items[0] === "w1" && p.items[1] === "el"), JSON.stringify(tt));
  // refs: typed copy of items plus `at`
  const ww = find(board, lay([W("wmy0bad", "07Q", "06Q", "back")]), "wire-wrong-face")[0];
  assert.deepEqual(ww.refs, { parts: [], wires: ["wmy0bad"], pins: ["mcu.IO13"], holes: ["07Q"] });
  assert.equal(ww.text, "Wire 07Q to 06Q (back) touches mcu.IO13 at 07Q on the back face, but that pin is soldered on the front face. Move the wire to the front face.");
  assert.ok(!ww.text.includes("wmy0bad"));
  assert.deepEqual(find(board, lay([W("t9", "07P", "08P", "front", { kind: "solder" })]), "solder-first")[0].text, "Lay wire 07P to 08P trail (front) before fitting tft, which covers it.");
  assert.deepEqual(find(board, L, "pin1")[0].refs, { parts: ["mcu"], wires: [], pins: [], holes: ["07T"] });
  for (const p of [...problems(board, lay([W("w1", "07Q", "06Q", "back"), W("w2", "08S", "10S", "front")], { rl: { side: "front", col: "03", row: "T" } }))])
    for (const it of p.items) assert.ok(Object.values(p.refs).some(a => a.includes(it)), p.code + " " + it);
  assert.equal(wireLabel(W("x", "07Q", "08Q", "front")), "07Q to 08Q (front)");
  assert.equal(wireLabel(W("x", "07P", "08P", "front", { kind: "solder" })), "07P to 08P trail (front)");
  console.log("b. problems ok");
}

// c. solderOrder
{
  const so = solderOrder(board, lay([W("w1", "08S", "10S", "front")]));
  assert.equal(so.cycle, null);
  const ids = so.steps.map(s => s.kind + ":" + s.id);
  assert.deepEqual(ids, ["wire:w1", "part:mcu", "turn:turn-1", "part:tft"]);
  assert.ok(ids.indexOf("wire:w1") < ids.indexOf("part:tft"));
  assert.deepEqual(so.steps.map(s => s.n), [1, 2, 0, 3]);   // a turn is n = 0; real steps count without gaps
  assert.equal(so.steps[0].text, "Lay wire 08S to 10S (front) and solder it.");
  const real = so.steps.filter(s => s.kind !== "turn");
  for (let i = 1; i < real.length; i++) if (real[i].solderFace !== real[i - 1].solderFace)
    assert.equal(so.steps[so.steps.indexOf(real[i]) - 1].kind, "turn");
  assert.deepEqual(solderOrder(board, L).steps.map(s => s.id), ["mcu", "turn-1", "tft"]);   // no previous face: both orders need one turn, a tie starts on the front (mcu joints are on the front)

  // Real-geometry cycle: tft (front) at 04T and mcu (back) at 07T. tft body (cols 04..10, rows T..) covers the mcu's FRONT joints at
  // col 07 (standoff 2.5) -> mcu before tft; the mcu body (back, cols 01..07, rows T..L) covers the tft's BACK joints at cols 04..07 -> tft before mcu.
  // (They also share hole 07T; irrelevant to the order.)
  const cyc = solderOrder(board, lay([W("w9", "01A", "02A", "front")], { tft: { side: "front", col: "04", row: "T" } }));
  assert.deepEqual(cyc.cycle, ["mcu", "tft"]);
  assert.deepEqual(cyc.steps, []);
  // a part is soldered before a wire lands on its pin: w3 ends on mcu.IO13 (07Q), w4 ends on tft.CL (12T); tft covers 08Q on the front
  const two = solderOrder(board, lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", "12T", "back")]));
  assert.equal(two.cycle, null);
  assert.deepEqual(two.steps.map(s => s.id), ["mcu", "w3", "turn-1", "tft", "w4"]);
  assert.equal(two.steps.find(s => s.id === "tft")!.text, "Fit Newxie ST7789 1.14in (tft) on the front face with pin 1 (BL) in 08T, then solder its 7 pins from the back face. Keep the body 2.5 mm off the board (header strip or spacer).");
  // off-board wire sorts after all on-board items
  const off = solderOrder(board, lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", "12T", "back"), W("w5", "jack.TIP", "03D", "back")]));
  assert.equal(off.cycle, null);
  assert.deepEqual(off.steps.map(s => s.id), ["mcu", "w3", "turn-1", "tft", "w4", "w5"]);
  // fittedAt: indexes into the steps of `two` = mcu, w3, turn-1, tft, w4
  assert.deepEqual(fittedAt(board, lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", "12T", "back")]), -1), { parts: [], wires: [], face: null });
  const two2 = lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", "12T", "back")]);
  assert.deepEqual(fittedAt(board, two2, 1), { parts: ["mcu"], wires: ["w3"], face: "front" });
  assert.deepEqual(fittedAt(board, two2, 2), { parts: ["mcu"], wires: ["w3"], face: "back" });
  assert.deepEqual(fittedAt(board, two2, 4), { parts: ["mcu", "tft"], wires: ["w3", "w4"], face: "back" });
  assert.throws(() => fittedAt(board, two2, 5), RangeError);
  console.log("c. solderOrder ok");
}

// d. testSheet
{
  const ts = testSheet(board, L);
  const expected = Object.values(board.nets).reduce((n, p) => n + Math.max(0, p.length - 1), 0);
  assert.equal(ts.mustBeep.length, expected);
  assert.deepEqual(ts.mustBeep.find(m => m.net === "GND"), { net: "GND", from: "bnext.leg1", to: "bprev.leg1" });
  assert.deepEqual(ts.power, [{ a: "3V3", b: "GND" }]);
  // Data: 07T = mcu.5V (listed in no net: labelled by its pin ref), 08T = tft.BL, orthogonal neighbours, no wire between.
  const pair = ts.mustNotBeep.find(m => m.a === "07T" && m.b === "08T");
  assert.deepEqual(pair, { a: "07T", b: "08T", netA: "mcu.5V", netB: netOf("tft.BL") });
  const bl = ts.mustNotBeep.find(m => m.a === "08T" && m.b === "09T");
  assert.ok(bl, "tft BL/DC are adjacent joints of different nets");
  // A wire joining 07M (mcu.IO9) with 08T (tft.BL) cannot be error-free (07M is the mcu's own side on the back, 08T the tft's own side on
  // the front, so either face is wrong at one end), so the "wire removes the pair" case uses a back wire 08T-09T (tft joint face): valid, merges the two.
  const wired = lay([W("w1", "08T", "09T", "back")]);
  assert.deepEqual(errorCodes(board, wired), ["net-short"]);   // valid faces, but 08T/09T are different nets, so the wire is a net-short (was: no errors)
  const ts2 = testSheet(board, wired);
  assert.ok(!ts2.mustNotBeep.some(m => m.a === "08T" && m.b === "09T"));
  assert.ok(ts2.mustNotBeep.some(m => m.a === "07T" && m.b === "08T"));
  assert.ok(ts2.mustNotBeep.some(m => m.a === "09T" && m.b === "10T"));
  // a component with no net is labelled by its pins, or "free pad" when it has none
  const free = testSheet(board, lay([W("w1", "02B", "03B", "back"), W("w2", "03A", "04A", "back")])).mustNotBeep.find(m => m.a === "03B" && m.b === "03A");
  assert.deepEqual(free, { a: "03B", b: "03A", netA: "free pad", netB: "free pad" });
  console.log("d. testSheet ok");
}

// d2. solder trails join every hole on their path; jumpers do not
{
  const trail = { placed: {}, wires: [W("t", "08S", "10S", "back", { kind: "solder", via: ["09S"] })] } as Layout;
  assert.deepEqual(expandTrails(board, trail).wires.map(w => [w.id, w.a, w.b]), [["t#0", "08S", "09S"], ["t#1", "09S", "10S"]]);
  const plain = W("p", "08S", "09S", "back", { kind: "solder" });   // orthogonal neighbours, no via: unchanged (was 08S-10S; that now expands, see d3)
  assert.deepEqual(expandTrails(board, { placed: {}, wires: [plain] }).wires, [plain]);
  const c = check(board, trail);
  assert.equal(c.find("08S"), c.find("09S")); assert.equal(c.find("09S"), c.find("10S"));
  const j = check(board, { placed: {}, wires: [W("j", "08S", "10S", "back", { kind: "jumper", via: ["09S"] })] });
  assert.equal(j.find("08S"), j.find("10S")); assert.notEqual(j.find("09S"), j.find("08S"));
  console.log("d2. trails ok");
}

// d3. a trail is solder along the pads: it joins every hole its straight segments pass over (centre within 0.9 mm)
{
  const T = (a: string, b: string, side: "front" | "back" = "front", via?: string[]) => ({ placed: {}, wires: [W("t", a, b, side, { kind: "solder", ...(via ? { via } : {}) })] }) as Layout;
  const comp = (l: Layout, ...hs: string[]) => { const c = check(board, l); return new Set(hs.map(h => c.find(h))).size; };
  const ids = (l: Layout) => expandTrails(board, l).wires.map(w => w.id + ":" + w.a + ">" + w.b);
  // 1. straight, over 07Q without it being listed
  assert.deepEqual(ids(T("06Q", "08Q")), ["t#0:06Q>07Q", "t#1:07Q>08Q"]);
  assert.equal(comp(T("06Q", "08Q"), "06Q", "07Q", "08Q"), 1);
  // 2. diagonal 06Q -> 08S passes exactly over 07R
  assert.deepEqual(ids(T("06Q", "08S")), ["t#0:06Q>07R", "t#1:07R>08S"]);
  assert.equal(comp(T("06Q", "08S"), "06Q", "07R", "08S"), 1);
  // 3. 06Q -> 08R passes between centres (1.14 mm away): only its two ends
  assert.deepEqual(ids(T("06Q", "08R")), ["t:06Q>08R"]);   // two holes, no via: returned unchanged
  assert.equal(comp(T("06Q", "08R"), "06Q", "08R"), 1);
  assert.notEqual(comp(T("06Q", "08R"), "06Q", "07R", "07Q"), 1);
  // 4. real board: front trail over mcu.IO13 (07Q, joint on the front) is right; back trail is the wrong face at 07Q
  const front = lay([W("t", "06Q", "08Q", "front", { kind: "solder" })]), back = lay([W("t", "06Q", "08Q", "back", { kind: "solder" })]);
  assert.equal(find(board, front, "wire-wrong-face").length, 0);
  assert.deepEqual(errorCodes(board, front).filter(c => c === "wire-wrong-face"), []);
  const wf = find(board, back, "wire-wrong-face");
  assert.equal(wf.length, 1); assert.equal(wf[0].at, "07Q"); assert.deepEqual(wf[0].items, ["t", "mcu.IO13"]);
  // the mid hole counts for ordering and for testSheet too
  assert.deepEqual(solderOrder(board, front).steps.map(s => s.id).slice(0, 2), ["mcu", "t"]);
  assert.ok(testSheet(board, lay([W("t", "07S", "10S", "back", { kind: "solder" })])).mustNotBeep.some(m => m.a === "09T" && m.b === "09S"));
  // a hole under a body that is only crossed (not listed) still counts: front trail 06S -> 10S crosses the tft body at 08S..10S
  const under = find(board, lay([W("t", "06S", "10S", "front", { kind: "solder" })]), "solder-first");
  assert.deepEqual(under.map(p => p.items), [["t", "tft"]]);
  // 5. off-board end: error, left unexpanded
  const off = T("06Q", "jack.TIP");
  const tp = find(board, { ...lay(), wires: off.wires }, "trail-offboard");
  assert.equal(tp.length, 1); assert.equal(tp[0].level, "error"); assert.deepEqual(tp[0].items, ["t"]);
  assert.deepEqual(expandTrails(board, off).wires, off.wires);
  // jumpers and leads are untouched
  const jm = { placed: {}, wires: [W("j", "06Q", "08Q", "front", { kind: "jumper" })] } as Layout;
  assert.deepEqual(expandTrails(board, jm).wires, jm.wires);
  console.log("d3. trail geometry ok");
}

// d4. netStatus, net-short, validateLayout
{
  const ns = netStatus(board, L);
  assert.equal(ns.length, 18); assert.ok(ns.every(n => n.state === "open" && n.missing.length > 0 && n.shortedWith.length === 0));
  assert.deepEqual(ns.map(n => n.net), ns.map(n => n.net).sort((a, b) => a.localeCompare(b)));
  const io13Net = netOf("mcu.IO13"), io13TftHole = tftPeerHole("IO13");
  const two = lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", io13TftHole, "back")]), n2 = netStatus(board, two);
  assert.deepEqual(n2.filter(n => n.state === "ok").map(n => n.net), [io13Net]);
  assert.equal(n2.filter(n => n.state === "open").length, 17);
  assert.equal(n2[n2.length - 1].net, io13Net);
  const gnd = netStatus(board, L).find(n => n.net === "GND")!;
  assert.deepEqual(gnd.missing.sort(), ["bnext.leg1", "bprev.leg1", "enc.GND", "jack.RING2", "jack.SLEEVE", "tft.G"]);   // everything but the first on-board placed pin's component (ties prefer an on-board hole)
  assert.equal(gnd.missing.length, 6);
  const sh = lay([W("ws", "07R", "07S", "front")]), n3 = netStatus(board, sh);
  assert.deepEqual(n3.slice(0, 2).map(n => [n.net, n.state, n.shortedWith]), [["3V3", "short", ["GND"]], ["GND", "short", ["3V3"]]]);
  const ps = find(board, sh, "net-short");
  assert.equal(ps.length, 1); assert.equal(ps[0].level, "error"); assert.equal(ps[0].at, null); assert.deepEqual(ps[0].items, ["ws"]); assert.deepEqual(ps[0].refs.wires, ["ws"]);
  assert.equal(ps[0].text, "Nets 3V3 and GND are joined: remove or move one of: 07R to 07S (front).");
  assert.equal(find(board, two, "net-short").length, 0);

  assert.deepEqual(validateLayout(board, L), []);
  assert.deepEqual(validateLayout(board, two), []);
  const bad = (mut: (l: any) => void) => { const l: any = structuredClone(lay([W("w3", "07Q", "08Q", "front")])); mut(l); return validateLayout(board, l); };
  assert.deepEqual(bad(l => { l.placed = []; }), ["layout.placed must be an object"]);
  assert.deepEqual(bad(l => { l.wires = {}; }), ["layout.wires must be an array"]);
  assert.deepEqual(bad(l => { l.placed.jack = { side: "front", col: "01", row: "A" }; }), ['placed "jack": not an on-board part of this board']);
  assert.deepEqual(bad(l => { l.placed.zzz = { side: "front", col: "01", row: "A" }; }), ['placed "zzz": not an on-board part of this board']);
  assert.deepEqual(bad(l => { l.placed.mcu.side = "top"; }), ['placed "mcu": side "top" must be "front" or "back"']);
  assert.deepEqual(bad(l => { l.placed.mcu.col = "99"; }), ['placed "mcu": col "99" is not a column of this board']);
  assert.deepEqual(bad(l => { l.placed.mcu.row = "Z"; }), ['placed "mcu": row "Z" is not a row of this board']);
  assert.deepEqual(bad(l => { l.placed.mcu.rot = 45; }), ['placed "mcu": rot 45 must be 0, 90, 180 or 270']);
  assert.match(bad(l => { l.placed.mcu = { side: "back", col: "03", row: "T" }; })[0], /^placed "mcu": pin "[^"]+" lands outside the board$/);
  assert.deepEqual(bad(l => { l.wires[0].b = "99Z"; }), ['wire "w3": end b "99Z" is not a hole on this board']);
  assert.deepEqual(bad(l => { l.wires[0].a = "jack.NOPE"; }), ['wire "w3": end a "jack.NOPE" is not a pin of an off-board part on this board']);
  assert.deepEqual(validateLayout(board, { ...lay([W("w3", "jack.TIP", "08Q", "front")]) }), []);
  assert.deepEqual(bad(l => { l.wires[0].b = "07Q"; }), ['wire "w3": ends a and b are the same ("07Q")']);
  assert.deepEqual(bad(l => { l.wires[0].side = "up"; }), ['wire "w3": side "up" must be "front" or "back"']);
  assert.deepEqual(bad(l => { l.wires[0].kind = "rope"; }), ['wire "w3": kind "rope" must be jumper, solder or lead']);
  assert.deepEqual(bad(l => { l.wires[0].via = ["07Q", "xx"]; }), ['wire "w3": via "xx" is not a hole on this board']);
  assert.deepEqual(bad(l => { l.wires.push({ ...l.wires[0] }); }), ['wire "w3": id is used by more than one wire']);
  assert.deepEqual(bad(l => { l.wires[0].id = 5; }), ["wire #0: id must be a non-empty string"]);
  console.log("d4. netStatus, net-short, validateLayout ok");
}

// e. caseToml, checked against a separate implementation of the case generator's rule
const parts = (toml: string) => toml.split("[[part]]").slice(1).map(blk => Object.fromEntries(blk.trim().split("\n").map(l => { const i = l.indexOf(" = "); return [l.slice(0, i), l.slice(i + 3)]; })));
const unq = (s: string) => JSON.parse(s);
// hole [col,row] 0-based from the TOML label "T07" (row letter then column), row 0 = "A" at the bottom
const holeOfLabel = (b: Board, s: string): [number, number] => {
  const m = s.match(/^([A-Z])(\d+)$/)!;
  return [b.board.colLabels.indexOf(m[2]), "ABCDEFGHIJKLMNOPQRST".indexOf(m[1])];
};
function generatorPin(b: Board, partId: string, pinIdx: number, e: Record<string, string>): [number, number] {
  const pins = (b.parts[partId] as any).pins as [number, number, string][];
  const [px, py] = [pins[pinIdx][0] - pins[0][0], -(pins[pinIdx][1] - pins[0][1])];     // own frame, +y up, relative to pin 1
  let x = px, y = py;
  if (unq(e.side) === "bottom") x = -x;                                                  // flip about the board Y axis
  const a = Number(e.rot) * Math.PI / 180;                                               // counter-clockwise seen from the front
  const rx = x * Math.cos(a) - y * Math.sin(a), ry = x * Math.sin(a) + y * Math.cos(a);
  const [c0, r0] = holeOfLabel(b, unq(e.pin1));
  return [c0 + Math.round(rx), r0 + Math.round(ry)];
}
{
  const b = fresh();
  b.parts.asym = { label: "asym", kind: "onboard", w: 3, h: 4, pins: [[0, 0, "a"], [2, 0, "b"], [0, 3, "c"]] } as any;
  for (const side of ["front", "back"] as const) for (const rot of [0, 90, 180, 270]) {
    const l: Layout = { placed: { asym: { side, col: "07", row: "J", rot } }, wires: [] };
    const e = parts(caseToml(b, l)).find(p => unq(p.name) === "asym")!;
    assert.equal(unq(e.side), side === "front" ? "top" : "bottom");
    assert.equal(Number(e.rot), side === "front" ? (360 - rot) % 360 : rot);
    pinCoords(b, "asym", l.placed.asym).forEach((pc, i) => {
      assert.ok(pc.inBounds);
      const want: [number, number] = [pc.c, b.board.rows - 1 - pc.r];
      assert.deepEqual(generatorPin(b, "asym", i, e), want, `${side} rot ${rot} pin ${i}`);
    });
  }
  // pin1_at from the hole-derived default: -(centre offset) with y flipped, 2.54 pitch: w3 h4 -> [-2.54, 3.81]
  const e0 = parts(caseToml(b, { placed: { asym: { side: "front", col: "07", row: "J" } }, wires: [] })).find(p => unq(p.name) === "asym")!;
  assert.equal(e0.pin1_at, "[-2.54, 3.81]");
  assert.equal(e0.size, "[7.62, 10.16, 3]");

  const toml = caseToml(board, L);
  const ps = parts(toml);
  const mcu = ps.find(p => unq(p.name) === "mcu")!, tft = ps.find(p => unq(p.name) === "tft")!;
  assert.equal(unq(mcu.pin1), "T07"); assert.equal(unq(mcu.side), "bottom"); assert.equal(mcu.rot, "0");
  assert.deepEqual(generatorPin(board, "mcu", 9, mcu), holeOfLabel(board, "T01"));
  assert.equal((board.parts.mcu as any).pins[9][2], "TX");
  assert.equal(unq(tft.pin1), "T08"); assert.equal(unq(tft.side), "top");
  assert.deepEqual(generatorPin(board, "tft", 6, tft), holeOfLabel(board, "T14"));
  assert.equal((board.parts.tft as any).pins[6][2], "V+");
  assert.equal(mcu.size, "[18, 22.6, 4.3]"); assert.equal(mcu.z, "2.5"); assert.equal(mcu.guess, "true");
  assert.ok(toml.startsWith('# not placed, left out of the case: rl, rr, el, er, jack, enc, bnext, bprev\nboard = "4x6"\ncols = 14\nrows = 20\n'));
  assert.equal(ps.filter(p => p.offboard).length, 0);
  assert.equal(ps.length, 2);
  assert.throws(() => caseToml({ ...board, board: { ...board.board, cols: 15 } }, L), /no case board/);
  // case keys written flat
  const cb = fresh(); (cb.parts.tft as any).case = { out: "top", port: [3.5] };
  const ct = parts(caseToml(cb, L)).find(p => unq(p.name) === "tft")!;
  assert.equal(ct.out, '"top"'); assert.equal(ct.port, "[3.5]");
  console.log("e. caseToml ok");
}

// f. cutList
{
  const l = lay([W("j1", "02C", "06C", "front", { kind: "jumper" }), W("j2", "jack.TIP", "05D", "back", { kind: "lead" }), W("s1", "02E", "06E", "back", { kind: "solder" }),
    W("j3", "02G", "02G", "front", {}), W("j4", "02K", "04K", "front", { kind: "jumper", via: ["02M", "04M"] })]);
  const cl = cutList(board, l);
  assert.deepEqual(cl.map(c => c.id), ["j1", "j2", "j3", "j4"]);
  assert.equal(cl[0].length_mm, 17);            // ceil(4 * 2.54 + 6) = ceil(16.16)
  assert.equal(cl[1].length_mm, null); assert.match(cl[1].note, /off-board/); assert.equal(cl[1].kind, "lead");
  assert.equal(cl[2].length_mm, 6);
  assert.equal(cl[3].length_mm, Math.ceil(2 * 2.54 * 2 + 2 * 2.54 + 6 - 1e-9));   // K->M 2 holes, M->M 2 holes, M->K 2 holes: 6 holes = 15.24 + 6 = 21.24 -> 22
  assert.equal(cl[3].length_mm, 22);
  console.log("f. cutList ok");
}
assert.deepEqual(cover(board, L, "front").get("08S"), [{ partId: "tft", standoff_mm: 2.5 }]);
assert.equal(cover(board, L, "front").has("07S"), false);
assert.deepEqual(cover(board, L, "back").get("07S"), [{ partId: "mcu", standoff_mm: 2.5 }]);
console.log("cover ok");

// g. airwires
{
  const aw = airwires(board, L), chk = check(board, L);
  const io9Net = netOf("mcu.IO9"), io9Peer = board.nets[io9Net].find(p => p.startsWith("tft."))!;
  const io9 = aw.filter(w => w.net === io9Net);
  assert.equal(io9.length, 1);
  assert.deepEqual([io9[0].a, io9[0].b].sort(), ["mcu.IO9", io9Peer]);
  const gndPos = board.nets.GND.filter(p => chk.pinToNode.has(p)).length;
  assert.equal(aw.filter(w => w.net === "GND").length, gndPos - 1);
  let wantTotal = 0;
  for (const ns of netStatus(board, L)) {
    if (ns.state !== "open") continue;
    const g = new Set(ns.pins.filter(p => chk.pinToNode.has(p)).map(p => chk.find(chk.pinToNode.get(p)!))).size;
    if (g > 1) wantTotal += g - 1;
  }
  assert.equal(aw.length, wantTotal);

  const hMcu = pinCoords(board, "mcu", L.placed.mcu).find(p => p.pinName === "IO9")!.node!;
  const hTft = pinCoords(board, "tft", L.placed.tft).find(p => p.pinName === io9Peer.split(".")[1])!.node!;
  // a single wire between mcu (front joint) and tft (back joint) is wrong-face at one end, so it does not remove the airwire
  const awBad = airwires(board, lay([W("a1", hMcu, hTft, "front")]));
  assert.equal(awBad.filter(w => w.net === io9Net).length, 1);
  // two valid wires meeting at a spare hole (08M) complete the net and remove its airwire
  const aw2 = airwires(board, lay([W("a1", hMcu, "08M", "front"), W("a2", "08M", hTft, "back")]));
  assert.equal(aw2.filter(w => w.net === io9Net).length, 0);
  assert.equal(aw2.length, aw.length - 1);

  // shorted nets still get airwires for their remaining unjoined pin groups
  const sh = airwires(board, lay([W("ws", "07R", "07S", "front")]));
  assert.equal(sh.filter(w => w.net === "3V3").length, 2);
  assert.equal(sh.filter(w => w.net === "GND").length, gndPos - 1);
  assert.ok(sh.length > 0);
  console.log("g. airwires ok");
}

// h. adversarial
{
  // K1: net wired to an unused pin (belongs to no net)
  const k1: Layout = {
    placed: { mcu: { side: "front", col: "01", row: "T", rot: 0 }, rl: { side: "front", col: "09", row: "M", rot: 0 } },
    wires: [W("w1", "07M", "09M", "back"), W("w2", "07M", "07S", "back")],
  };
  assert.ok(check(board, k1).shorts.some(s => s.reason === "unused-pin-short" && s.unusedPins.includes("mcu.RX")));
  const up = find(board, k1, "unused-pin");
  assert.equal(up.length, 1);
  assert.equal(up[0].level, "error");
  assert.equal(up[0].at, null);
  assert.deepEqual(up[0].items.slice().sort(), ["mcu.RX", "w1", "w2"]);
  assert.deepEqual(up[0].refs.wires.slice().sort(), ["w1", "w2"]);
  assert.deepEqual(up[0].refs.pins, ["mcu.RX"]);
  assert.equal(up[0].text, "Net AUDIO_L_GPIO is joined to mcu.RX, a pin that is in no net: remove or move one of: 07M to 07S (back), 07M to 09M (back).");
  const ns1 = netStatus(board, k1).find(n => n.net === "AUDIO_L_GPIO")!;
  assert.equal(ns1.state, "short");
  assert.deepEqual(ns1.shortedWith, ["mcu.RX"]);

  // K2: unsolderable wire (wire-wrong-face) must not make a net "ok" or suppress its airwire
  const k2base: Layout = {
    placed: { mcu: { side: "back", col: "07", row: "T", rot: 0 }, rl: { side: "front", col: "08", row: "M", rot: 0 } },
    wires: [],
  };
  assert.deepEqual(errorCodes(board, k2base), []);
  const hIo6 = pinCoords(board, "mcu", k2base.placed.mcu).find(p => p.pinName === "IO6")!.node!;
  const hRl0 = pinCoords(board, "rl", k2base.placed.rl).find(p => p.pinName === "Pin 0")!.node!;
  const k2: Layout = { placed: k2base.placed, wires: [W("w1", hIo6, hRl0, "back")] };
  assert.deepEqual(errorCodes(board, k2), ["wire-wrong-face"]);
  const ns2 = netStatus(board, k2).find(n => n.net === "AUDIO_L_GPIO")!;
  assert.equal(ns2.state, "open");
  assert.deepEqual(ns2.missing, ["rl.Pin 0"]);
  assert.equal(airwires(board, k2).filter(a => a.net === "AUDIO_L_GPIO").length, 1);

  // K2b: home = largest connected group (tie: one with an on-board hole, then earliest pin in net's pin list); missing = pins not in home (incl. unplaced)
  const k2b = lay([W("w1", "07R", "08R", "front"), W("w2", "08R", "14T", "back")]);
  assert.deepEqual(errorCodes(board, k2b), []);
  const ns3v3 = netStatus(board, k2b).find(n => n.net === "3V3")!;
  assert.equal(ns3v3.state, "open");
  assert.deepEqual(ns3v3.missing, ["enc.+"]);
  assert.deepEqual(netStatus(board, L).find(n => n.net === "3V3")!.missing, ["enc.+", "tft.V+"]);   // tie: the on-board mcu.3V3 beats the earlier off-board enc.+
  assert.deepEqual(netStatus(board, k2base).find(n => n.net === "AUDIO_L_MID")!.missing, ["el.+"]);

  // K3a: pin off the board
  const k3a: Layout = { placed: { rl: { side: "front", col: "13", row: "A", rot: 0 } }, wires: [] };
  const pob = find(board, k3a, "pin-off-board");
  assert.equal(pob.length, 1);
  assert.equal(pob[0].level, "error");
  assert.equal(pob[0].text, 'rl: pin "Pin 1" is off the board.');
  assert.ok(pob[0].refs.parts.includes("rl") && pob[0].refs.pins.includes("rl.Pin 1"));

  // K3b: body extends past the board edge with all pins on the board
  const br = boardRectMm(board);
  assert.ok(Math.abs((br.x1 - br.x0) - 40) < 1e-9 && Math.abs((br.y1 - br.y0) - 60) < 1e-9);
  const noSize = fresh(); delete (noSize.board as any).size_mm;
  const brDef = boardRectMm(noSize);
  assert.ok(Math.abs((brDef.x1 - brDef.x0) - (13 + 3.2) * 2.54) < 1e-9 && Math.abs((brDef.y1 - brDef.y0) - (19 + 3.2) * 2.54) < 1e-9);
  const k3b: Layout = { placed: { tft: { side: "front", col: "08", row: "A", rot: 0 } }, wires: [] };
  assert.equal(find(board, k3b, "pin-off-board").length, 0);
  const bo3 = find(board, k3b, "body-overhang");
  assert.equal(bo3.length, 1);
  assert.equal(bo3[0].level, "warn");
  assert.equal(bo3[0].text, "tft: body extends 25.9 mm past the board edge.");
  assert.deepEqual(bo3[0].refs.parts, ["tft"]);

  // K4: caseToml comments left-out parts in board order; omits comment when every part is complete
  const k4onlyMcu = caseToml(board, { placed: { mcu: L.placed.mcu }, wires: [] }).split("\n");
  assert.equal(k4onlyMcu[0], "# not placed, left out of the case: tft, rl, rr, el, er, jack, enc, bnext, bprev");
  assert.equal(k4onlyMcu[1], 'board = "4x6"');
  const k4FullBoard = fresh();
  for (const [, p] of Object.entries(k4FullBoard.parts)) {
    if (p.kind === "offboard") partX(p).case = { size: [6, 6, 6], out: ["-x"], at: [0, 0] };
  }
  const k4all = caseToml(k4FullBoard, {
    placed: {
      ...L.placed,
      rl: { side: "front", col: "01", row: "A" },
      rr: { side: "front", col: "01", row: "C" },
      el: { side: "front", col: "08", row: "A" },
      er: { side: "front", col: "11", row: "A" },
    },
    wires: [],
  });
  assert.ok(k4all.startsWith('board = "4x6"\n'));

  // K5a: dangling-end
  const k5a = find(board, lay([W("w1", "03K", "04K", "front")]), "dangling-end");
  assert.equal(k5a.length, 2);
  assert.ok(k5a.every(p => p.level === "warn" && p.refs.wires.includes("w1")));
  assert.deepEqual(k5a.map(p => p.text).sort(), [
    "Wire 03K to 04K (front) ends at 03K, where nothing else is connected.",
    "Wire 03K to 04K (front) ends at 04K, where nothing else is connected.",
  ]);
  assert.equal(find(board, lay([W("w3", "07Q", "08Q", "front"), W("w4", "08Q", "12T", "back")]), "dangling-end").length, 0);
  const k5trail = find(board, lay([W("t1", "02B", "04B", "back", { kind: "solder" }), W("w2", "03B", "07S", "back")]), "dangling-end");
  assert.deepEqual(k5trail.map(p => p.at).sort(), ["02B", "04B"]);
  const k5via = find(board, lay([W("j1", "02B", "04B", "back", { kind: "jumper", via: ["03B"] }), W("w2", "03B", "07S", "back")]), "dangling-end");
  assert.ok(k5via.some(p => p.at === "03B" && p.refs.wires.includes("w2")));

  // K5b: duplicate-wire
  const k5dup = find(board, lay([W("w1", "03K", "04K", "front"), W("w2", "04K", "03K", "front")]), "duplicate-wire");
  assert.equal(k5dup.length, 1);
  assert.equal(k5dup[0].level, "warn");
  assert.deepEqual(k5dup[0].refs.wires.slice().sort(), ["w1", "w2"]);
  assert.ok(k5dup[0].text.includes("03K to 04K (front)") && k5dup[0].text.includes("04K to 03K (front)"));
  assert.equal(find(board, lay([W("w1", "03K", "04K", "front"), W("w2", "03K", "04K", "back")]), "duplicate-wire").length, 0);

  // K6: vias are routing waypoints for non-trails (excluded from solderOrder holes), shown in wireLabel
  assert.equal(wireLabel(W("x", "03K", "03M", "front", { via: ["06M"] })), "03K via 06M to 03M (front)");
  assert.equal(wireLabel(W("x", "03K", "03M", "front", { kind: "solder", via: ["06M"] })), "03K via 06M to 03M trail (front)");
  assert.equal(wireLabel(W("x", "03K", "03M", "front", { via: ["06M", "06N"] })), "03K via 06M, 06N to 03M (front)");
  const k6so = solderOrder(board, lay([
    W("wj", "03K", "03M", "front", { via: ["06M"] }),
    W("wl", "jack.TIP", "03D", "back", { kind: "lead", via: ["04D"] }),
    W("wt", "08S", "10S", "back", { kind: "solder", via: ["09S"] }),
  ]));
  assert.deepEqual(k6so.steps.find(s => s.id === "wj")!.holes, ["03K", "03M"]);
  assert.deepEqual(k6so.steps.find(s => s.id === "wl")!.holes, ["03D"]);
  assert.deepEqual(k6so.steps.find(s => s.id === "wt")!.holes, ["08S", "09S", "10S"]);

  // K7: deterministic problem texts under wire shuffling
  const k7w = [W("wa", "07R", "06R", "front"), W("wb", "06R", "06S", "front"), W("wc", "06S", "07S", "front")];
  const k7a = problems(board, lay(k7w));
  const k7b = problems(board, lay([k7w[2], k7w[0], k7w[1]]));
  assert.deepEqual(k7a.map(p => p.text).sort(), k7b.map(p => p.text).sort());
  assert.equal(k7a.find(p => p.code === "net-short")!.text, k7b.find(p => p.code === "net-short")!.text);
  assert.equal(
    k7a.find(p => p.code === "net-short")!.text,
    "Nets 3V3 and GND are joined: remove or move one of: 06R to 06S (front), 06S to 07S (front), 07R to 06R (front).",
  );
  // also verify unused-pin and duplicate-wire stay identical when shuffled
  const k7u1 = find(board, k1, "unused-pin")[0].text;
  const k7u2 = find(board, { placed: k1.placed, wires: k1.wires.slice().reverse() }, "unused-pin")[0].text;
  assert.equal(k7u1, k7u2);
  const k7d1 = find(board, lay([W("w1", "03K", "04K", "front"), W("w2", "04K", "03K", "front")]), "duplicate-wire")[0].text;
  const k7d2 = find(board, lay([W("w2", "04K", "03K", "front"), W("w1", "03K", "04K", "front")]), "duplicate-wire")[0].text;
  assert.equal(k7d1, k7d2);

  console.log("h. adversarial ok");
}

// i. round 8
{
  // E1: caseToml top-level unplaced key (always written, before first [[part]], all left-out parts)
  const e1Mcu = caseToml(board, { placed: { mcu: L.placed.mcu }, wires: [] }).split("\n");
  const e1FirstPart = e1Mcu.indexOf("[[part]]");
  assert.deepEqual(e1Mcu.slice(0, e1FirstPart), [
    "# not placed, left out of the case: tft, rl, rr, el, er, jack, enc, bnext, bprev",
    'board = "4x6"',
    "cols = 14",
    "rows = 20",
    'unplaced = ["tft", "rl", "rr", "el", "er", "jack", "enc", "bnext", "bprev"]',
    "",
  ]);
  const e1FullBoard = fresh();
  for (const [, p] of Object.entries(e1FullBoard.parts)) {
    if (p.kind === "offboard") partX(p).case = { size: [6, 6, 6], out: ["-x"], at: [0, 0] };
  }
  const e1All = caseToml(e1FullBoard, {
    placed: {
      ...L.placed,
      rl: { side: "front", col: "01", row: "A" },
      rr: { side: "front", col: "01", row: "C" },
      el: { side: "front", col: "08", row: "A" },
      er: { side: "front", col: "11", row: "A" },
    },
    wires: [],
  }).split("\n");
  const e1AllFirstPart = e1All.indexOf("[[part]]");
  assert.deepEqual(e1All.slice(0, e1AllFirstPart), [
    'board = "4x6"',
    "cols = 14",
    "rows = 20",
    "unplaced = []",
    "",
  ]);
  assert.ok(!e1All[0].startsWith("#"));

  // E2: solder-deadlock surfaced in problems(), ignored by netAnalysis usable-wires filter
  assert.equal(find(board, L, "solder-deadlock").length, 0);
  const e2Two: Layout = {
    placed: { mcu: { side: "front", col: "07", row: "L", rot: 0 }, tft: { side: "back", col: "08", row: "R", rot: 90 } },
    wires: [],
  };
  const e2TwoErrs = problems(board, e2Two).filter(p => p.level === "error");
  assert.deepEqual(e2TwoErrs.map(p => p.code), ["solder-deadlock"]);
  assert.equal(e2TwoErrs[0].at, null);
  assert.deepEqual(e2TwoErrs[0].items, ["mcu", "tft"]);
  assert.deepEqual(e2TwoErrs[0].refs, { parts: ["mcu", "tft"], wires: [], pins: [], holes: [] });
  assert.equal(e2TwoErrs[0].text, "mcu and tft block each other: whichever is fitted first covers joints of the other. Move one of them.");

  const e2Wire: Layout = {
    placed: { mcu: { side: "front", col: "08", row: "J", rot: 0 }, tft: { side: "back", col: "05", row: "L", rot: 90 } },
    wires: [W("w0", "05I", "13E", "front")],
  };
  const e2WireErrs = problems(board, e2Wire).filter(p => p.level === "error");
  assert.deepEqual(e2WireErrs.map(p => p.code), ["solder-deadlock"]);
  assert.deepEqual(e2WireErrs[0].items, ["mcu", "tft", "w0"]);
  assert.deepEqual(e2WireErrs[0].refs, { parts: ["mcu", "tft"], wires: ["w0"], pins: [], holes: [] });
  assert.equal(e2WireErrs[0].text, "No soldering order works for: mcu, tft, wire 05I to 13E (front). Each one covers a joint another needs. Move one of them.");
  // deadlocked wire w0 (on tft.DA at 05I) still joins its net (IO10_tft_DA, mcu.IO10 at 08D)
  const daNet = netOf("tft.DA");
  const daMcuPin = board.nets[daNet].find(p => p.startsWith("mcu."))!.split(".")[1];
  const daMcuHole = pinCoords(board, "mcu", e2Wire.placed.mcu).find(p => p.pinName === daMcuPin)!.node!;
  const e2NetLayout: Layout = { placed: e2Wire.placed, wires: [...e2Wire.wires, W("w1", "13E", daMcuHole, "back")] };
  assert.deepEqual(errorCodes(board, e2NetLayout), ["solder-deadlock"]);
  assert.equal(netStatus(board, e2NetLayout).find(n => n.net === daNet)!.state, "ok");

  // E3: wire-wrong-face fix hint (opposite faces vs move wire to the other face)
  const e3Opp = find(board, lay([W("wopp", "07P", "11T", "front")]), "wire-wrong-face");
  assert.equal(e3Opp.length, 1);
  assert.equal(
    e3Opp[0].text,
    "Wire 07P to 11T (front) touches tft.DA at 11T on the front face, but that pin is soldered on the back face. The pins this wire joins are soldered on opposite faces: split it at a spare hole, one piece on each face, pushed through that hole.",
  );
  const e3Same = find(board, lay([W("wsame", "08T", "09T", "front")]), "wire-wrong-face");
  assert.equal(e3Same.length, 2);
  assert.equal(
    e3Same[0].text,
    "Wire 08T to 09T (front) touches tft.BL at 08T on the front face, but that pin is soldered on the back face. Move the wire to the back face.",
  );
  assert.equal(
    e3Same[1].text,
    "Wire 08T to 09T (front) touches tft.DC at 09T on the front face, but that pin is soldered on the back face. Move the wire to the back face.",
  );

  // E4: wire step text and bench sheet cut list name the wire's net iff its component carries exactly one net
  const e4Net = netOf("mcu.IO13"), e4TftHole = tftPeerHole("IO13");
  const e4 = lay([
    W("w1", "07Q", "08Q", "front"),         // IO13 net (1 net)
    W("w2", "08Q", e4TftHole, "back"),      // IO13 net (1 net)
    W("w3", "03K", "04K", "front"),         // no net
    W("w4", "07R", "07S", "front"),         // 3V3 + GND (2 nets)
  ]);
  const e4Steps = new Map(solderOrder(board, e4).steps.map(s => [s.id, s.text]));
  const e4N = new Map(solderOrder(board, e4).steps.map(s => [s.id, s.n]));   // 07Q-08Q and 08Q-tft are a threaded pair through 08Q
  assert.equal(e4Steps.get("w1"), `One piece of wire does this step and step ${e4N.get("w2")} (see the cut list). Lay it 07Q to 08Q (front), net ${e4Net}: solder it at 07Q and push the rest through 08Q (strip it there if the insulation does not fit the hole).`);
  assert.equal(e4Steps.get("w2"), `Carry on with the piece pushed through 08Q in step ${e4N.get("w1")}: lay it 08Q to ${e4TftHole} (back), net ${e4Net} and solder it at ${e4TftHole}.`);
  assert.equal(e4Steps.get("w3"), "Lay wire 03K to 04K (front) and solder it.");
  assert.equal(e4Steps.get("w4"), "Lay wire 07R to 07S (front) and solder it.");
  const e4Cut = benchSheet(board, lay(e4.wires.slice(0, 3))).split("\n").filter(l => / mm$/.test(l));
  assert.deepEqual(e4Cut, [
    `07Q to 08Q (front) + 08Q to ${e4TftHole} (back), one piece through 08Q, ${e4Net}: 18 mm`,   // ceil(2.54 + 7.62 + 1.6 + 6)
    "03K to 04K (front): 9 mm",
  ]);
  // e4 itself has a net-short error (w4), so benchSheet leaves out the cut list (N3)
  assert.deepEqual(benchSheet(board, e4).split("\n").filter(l => / mm$/.test(l)), []);

  console.log("i. round 8 ok");
}

// j. case completeness
{
  const blocks = (toml: string) => toml.split("[[part]]").slice(1).map(blk => blk.trim().split("\n"));
  const unplacedOf = (toml: string): string[] => {
    const line = toml.split("\n").find(l => l.startsWith("unplaced = "));
    assert.ok(line, "missing unplaced line");
    return JSON.parse(line.slice("unplaced = ".length));
  };
  const copy = () => structuredClone(board);

  // a. default layout, sidecar as shipped (no case data on any off-board part)
  const tomlA = caseToml(board, L);
  const psA = parts(tomlA);
  assert.deepEqual(psA.map(p => unq(p.name)), ["mcu", "tft"]);
  const wantUnplacedA = Object.keys(board.parts).filter(id => !(id in L.placed));
  assert.deepEqual(unplacedOf(tomlA), wantUnplacedA);
  assert.equal(tomlA.split("\n")[0], `# not placed, left out of the case: ${wantUnplacedA.join(", ")}`);
  assert.equal(tomlA.includes("offboard"), false);

  // b. jack with complete case data
  const bB = copy();
  partX(bB.parts.jack).case = { size: [6, 12, 5], out: ["-x"], at: [-3, 4], port: [6.5], guess: true };
  const tomlB = caseToml(bB, L);
  const jackLines = blocks(tomlB).find(ls => ls[0] === 'name = "jack"');
  assert.deepEqual(jackLines, [
    'name = "jack"',
    "offboard = true",
    "size = [6, 12, 5]",
    'out = ["-x"]',
    "at = [-3, 4]",
    "port = [6.5]",
    "guess = true",
  ]);
  assert.deepEqual(unplacedOf(tomlB), wantUnplacedA.filter(id => id !== "jack"));

  // b2. off-board part.guess: true writes guess = true once whether or not case.guess is also set
  const bB2 = copy();
  partX(bB2.parts.jack).guess = true;
  partX(bB2.parts.jack).case = { size: [6, 12, 5], out: ["-x"], at: [-3, 4] };
  assert.equal(blocks(caseToml(bB2, L)).find(ls => ls[0] === 'name = "jack"')!.filter(l => l === "guess = true").length, 1);
  partX(bB2.parts.jack).case!.guess = true;
  assert.equal(blocks(caseToml(bB2, L)).find(ls => ls[0] === 'name = "jack"')!.filter(l => l === "guess = true").length, 1);

  // c. incomplete off-board parts are left out and listed in unplaced
  const bC1 = copy();
  partX(bC1.parts.jack).case = { size: [6, 12, 5], at: [-3, 4] };
  const tomlC1 = caseToml(bC1, L);
  assert.equal(parts(tomlC1).some(p => unq(p.name) === "jack"), false);
  assert.ok(unplacedOf(tomlC1).includes("jack"));

  const bC2 = copy();
  partX(bC2.parts.jack).case = { size: [6, 12, 5], out: ["-x"] };
  const tomlC2 = caseToml(bC2, L);
  assert.equal(parts(tomlC2).some(p => unq(p.name) === "jack"), false);
  assert.ok(unplacedOf(tomlC2).includes("jack"));

  // d. jack positioned by pin1 + pin1_at instead of at
  const bD = copy();
  partX(bD.parts.jack).case = { size: [6, 12, 5], out: ["-x"], pin1: "A01", pin1_at: [0, 0] };
  const tomlD = caseToml(bD, L);
  const jackD = blocks(tomlD).find(ls => ls[0] === 'name = "jack"');
  assert.deepEqual(jackD, [
    'name = "jack"',
    "offboard = true",
    "size = [6, 12, 5]",
    'out = ["-x"]',
    'pin1 = "A01"',
    "pin1_at = [0, 0]",
  ]);
  assert.equal(unplacedOf(tomlD).includes("jack"), false);

  // e. tft with case keys including colliding size/rot: computed keys win, extra case keys follow in order
  const bE = copy();
  partX(bE.parts.tft).case = { out: ["lid"], port: [14.9, 24.9], port_at: [0, 2.5], size: [1, 1, 1], rot: 90 };
  const tomlE = caseToml(bE, L);
  const baseTftLines = blocks(tomlA).find(ls => ls[0] === 'name = "tft"')!;
  const tftE = blocks(tomlE).find(ls => ls[0] === 'name = "tft"')!;
  assert.deepEqual(tftE, [
    ...baseTftLines,
    'out = ["lid"]',
    "port = [14.9, 24.9]",
    "port_at = [0, 2.5]",
  ]);
  const tftEObj = parts(tomlE).find(p => unq(p.name) === "tft")!;
  assert.equal(tftEObj.size, "[17.8, 33, 4]");
  assert.equal(tftEObj.rot, "0");

  // f. mcu with case.step: step is written and size is NOT written
  const bF = copy();
  partX(bF.parts.mcu).case = { step: "adafruit:5426" };
  const tomlF = caseToml(bF, L);
  const mcuF = blocks(tomlF).find(ls => ls[0] === 'name = "mcu"')!;
  assert.ok(mcuF.includes('step = "adafruit:5426"'));
  assert.equal(mcuF.some(l => l.startsWith("size = ")), false);

  // g. nested object in case throws an Error naming part and key
  const bG1 = copy();
  partX(bG1.parts.tft).case = { out: "top", bad_obj: { a: 1 } };
  assert.throws(
    () => caseToml(bG1, L),
    (err: unknown) => err instanceof Error && err.message.includes("tft") && err.message.includes("bad_obj"),
  );
  const bG2 = copy();
  partX(bG2.parts.jack).case = { size: [6, 12, 5], out: ["-x"], at: [-3, 4], nested: { x: 2 } };
  assert.throws(
    () => caseToml(bG2, L),
    (err: unknown) => err instanceof Error && err.message.includes("jack") && err.message.includes("nested"),
  );

  // h. whole output of (b) parses as valid TOML via python3 tomllib
  const pyArgs = ["-I", "-c", "import tomllib,sys; print(sorted(tomllib.loads(sys.stdin.read()).keys()))"];
  try {
    let out: string;
    try {
      out = execFileSync("python3", pyArgs, { input: tomlB, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch (e: any) {
      if (!String(e?.stderr ?? "").includes("uv run python3")) throw e;
      out = execFileSync("uv", ["run", "python3", ...pyArgs], { input: tomlB, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    }
    assert.equal(out, "['board', 'cols', 'part', 'rows', 'unplaced']");
  } catch (err: any) {
    const stderr = String(err?.stderr ?? "");
    if (stderr.includes("ModuleNotFoundError") && stderr.includes("tomllib")) {
      console.log("j(h): skipping tomllib check (tomllib unavailable)");
    } else {
      throw err;
    }
  }

  console.log("j. case completeness ok");
}

// k. round 12
{
  // N1: analyze() exposes all fields matching standalone wrappers
  const n1L = lay([W("w1", "07Q", "08Q", "front"), W("w2", "08Q", "12T", "back"), W("wbad", "07P", "11T", "front")]);
  const a = analyze(board, n1L);
  assert.deepEqual(a.problems, problems(board, n1L));
  assert.deepEqual(a.netStatus, netStatus(board, n1L));
  assert.deepEqual(a.airwires, airwires(board, n1L));
  assert.deepEqual(a.order, solderOrder(board, n1L));
  assert.deepEqual(a.cutList, cutList(board, n1L));
  assert.deepEqual(a.testSheet, testSheet(board, n1L));
  assert.deepEqual([...a.unusableWires], ["wbad"]);
  assert.equal(a.check.ok.length, check(board, n1L).ok.length);

  // N4: wire net label omitted for unusable wires and components with unused pins
  const n4a = analyze(board, lay([W("wbad", "07Q", "12T", "front")]));   // wire-wrong-face -> unusable
  assert.ok(n4a.unusableWires.has("wbad"));
  assert.equal(n4a.order.steps.find(s => s.id === "wbad")!.text, "Lay wire 07Q to 12T (front) and solder it.");
  const n4b = analyze(board, lay([W("wun", "07T", "07S", "front")]));   // mcu.5V (unused) + mcu.GND (GND)
  assert.equal(n4b.order.steps.find(s => s.id === "wun")!.text, "Lay wire 07T to 07S (front) and solder it.");
  const n4cNet = netOf("mcu.IO13");
  const n4c = lay([W("wok", "07Q", "08Q", "front")]);
  assert.equal(solderOrder(board, n4c).steps.find(s => s.id === "wok")!.text, `Lay wire 07Q to 08Q (front), net ${n4cNet}, and solder it.`);
  assert.ok(benchSheet(board, n4c).includes(`07Q to 08Q (front), ${n4cNet}: 9 mm`));

  // N5: SMD own pin does not cause wire-through-body or solder-deadlock
  for (const so of [0, 2.5]) {
    const sb = fresh();
    partX(sb.parts.rl).mount = "smd";
    partX(sb.parts.rl).standoff_mm = so;
    const sl: Layout = { placed: { rl: { side: "front", col: "02", row: "A", rot: 0 } }, wires: [W("w1", "02A", "02B", "front")] };
    const sa = analyze(sb, sl);
    assert.deepEqual(sa.problems.filter(p => p.level === "error"), [], `smd standoff=${so} errors`);
    assert.equal(sa.problems.filter(p => p.code === "solder-first").length, 0, `smd standoff=${so} solder-first`);
    assert.equal(sa.order.cycle, null);
    assert.deepEqual(sa.order.steps.map(s => s.id), ["rl", "w1"]);
    // crossing under rl between two other holes is still reported
    const cross: Layout = { placed: sl.placed, wires: [W("wx", "04A", "04B", "front")] };
    const ca = analyze(sb, cross);
    assert.ok(ca.problems.some(p => p.code === (so === 0 ? "wire-through-body" : "solder-first") && p.refs.parts.includes("rl")), `cross standoff=${so}`);
  }

  // N6: wire id colliding with part id rejected by validateLayout; refs classify by kind
  const vPart = validateLayout(board, lay([W("mcu", "07Q", "08Q", "front")]));
  assert.ok(vPart.some(m => m.includes("mcu")), String(vPart));
  const vOff = validateLayout(board, lay([W("jack", "07Q", "08Q", "front")]));
  assert.ok(vOff.some(m => m.includes("jack")), String(vOff));
  const vDup = validateLayout(board, lay([W("w1", "07Q", "08Q", "front"), W("w1", "06Q", "05Q", "front")]));
  assert.ok(vDup.some(m => m.includes("w1")), String(vDup));
  const n6a = analyze(board, lay([W("mcu", "07Q", "06Q", "back")]));
  const n6wf = n6a.problems.find(p => p.code === "wire-wrong-face")!;
  assert.deepEqual(n6wf.refs.wires, ["mcu"]);
  assert.deepEqual(n6wf.refs.parts, []);
  const n6pin1 = n6a.problems.find(p => p.code === "pin1" && p.items[0] === "mcu")!;
  assert.deepEqual(n6pin1.refs.parts, ["mcu"]);
  assert.deepEqual(n6pin1.refs.wires, []);

  // N8: caseToml hardening
  {
    const unplacedOf = (toml: string): string[] => JSON.parse(toml.split("\n").find(l => l.startsWith("unplaced = "))!.slice("unplaced = ".length));
    // (a) on-board guess is computed from part.guess only; case.guess is ignored
    const b8a = fresh();
    delete partX(b8a.parts.mcu).guess;
    partX(b8a.parts.mcu).case = { guess: true };
    const mcuNoGuess = parts(caseToml(b8a, L)).find(p => unq(p.name) === "mcu")!;
    assert.equal("guess" in mcuNoGuess, false);
    const b8a2 = fresh();
    partX(b8a2.parts.mcu).guess = true;
    partX(b8a2.parts.mcu).case = { guess: false };
    assert.equal(parts(caseToml(b8a2, L)).find(p => unq(p.name) === "mcu")!.guess, "true");

    // (b) null or undefined in case treated as absent everywhere
    const b8b = fresh();
    partX(b8b.parts.tft).case = { out: ["lid"], port: null, proud: undefined };
    partX(b8b.parts.jack).case = { size: [6, 12, 5], out: ["-x"], at: [-3, 4], port: null, pad: undefined };
    const t8b = caseToml(b8b, L);
    const tft8b = parts(t8b).find(p => unq(p.name) === "tft")!;
    assert.equal("port" in tft8b, false);
    assert.equal("proud" in tft8b, false);
    const jack8b = parts(t8b).find(p => unq(p.name) === "jack")!;
    assert.equal("port" in jack8b, false);
    assert.equal("pad" in jack8b, false);

    // (c) off-board completeness requires real values
    const badCases: Record<string, unknown>[] = [
      { size: [6, 12], out: ["-x"], at: [0, 0] },
      { size: [6, NaN, 5], out: ["-x"], at: [0, 0] },
      { step: "", out: ["-x"], at: [0, 0] },
      { size: [6, 12, 5], out: "", at: [0, 0] },
      { size: [6, 12, 5], out: [], at: [0, 0] },
      { size: [6, 12, 5], out: [""], at: [0, 0] },
      { size: [6, 12, 5], out: ["-x"], at: [0] },
      { size: [6, 12, 5], out: ["-x"], at: [0, Infinity] },
      { size: [6, 12, 5], out: ["-x"], pin1: "", pin1_at: [0, 0] },
      { size: [6, 12, 5], out: ["-x"], pin1: "A01", pin1_at: [0] },
    ];
    for (const bc of badCases) {
      const b8c = fresh();
      partX(b8c.parts.jack).case = bc;
      const t8c = caseToml(b8c, L);
      assert.ok(unplacedOf(t8c).includes("jack"), `expected unplaced for ${JSON.stringify(bc)}`);
    }
    const b8cOk = fresh();
    partX(b8cOk.parts.jack).case = { step: "jack.step", out: ["-x"], at: [1, 2] };
    assert.equal(unplacedOf(caseToml(b8cOk, L)).includes("jack"), false);

    // (d) non-finite number anywhere in output throws naming part and key
    const b8d1 = fresh();
    partX(b8d1.parts.tft).case = { proud: NaN };
    assert.throws(() => caseToml(b8d1, L), (e: unknown) => e instanceof Error && e.message.includes("tft") && e.message.includes("proud"));
    const b8d2 = fresh();
    partX(b8d2.parts.jack).case = { size: [6, 12, 5], out: ["-x"], at: [0, 0], port: [Infinity] };
    assert.throws(() => caseToml(b8d2, L), (e: unknown) => e instanceof Error && e.message.includes("jack") && e.message.includes("port"));

    // (e) placed on-board part with ANY pin off the board throws (pin 1 in bounds, pin 2 out)
    const l8e: Layout = { placed: { rl: { side: "front", col: "13", row: "A", rot: 0 } }, wires: [] };
    assert.throws(() => caseToml(board, l8e), /rl/);
  }

  // N9: dangling trail tip includes turn-back vias
  {
    // repro: trail 01A -> 01B with via ["01C"] on the front leaves 01C dangling
    const d1 = find(board, lay([W("t1", "01A", "01B", "front", { kind: "solder", via: ["01C"] })]), "dangling-end");
    assert.ok(d1.some(p => p.at === "01C" && p.refs.wires.includes("t1")), JSON.stringify(d1));
    // even when 01A and 01B are connected by other wires, 01C stays dangling
    const d2 = find(board, lay([
      W("t1", "01A", "01B", "front", { kind: "solder", via: ["01C"] }),
      W("wa", "01A", "02A", "front"),
      W("wb", "01B", "02B", "front"),
    ]), "dangling-end");
    assert.ok(d2.some(p => p.at === "01C" && p.refs.wires.includes("t1")), JSON.stringify(d2));
    assert.ok(!d2.some(p => p.at === "01A" || p.at === "01B"), JSON.stringify(d2));
    // L-bend via does not turn back on itself -> not dangling
    const d3 = find(board, lay([
      W("t1", "01A", "02C", "front", { kind: "solder", via: ["01C"] }),
      W("wa", "01A", "02A", "front"),
      W("wb", "02C", "03C", "front"),
    ]), "dangling-end");
    assert.ok(!d3.some(p => p.at === "01C"), JSON.stringify(d3));
  }

  console.log("k. round 12 ok");
}

// l. round 13
{
  // Known case: mcu on front at 07L rot 180 beside tft at 08T overlaps by ~0.12 mm (< 0.5 mm)
  const tightL: Layout = {
    placed: {
      mcu: { side: "front", col: "07", row: "L", rot: 180 },
      tft: { side: "front", col: "08", row: "T", rot: 0 },
    },
    wires: [],
  };

  // Both guessed -> warn tight-fit, no body-overlap error
  assert.equal(find(board, tightL, "body-overlap").length, 0);
  const tf = find(board, tightL, "tight-fit");
  assert.equal(tf.length, 1);
  assert.equal(tf[0].level, "warn");
  assert.deepEqual(tf[0].items, ["mcu", "tft"]);
  assert.deepEqual(tf[0].refs.parts, ["mcu", "tft"]);
  assert.equal(tf[0].text, "mcu and tft overlap by 0.1 mm on the front face, and at least one size is a guess: measure them.");

  // Only one part guessed -> still warn tight-fit
  const oneGuess = fresh();
  delete partX(oneGuess.parts.tft).guess;
  assert.equal(find(oneGuess, tightL, "body-overlap").length, 0);
  assert.equal(find(oneGuess, tightL, "tight-fit").length, 1);

  // Two measured parts -> stays body-overlap error
  const measured = fresh();
  delete partX(measured.parts.mcu).guess;
  delete partX(measured.parts.tft).guess;
  assert.equal(find(measured, tightL, "tight-fit").length, 0);
  const boMeasured = find(measured, tightL, "body-overlap");
  assert.equal(boMeasured.length, 1);
  assert.equal(boMeasured[0].level, "error");
  assert.deepEqual(boMeasured[0].items, ["mcu", "tft"]);

  // Overlap of exactly 0.5 mm with guess: true -> stays body-overlap error
  const atHalf = fresh();
  partX(atHalf.parts.mcu).size_mm = [18.76, 22.6, 4.3];   // (18.76 + 17.8)/2 - 17.78 = 0.50 mm
  assert.equal(find(atHalf, tightL, "tight-fit").length, 0);
  const boHalf = find(atHalf, tightL, "body-overlap");
  assert.equal(boHalf.length, 1);
  assert.equal(boHalf[0].level, "error");

  // Larger overlap (>= 0.5 mm) with guess: true -> stays body-overlap error
  const deepL: Layout = {
    placed: {
      mcu: { side: "front", col: "08", row: "L", rot: 180 },
      tft: { side: "front", col: "08", row: "T", rot: 0 },
    },
    wires: [],
  };
  assert.equal(find(board, deepL, "tight-fit").length, 0);
  assert.equal(find(board, deepL, "body-overlap").length, 1);

  console.log("l. round 13 ok");
}

// m. round 14
{
  const crossN = (ws: Wire[], b: Board = board) => find(b, lay(ws), "wire-cross");
  const overN = (ws: Wire[], b: Board = board) => find(b, lay(ws), "wire-over-joint");

  // wire-cross
  const X = [W("x1", "02B", "05E", "front"), W("x2", "02E", "05B", "front")];
  const xc = crossN(X);
  assert.equal(xc.length, 1);
  assert.equal(xc[0].level, "warn");
  assert.deepEqual(xc[0].items.slice().sort(), ["x1", "x2"]);
  assert.deepEqual(xc[0].refs.wires.slice().sort(), ["x1", "x2"]);
  assert.match(xc[0].text, /^Wires 02B to 05E \(front\) and 02E to 05B \(front\) cross on the front face near [0-9]{2}[A-T]: use insulated wire for both, or reroute one\.$/);
  assert.equal(crossN(X.slice().reverse())[0].text, xc[0].text);
  assert.equal(crossN([W("o1", "08S", "13S", "front"), W("o2", "09S", "11S", "front")]).length, 0);   // ends lying on the other wire are reported as wire-over-joint instead
  assert.equal(overN([W("o1", "08S", "13S", "front"), W("o2", "09S", "11S", "front")]).length, 2);
  assert.equal(crossN([X[0], { ...X[1], side: "back" }]).length, 0);
  assert.equal(crossN([W("p1", "02B", "05B", "front"), W("p2", "02C", "05C", "front")]).length, 0);
  assert.equal(crossN([W("q1", "07Q", "08Q", "front"), W("q2", "08Q", "08T", "front")]).length, 0);
  assert.equal(crossN([W("l1", "01M", "jack.TIP", "front"), X[1]]).length, 0);
  assert.equal(crossN([W("t1", "02B", "05E", "front", { kind: "solder" }), W("t2", "02E", "05B", "front")]).length, 1);
  assert.equal(crossN([W("c1", "02B", "05B", "front"), W("c2", "05B", "05E", "front")]).length, 0);
  assert.equal(crossN([W("c1", "02B", "05B", "front"), W("c2", "05B", "05E", "front"), W("c3", "04A", "04C", "front")]).length, 1);

  // wire-over-joint
  const ov = overN([W("v1", "05O", "09O", "front")]);
  assert.equal(ov.length, 1);
  assert.equal(ov[0].level, "warn"); assert.equal(ov[0].at, "07O");
  assert.deepEqual(ov[0].refs.wires, ["v1"]); assert.deepEqual(ov[0].refs.pins, ["mcu.IO11"]); assert.deepEqual(ov[0].items, ["v1", "mcu.IO11"]);
  assert.equal(ov[0].text, "Wire 05O to 09O (front) passes over the mcu.IO11 joint at 07O on the front face: route it around, the insulation melts when that joint is soldered.");
  assert.equal(overN([W("v1", "05O", "09O", "back")]).length, 0);
  assert.equal(overN([W("v1", "05O", "07O", "front")]).length, 0);
  assert.equal(overN([W("v1", "05O", "09O", "front", { kind: "solder" })]).length, 0);
  assert.equal(overN([W("v1", "05O", "09O", "front"), W("v2", "07M", "07N", "front")]).length, 1);

  // netStatus tie-break
  const clk = netOf("enc.CLK");
  assert.deepEqual(netStatus(board, L).find(n => n.net === clk)!.missing, ["enc.CLK"]);

  // step texts
  const rlAt = { rl: { side: "back", col: "02", row: "F", rot: 180 } as Placement };
  const rlPins = pinCoords(board, "rl", rlAt.rl);
  const rlStep = solderOrder(board, lay([], rlAt)).steps.find(s => s.id === "rl")!;
  assert.equal(rlStep.text, `Fit ${board.parts.rl.label} (rl) on the back face with pin 1 in ${rlPins[0].node}, then solder its 2 pins from the front face.`);
  const elAt = { el: { side: "back", col: "07", row: "F", rot: 180 } as Placement }, elPins = pinCoords(board, "el", elAt.el);
  assert.equal(solderOrder(board, lay([], elAt)).steps.find(s => s.id === "el")!.text,
    `Fit ${board.parts.el.label} (el) on the back face with pin 1 (+) in ${elPins[0].node}, then solder its 2 pins from the front face. Pins: + in ${elPins[0].node}, - in ${elPins[1].node}.`);
  const spaced = fresh(); partX(spaced.parts.rl).standoff_mm = 3;
  assert.ok(solderOrder(spaced, lay([], rlAt)).steps.find(s => s.id === "rl")!.text.endsWith(" Keep the body 3 mm off the board (header strip or spacer)."));
  const mcuText = solderOrder(board, L).steps.find(s => s.id === "mcu")!.text;
  assert.ok(mcuText.includes("then solder its 18 pins from the front face. Keep the body 2.5 mm off the board") && !mcuText.includes("Pins:"));
  const one = solderOrder(board, lay([], { rl: { side: "front", col: "14", row: "F", rot: 0 } })).steps.find(s => s.id === "rl")!.text;
  assert.match(one, /then solder its 1 pin from the back face\./);

  const gnd = [W("j1", "enc.GND", "jack.SLEEVE", "front")];
  assert.equal(solderOrder(board, lay(gnd)).steps.find(s => s.id === "j1")!.text, "Join enc.GND to jack.SLEEVE at the parts, off the board, net GND.");
  assert.deepEqual(solderOrder(board, lay(gnd)).steps.find(s => s.id === "j1")!.holes, []);
  assert.equal(solderOrder(board, lay([W("j2", "enc.CLK", "jack.TIP", "front")])).steps.find(s => s.id === "j2")!.text, "Join enc.CLK to jack.TIP at the parts, off the board.");
  assert.equal(solderOrder(board, lay([W("d1", "02B", "jack.TIP", "front", { kind: "lead" })])).steps.find(s => s.id === "d1")!.text,
    `Solder a lead from 02B (front) to jack.TIP, net ${netOf("jack.TIP")}: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.`);
  assert.equal(solderOrder(board, lay([W("t1", "02B", "05B", "front", { kind: "solder" })])).steps.find(s => s.id === "t1")!.text, "Run a solder trail 02B to 05B (front): lay a piece of bare wire along these pads and solder it to each one.");

  // threads
  const th = lay([W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "back")]);
  assert.deepEqual(threads(board, th), [{ hole: "05B", front: "t1", back: "t2" }]);
  assert.deepEqual(analyze(board, th).threads, threads(board, th));
  const ths = solderOrder(board, th).steps;
  const n1 = ths.find(s => s.id === "t1")!.n, n2 = ths.find(s => s.id === "t2")!.n;
  assert.ok(n1 < n2);
  assert.equal(ths.find(s => s.id === "t1")!.text, `One piece of wire does this step and step ${n2} (see the cut list). Lay it 02B to 05B (front): solder it at 02B and push the rest through 05B (strip it there if the insulation does not fit the hole).`);
  assert.equal(ths.find(s => s.id === "t2")!.text, `Carry on with the piece pushed through 05B in step ${n1}: lay it 05B to 05E (back) and solder it at 05E.`);
  assert.deepEqual(threads(board, lay([W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "front")])), []);
  assert.deepEqual(threads(board, lay([W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "back"), W("t3", "05B", "05D", "front")])), []);
  assert.deepEqual(threads(board, lay([W("t1", "02B", "05B", "front", { kind: "solder" }), W("t2", "05B", "05E", "back")])), []);
  assert.deepEqual(threads(board, lay([W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "back", { kind: "solder" })])), []);
  assert.deepEqual(threads(board, lay([W("t1", "02B", "05B", "front"), W("t2", "02D", "05B", "back", { via: ["03D"] }), W("t3", "03D", "03F", "front")])), [{ hole: "05B", front: "t1", back: "t2" }]);
  assert.deepEqual(threads(board, lay([W("t1", "07Q", "08Q", "front"), W("t2", "08Q", "08T", "back")])), [{ hole: "08Q", front: "t1", back: "t2" }]);
  assert.deepEqual(threads(board, lay([W("t1", "01B", "03B", "front", { via: ["02B"] }), W("t2", "02B", "02E", "back")])), []);
  const chain = threads(board, lay([W("a1", "02B", "05B", "front"), W("a2", "05B", "05E", "back"), W("a3", "05E", "08E", "front")]));
  assert.equal(chain.length, 0);   // a2 would be in two pairs: neither counts

  // wire-wrong-face hint
  const opp = lay([W("wopp", "07P", "11T", "front")]);
  assert.ok(find(board, opp, "wire-wrong-face")[0].text.endsWith(" The pins this wire joins are soldered on opposite faces: split it at a spare hole, one piece on each face, pushed through that hole."));
  const oneSided = fresh(); oneSided.board.pads = "front";
  assert.ok(find(oneSided, opp, "wire-wrong-face")[0].text.endsWith(" The pins this wire joins are soldered on opposite faces and this board has pads on one face only: move one of the parts to the other face."));

  console.log("m. round 14 ok");
}

// n. round 14c
{
  const ex: Layout = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-corrected.layout.json", "utf8"));
  const mk = (drop: string[], ...ws: Wire[]): Layout => ({ placed: structuredClone(ex.placed), wires: [...structuredClone(ex.wires).filter(w => !drop.includes(w.id)), ...ws] });
  const tally = (l: Layout) => { const c: Record<string, number> = {}; for (const p of problems(board, l)) { const k = p.level + ":" + p.code; c[k] = (c[k] ?? 0) + 1; } return c; };
  assert.deepEqual(tally(ex), { "warn:solder-first": 9, "warn:tight": 3, "warn:guess": 1, "warn:pin1": 6 });

  // 1. crossing trails are a short
  const f1 = mk([], W("t1", "07F", "08E", "front", { kind: "solder" }), W("t2", "08F", "07E", "front", { kind: "solder" }));
  const tc = find(board, f1, "trail-cross");
  assert.equal(tc.length, 1); assert.equal(tc[0].level, "error"); assert.deepEqual(tc[0].refs.wires.slice().sort(), ["t1", "t2"]);
  assert.match(tc[0].text, /^Solder trails 07F to 08E \(front\) and 08F to 07E \(front\) cross on the front face near [0-9]{2}[A-T]: bare solder joins them there\. Reroute one\.$/);
  assert.equal(find(board, f1, "wire-cross").length, 0);

  // 2. a wire across a trail
  const f4 = mk([], W("a", "01B", "04B", "front", { kind: "solder" }), W("b", "02A", "02D", "front"));
  const wc4 = find(board, f4, "wire-cross");
  assert.equal(wc4.length, 1); assert.equal(wc4[0].level, "warn");
  assert.equal(wc4[0].text, "Wire 02A to 02D (front) crosses solder trail 01B to 04B (front) on the front face near 02B: route the wire around the trail.");

  // 3. no shared-hole exemption
  const f7 = mk([], W("a", "01A", "05A", "front", { via: ["03B"] }), W("b", "01D", "05D", "front", { via: ["03B"] }));
  assert.equal(find(board, f7, "wire-cross").length, 1);
  const f6c = mk([], W("a", "01B", "03D", "front", { via: ["03B"] }), W("b", "05B", "03E", "front", { via: ["03B"] }));   // b runs along a past a's end 03D: reported as wire-over-joint, not wire-cross
  assert.equal(find(board, f6c, "wire-cross").length, 0);
  assert.ok(find(board, f6c, "wire-over-joint").some(p => p.at === "03D" && p.text.includes("soldered end of wire")));

  // 4. a wire over another net's soldered wire end
  const f2 = mk(["p12"], W("o1", "08F", "06D", "front"), W("o2", "06D", "jack.TIP", "front"), W("m1", "06F", "04D", "front", { via: ["06D"] }));
  const oe = find(board, f2, "wire-over-joint");
  assert.equal(oe.length, 1); assert.equal(oe[0].at, "06D"); assert.deepEqual(oe[0].refs.wires.slice().sort(), ["m1", "o2"]);
  assert.equal(oe[0].text, "Wire 06F via 06D to 04D (front) passes over the soldered end of wire 06D to jack.TIP (front) at 06D on the front face: route it around, the insulation melts when that joint is soldered.");
  assert.equal(find(board, f2, "wire-cross").filter(p => p.refs.wires.includes("m1")).length, 0);
  const f3 = mk(["p12"], W("l1", "12S", "jack.TIP", "front"), W("l2", "08F", "12S", "front"));
  assert.ok(find(board, f3, "wire-over-joint").some(p => p.at === "12S" && p.refs.wires.includes("p1a") && p.refs.wires.includes("l2")), "F3");
  assert.equal(find(board, f3, "wire-cross").filter(p => p.refs.wires.includes("p1a") && p.refs.wires.includes("l2")).length, 0);

  // 5. reach includes the wire's own thickness
  const f6 = find(board, mk([], W("k", "06K", "08L", "front")), "wire-over-joint");
  assert.equal(f6.length, 1); assert.equal(f6[0].at, "07L"); assert.deepEqual(f6[0].refs.pins, ["mcu.IO8"]);

  // 6. same net, different groups
  const x12 = mk(["p11"], W("u1", "06F", "08D", "front"), W("u2", "07F", "05D", "front"));
  assert.equal(find(board, x12, "wire-cross").length, 0);
  assert.equal(find(board, x12, "wire-over-joint").filter(p => p.refs.wires.includes("u1") || p.refs.wires.includes("u2")).filter(p => p.refs.wires.length === 2 && p.refs.wires.every(id => id === "u1" || id === "u2")).length, 0);

  // 7. a wire with an off-board end is never half of a thread
  const f5 = mk(["p12"], W("x1", "08F", "10D", "front"), W("x2", "10D", "jack.TIP", "back"));
  assert.ok(!threads(board, f5).some(t => t.front === "x1" || t.back === "x2"));
  const f5s = solderOrder(board, f5).steps;
  assert.ok(f5s.find(s => s.id === "x1")!.text.startsWith("Lay wire 08F to 10D (front)"));
  assert.ok(f5s.find(s => s.id === "x2")!.text.startsWith("Solder a lead from 10D (back) to jack.TIP"));

  // 8. a chain is no thread at any hole; the meetings are plated-hole warnings, whatever the wire order
  const chain = [W("c1", "01B", "03B", "front"), W("c2", "03B", "03D", "back"), W("c3", "03D", "05D", "front")];
  for (const ws of [chain, chain.slice().reverse()]) {
    const f9 = mk([], ...ws);
    assert.deepEqual(threads(board, f9).filter(t => t.front.startsWith("c") || t.back.startsWith("c")), []);
    const ph = find(board, f9, "plated-hole");
    assert.deepEqual(ph.map(p => p.at).sort(), ["03B", "03D"]);
    assert.equal(ph.find(p => p.at === "03B")!.level, "error");
    assert.equal(ph.find(p => p.at === "03B")!.text, "Wires 01B to 03B (front), 03B to 03D (back) meet at 03B from opposite faces as separate pieces: that only connects if the hole is plated through. Check front and back pads of one hole with a meter, or redraw it as one front wire and one back wire.");
    assert.ok(!solderOrder(board, f9).steps.some(s => s.id.startsWith("c") && s.text.includes("One piece")));
  }
  assert.equal(find(board, mk([], W("a", "01B", "03B", "front", { kind: "solder" }), W("b", "03B", "03D", "back")), "plated-hole").length, 1);
  assert.equal(find(board, ex, "plated-hole").length, 0);
  assert.equal(find(board, mk([], W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "back")), "plated-hole").length, 0);

  // 9. thread text
  const thr = solderOrder(board, mk([], W("t1", "02B", "05B", "front"), W("t2", "05B", "05E", "back"))).steps;
  assert.ok(thr.filter(s => s.id === "t1" || s.id === "t2").some(s => s.text.endsWith("and push the rest through 05B (strip it there if the insulation does not fit the hole).")));   // whichever of the pair comes first

  // 11. unrounded path length
  const cl = cutList(board, mk([], W("j1", "02C", "06C", "front"), W("j2", "jack.TIP", "05D", "back", { kind: "lead" })));
  assert.equal(cl.find(c => c.id === "j1")!.path_mm, 4 * 2.54);
  assert.equal(cl.find(c => c.id === "j2")!.path_mm, null);
  assert.equal(cl.find(c => c.id === "p0a")!.path_mm! > 0, true);

  // a hole with both a pin joint and a foreign wire end gives one over-joint warning, not two
  assert.equal(find(board, mk(["p10"], W("p10", "01M", "02F", "front")), "wire-over-joint").length, 1);

  console.log("n. round 14c ok");
}

// o. round 20
{
  const load = (n: string): Layout => JSON.parse(fs.readFileSync(import.meta.dirname + `/../../examples/curator-radio.${n}.layout.json`, "utf8"));
  const complete = load("rev2-complete"), corrected = load("rev2-corrected");
  const real = (l: Layout) => solderOrder(board, l).steps.filter(s => s.kind !== "turn").length, turns = (l: Layout) => solderOrder(board, l).steps.filter(s => s.kind === "turn").length;

  // 1. no needless board turn
  assert.equal(real(complete), 40); assert.equal(turns(complete), 1);
  const first = solderOrder(board, complete).steps[0];
  assert.ok(first.kind === "part" && first.solderFace === "front", `${first.kind} ${first.id} ${first.solderFace}`);
  assert.equal(real(corrected), 28); assert.equal(turns(corrected), 1);
  const stepsC = solderOrder(board, complete).steps;
  assert.ok(stepsC.filter(s => s.kind !== "turn").every((s, i, a) => i === 0 || s.n === a[i - 1].n + 1));
  // 2. crowded joint
  const crowd = (...ws: Wire[]) => find(board, lay(ws), "crowded-joint");
  const three = crowd(W("a", "02D", "05B", "front"), W("b", "08D", "05B", "front"), W("c", "05F", "05B", "front"));
  assert.equal(three.length, 1); assert.equal(three[0].level, "warn"); assert.equal(three[0].at, "05B");
  assert.deepEqual(three[0].refs.wires.slice().sort(), ["a", "b", "c"]);
  assert.equal(three[0].text, "3 wires end at 05B on the front face: more than two rarely fit on one pad. Move one to a neighbouring pad and join the pads with a solder trail.");
  assert.equal(crowd(W("a", "02D", "05B", "front"), W("b", "08D", "05B", "front")).length, 0);
  assert.equal(crowd(W("a", "02D", "05B", "front"), W("b", "08D", "05B", "front"), W("c", "05F", "05B", "back")).length, 0);
  assert.equal(crowd(W("a", "02D", "05B", "front"), W("b", "08D", "05B", "front"), W("c", "05F", "05B", "front", { kind: "solder" })).length, 1);
  for (const l of [complete, corrected]) assert.equal(find(board, l, "crowded-joint").length, 0);

  // 3. trail wording
  const trailText = (w: Wire) => solderOrder(board, lay([w])).steps.find(s => s.id === w.id)!.text;
  assert.equal(trailText(W("t1", "02B", "03B", "front", { kind: "solder" })), "Run a solder trail 02B to 03B (front): bridge the two pads with solder.");
  assert.equal(trailText(W("t1", "02B", "05B", "front", { kind: "solder" })), "Run a solder trail 02B to 05B (front): lay a piece of bare wire along these pads and solder it to each one.");

  // 4. lead wording
  assert.equal(solderOrder(board, lay([W("d1", "02B", "jack.TIP", "front", { kind: "lead" })])).steps.find(s => s.id === "d1")!.text,
    `Solder a lead from 02B (front) to jack.TIP, net ${netOf("jack.TIP")}: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.`);

  console.log("o. round 20 ok");
}

// p. round 23
{
  assert.equal(
    solderOrder(board, lay([W("d2", "01A", "jack.TIP", "front", { kind: "lead", via: ["03C"] })])).steps.find(s => s.id === "d2")!.text,
    `Solder a lead from 01A via 03C (front) to jack.TIP, net ${netOf("jack.TIP")}: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.`,
  );
  console.log("p. round 23 ok");
}

// q. round 37
{
  const complete: Layout = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-complete.layout.json", "utf8"));
  const withFitted = (base: Layout, ids: string[]): Layout => {
    const next = structuredClone(base);
    for (const id of ids) (next.placed[id] as any).fitted = true;
    return next;
  };

  // 1. nothing fitted: matches pinned counts and step texts (21 prior warnings + 1 wire-overlap on p1b/wmy0hssou92j at 13S..13T)
  const baseA = analyze(board, complete);
  assert.equal(baseA.problems.filter(p => p.level === "error").length, 0);
  assert.equal(baseA.problems.filter(p => p.level === "warn").length, 22);
  assert.equal(baseA.problems.filter(p => p.code === "solder-first").length, 11);
  assert.equal(baseA.order.steps.filter(s => s.n > 0).length, 40);
  assert.equal(baseA.order.steps.filter(s => s.kind === "turn").length, 1);
  assert.equal(baseA.order.steps[0].text, "Fit 470R left (rl) on the back face with pin 1 in 02F, then solder its 2 pins from the front face.");
  assert.equal(baseA.order.steps.at(-1)!.text, "Solder a lead from 13L (back) to bprev.leg1, net GND: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.");
  assert.deepEqual(baseA.order, solderOrder(board, complete));

  // 2. complete example with mcu fitted only
  const mcuOnly = withFitted(complete, ["mcu"]);
  const mcuA = analyze(board, mcuOnly);
  assert.deepEqual(mcuA.problems.filter(p => p.code === "blocked-by-fitted"), []);
  assert.equal(mcuA.problems.filter(p => p.level === "error").length, 0);
  assert.equal(mcuA.order.steps.filter(s => s.n > 0).length, 39);
  assert.equal(mcuA.order.steps.some(s => s.kind === "part" && s.id === "mcu"), false);
  assert.deepEqual(fittedAt(board, mcuOnly, -1).parts, ["mcu"]);

  // 3. complete example with mcu and tft fitted
  const both = withFitted(complete, ["mcu", "tft"]);
  const bothA = analyze(board, both);
  const blocked = bothA.problems.filter(p => p.code === "blocked-by-fitted");
  assert.equal(blocked.length, 11);
  assert.ok(blocked.every(p => p.level === "error"));
  const blockedWires = blocked.flatMap(p => p.refs.wires).sort();
  assert.deepEqual(blockedWires, [
    "p0a", "p1a", "p2a", "p3a", "p4a", "p5a", "p6a", "p9", "wmy0hssm767r", "wmy0hssn8n8t",
  ]);
  const blockedPins = blocked.flatMap(p => p.refs.pins);
  assert.deepEqual(blockedPins, ["er.-"]);
  assert.equal(
    blocked.find(p => p.refs.wires.includes("p0a"))!.text,
    'Wire 07R to 14R (front) has to be laid before tft is fitted, but tft is already soldered: reroute it, move it to the other face, or untick "already soldered" on tft if you can still get under it.',
  );
  // none of those pairs also appear as a solder-first warning
  assert.equal(bothA.problems.filter(p => p.code === "solder-first").length, 0);
  // solderOrder still returns a valid order for everything else (no cycle, 38 remaining steps)
  assert.equal(bothA.order.cycle, null);
  assert.equal(bothA.order.steps.filter(s => s.n > 0).length, 38);
  assert.equal(bothA.order.steps.some(s => s.kind === "part" && (s.id === "mcu" || s.id === "tft")), false);
  assert.deepEqual(fittedAt(board, both, -1).parts, ["mcu", "tft"]);
  assert.deepEqual(fittedAt(board, both, 0).parts.slice(0, 2), ["mcu", "tft"]);

  // 4. both covering part and covered part fitted -> no problem for that pair
  const erAndTft = withFitted(complete, ["er", "tft"]);
  const erAndTftA = analyze(board, erAndTft);
  assert.equal(erAndTftA.problems.some(p => p.refs.pins.includes("er.-") && (p.code === "blocked-by-fitted" || p.code === "solder-first")), false);

  // 5. validateLayout rejects fitted: "yes" (and false) and accepts fitted: true
  assert.deepEqual(validateLayout(board, mcuOnly), []);
  const badYes = structuredClone(complete);
  (badYes.placed.mcu as any).fitted = "yes";
  const yesErrs = validateLayout(board, badYes);
  assert.ok(yesErrs.some(e => e.includes("mcu") && e.includes("fitted")), String(yesErrs));
  const badFalse = structuredClone(complete);
  (badFalse.placed.mcu as any).fitted = false;
  const falseErrs = validateLayout(board, badFalse);
  assert.ok(falseErrs.some(e => e.includes("mcu") && e.includes("fitted")), String(falseErrs));

  console.log("q. round 37 ok");
}

// r. round 39
{
  const complete: Layout = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-complete.layout.json", "utf8"));
  const withFitted = (base: Layout, ids: string[]): Layout => {
    const next = structuredClone(base);
    for (const id of ids) (next.placed[id] as any).fitted = true;
    return next;
  };

  // 2. covered joint whose own part is fitted (and covering part is not) -> no solder-first warning
  const erOnly = withFitted(complete, ["er"]);
  const erOnlyA = analyze(board, erOnly);
  assert.equal(
    erOnlyA.problems.some(p => p.refs.pins.includes("er.-") && (p.code === "solder-first" || p.code === "blocked-by-fitted")),
    false,
    JSON.stringify(erOnlyA.problems.filter(p => p.refs.pins.includes("er.-"))),
  );
  assert.equal(erOnlyA.problems.filter(p => p.code === "solder-first").length, 10);
  assert.equal(erOnlyA.order.cycle, null);
  assert.equal(erOnlyA.order.steps.some(s => s.kind === "part" && s.id === "er"), false);
  assert.equal(erOnlyA.order.steps.some(s => s.kind === "part" && s.id === "tft"), true);

  // 3a. wire-over-joint skipped when the pin joint belongs to a fitted part
  const withOverWire = structuredClone(complete);
  withOverWire.wires.push(W("w_over_5v", "05T", "09T", "front"));
  const overBase = analyze(board, withOverWire);
  assert.ok(
    overBase.problems.some(p => p.code === "wire-over-joint" && p.at === "07T" && p.refs.pins.includes("mcu.5V") && p.refs.wires.includes("w_over_5v")),
    "expected baseline wire-over-joint warning on unfitted mcu.5V",
  );
  const overFitted = analyze(board, withFitted(withOverWire, ["mcu"]));
  assert.equal(
    overFitted.problems.some(p => p.code === "wire-over-joint" && p.at === "07T" && p.refs.wires.includes("w_over_5v")),
    false,
    JSON.stringify(overFitted.problems.filter(p => p.code === "wire-over-joint" && p.at === "07T")),
  );
  // if an unfitted wire also ends at that fitted pin's hole, wire-over-joint still warns for the wire end
  const withOverAndEnd = withFitted(withOverWire, ["mcu"]);
  withOverAndEnd.wires.push(W("w_end_5v", "07T", "06S", "front"));
  const overAndEndA = analyze(board, withOverAndEnd);
  assert.ok(
    overAndEndA.problems.some(p => p.code === "wire-over-joint" && p.at === "07T" && p.refs.wires.includes("w_over_5v") && p.refs.wires.includes("w_end_5v")),
    "expected wire-over-joint warning for unfitted wire ending at fitted pin hole",
  );

  // 3b. tight warning on a part joint skipped when that joint's own part is fitted, still fires when only the tall neighbour is fitted
  const tightLayout: Layout = {
    placed: {
      el: { side: "back", col: "04", row: "H", rot: 0 },
      rl: { side: "front", col: "06", row: "H", rot: 0 },
    },
    wires: [],
  };
  const tightBase = analyze(board, tightLayout);
  assert.ok(
    tightBase.problems.some(p => p.code === "tight" && p.at === "06H" && p.refs.parts.includes("el") && p.refs.pins.some(pin => pin.startsWith("rl."))),
    "expected baseline tight warning for unfitted rl joint next to tall el",
  );
  const tightRlFitted = analyze(board, withFitted(tightLayout, ["rl"]));
  assert.equal(
    tightRlFitted.problems.some(p => p.code === "tight" && p.refs.pins.some(pin => pin.startsWith("rl."))),
    false,
    JSON.stringify(tightRlFitted.problems.filter(p => p.code === "tight")),
  );
  const tightElFitted = analyze(board, withFitted(tightLayout, ["el"]));
  assert.ok(
    tightElFitted.problems.some(p => p.code === "tight" && p.at === "06H" && p.refs.parts.includes("el") && p.refs.pins.some(pin => pin.startsWith("rl."))),
    "expected tight warning to remain when only tall neighbour el is fitted",
  );

  // 4. solderOrderWith uses === true for fitted, matching fittedParts/isFitted
  const truthyFitted = structuredClone(complete);
  (truthyFitted.placed.mcu as any).fitted = "yes";
  assert.deepEqual(fittedParts(board, truthyFitted), []);
  assert.equal(
    solderOrder(board, truthyFitted).steps.some(s => s.kind === "part" && s.id === "mcu"),
    true,
    'expected solderOrder not to treat fitted: "yes" as fitted',
  );

  console.log("r. round 39 ok");
}

// s. round 40 — item 1: tight uses top above board (standoff + height) on both faces and respects solder order
{
  const loadEx = (name: string): Layout => JSON.parse(fs.readFileSync(import.meta.dirname + `/../../examples/curator-radio.${name}.layout.json`, "utf8"));
  const withFitted = (base: Layout, ids: string[]): Layout => {
    const next = structuredClone(base);
    for (const id of ids) (next.placed[id] as any).fitted = true;
    return next;
  };

  // In L (neither fitted), mcu (step 1, front) is soldered BEFORE tft (step 2, back):
  // so mcu col-07 joints are NOT tight next to tft, while tft.BL at 08T (back) IS tight next to mcu.
  const baseTight = find(board, L, "tight");
  assert.equal(baseTight.filter(p => p.refs.parts.includes("tft")).length, 0, "tft is fitted after mcu in L, so mcu joints must not warn tight next to tft");
  const tftNearMcu = baseTight.filter(p => p.refs.parts.includes("mcu") && p.refs.pins.includes("tft.BL"));
  assert.equal(tftNearMcu.length, 1, `expected tft.BL at 08T tight next to mcu on back, got ${tftNearMcu.length}`);
  assert.equal(
    tftNearMcu[0].text,
    "Joint tft.BL at 08T is one hole from mcu (6.8 mm tall) on the back face: little room for the iron.",
  );

  // Front face: once tft (height 4 + standoff 2.5 = 6.5 > 5) is fitted, mcu col-07 front joints are tight; tft's own joints are skipped (Round 39)
  const tftFitted = withFitted(L, ["tft"]);
  const tftFittedTight = find(board, tftFitted, "tight");
  assert.equal(tftFittedTight.filter(p => p.refs.pins.includes("tft.BL")).length, 0);
  const mcuNearTft = tftFittedTight.filter(p => p.refs.parts.includes("tft") && p.refs.pins.some(pin => pin.startsWith("mcu.")));
  assert.equal(mcuNearTft.length, 9, `expected 9 mcu col-07 joints tight next to fitted tft, got ${mcuNearTft.length}`);
  assert.equal(
    mcuNearTft.find(p => p.at === "07R")!.text,
    "Joint mcu.3V3 at 07R is one hole from tft (6.5 mm tall) on the front face: little room for the iron.",
  );

  // Boundary: top == 5 mm is NOT tight; top == 5.1 mm IS tight (both front and back)
  const bEq = fresh();
  partX(bEq.parts.tft).size_mm = [17.8, 33, 2.5]; // 2.5 standoff + 2.5 height = 5.0
  partX(bEq.parts.mcu).size_mm = [18, 22.6, 2.5]; // 2.5 standoff + 2.5 height = 5.0
  assert.equal(find(bEq, L, "tight").length, 0);
  assert.equal(find(bEq, tftFitted, "tight").length, 0);

  const bOver = fresh();
  partX(bOver.parts.tft).size_mm = [17.8, 33, 2.6]; // 5.1
  partX(bOver.parts.mcu).size_mm = [18, 22.6, 2.6]; // 5.1
  assert.ok(find(bOver, tftFitted, "tight").some(p => p.refs.parts.includes("tft") && p.text.includes("(5.1 mm tall)")));
  assert.ok(find(bOver, L, "tight").some(p => p.refs.parts.includes("mcu") && p.text.includes("(5.1 mm tall)")));

  // Round 39 rules stay on wire ends when both parts are fitted
  const bothFittedWithWires = withFitted(lay([W("wf", "07R", "06R", "front"), W("wb", "08T", "08S", "back")]), ["mcu", "tft"]);
  const bwTight = find(board, bothFittedWithWires, "tight");
  assert.equal(bwTight.filter(p => p.refs.pins.length > 0).length, 0);
  assert.ok(bwTight.some(p => p.at === "07R" && p.refs.wires.includes("wf") && p.refs.parts.includes("tft") && p.text.includes("(6.5 mm tall)")));
  assert.ok(bwTight.some(p => p.at === "08T" && p.refs.wires.includes("wb") && p.refs.parts.includes("mcu") && p.text.includes("(6.8 mm tall)")));

  // (1) rev2-complete with nothing fitted: no tight warning names tft for a front-face joint in col 07 soldered before tft,
  // while back-face wire ends (p2b at 08Q/08T) and tft.BL at 08T one hole from mcu soldered after mcu still warn
  const complete = loadEx("rev2-complete");
  const compA = analyze(board, complete);
  const compStep = new Map(compA.order.steps.filter(s => s.n > 0).map(s => [`${s.kind}:${s.id}`, s.n]));
  const compTight = compA.problems.filter(p => p.code === "tight");
  assert.ok(compStep.get("part:mcu")! < compStep.get("part:tft")! && compStep.get("part:mcu")! < compStep.get("wire:p2b")!);
  assert.equal(
    compTight.filter(p => p.refs.parts.includes("tft") && p.at?.startsWith("07")).length,
    0,
    `expected no col-07 tight warnings naming tft on unfitted rev2-complete, got: ${compTight.map(p => p.text).join(" | ")}`,
  );
  assert.ok(compTight.some(p => p.refs.parts.includes("mcu") && p.refs.wires.includes("p2b") && p.at === "08Q"));
  assert.ok(compTight.some(p => p.refs.parts.includes("mcu") && p.refs.wires.includes("p2b") && p.at === "08T"));
  assert.ok(compTight.some(p => p.refs.parts.includes("mcu") && p.refs.pins.includes("tft.BL") && p.at === "08T"));
  assert.equal(compTight.length, 3);

  // (2) rev2-fitted: tight warnings stay at 15 (all neighbours mcu/tft are fitted)
  const fittedTight = find(board, loadEx("rev2-fitted"), "tight");
  assert.equal(fittedTight.length, 15, `expected 15 tight warnings on rev2-fitted, got ${fittedTight.length}`);

  // (3) layout with an error still uses solder order when there is no cycle; cycle uses fitted neighbours only
  const errLayout = lay([W("bad", "07Q", "06Q", "back")]); // wire-wrong-face error on mcu.IO13
  assert.ok(analyze(board, errLayout).problems.some(p => p.level === "error"));
  assert.equal(find(board, errLayout, "tight").length, 9, "errored layout without cycle still uses solder order (tft before mcu)");
  const errWithTftFitted = withFitted(errLayout, ["tft"]);
  const errTftTight = find(board, errWithTftFitted, "tight");
  assert.ok(errTftTight.length > 0 && errTftTight.every(p => p.refs.parts.includes("tft")), JSON.stringify(errTftTight.map(p => p.text)));
  assert.equal(errTftTight.filter(p => p.refs.parts.includes("mcu")).length, 0);

  const cycLayout: Layout = {
    placed: {
      mcu: { side: "front", col: "07", row: "L", rot: 0 },
      tft: { side: "back", col: "08", row: "R", rot: 90 },
      el: { side: "back", col: "04", row: "H", rot: 0 },
    },
    wires: [W("wnear", "06H", "06G", "back")],
  };
  assert.ok(analyze(board, cycLayout).order.cycle !== null);
  assert.equal(find(board, cycLayout, "tight").length, 0, "cycle layout with no fitted parts must not emit tight");
  const cycWithElFitted = withFitted(cycLayout, ["el"]);
  const cycElTight = find(board, cycWithElFitted, "tight");
  assert.ok(cycElTight.length > 0 && cycElTight.every(p => p.refs.parts.includes("el")), JSON.stringify(cycElTight.map(p => p.text)));

  console.log("s1. round 40 tight-top ok");
}

// s2. round 40 — item 2: joined-off-board
{
  const loadEx = (name: string): Layout => JSON.parse(fs.readFileSync(import.meta.dirname + `/../../examples/curator-radio.${name}.layout.json`, "utf8"));

  // 1. Synthetic single off-board pin bridging two on-board pins (3V3 via enc.+)
  const v3Off = lay([W("w1", "07R", "enc.+", "front"), W("w2", "14T", "enc.+", "back")]);
  const j1 = find(board, v3Off, "joined-off-board");
  assert.equal(j1.length, 1, `expected 1 joined-off-board warning, got ${j1.length}`);
  assert.equal(j1[0].level, "warn");
  assert.equal(j1[0].at, "07R");
  assert.equal(
    j1[0].text,
    "Net 3V3: mcu.3V3 (07R) and tft.V+ (14T) are joined only through enc.+, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(j1[0].refs.pins, ["mcu.3V3", "tft.V+", "enc.+"]);

  // 2. Adding an on-board path between 07R and 14T eliminates the warning
  const v3On = lay([
    W("w1", "07R", "enc.+", "front"),
    W("w2", "14T", "enc.+", "back"),
    W("w3", "07R", "14R", "front"),
    W("w4", "14R", "14T", "back"),
  ]);
  assert.equal(find(board, v3On, "joined-off-board").length, 0);

  // 3. Multi-pin off-board bridge with leaf off-board pins that do NOT do the joining (GND via jack.RING2 + jack.SLEEVE)
  const gndOff = lay([
    W("g1", "07S", "jack.RING2", "front"),
    W("g2", "jack.RING2", "jack.SLEEVE", "back"),
    W("g3", "13M", "jack.SLEEVE", "back"),
    W("g4", "13T", "13R", "back"),
    W("g5", "13R", "13L", "back", { kind: "solder" }),
    W("g6", "13P", "enc.GND", "back"),
    W("g7", "13N", "bnext.leg1", "back"),
    W("g8", "13L", "bprev.leg1", "back"),
  ]);
  const jGnd = find(board, gndOff, "joined-off-board");
  assert.equal(jGnd.length, 1);
  assert.equal(jGnd[0].at, "07S");
  assert.equal(
    jGnd[0].text,
    "Net GND: mcu.GND (07S) and tft.G (13T) are joined only through jack.RING2 and jack.SLEEVE, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );

  // 4. Single on-board pin net (IO1_enc_CLK: mcu.IO1 + enc.CLK) gets nothing
  const oneOn = lay([W("c1", "01R", "enc.CLK", "front")]);
  assert.equal(find(board, oneOn, "joined-off-board").length, 0);

  // 5. Open net gets nothing (GND missing bprev.leg1)
  const gndOpen = lay(gndOff.wires.filter(w => w.id !== "g8"));
  assert.equal(netStatus(board, gndOpen).find(n => n.net === "GND")!.state, "open");
  assert.equal(find(board, gndOpen, "joined-off-board").length, 0);

  // 6. Shorted net gets nothing (3V3 via enc.+ shorted to GND)
  const v3Short = lay([...v3Off.wires, W("ws", "07R", "07S", "front")]);
  assert.equal(netStatus(board, v3Short).find(n => n.net === "3V3")!.state, "short");
  assert.equal(find(board, v3Short, "joined-off-board").length, 0);

  // 7. Examples: rev2-complete and rev2-corrected have none
  assert.deepEqual(find(board, loadEx("rev2-complete"), "joined-off-board"), []);
  assert.deepEqual(find(board, loadEx("rev2-corrected"), "joined-off-board"), []);

  // 8. rev2-fitted (pre-reroute) has 3V3 and GND joined-off-board
  const fittedJ = find(board, loadEx("rev2-fitted"), "joined-off-board");
  assert.deepEqual(fittedJ.map(p => p.at), ["07R", "07S"]);

  console.log("s2. round 40 joined-off-board ok");
}

// t. round 42 — tight keeps order on non-cycle errors; joined-off-board names only joining terminals and groups on-board pins
{
  const loadEx = (name: string): Layout => JSON.parse(fs.readFileSync(import.meta.dirname + `/../../examples/curator-radio.${name}.layout.json`, "utf8"));

  // 1. tight must not vanish because of an unrelated error (net-short on rev2-complete)
  const compShort = loadEx("rev2-complete");
  compShort.wires.push(W("s1", "07S", "07R", "front"));
  const compShortA = analyze(board, compShort);
  assert.ok(compShortA.problems.some(p => p.level === "error" && p.code === "net-short"));
  assert.equal(compShortA.order.cycle, null);
  const shortTight = compShortA.problems.filter(p => p.code === "tight");
  assert.equal(shortTight.length, 3, `expected 3 tight warnings despite net-short error, got ${shortTight.length}`);

  // Clone board with el.- in GND for 3-on-board-pin cases
  const b3 = fresh();
  b3.nets["GND"] = ["mcu.GND", "tft.G", "el.-", "enc.GND", "jack.RING2", "jack.SLEEVE", "bnext.leg1", "bprev.leg1"];
  b3.nets["AUDIO_L_OUT"] = ["jack.TIP"];
  const placed3: Layout["placed"] = {
    mcu: { side: "back", col: "07", row: "T", rot: 0 },
    tft: { side: "front", col: "08", row: "T", rot: 0 },
    el: { side: "back", col: "07", row: "F", rot: 180 },
  };
  const OFF_GND = ["enc.GND", "jack.RING2", "jack.SLEEVE", "bnext.leg1", "bprev.leg1"];
  const gndLay = (wires: Wire[], anchor = "enc.GND", placed: Layout["placed"] = placed3): Layout => {
    const used = new Set(wires.flatMap(w => [w.a, w.b]));
    const extra = OFF_GND.filter(o => !used.has(o)).map((o, i) => W(`leaf${i}`, anchor, o, "back"));
    return { placed: structuredClone(placed), wires: [...wires, ...extra] };
  };

  // 2a. triangle hanging: only enc.GND joins, loop jack.RING2/jack.SLEEVE must not be named
  const tri = gndLay([
    W("w1", "07S", "enc.GND", "front"),
    W("w2", "13T", "enc.GND", "back"),
    W("w3", "08F", "enc.GND", "front"),
    W("t1", "enc.GND", "jack.RING2", "back"),
    W("t2", "jack.RING2", "jack.SLEEVE", "back"),
    W("t3", "jack.SLEEVE", "enc.GND", "back"),
  ]);
  const jTri = find(b3, tri, "joined-off-board");
  assert.equal(jTri.length, 1);
  assert.equal(jTri[0].at, "08F");
  assert.equal(
    jTri[0].text,
    "Net GND: el.- (08F), mcu.GND (07S) and tft.G (13T) are joined only through enc.GND, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(jTri[0].refs.pins, ["el.-", "mcu.GND", "tft.G", "enc.GND"]);

  // 2b. side-branch: A-X-B plus A-Y-X -> only X (enc.GND) named
  const side = gndLay([
    W("w1", "07S", "enc.GND", "front"),
    W("w2", "enc.GND", "13T", "back"),
    W("w3", "07S", "jack.RING2", "front"),
    W("w4", "jack.RING2", "enc.GND", "back"),
  ], "enc.GND", L.placed);
  const jSide = find(board, side, "joined-off-board");
  assert.equal(jSide.length, 1);
  assert.equal(jSide[0].at, "07S");
  assert.equal(
    jSide[0].text,
    "Net GND: mcu.GND (07S) and tft.G (13T) are joined only through enc.GND, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(jSide[0].refs.pins, ["mcu.GND", "tft.G", "enc.GND"]);

  // 3. push-through pair on-board + off: mcu.GND + tft.G grouped together
  const push = gndLay([
    W("w1", "07S", "enc.GND", "front"),
    W("w2", "13T", "enc.GND", "back"),
    W("f", "07S", "10S", "front"),
    W("b", "10S", "13T", "back"),
    W("w4", "08F", "enc.GND", "front"),
  ]);
  const jPush = find(b3, push, "joined-off-board");
  assert.equal(jPush.length, 1);
  assert.equal(jPush[0].at, "08F");
  assert.equal(
    jPush[0].text,
    "Net GND: el.- (08F) and mcu.GND (07S) + tft.G (13T) are joined only through enc.GND, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(jPush[0].refs.pins, ["el.-", "mcu.GND", "tft.G", "enc.GND"]);

  // 2c. two terminals each bridging the same two groups: neither alone separates, so both are named
  const b2t = fresh();
  b2t.nets["GND"] = ["mcu.GND", "tft.G", "enc.GND", "jack.RING2"];
  const par = lay([
    W("p1", "07S", "enc.GND", "front"),
    W("p2", "13T", "enc.GND", "back"),
    W("p3", "07S", "jack.RING2", "front"),
    W("p4", "13T", "jack.RING2", "back"),
  ]);
  const jPar = find(b2t, par, "joined-off-board");
  assert.equal(jPar.length, 1);
  assert.equal(jPar[0].at, "07S");
  assert.equal(
    jPar[0].text,
    "Net GND: mcu.GND (07S) and tft.G (13T) are joined only through enc.GND and jack.RING2, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(jPar[0].refs.pins, ["mcu.GND", "tft.G", "enc.GND", "jack.RING2"]);

  // 2d. chain terminal-to-terminal: removing either separates, so both are named (leaves excluded)
  const chain = gndLay([
    W("c1", "07S", "jack.RING2", "front"),
    W("c2", "jack.RING2", "jack.SLEEVE", "back"),
    W("c3", "jack.SLEEVE", "13T", "back"),
  ], "jack.SLEEVE", L.placed);
  const jChain = find(board, chain, "joined-off-board");
  assert.equal(jChain.length, 1);
  assert.equal(jChain[0].at, "07S");
  assert.equal(
    jChain[0].text,
    "Net GND: mcu.GND (07S) and tft.G (13T) are joined only through jack.RING2 and jack.SLEEVE, off the board. If that lead comes off they separate. Join them on the board if you can.",
  );
  assert.deepEqual(jChain[0].refs.pins, ["mcu.GND", "tft.G", "jack.RING2", "jack.SLEEVE"]);

  // rev2-fitted still gives exactly two joined-off-board warnings
  const fittedJ = find(board, loadEx("rev2-fitted"), "joined-off-board");
  assert.equal(fittedJ.length, 2);
  assert.deepEqual(fittedJ.map(p => p.at), ["07R", "07S"]);

  console.log("t. round 42 ok");
}

// u. round 43: SolderStep title and detail, text unchanged
{
  const complete: Layout = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-complete.layout.json", "utf8"));
  const steps = solderOrder(board, complete).steps;
  const byId = new Map(steps.map(s => [s.id, s]));

  // part
  const partStep = byId.get("rl")!;
  assert.equal(partStep.title, "Fit 470R left");
  assert.equal(partStep.detail, "Put it on the back face, pin 1 in 02F. Solder its 2 pins from the front.");
  assert.equal(partStep.text, "Fit 470R left (rl) on the back face with pin 1 in 02F, then solder its 2 pins from the front face.");

  // regular wire with via
  const viaWire = steps.find(s => s.kind === "wire" && s.title === "Wire 01M to 02F")!;
  assert.equal(viaWire.detail, "Go via 03K.");
  assert.equal(viaWire.text, "Lay wire 01M via 03K to 02F (front), net AUDIO_L_GPIO, and solder it.");

  // regular wire without via
  const plainWire = steps.find(s => s.kind === "wire" && s.title === "Wire 01L to 02J")!;
  assert.equal(plainWire.detail, "");
  assert.equal(plainWire.text, "Lay wire 01L to 02J (front), net AUDIO_R_GPIO, and solder it.");

  // threaded pair (early + late)
  const thEarly = steps.find(s => s.kind === "wire" && s.title === "Wire 07R to 14R")!;
  const thLate = steps.find(s => s.kind === "wire" && s.title === "Wire 14R to 14T")!;
  assert.equal(thEarly.detail, `Leave enough wire for step ${thLate.n}: the same piece carries on there.`);
  assert.equal(thLate.detail, `Carry on with the wire you pushed through in step ${thEarly.n}.`);
  assert.equal(thEarly.text, `One piece of wire does this step and step ${thLate.n} (see the cut list). Lay it 07R to 14R (front), net 3V3: solder it at 07R and push the rest through 14R (strip it there if the insulation does not fit the hole).`);
  assert.equal(thLate.text, `Carry on with the piece pushed through 14R in step ${thEarly.n}: lay it 14R to 14T (back), net 3V3 and solder it at 14T.`);

  // solder trail (multi-hole + 2-hole)
  const trail = steps.find(s => s.kind === "wire" && s.title === "Solder trail 13R to 13L")!;
  assert.equal(trail.detail, "Lay bare wire along these pads and solder it to each one.");
  assert.equal(trail.text, "Run a solder trail 13R to 13L (back), net GND: lay a piece of bare wire along these pads and solder it to each one.");
  const shortTrail = solderOrder(board, lay([W("st", "02B", "03B", "front", { kind: "solder" })])).steps.find(s => s.id === "st")!;
  assert.equal(shortTrail.title, "Solder trail 02B to 03B");
  assert.equal(shortTrail.detail, "Bridge the two pads with solder.");
  assert.equal(shortTrail.text, "Run a solder trail 02B to 03B (front): bridge the two pads with solder.");

  // lead (on-board to off-board)
  const lead = steps.at(-1)!;
  assert.equal(lead.title, "Lead 13L to bprev.leg1");
  assert.equal(lead.detail, "Leave it long. You cut it to length in the case.");
  assert.equal(lead.text, "Solder a lead from 13L (back) to bprev.leg1, net GND: leave it long and cut it to length in the case. Run it off the board, clear of the parts already on it.");

  // off-board to off-board join
  const join = steps.find(s => s.kind === "wire" && s.title === "Join jack.RING2 to jack.SLEEVE")!;
  assert.equal(join.detail, "Join them at the parts, off the board.");
  assert.equal(join.text, "Join jack.RING2 to jack.SLEEVE at the parts, off the board, net GND.");

  // turn
  const turn = steps.find(s => s.kind === "turn")!;
  assert.equal(turn.title, "Turn the board over");
  assert.equal(turn.detail, "The next joints are on the back.");
  assert.equal(turn.text, "Turn the board over: the back face is up for the next joints.");

  // non-empty detail starts uppercase, never repeats title, never mentions a net name
  const netNames = Object.keys(board.nets);
  for (const s of steps) {
    if (s.detail) {
      assert.ok(/^[A-Z]/.test(s.detail), `detail should start uppercase: ${JSON.stringify(s.detail)}`);
      assert.equal(s.detail.startsWith(s.title), false, `detail repeats title: ${s.title} -> ${s.detail}`);
    }
    assert.equal(s.detail.includes("Net "), false, `detail mentions Net: ${s.detail}`);
    assert.equal(s.detail.includes(", net "), false, `detail mentions net: ${s.detail}`);
    for (const net of netNames) {
      assert.equal(new RegExp(`\\b${net.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(s.detail), false, `detail mentions net ${net}: ${s.detail}`);
    }
  }

  console.log("u. round 43 ok");
}

// v. round 44: one detail of each kind (polarised part, standoff part, plain wire, bend wire, push-through pair, trail, lead, off-board join, turn)
{
  const complete: Layout = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../examples/curator-radio.rev2-complete.layout.json", "utf8"));
  const steps = solderOrder(board, complete).steps;
  const byId = new Map(steps.map(s => [s.id, s]));

  assert.equal(
    byId.get("el")!.detail,
    "Put it on the back face, pin 1 (+) in 07F. Solder its 2 pins from the front. + in 07F, - in 08F.",
  );
  assert.equal(
    byId.get("tft")!.detail,
    "Put it on the front face, pin 1 (BL) in 08T. Solder its 7 pins from the back. Keep the body 2.5 mm off the board.",
  );
  assert.equal(steps.find(s => s.kind === "wire" && s.title === "Wire 01L to 02J")!.detail, "");
  assert.equal(steps.find(s => s.kind === "wire" && s.title === "Wire 01M to 02F")!.detail, "Go via 03K.");
  const firstHalf = steps.find(s => s.kind === "wire" && s.title === "Wire 07R to 14R")!;
  const secondHalf = steps.find(s => s.kind === "wire" && s.title === "Wire 14R to 14T")!;
  assert.equal(firstHalf.detail, `Leave enough wire for step ${secondHalf.n}: the same piece carries on there.`);
  assert.equal(secondHalf.detail, `Carry on with the wire you pushed through in step ${firstHalf.n}.`);
  assert.equal(
    steps.find(s => s.kind === "wire" && s.title === "Solder trail 13R to 13L")!.detail,
    "Lay bare wire along these pads and solder it to each one.",
  );
  assert.equal(
    steps.find(s => s.kind === "wire" && s.title === "Lead 13L to bprev.leg1")!.detail,
    "Leave it long. You cut it to length in the case.",
  );
  assert.equal(
    steps.find(s => s.kind === "wire" && s.title === "Join jack.RING2 to jack.SLEEVE")!.detail,
    "Join them at the parts, off the board.",
  );
  assert.equal(steps.find(s => s.kind === "turn")!.detail, "The next joints are on the back.");

  console.log("v. round 44 ok");
}

// w. gluing on top: the lift sets a glued body on the tallest body under it (tft: 2.5 standoff + 4 high), nothing under it: no lift
{
  const b = fresh(), at = (side: "front" | "back", hole: string) => ((b.parts.jack as { glued?: unknown }).glued = { side, at: hole });
  at("front", "03C"); assert.equal(glueLiftMm(b, L, "jack"), null);
  at("front", "11N"); assert.equal(glueLiftMm(b, L, "jack"), 7);
  (b.parts.jack as { glued?: { lift_mm?: number } }).glued!.lift_mm = 7;
  assert.equal(find(b, L, "body-overlap").length, 0);
  console.log("w. glue lift ok");
}

// x. pads_of lead steps come after their owner part is fitted
{
  const b = fresh();
  (b.parts.mcu as any).size_mm = [18, 22.6, 15]; // tall owner: without dependency, off-board lead would sort before or regardless of owner
  (b.parts as any).mcu_pads = { label: "MCU speaker pads", kind: "offboard", pins: ["+", "-"], pads_of: "mcu" };
  const l = lay([W("p1", "mcu_pads.+", "jack.TIP", "front", { kind: "lead" })]);
  const steps = solderOrder(b, l).steps;
  const ownerIdx = steps.findIndex(s => s.kind === "part" && s.id === "mcu");
  const leadIdx = steps.findIndex(s => s.kind === "wire" && s.id === "p1");
  assert.ok(ownerIdx >= 0 && leadIdx > ownerIdx, `lead (${leadIdx}) must come after owner (${ownerIdx}): ${steps.map(s => s.id).join(",")}`);
  console.log("x. pads_of order ok");
}

// y. unplated double-sided board: non-thread opposite-face meeting is an error and does not join the net
{
  const mkB = (plated?: boolean): Board => ({
    name: "unplated-test",
    project: true,
    board: { ...board.board, pads: "both", ...(plated ? { plated: true } : { plated: undefined }) },
    parts: {
      a: { label: "A", kind: "onboard", w: 1, h: 2, pins: [[0, 0, "1"], [0, 1, "2"]] },
      b: { label: "B", kind: "onboard", w: 1, h: 2, pins: [[0, 0, "1"], [0, 1, "2"]] },
    },
    nets: { N: ["a.1", "b.1"] },
  });
  // a on back -> joint on front at 03C; b on front -> joint on back at 09C
  const placed: Layout["placed"] = {
    a: { side: "back", col: "03", row: "C", rot: 0, pin1_checked: "yes" },
    b: { side: "front", col: "09", row: "C", rot: 0, pin1_checked: "yes" },
  };
  // Case 1: trail + jumper on front meet back jumper at 05C (not a thread)
  const lMulti: Layout = {
    placed,
    wires: [
      W("w1", "03C", "05C", "front", { kind: "solder" }),
      W("w2", "05C", "07C", "front"),
      W("w3", "05C", "09C", "back"),
    ],
  };
  const anUnplated = analyze(mkB(false), lMulti);
  const ph1 = anUnplated.problems.filter(p => p.code === "plated-hole");
  assert.equal(ph1.length, 1);
  assert.equal(ph1[0].level, "error", "plated-hole on unplated board must be an error");
  assert.equal(anUnplated.netStatus.find(n => n.net === "N")!.state, "open", "net crossing unplated non-thread hole must stay open");

  // Case 2: back jumper meets the middle pad of a front solder trail at 05C
  const lMid: Layout = {
    placed,
    wires: [
      W("t1", "03C", "07C", "front", { kind: "solder" }),
      W("j1", "05C", "09C", "back"),
    ],
  };
  const anMid = analyze(mkB(false), lMid);
  assert.equal(anMid.problems.filter(p => p.code === "plated-hole" && p.level === "error" && p.at === "05C").length, 1);
  assert.equal(anMid.netStatus.find(n => n.net === "N")!.state, "open");

  // Case 3: plated board allows both
  const anPlated = analyze(mkB(true), lMulti);
  assert.equal(anPlated.problems.filter(p => p.code === "plated-hole").length, 0);
  assert.equal(anPlated.netStatus.find(n => n.net === "N")!.state, "ok");

  // Case 4: clean 2-wire thread still works on unplated board
  const anThread = analyze(mkB(false), { placed, wires: [W("f1", "03C", "05C", "front"), W("b1", "05C", "09C", "back")] });
  assert.equal(anThread.problems.filter(p => p.code === "plated-hole").length, 0);
  assert.equal(anThread.netStatus.find(n => n.net === "N")!.state, "ok");
  console.log("y. unplated cross-face hole ok");
}

// z. dangling-end: dead solder-trail stub past a mid-tap warns, while a wire end meeting another wire/lead does not
{
  const b: Board = {
    name: "dangling-test",
    project: true,
    board: { ...board.board, pads: "both", plated: true },
    parts: {
      a: { label: "A", kind: "onboard", w: 1, h: 2, pins: [[0, 0, "1"], [0, 1, "2"]] },
      b: { label: "B", kind: "onboard", w: 1, h: 2, pins: [[0, 0, "1"], [0, 1, "2"]] },
      ext: { label: "Ext", kind: "offboard", pins: ["P"] },
    },
    nets: { GND: ["a.1", "b.1", "ext.P"] },
  };
  const placed: Layout["placed"] = {
    a: { side: "front", col: "02", row: "C", rot: 0, pin1_checked: "yes" },
    b: { side: "front", col: "03", row: "G", rot: 0, pin1_checked: "yes" },
  };
  // Trail 06D -> 02D -> 02C tapped at 03D by w2; jumper w3 only bends over 06D via `via` -> 06D is truly dangling
  const stubAn = analyze(b, {
    placed,
    wires: [
      W("t1", "06D", "02C", "back", { kind: "solder", via: ["02D"] }),
      W("w2", "03D", "03G", "back"),
      W("w3", "02C", "03G", "back", { via: ["06D"] }),
      W("l1", "02C", "ext.P", "back", { kind: "lead" }),
    ],
  });
  assert.deepEqual(stubAn.problems.filter(p => p.code === "dangling-end").map(p => p.at), ["06D"]);
  // Shortened trail 03D -> 02D -> 02C has no dangling end, and off-board lead / opposite-face wire ends do not warn
  const cleanAn = analyze(b, {
    placed,
    wires: [
      W("t1", "03D", "02C", "back", { kind: "solder", via: ["02D"] }),
      W("w2", "03D", "03G", "front"),
      W("l1", "03G", "ext.P", "back", { kind: "lead" }),
    ],
  });
  assert.deepEqual(cleanAn.problems.filter(p => p.code === "dangling-end"), []);
  console.log("z. dangling-end truth ok");
}

// z2. looseOffboardIds excludes pads_of and glued parts (only counts truly loose off-board parts)
{
  const pa = JSON.parse(fs.readFileSync(import.meta.dirname + "/../../public/examples/pocket-arcade/pocket-arcade.perfboard.json", "utf8"));
  const paBoard: Board = { name: pa.name, project: true, board: pa.board, parts: pa.parts, nets: pa.nets };
  // pocket-arcade has two kind:"offboard" entries (ampout with pads_of, spk with glued) -> zero truly loose off-board parts
  assert.equal(Object.values(paBoard.parts).filter(p => p.kind === "offboard").length, 2);
  assert.deepEqual(looseOffboardIds(paBoard), []);
  const withLoose: Board = { ...paBoard, parts: { ...paBoard.parts, loose1: { label: "Loose", kind: "offboard", pins: ["1", "2"] } } };
  assert.deepEqual(looseOffboardIds(withLoose), ["loose1"]);
  console.log("z2. loose off-board count ok");
}

// z3. wire-overlap: collinear shared runs on one face
{
  const ovN = (ws: Wire[]) => find(board, lay(ws), "wire-overlap");
  const crN = (ws: Wire[]) => find(board, lay(ws), "wire-cross");

  // 1. two straight wires on one row overlapping 3 holes -> 1 note, not double-reported as wire-cross
  const row3 = [W("a1", "02B", "06B", "front"), W("a2", "03B", "08B", "front")];
  const r3 = ovN(row3);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].level, "warn");
  assert.deepEqual(r3[0].refs.wires.slice().sort(), ["a1", "a2"]);
  assert.equal(r3[0].text, "Two wires lie on the same path from 03B to 06B.");
  assert.equal(ovN(row3.slice().reverse())[0].text, r3[0].text);
  assert.equal(crN(row3).length, 0);

  // 2. same wires on opposite faces -> none
  assert.equal(ovN([W("a1", "02B", "06B", "front"), W("a2", "03B", "08B", "back")]).length, 0);

  // 3. two wires that only cross at a point -> none of this kind (still wire-cross)
  const crossOnly = [W("x1", "02B", "05E", "front"), W("x2", "02E", "05B", "front")];
  assert.equal(ovN(crossOnly).length, 0);
  assert.equal(crN(crossOnly).length, 1);

  // 4. two bent wires sharing one leg -> 1 note, no wire-cross double-report
  const bent = [
    W("b1", "02A", "06D", "front", { via: ["02D"] }),
    W("b2", "02B", "06E", "front", { via: ["02E"] }),
  ];
  const rb = ovN(bent);
  assert.equal(rb.length, 1);
  assert.equal(rb[0].text, "Two wires lie on the same path from 02B to 02D.");
  assert.equal(crN(bent).length, 0);

  console.log("z3. wire-overlap ok");
}
