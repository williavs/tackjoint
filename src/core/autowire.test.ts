import assert from "node:assert/strict";
import fs from "node:fs";
import { analyze, validateLayout } from "./access.ts";
import { autowire } from "./autowire.ts";
import { holeIdAt, loadBoard, parseHoleId, pinCoords } from "./board.ts";
import { applyExtras } from "./extras.ts";
import { makeBoardGeom } from "./project.ts";
import { type ShelfEntry, shelfToPart } from "./shelf.ts";
import type { Board, Layout, OnboardPart, Wire } from "./types.ts";

const ROOT = new URL("../..", import.meta.url);
const readText = (rel: string) => fs.readFileSync(new URL(rel, ROOT), "utf8");
const readJson = (rel: string) => JSON.parse(readText(rel));

let shelfMap: Map<string, ShelfEntry> | null = null;
function getShelf(id: string): ShelfEntry {
  if (!shelfMap) {
    const raw = readJson("public/shelf.json");
    const list: ShelfEntry[] = Array.isArray(raw) ? raw : raw.parts ?? [];
    shelfMap = new Map(list.map(e => [e.id, e]));
  }
  const hit = shelfMap.get(id);
  if (!hit) throw new Error(`Shelf part not found: ${id}`);
  return hit;
}

function loadCuratorRadio(): { board: Board; empty: Layout; complete: Layout } {
  const src = readText("public/boards/curator-radio.js");
  const extras = readJson("public/boards/curator-radio.3d.json");
  const board = applyExtras(loadBoard(src), extras);
  const complete: Layout = readJson("examples/curator-radio.rev2-complete.layout.json");
  return {
    board,
    empty: { placed: structuredClone(complete.placed), wires: [] },
    complete,
  };
}

function loadNightLight(): { board: Board; empty: Layout } {
  const geom = makeBoardGeom(18, 24, [50, 70]);
  const u1 = shelfToPart(getShelf("fz-arduino-nano3-fix")) as OnboardPart;
  const r1 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m"), { label: "Resistor 330" }) as OnboardPart;
  const led1 = shelfToPart(getShelf("kc-led-d5-0mm")) as OnboardPart;
  const sw1 = shelfToPart(getShelf("kc-sw-push-6mm")) as OnboardPart;
  const c1 = shelfToPart(getShelf("kc-cp-radial-d5-0mm-p2-5")) as OnboardPart;
  const j1 = shelfToPart(getShelf("kc-1x02-p2-54mm-vertical")) as OnboardPart;

  const board: Board = {
    name: "Night light",
    project: true,
    board: geom,
    parts: {
      u1, r1, led1, sw1, c1, j1,
      slide: { label: "Slide switch", kind: "offboard", pins: ["1", "2"] },
    },
    nets: {
      D3_R1: ["u1.D3", "r1.2"],
      R1_LED: ["r1.1", "led1.A"],
      GND: ["led1.K", "u1.GND", "sw1.2b", "c1.-", "j1.2"],
      BTN: ["u1.D2", "sw1.1b"],
      VIN_SW: ["u1.VIN", "c1.+", "slide.2"],
      PWR_IN: ["j1.1", "slide.1"],
    },
  };
  const placed: Layout["placed"] = {
    u1: { side: "front", col: "07", row: "T", rot: 0, pin1_checked: "yes" },
    r1: { side: "front", col: "02", row: "O", rot: 0, pin1_checked: "yes" },
    led1: { side: "front", col: "02", row: "K", rot: 0, pin1_checked: "yes" },
    sw1: { side: "front", col: "02", row: "T", rot: 0, pin1_checked: "yes" },
    c1: { side: "front", col: "15", row: "O", rot: 0, pin1_checked: "yes" },
    j1: { side: "front", col: "16", row: "T", rot: 0, pin1_checked: "yes" },
  };
  return { board, empty: { placed, wires: [] } };
}

function loadSmallBoard(): { board: Board; empty: Layout } {
  const geom = makeBoardGeom(14, 20, [40, 60]);
  const mcu: OnboardPart = {
    label: "ESP32-S3 SuperMini",
    kind: "onboard",
    w: 7,
    h: 9,
    color: "#1b1f24",
    size_mm: [18, 22.6, 4.3],
    standoff_mm: 2.5,
    pins: [
      [0, 0, "5V"], [0, 1, "GND"], [0, 2, "3V3"], [0, 3, "IO13"], [0, 4, "IO12"],
      [0, 5, "IO11"], [0, 6, "IO10"], [0, 7, "IO9"], [0, 8, "IO8"],
      [6, 0, "TX"], [6, 1, "RX"], [6, 2, "IO1"], [6, 3, "IO2"], [6, 4, "IO3"],
      [6, 5, "IO4"], [6, 6, "IO5"], [6, 7, "IO6"], [6, 8, "IO7"],
    ],
  };
  const r1 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m"), { label: "Resistor 330" }) as OnboardPart;
  const led1 = shelfToPart(getShelf("kc-led-d5-0mm")) as OnboardPart;
  const sw1 = shelfToPart(getShelf("kc-sw-push-6mm")) as OnboardPart;
  const board: Board = {
    name: "small-esp32",
    project: true,
    board: geom,
    parts: { mcu, r1, led1, sw1 },
    nets: {
      LED_DRV: ["mcu.IO4", "r1.1"],
      LED_MID: ["r1.2", "led1.A"],
      BTN: ["mcu.IO5", "sw1.1"],
      GND: ["mcu.GND", "led1.K", "sw1.2"],
    },
  };
  const placed: Layout["placed"] = {
    mcu: { side: "front", col: "04", row: "S", rot: 0, pin1_checked: "yes" },
    r1: { side: "front", col: "02", row: "H", rot: 0, pin1_checked: "yes" },
    led1: { side: "front", col: "08", row: "H", rot: 0, pin1_checked: "yes" },
    sw1: { side: "front", col: "08", row: "E", rot: 0, pin1_checked: "yes" },
  };
  return { board, empty: { placed, wires: [] } };
}

function summarizeLayout(board: Board, layout: Layout) {
  const an = analyze(board, layout);
  const errs = an.problems.filter(p => p.level === "error").length;
  const warns: Record<string, number> = {};
  for (const p of an.problems) if (p.level === "warn") warns[p.code] = (warns[p.code] ?? 0) + 1;
  const joined = an.netStatus.filter(n => n.state === "ok").length;
  const total = an.netStatus.length;
  const turns = an.order.steps.filter(s => s.kind === "turn").length;
  const nonTrail = (layout.wires ?? []).filter(w => w.kind !== "solder").length;
  const pieces = Math.max(0, nonTrail - an.threads.length);
  let len = 0;
  for (const w of layout.wires ?? []) {
    const pts = [w.a, ...(w.via ?? []), w.b];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = parseHoleId(board, pts[i]), b = parseHoleId(board, pts[i + 1]);
      if (!a || !b) continue;
      len += 2.54 * Math.hypot(a[0] - b[0], a[1] - b[1]);
    }
  }
  return { joined, total, errs, turns, crossings: warns["wire-cross"] ?? 0, pieces, length: Math.round(len * 10) / 10, warns };
}

// 1. Three canonical boards from the study + timing + hand-made sample comparison
{
  const cr = loadCuratorRadio();
  const nl = loadNightLight();
  const sm = loadSmallBoard();
  const hand = summarizeLayout(cr.board, cr.complete);
  console.log(
    `HAND curator-radio | joined=${hand.joined}/${hand.total} err=${hand.errs} turns=${hand.turns} cross=${hand.crossings} pieces=${hand.pieces} len=${hand.length}mm warns=${JSON.stringify(hand.warns)}`,
  );

  let totalMs = 0;
  for (const [name, tc] of [
    ["curator-radio", cr],
    ["night-light", nl],
    ["small", sm],
  ] as [string, { board: Board; empty: Layout }][]) {
    let progressEvents = 0;
    const t0 = performance.now();
    const res = autowire(tc.board, tc.empty, { onProgress: () => { progressEvents++; } });
    const ms = performance.now() - t0;
    totalMs += ms;
    assert.ok(progressEvents >= 3, `${name}: expected streamed progress`);
    assert.ok(res.plans.length >= 1 && res.plans.length <= 3, `${name}: expected 1..3 plans, got ${res.plans.length}`);
    assert.equal(res.unplacedParts.length, 0, `${name}: no unplaced parts`);
    const best = res.plans[0];
    assert.equal(best.joined, best.total, `${name}: expected all nets joined, got ${best.joined}/${best.total}`);
    assert.equal(best.score.newErrors, 0, `${name}: 0 new errors`);
    assert.equal(res.unjoined.length, 0, `${name}: no unjoined`);
    for (let i = 0; i < res.plans.length; i++) {
      const p = res.plans[i];
      assert.deepEqual(validateLayout(tc.board, { placed: tc.empty.placed, wires: p.wires }), [], `${name} plan ${i + 1} invalid layout`);
      const an = analyze(tc.board, { placed: tc.empty.placed, wires: p.wires });
      assert.equal(an.problems.filter(x => x.level === "error").length, 0, `${name} plan ${i + 1} has checker errors`);
      console.log(
        `AUTO ${name} plan ${i + 1} (${p.strategy}) | joined=${p.joined}/${p.total} turns=${p.turns} cross=${p.crossings} pieces=${p.pieces} wires=${p.wires.length} len=${p.length}mm warns=${JSON.stringify(p.warnings)} (${ms.toFixed(0)}ms)`,
      );
    }
  }
  console.log(`3 canonical boards total: ${totalMs.toFixed(0)}ms`);
  assert.ok(totalMs < 1500, `3 canonical boards took ${totalMs.toFixed(0)}ms, budget is 1500ms`);
}

// 2. Determinism: same input -> identical output twice
{
  const cr = loadCuratorRadio();
  const r1 = autowire(cr.board, cr.empty);
  const r2 = autowire(cr.board, cr.empty);
  assert.deepEqual(r1, r2, "autowire must be strictly deterministic");
  console.log("determinism ok");
}

// 3. Parts only on the back
{
  const geom = makeBoardGeom(14, 20, [40, 60]);
  const r1 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const r2 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const led = shelfToPart(getShelf("kc-led-d5-0mm")) as OnboardPart;
  const board: Board = {
    name: "back-only",
    project: true,
    board: geom,
    parts: { r1, r2, led },
    nets: { N1: ["r1.1", "r2.1"], N2: ["r2.2", "led.A"], GND: ["r1.2", "led.K"] },
  };
  const layout: Layout = {
    placed: {
      r1: { side: "back", col: "06", row: "J", rot: 0, pin1_checked: "yes" },
      r2: { side: "back", col: "12", row: "J", rot: 0, pin1_checked: "yes" },
      led: { side: "back", col: "10", row: "F", rot: 0, pin1_checked: "yes" },
    },
    wires: [],
  };
  const res = autowire(board, layout);
  assert.ok(res.plans.length >= 1);
  const p = res.plans[0];
  assert.equal(p.joined, 3);
  assert.equal(p.score.newErrors, 0);
  // THT parts on the back have joints on the front face!
  assert.ok(p.added.every(w => w.side === "front"), "back-mounted THT parts must be wired on front face");
  console.log("back-only parts ok");
}

// 4. Both faces with cross-face bridging + shared hole footprint (standoff part on front over back part)
{
  const geom = makeBoardGeom(14, 20, [40, 60]);
  const r1 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const r2 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const board: Board = {
    name: "two-face",
    project: true,
    board: geom,
    parts: { r1, r2 },
    nets: { A: ["r1.1", "r2.1"], B: ["r1.2", "r2.2"] },
  };
  const layout: Layout = {
    placed: {
      r1: { side: "front", col: "04", row: "J", rot: 0, pin1_checked: "yes" },
      r2: { side: "back", col: "10", row: "M", rot: 0, pin1_checked: "yes" },
    },
    wires: [],
  };
  const res = autowire(board, layout);
  assert.ok(res.plans.length >= 1);
  const p = res.plans[0];
  assert.equal(p.joined, 2);
  assert.equal(p.score.newErrors, 0);
  const an = analyze(board, { placed: layout.placed, wires: p.wires });
  assert.equal(an.problems.filter(x => x.code === "plated-hole").length, 0, "must use clean 2-wire threads without plated-hole warning");
  assert.equal(an.threads.length, 2, "two opposite-face nets -> two clean threads");
  console.log("two-face bridging ok");
}

// 5. Existing wires kept untouched & counted as already joined copper
{
  const sm = loadSmallBoard();
  const mcuGnd = pinCoords(sm.board, "mcu", sm.empty.placed.mcu).find(p => p.pinName === "GND")!.node!;
  const ledK = pinCoords(sm.board, "led1", sm.empty.placed.led1).find(p => p.pinName === "K")!.node!;
  const existing: Wire[] = [
    { id: "hand1", a: mcuGnd, b: ledK, side: "back", kind: "jumper", color: "#ff0000" },
  ];
  const layout: Layout = { placed: sm.empty.placed, wires: existing };
  const res = autowire(sm.board, layout);
  assert.ok(res.plans.length >= 1);
  for (const p of res.plans) {
    assert.deepEqual(p.wires[0], existing[0], "existing wire must remain untouched at index 0");
    assert.equal(p.added.some(w => w.id === "hand1"), false);
    assert.equal(p.joined, p.total);
    assert.equal(p.score.newErrors, 0);
  }
  console.log("existing wires untouched ok");
}

// 6. Fitted display (examples/curator-radio.rev2-fitted.layout.json without its wires)
{
  const cr = loadCuratorRadio();
  const fitted: Layout = readJson("examples/curator-radio.rev2-fitted.layout.json");
  const fittedEmpty: Layout = { placed: structuredClone(fitted.placed), wires: [] };
  const res = autowire(cr.board, fittedEmpty);
  assert.ok(res.plans.length >= 1, "fitted board should produce at least 1 plan");
  const p = res.plans[0];
  assert.equal(p.score.newErrors, 0, "fitted board plan must have 0 new errors");
  const an = analyze(cr.board, { placed: fittedEmpty.placed, wires: p.wires });
  assert.equal(an.problems.filter(x => x.code === "blocked-by-fitted").length, 0, "must never route under fitted display");
  assert.equal(p.joined, p.total, `expected all nets joined on fitted display board, got ${p.joined}/${p.total}`);
  console.log(`fitted display ok | joined=${p.joined}/${p.total} pieces=${p.pieces} len=${p.length}mm warns=${JSON.stringify(p.warnings)}`);
}

// 7. Impossible join (no pads on required face) + blocked join solvable by tested move
{
  // 7a. Truly impossible: single-sided back-pad board with one part on the back (requires front pads)
  const geom = makeBoardGeom(10, 10, [30, 30]);
  geom.pads = "back";
  const r1 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const r2 = shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart;
  const bImp: Board = {
    name: "impossible",
    project: true,
    board: geom,
    parts: { r1, r2 },
    nets: { A: ["r1.1", "r2.1"] },
  };
  const lImp: Layout = {
    placed: {
      r1: { side: "front", col: "02", row: "C", rot: 0, pin1_checked: "yes" },
      r2: { side: "back", col: "08", row: "H", rot: 0, pin1_checked: "yes" },
    },
    wires: [],
  };
  const rImp = autowire(bImp, lImp);
  assert.ok(rImp.unjoined.length === 1, "impossible net reported in unjoined");
  assert.ok(rImp.unjoined[0].reason.includes("no pads on the front"), `plain reason expected, got: ${rImp.unjoined[0].reason}`);
  assert.equal(rImp.suggestedMove, null, "no false move offered when truly impossible");

  // 7b. Blocked join where moving an unlocked small part fixes it:
  // Back-only pads; a flat wall part sits on the back covering rows across the board EXCEPT one end;
  // a small resistor r1 sits on the front with pin 1 trapped inside a pocket on the back?
  // Better: full-width flat part fitted on the back divides rows A..J into upper (rows F..J) and lower (rows A..C),
  // leaving NO unblocked path from row H to row B on the back! Moving r1 (at row B) up by 3 holes (or across the wall)
  // puts r1 on the same side as u1 so the connection succeeds!
  const gBlock = makeBoardGeom(8, 10, [25, 30]);
  gBlock.pads = "back";
  const wall: OnboardPart = {
    label: "Big Module",
    kind: "onboard",
    w: 8,
    h: 1,
    size_mm: [21, 2.5, 5],
    standoff_mm: 0,
    mount: "smd",
    pins: [[0, 0, "1"], [7, 0, "2"]],
  };
  const pSmall: OnboardPart = {
    label: "Resistor",
    kind: "onboard",
    w: 1,
    h: 2,
    size_mm: [2.5, 5, 2.5],
    standoff_mm: 0,
    pins: [[0, 0, "1"], [0, 1, "2"]],
  };
  const bBlock: Board = {
    name: "blocked-move",
    project: true,
    board: gBlock,
    parts: { wall, r1: pSmall, r2: pSmall },
    nets: { SIG: ["r1.1", "r2.1"] },
  };
  // wall sits on the back covering rows G,F,E across all 8 columns (fitted: true so wall won't move).
  // r2 is on front at 04I (above wall); r1 is on front at 04D (below wall, 3 holes from 04G? No, 04H is 4 holes).
  // Make wall height 2 (rows F,E): r1 at 04D -> moving 3 holes up to 04G crosses above wall!
  const lBlock: Layout = {
    placed: {
      wall: { side: "back", col: "08", row: "F", rot: 0, pin1_checked: "yes", fitted: true },
      r2: { side: "front", col: "02", row: "I", rot: 0, pin1_checked: "yes", fitted: true },
      r1: { side: "front", col: "04", row: "E", rot: 0, pin1_checked: "yes" },
    },
    wires: [],
  };
  const rBlock = autowire(bBlock, lBlock);
  assert.equal(rBlock.unjoined.length, 1, "SIG should be unjoined initially");
  assert.ok(rBlock.unjoined[0].reason.includes("Big Module"), `expected blocker named, got: ${rBlock.unjoined[0].reason}`);
  assert.ok(rBlock.suggestedMove !== null, "should find a tested move for r1");
  assert.equal(rBlock.suggestedMove!.partId, "r1");
  assert.equal(rBlock.suggestedMove!.plan.joined, 1);
  assert.equal(rBlock.suggestedMove!.plan.score.newErrors, 0);
  // Independently verify the offered move really works with analyze()!
  const verifyMoved = analyze(bBlock, {
    placed: { ...lBlock.placed, [rBlock.suggestedMove!.partId]: rBlock.suggestedMove!.placement },
    wires: rBlock.suggestedMove!.plan.wires,
  });
  assert.equal(verifyMoved.problems.filter(x => x.level === "error").length, 0);
  assert.equal(verifyMoved.netStatus[0].state, "ok");
  console.log(`impossible & tested move ok | reason="${rBlock.unjoined[0].reason}" move="${rBlock.suggestedMove!.text}"`);
}

// 8. Unplaced parts skipped and named
{
  const sm = loadSmallBoard();
  const partialLayout: Layout = { placed: { mcu: sm.empty.placed.mcu, r1: sm.empty.placed.r1 }, wires: [] };
  const res = autowire(sm.board, partialLayout);
  assert.deepEqual(res.unplacedParts.sort(), ["led1", "sw1"]);
  assert.ok(res.plans.length >= 1);
  assert.equal(res.plans[0].score.newErrors, 0);
  // LED_DRV (mcu.IO4 - r1.1) should be joined even though led1 and sw1 are unplaced!
  const an = analyze(sm.board, { placed: partialLayout.placed, wires: res.plans[0].wires });
  assert.equal(an.netStatus.find(n => n.net === "LED_DRV")?.state, "ok");
  console.log("unplaced parts ok");
}

// 9. 40 seeded random boards: every offered plan has 0 new checker errors and never joins two different connections
{
  let seed = 0x51a7f00d;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randInt = (n: number) => Math.floor(rnd() * n);

  const partTemplates: OnboardPart[] = [
    shelfToPart(getShelf("kc-r-axial-din0207-l6-3m")) as OnboardPart,
    shelfToPart(getShelf("kc-led-d5-0mm")) as OnboardPart,
    shelfToPart(getShelf("kc-1x02-p2-54mm-vertical")) as OnboardPart,
    shelfToPart(getShelf("kc-cp-radial-d5-0mm-p2-5")) as OnboardPart,
    shelfToPart(getShelf("kc-sw-push-6mm")) as OnboardPart,
  ];

  let totalPlans = 0;
  let totalJoinedNets = 0;
  let totalNets = 0;
  const t0 = performance.now();

  for (let bIdx = 0; bIdx < 40; bIdx++) {
    const cols = 12 + randInt(7);
    const rows = 14 + randInt(7);
    const geom = makeBoardGeom(cols, rows, [cols * 2.54 + 4, rows * 2.54 + 4]);
    const parts: Board["parts"] = {};
    const placed: Layout["placed"] = {};
    const nParts = 4 + randInt(5);
    const occupiedPins = new Set<string>();

    for (let pi = 0; pi < nParts; pi++) {
      const tpl = structuredClone(partTemplates[randInt(partTemplates.length)]);
      const pid = `p${pi + 1}`;
      parts[pid] = tpl;
      const side = rnd() < 0.25 ? "back" : "front";
      const rot = ([0, 90, 180, 270] as const)[randInt(4)];
      for (let attempt = 0; attempt < 30; attempt++) {
        const c = randInt(cols), r = randInt(rows);
        const pl = { side, col: geom.colLabels[c], row: geom.rowLabels[r], rot, pin1_checked: "yes" } as const;
        const tmpBoard: Board = { name: `rnd-${bIdx}`, project: true, board: geom, parts, nets: {} };
        const pcs = pinCoords(tmpBoard, pid, pl);
        if (pcs.some(pc => !pc.inBounds || !pc.node || occupiedPins.has(pc.node))) continue;
        const testAn = analyze(tmpBoard, { placed: { ...placed, [pid]: pl }, wires: [] });
        if (testAn.problems.some(p => p.level === "error")) continue;
        placed[pid] = pl;
        for (const pc of pcs) occupiedPins.add(pc.node!);
        break;
      }
      if (!placed[pid]) delete parts[pid];
    }

    // Collect one pin per internal joined group so we don't put two already-joined pins into two different nets
    const availablePins: string[] = [];
    for (const [pid, part] of Object.entries(parts)) {
      if (part.kind !== "onboard") continue;
      const seenGroup = new Set<string>();
      for (const [, , pname] of part.pins) {
        if (seenGroup.has(pname)) continue;
        availablePins.push(`${pid}.${pname}`);
        seenGroup.add(pname);
        for (const [a, b] of part.joined ?? []) {
          if (a === pname) seenGroup.add(b);
          if (b === pname) seenGroup.add(a);
        }
      }
    }
    // Shuffle pins deterministically
    for (let i = availablePins.length - 1; i > 0; i--) {
      const j = randInt(i + 1);
      [availablePins[i], availablePins[j]] = [availablePins[j], availablePins[i]];
    }

    const nets: Record<string, string[]> = {};
    let cursor = 0;
    let netIdx = 1;
    while (cursor + 2 <= availablePins.length && netIdx <= 6) {
      const sz = Math.min(availablePins.length - cursor, rnd() < 0.35 ? 3 : 2);
      nets[`N${netIdx++}`] = availablePins.slice(cursor, cursor + sz);
      cursor += sz;
    }
    if (Object.keys(nets).length === 0) continue;

    const board: Board = { name: `rnd-${bIdx}`, project: true, board: geom, parts, nets };
    const layout: Layout = { placed, wires: [] };
    const res = autowire(board, layout, { skipMoveSearch: true });
    assert.ok(res.plans.length >= 1, `random board #${bIdx} produced 0 plans`);
    totalNets += Object.keys(nets).length;
    totalJoinedNets += res.plans[0].joined;

    for (const plan of res.plans) {
      totalPlans++;
      assert.equal(plan.score.newErrors, 0, `random board #${bIdx} had newErrors > 0`);
      const an = analyze(board, { placed, wires: plan.wires });
      assert.equal(an.problems.filter(p => p.level === "error").length, 0, `random board #${bIdx} had checker errors`);
      assert.equal(an.problems.filter(p => p.code === "net-short").length, 0, `random board #${bIdx} shorted two nets`);
    }
  }
  const ms = performance.now() - t0;
  console.log(`40 random boards ok | plans=${totalPlans} nets=${totalJoinedNets}/${totalNets} (${ms.toFixed(0)}ms)`);
}

// 10. Pocket arcade re-route produces no dangling-end solder trail stubs (regression for aw45 at 06D)
{
  const proj = readJson("public/examples/pocket-arcade/pocket-arcade.perfboard.json");
  const board: Board = { name: proj.name, project: true, board: proj.board, parts: proj.parts, nets: proj.nets };
  const res = autowire(board, { placed: proj.layout.placed, wires: [] }, { skipMoveSearch: true });
  assert.ok(res.plans.length >= 1, "pocket-arcade must produce a plan");
  const best = res.plans[0];
  assert.equal(best.joined, best.total, `expected all ${best.total} nets joined, got ${best.joined}`);
  assert.equal(best.score.newErrors, 0);
  const an = analyze(board, { placed: proj.layout.placed, wires: best.wires });
  assert.deepEqual(an.problems.filter(p => p.code === "dangling-end"), [], "pocket-arcade plan must not emit dangling trail stubs");
  console.log("pocket-arcade no dangling stub ok");
}

// 11. Never lose joined connections or add errors when routing on a partially-wired layout
{
  const proj = readJson("public/examples/weather-clock/weather-clock.perfboard.json");
  const board: Board = { name: proj.name, project: true, board: proj.board, parts: proj.parts, nets: proj.nets };
  // Keep half the existing wires (joining some nets, leaving others open)
  const partialWires: Wire[] = proj.layout.wires.slice(0, Math.floor(proj.layout.wires.length / 2));
  const beforeAn = analyze(board, { placed: proj.layout.placed, wires: partialWires });
  const beforeJoined = beforeAn.netStatus.filter(n => n.state === "ok").length;
  const beforeErrors = beforeAn.problems.filter(p => p.level === "error").length;
  const res = autowire(board, { placed: proj.layout.placed, wires: partialWires }, { skipMoveSearch: true });
  for (const plan of res.plans) {
    const an = analyze(board, { placed: proj.layout.placed, wires: plan.wires });
    const joined = an.netStatus.filter(n => n.state === "ok").length;
    const errors = an.problems.filter(p => p.level === "error").length;
    assert.ok(joined >= beforeJoined, `plan lost joined nets: ${joined} < ${beforeJoined}`);
    assert.ok(errors <= beforeErrors, `plan added errors: ${errors} > ${beforeErrors}`);
  }
  console.log("autowire monotonic ok");
}

// 12. Multi-cluster sweep does not give up on routable pins when one cluster is blocked, and plated boards can route opposite-face pins without a bridge hole
{
  // (a) 3-pin net where one pin (c.1) is sandwiched under 0mm bodies on both faces, but a.1 and b.1 are clear and far apart
  const b: Board = {
    name: "sweep-test",
    project: true,
    board: { cols: 10, rows: 10, pitch_mm: 2.54, colLabels: ["01","02","03","04","05","06","07","08","09","10"], rowLabels: ["J","I","H","G","F","E","D","C","B","A"], pads: "both", plated: true },
    parts: {
      a: { label: "A", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], size_mm: [2.5, 2.5, 3], pin1_at_mm: [0, 0] },
      b: { label: "B", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], size_mm: [2.5, 2.5, 3], pin1_at_mm: [0, 0] },
      c: { label: "C", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], size_mm: [2.5, 2.5, 3], pin1_at_mm: [0, 0] },
      blk: { label: "Blocker", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], size_mm: [5, 5, 5], pin1_at_mm: [0, 0] },
    },
    nets: { N: ["a.1", "b.1", "c.1"] },
  };
  // a at 01A, c in the middle at 05E (covered by 0mm blk on back), b at 09I: MST picks a-c and c-b (both blocked), sweep must still join a-b
  const placed: Layout["placed"] = {
    a: { side: "front", col: "01", row: "A", rot: 0, pin1_checked: "yes" },
    b: { side: "front", col: "09", row: "I", rot: 0, pin1_checked: "yes" },
    c: { side: "front", col: "05", row: "E", rot: 0, pin1_checked: "yes" },
    blk: { side: "back", col: "05", row: "F", rot: 0, pin1_checked: "yes" },
  };
  const r = autowire(b, { placed, wires: [] }, { skipMoveSearch: true });
  assert.ok(r.plans.length >= 1, "expected a plan joining a.1 and b.1");
  const an = analyze(b, { placed, wires: r.plans[0].wires });
  assert.equal(an.check.find("01A"), an.check.find("09I"), "a.1 and b.1 must be joined even though closer pin c.1 is blocked");

  // (b) Plated 3x3 board completely full of pins (no spare bridge hole): opposite-face raised parts can still route on plated board, not on unplated
  const mkTiny = (plated: boolean): Board => ({
    name: "plated-full",
    project: true,
    board: { cols: 3, rows: 3, pitch_mm: 2.54, colLabels: ["01","02","03"], rowLabels: ["C","B","A"], pads: "both", ...(plated ? { plated: true } : {}) },
    parts: {
      f: { label: "F", kind: "onboard", w: 3, h: 2, pins: [[0,0,"1"],[1,0,"2"],[2,0,"3"],[0,1,"4"],[1,1,"5"],[2,1,"6"]], size_mm: [7.6, 5.0, 3], pin1_at_mm: [-2.54, 1.27], standoff_mm: 2.5 },
      bk: { label: "BK", kind: "onboard", w: 3, h: 1, pins: [[0,0,"1"],[1,0,"2"],[2,0,"3"]], size_mm: [7.6, 2.5, 3], pin1_at_mm: [-2.54, 0], standoff_mm: 2.5 },
    },
    nets: { X: ["f.1", "bk.1"] },
  });
  const pTiny: Layout["placed"] = {
    f: { side: "front", col: "01", row: "C", rot: 0, pin1_checked: "yes" },
    bk: { side: "back", col: "03", row: "A", rot: 0, pin1_checked: "yes" },
  };
  const rPlated = autowire(mkTiny(true), { placed: pTiny, wires: [] }, { skipMoveSearch: true });
  assert.equal(rPlated.plans[0]?.joined, 1, "plated board with no spare bridge hole must still join opposite-face net");
  const anP = analyze(mkTiny(true), { placed: pTiny, wires: rPlated.plans[0].wires });
  assert.equal(anP.problems.filter(x => x.level === "error").length, 0);
  const rUnplated = autowire(mkTiny(false), { placed: pTiny, wires: [] }, { skipMoveSearch: true });
  assert.equal(rUnplated.plans.length, 0, "unplated board with no spare bridge hole must NOT rely on plating");
  console.log("sweep & plated fallback ok");
}

// 13. suggestedMove never proposes a move that causes body-overhang
{
  const b: Board = {
    name: "no-bad-suggest",
    project: true,
    board: { cols: 8, rows: 8, pitch_mm: 2.54, colLabels: ["01","02","03","04","05","06","07","08"], rowLabels: ["H","G","F","E","D","C","B","A"], pads: "both", plated: true },
    parts: {
      // Wide module near top edge: rot 0 fits inside board; rot 90/180 hangs far off top edge
      mod: { label: "Screen", kind: "onboard", w: 2, h: 1, pins: [[0, 0, "1"], [1, 0, "2"]], size_mm: [12, 16, 3], pin1_at_mm: [-1.27, 7] },
      blk: { label: "BackBlk", kind: "onboard", w: 2, h: 1, pins: [[0, 0, "1"], [1, 0, "2"]], size_mm: [10, 10, 5], pin1_at_mm: [-1.27, -4] },
    },
    nets: { N: ["mod.2", "blk.1"] },
  };
  const placed: Layout["placed"] = {
    mod: { side: "front", col: "03", row: "H", rot: 0, pin1_checked: "yes" },
    blk: { side: "back", col: "04", row: "F", rot: 0, pin1_checked: "yes" },
  };
  const res = autowire(b, { placed, wires: [] });
  if (res.suggestedMove) {
    const mv = res.suggestedMove;
    const movedAn = analyze(b, { placed: { ...placed, [mv.partId]: mv.placement }, wires: mv.plan.wires });
    assert.equal(movedAn.problems.filter(p => p.code === "body-overhang" && p.items.includes(mv.partId)).length, 0, "suggestedMove must not hang part off the board");
  }
  console.log("suggestedMove overhang guard ok");
}

// 14. doubleBridgeSameFace produces legal threads on a non-plated board when a full-height wall blocks the joint face
{
  const geom = makeBoardGeom(14, 6, [39.56, 19.24]);
  const pinPart: OnboardPart = { label: "Pin", kind: "onboard", w: 1, h: 2, pins: [[0, 0, "p1"], [0, 1, "p2"]], standoff_mm: 0, size_mm: [2, 4.5, 3] };
  const wall: OnboardPart = {
    label: "Wall",
    kind: "onboard",
    w: 4,
    h: 6,
    pins: [
      [0, 0, "w1"], [0, 1, "w2"], [0, 2, "w3"], [0, 3, "w4"], [0, 4, "w5"], [0, 5, "w6"],
      [3, 0, "w7"], [3, 1, "w8"], [3, 2, "w9"], [3, 3, "w10"], [3, 4, "w11"], [3, 5, "w12"],
    ],
    standoff_mm: 0,
    size_mm: [10.16, 15.24, 3],
  };
  const board: Board = {
    name: "non-plated-wall",
    project: true,
    board: geom,
    parts: { pa: pinPart, pb: pinPart, wall },
    nets: { SIG: ["pa.p1", "pb.p1"] },
  };
  const placed: Layout["placed"] = {
    pa: { side: "front", col: "01", row: "F", rot: 0, pin1_checked: "yes" },
    pb: { side: "front", col: "14", row: "F", rot: 0, pin1_checked: "yes" },
    wall: { side: "back", col: "05", row: "F", rot: 0, pin1_checked: "yes" },
  };
  const res = autowire(board, { placed, wires: [] }, { skipMoveSearch: true });
  assert.ok(res.plans.length >= 1, "non-plated wall board must produce a plan");
  const best = res.plans[0];
  assert.equal(best.joined, 1, "wall net must join 1/1 on non-plated board");
  assert.equal(best.score.newErrors, 0, "wall detour must have 0 errors");
  const an = analyze(board, { placed, wires: best.wires });
  assert.equal(an.problems.filter(p => p.level === "error").length, 0);
  assert.equal(an.threads.length, 2, "non-plated double bridge must build two legal 2-wire threads");
  console.log("non-plated wall detour ok");
}

// 15. diagnoseUnjoined sees bridge holes consumed by the chosen plan and reports no free crossing hole
{
  const geom = makeBoardGeom(5, 4, [16.7, 14.16]);
  const hdr: OnboardPart = {
    label: "Hdr4",
    kind: "onboard",
    w: 1,
    h: 4,
    pins: [[0, 0, "p1"], [0, 1, "p2"], [0, 2, "p3"], [0, 3, "p4"]],
    standoff_mm: 0,
    size_mm: [2.2, 9.8, 5],
  };
  const board: Board = {
    name: "bridge-exhausted",
    project: true,
    board: geom,
    parts: { fa: hdr, fb: hdr, ba: hdr, bb: hdr },
    nets: {
      X1: ["fa.p1", "ba.p1"], X2: ["fa.p2", "ba.p2"], X3: ["fa.p3", "ba.p3"], X4: ["fa.p4", "ba.p4"],
      X5: ["fb.p1", "bb.p1"], X6: ["fb.p2", "bb.p2"],
    },
  };
  const placed: Layout["placed"] = {
    fa: { side: "front", col: "01", row: "D", rot: 0, pin1_checked: "yes" },
    fb: { side: "front", col: "02", row: "D", rot: 0, pin1_checked: "yes" },
    ba: { side: "back", col: "04", row: "D", rot: 0, pin1_checked: "yes" },
    bb: { side: "back", col: "05", row: "D", rot: 0, pin1_checked: "yes" },
  };
  const res = autowire(board, { placed, wires: [] }, { skipMoveSearch: true });
  assert.equal(res.plans[0]?.joined, 4, "4 spare holes should join 4 of 6 cross-face nets");
  assert.equal(res.unjoined.length, 2, "2 nets should remain unjoined");
  for (const u of res.unjoined) {
    assert.equal(u.reason, "No free hole to cross between the front and back.");
  }
  console.log("bridge exhaustion diagnosis ok");
}

// 16. Alternative plans never join fewer nets than plan 1 or have dangling ends (weather-clock regression)
{
  const proj = readJson("public/examples/weather-clock/weather-clock.perfboard.json");
  const board: Board = { name: proj.name, project: true, board: proj.board, parts: proj.parts, nets: proj.nets };
  const res = autowire(board, { placed: proj.layout.placed, wires: [] }, { skipMoveSearch: true });
  assert.ok(res.plans.length >= 1, "weather-clock must produce at least 1 plan");
  const p1 = res.plans[0];
  assert.equal(p1.joined, p1.total, `weather-clock plan 1 expected ${p1.total}/${p1.total}, got ${p1.joined}/${p1.total}`);
  for (let i = 1; i < res.plans.length; i++) {
    const alt = res.plans[i];
    assert.equal(alt.joined, p1.joined, `weather-clock plan ${i + 1} (${alt.strategy}) joined ${alt.joined} < ${p1.joined}`);
    assert.equal(alt.warnings["dangling-end"] ?? 0, 0, `weather-clock plan ${i + 1} (${alt.strategy}) has dangling ends`);
  }
  console.log(`weather-clock alternatives ok | plans=${res.plans.length}`);
}

// 17. Router never emits collinear overlapping runs (same-net or different-net)
{
  const pa = readJson("public/examples/pocket-arcade/pocket-arcade.perfboard.json");
  const paBoard: Board = { name: pa.name, project: true, board: pa.board, parts: pa.parts, nets: pa.nets };
  const paRes = autowire(paBoard, { placed: pa.layout.placed, wires: [] }, { skipMoveSearch: true });
  assert.ok(paRes.plans.length >= 1);
  assert.equal(paRes.plans[0].joined, paRes.plans[0].total);
  assert.equal(paRes.plans[0].warnings["wire-overlap"] ?? 0, 0, "pocket-arcade plan 1 must have 0 wire-overlap warnings");

  const geom = makeBoardGeom(10, 6, [25.4, 15.24]);
  const rPart: OnboardPart = { label: "Pin", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], standoff_mm: 0, size_mm: [2, 2, 3] };
  const b: Board = {
    name: "collinear-same-row",
    project: true,
    board: geom,
    parts: { a1: rPart, a2: rPart, b1: rPart, b2: rPart, c1: rPart, c2: rPart },
    nets: { A: ["a1.1", "a2.1"], B: ["b1.1", "b2.1"], C: ["c1.1", "c2.1"] },
  };
  const placed: Layout["placed"] = {
    a1: { side: "front", col: "02", row: "C", rot: 0, pin1_checked: "yes" },
    b1: { side: "front", col: "03", row: "C", rot: 0, pin1_checked: "yes" },
    a2: { side: "front", col: "06", row: "C", rot: 0, pin1_checked: "yes" },
    b2: { side: "front", col: "08", row: "C", rot: 0, pin1_checked: "yes" },
    c1: { side: "front", col: "04", row: "C", rot: 0, pin1_checked: "yes" },
    c2: { side: "front", col: "09", row: "C", rot: 0, pin1_checked: "yes" },
  };
  const res = autowire(b, { placed, wires: [] }, { skipMoveSearch: true });
  assert.equal(res.plans[0].joined, 3);
  assert.equal(res.plans[0].warnings["wire-overlap"] ?? 0, 0, "collinear same-row nets must not share runs");
  console.log("no wire-overlap regression ok");
}

// 18. Multi-pin tree edge reconnection + parseHoleId cache mutation safety + weather-clock 0 over-joint
{
  const geom = makeBoardGeom(10, 8, [25.4, 20.32]);
  const pin1: OnboardPart = { label: "Pin", kind: "onboard", w: 1, h: 1, pins: [[0, 0, "1"]], standoff_mm: 0, size_mm: [2, 2, 3] };
  const wall: OnboardPart = { label: "Wall", kind: "onboard", w: 1, h: 6, pins: [[0, 0, "1"], [0, 5, "2"]], standoff_mm: 0, size_mm: [2.5, 16, 4] };
  const b: Board = {
    name: "tree-reconnect",
    project: true,
    board: { ...geom, plated: false },
    parts: { g1: pin1, g2: pin1, g3: pin1, s1: pin1, s2: pin1, w: wall },
    nets: { GND: ["g1.1", "g2.1", "g3.1"], SIG: ["s1.1", "s2.1"] },
  };
  const placed: Layout["placed"] = {
    w: { side: "back", col: "05", row: "A", rot: 0, pin1_checked: "yes" },
    g1: { side: "front", col: "02", row: "B", rot: 0, pin1_checked: "yes" },
    g2: { side: "front", col: "08", row: "B", rot: 0, pin1_checked: "yes" },
    g3: { side: "front", col: "08", row: "G", rot: 0, pin1_checked: "yes" },
    s1: { side: "front", col: "02", row: "G", rot: 0, pin1_checked: "yes" },
    s2: { side: "front", col: "04", row: "G", rot: 0, pin1_checked: "yes" },
  };
  const r1 = autowire(b, { placed, wires: [] }, { skipMoveSearch: true });
  const r2 = autowire(b, { placed, wires: [] }, { skipMoveSearch: true });
  assert.deepEqual(r1.plans[0].wires, r2.plans[0].wires, "autowire must be deterministic");
  assert.equal(r1.plans[0].joined, 2);
  assert.equal(r1.plans[0].warnings["wire-cross"] ?? 0, 0, "tree reconnect must find 0-crossing route");
  assert.equal(r1.plans[0].warnings["wire-over-joint"] ?? 0, 0, "tree reconnect must avoid joints");

  // Mutating colLabels in place must not return stale cached parseHoleId coordinates
  assert.deepEqual(parseHoleId(b, "02B"), [1, 6]);
  b.board.colLabels[1] = "XX";
  assert.equal(parseHoleId(b, "02B"), null);
  assert.deepEqual(parseHoleId(b, "XXB"), [1, 6]);

  // weather-clock achieves 0 wire-over-joint warnings
  const wc = readJson("public/examples/weather-clock/weather-clock.perfboard.json");
  const wcBoard: Board = { name: wc.name, project: true, board: wc.board, parts: wc.parts, nets: wc.nets };
  const wcRes = autowire(wcBoard, { placed: wc.layout.placed, wires: [] }, { skipMoveSearch: true });
  assert.equal(wcRes.plans[0].warnings["wire-over-joint"] ?? 0, 0, "weather-clock must have 0 wire-over-joint warnings");
  console.log("tree reconnect & cache safety ok");
}
