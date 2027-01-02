import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { analyze } from "./access.ts";
import { checkLayout } from "./check.ts";
import { bodyBoxMm, partStandoffMm, thickness } from "./extras.ts";
import {
  BOARD_PRESETS,
  createProject,
  isAllowedStepUrl,
  makeBoardGeom,
  makePartId,
  makeShelfPartId,
  nextPartLabel,
  toBoard,
  validateProject,
} from "./project.ts";
import { benchSheet } from "./sheet.ts";
import {
  HEADER_BAR_MM,
  applyPartSpread,
  defaultShelfStandoff,
  partSpreadSpan,
  type ShelfEntry,
  type ShelfFile,
  shelfToPart,
  validateShelf,
  valueLabel,
} from "./shelf.ts";
import type { Board, Layout, OnboardPart } from "./types.ts";

const SHELF_PATH = new URL("../../public/shelf.json", import.meta.url);
const fileBytes = statSync(SHELF_PATH).size;
assert.ok(fileBytes <= 600 * 1024, `public/shelf.json is ${(fileBytes / 1024).toFixed(1)} KB, expected <= 600 KB`);

const raw: unknown = JSON.parse(readFileSync(SHELF_PATH, "utf8"));
const shelfErr = validateShelf(raw);
assert.equal(shelfErr, null, `validateShelf failed: ${shelfErr}`);
const shelf = raw as ShelfFile;
assert.ok(shelf.parts.length >= 400, `expected >= 400 parts, got ${shelf.parts.length}`);

// 1. Structural invariants across every entry
const seenIds = new Set<string>();
const seenNames = new Set<string>();
const PITCH = 2.54;

function distToRect(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

for (const e of shelf.parts) {
  assert.ok(!seenIds.has(e.id), `duplicate id ${e.id}`);
  seenIds.add(e.id);
  const nk = e.name.trim().toLowerCase();
  assert.ok(!seenNames.has(nk), `duplicate name ${e.name}`);
  seenNames.add(nk);

  assert.ok(e.from >= 0 && e.from < shelf.credits.length, `bad credit index on ${e.id}`);
  assert.ok(e.body.w >= 1 && e.body.w <= 200, `bad body.w on ${e.id}`);
  assert.ok(e.body.l >= 1 && e.body.l <= 200, `bad body.l on ${e.id}`);
  assert.ok(e.body.h >= 1 && e.body.h <= 200, `bad body.h on ${e.id}`);

  assert.ok(e.pins.length >= 1, `no pins on ${e.id}`);
  assert.deepEqual([e.pins[0][0], e.pins[0][1]], [0, 0], `first pin not at [0,0] on ${e.id}`);

  const holes = new Set<string>();
  const pinNames = new Set<string>();
  const x0 = e.at[0] - e.body.w / 2;
  const x1 = e.at[0] + e.body.w / 2;
  const y0 = e.at[1] - e.body.l / 2;
  const y1 = e.at[1] + e.body.l / 2;
  for (const [dx, dy, pname] of e.pins) {
    assert.ok(Number.isInteger(dx) && Number.isInteger(dy), `non-integer pin on ${e.id}`);
    const hk = `${dx},${dy}`;
    assert.ok(!holes.has(hk), `two pins in hole ${hk} on ${e.id}`);
    holes.add(hk);
    assert.ok(!pinNames.has(pname), `duplicate pin name ${pname} on ${e.id}`);
    pinNames.add(pname);
    const d = distToRect(dx * PITCH, dy * PITCH, x0, y0, x1, y1);
    assert.ok(d <= 6 + 1e-6, `pin ${pname} of ${e.id} is ${d.toFixed(2)} mm from body`);
  }
}
console.log(`invariants ok (${shelf.parts.length} entries, ${(fileBytes / 1024).toFixed(1)} KB)`);

// 2. Every shelfToPart result validates on a 7 x 9 cm board (26 cols x 31 rows)
const preset7x9 = BOARD_PRESETS.find(b => b.key === "7x9")!;
assert.ok(preset7x9, "missing 7x9 preset");
const geom7x9 = makeBoardGeom(preset7x9.cols, preset7x9.rows, preset7x9.size_mm);

let onboardChecked = 0;
let offboardChecked = 0;
for (const entry of shelf.parts) {
  const part = shelfToPart(entry, { credit: shelf.credits[entry.from] });
  const pid = makePartId(entry.name, [], geom7x9);
  const placed: Record<string, { side: "front"; col: string; row: string; rot: number }> = {};

  if (part.kind === "onboard") {
    onboardChecked++;
    const minDx = Math.min(...part.pins.map(p => p[0]));
    const maxDx = Math.max(...part.pins.map(p => p[0]));
    const minDy = Math.min(...part.pins.map(p => p[1]));
    const maxDy = Math.max(...part.pins.map(p => p[1]));
    const spanX = maxDx - minDx + 1;
    const spanY = maxDy - minDy + 1;
    let rot = 0;
    let ac = -minDx;
    let ar = -minDy;
    if (spanX > geom7x9.cols || spanY > geom7x9.rows) {
      // Try 90 deg rotation: (dx, dy) -> (-dy, dx)
      rot = 90;
      const rxs = part.pins.map(p => -p[1]);
      const rys = part.pins.map(p => p[0]);
      ac = -Math.min(...rxs);
      ar = -Math.min(...rys);
    }
    assert.ok(ac >= 0 && ac < geom7x9.cols, `anchor col out of bounds for ${entry.id}`);
    assert.ok(ar >= 0 && ar < geom7x9.rows, `anchor row out of bounds for ${entry.id}`);
    placed[pid] = { side: "front", col: geom7x9.colLabels[ac], row: geom7x9.rowLabels[ar], rot };
  } else {
    offboardChecked++;
  }

  const proj = createProject({
    id: `t-${entry.id}`.slice(0, 60),
    name: entry.name,
    board: geom7x9,
    parts: { [pid]: part },
    nets: {},
    layout: { placed, wires: [] },
    updated: "2026-12-27T00:00:00.000Z",
  });
  const err = validateProject(proj);
  assert.equal(err, null, `validateProject failed for ${entry.id} (${entry.name}): ${err}`);
}
console.log(`7x9 project validation ok (${onboardChecked} onboard, ${offboardChecked} offboard)`);

// 3. Hand-written expectations for canonical parts
const byName = new Map<string, ShelfEntry>(shelf.parts.map(p => [p.name, p]));

// 3a. LED 5 mm (K, A one hole apart)
const led5 = byName.get("LED 5 mm");
assert.ok(led5, "missing LED 5 mm");
assert.deepEqual(led5.pins, [[0, 0, "K"], [1, 0, "A"]]);
assert.equal(led5.bend, undefined);
assert.equal(led5.guess, undefined);
assert.ok(led5.step?.url.startsWith("https://gitlab.com/api/v4/projects/kicad%2Flibraries%2Fkicad-packages3D/"));

// 3b. Electrolytic capacitor 5 mm (+, - one hole apart)
const ecap5 = byName.get("Electrolytic capacitor 5 mm");
assert.ok(ecap5, "missing Electrolytic capacitor 5 mm");
assert.deepEqual(ecap5.pins, [[0, 0, "+"], [1, 0, "-"]]);
assert.ok(Math.abs(ecap5.body.w - 5) < 0.2 && Math.abs(ecap5.body.l - 5) < 0.2);
assert.ok(ecap5.step?.url.includes("CP_Radial_D5.0mm_P2.50mm"));

// 3c. DIP-8 (counting down the left and up the right, 3 holes apart)
const dip8 = byName.get("DIP-8 chip");
assert.ok(dip8, "missing DIP-8 chip");
assert.deepEqual(dip8.pins, [
  [0, 0, "1"],
  [0, 1, "2"],
  [0, 2, "3"],
  [0, 3, "4"],
  [3, 3, "5"],
  [3, 2, "6"],
  [3, 1, "7"],
  [3, 0, "8"],
]);
// Verify bodyBoxMm centres DIP-8 right between pin 1 (0,0) and pin 5 (3,3)
{
  const part = shelfToPart(dip8);
  const proj = createProject({
    id: "dip8-box",
    name: "DIP-8 check",
    board: geom7x9,
    parts: { u1: part },
    layout: { placed: { u1: { side: "front", col: "05", row: "Z", rot: 0 } }, wires: [] },
  });
  const box = bodyBoxMm(toBoard(proj), "u1", proj.layout.placed.u1);
  // Pin 1 at col index 4 (x = 4*2.54 = 10.16), row index 5 (y = (30-5)*2.54 = 63.5)
  // Body centre at +3.81 right, +3.81 down -> (13.97, 59.69)
  assert.ok(Math.abs(box.cx - (4 * 2.54 + 3.81)) < 0.05, `DIP-8 cx=${box.cx}`);
  assert.ok(Math.abs(box.cy - (25 * 2.54 - 3.81)) < 0.05, `DIP-8 cy=${box.cy}`);
}

// 3d. Arduino Nano (30 pins, 2 x 15, 6 holes apart)
const nano = byName.get("Arduino Nano");
assert.ok(nano, "missing Arduino Nano");
assert.equal(nano.pins.length, 30);
const nanoXs = [...new Set(nano.pins.map(p => p[0]))].sort((a, b) => a - b);
const nanoYs = [...new Set(nano.pins.map(p => p[1]))].sort((a, b) => a - b);
assert.deepEqual(nanoXs, [0, 6]);
assert.equal(nanoYs.length, 15);
assert.equal(nanoYs[0], 0);
assert.equal(nanoYs[14], 14);
const nanoPinAt = (dx: number, dy: number) => nano.pins.find(p => p[0] === dx && p[1] === dy)?.[2];
assert.equal(nanoPinAt(0, 0), "D1/TX");
assert.equal(nanoPinAt(0, 14), "D12/MISO");
assert.equal(nanoPinAt(6, 0), "VIN");
assert.equal(nanoPinAt(6, 14), "D13/SCK");

// 3e. HC-SR04 (VCC, TRIG, ECHO, GND)
const hcsr04 = byName.get("HC-SR04 ultrasonic sensor");
assert.ok(hcsr04, "missing HC-SR04 ultrasonic sensor");
assert.deepEqual(hcsr04.pins, [
  [0, 0, "VCC"],
  [1, 0, "TRIG"],
  [2, 0, "ECHO"],
  [3, 0, "GND"],
]);

// 3f. Adafruit SSD1306
const ssd1306 = byName.get("Adafruit SSD1306 0.96 in OLED");
assert.ok(ssd1306, "missing Adafruit SSD1306 0.96 in OLED");
assert.equal(ssd1306.pins.length, 8);
assert.deepEqual(
  ssd1306.pins.map(p => p[2]),
  ["MOSI_SDA", "SCLK_SCK", "DC_SA0", "RESET", "CS", "3.3V", "VIN", "GND"],
);
assert.ok(ssd1306.body.w > 35 && ssd1306.body.l > 25);

// 3g. Tactile switch (SW_PUSH_6mm, 4.5 x 6.5 mm -> 3 x 2 holes, bend 0.56, joined)
const tact = byName.get("Push button 6 x 6 mm");
assert.ok(tact, "missing Push button 6 x 6 mm");
assert.deepEqual(tact.pins, [
  [0, 0, "1"],
  [3, 0, "1b"],
  [0, 2, "2"],
  [3, 2, "2b"],
]);
assert.equal(tact.bend, 0.56);
assert.deepEqual(tact.joined, [["1", "1b"], ["2", "2b"]]);
assert.equal(tact.body.w, 6);
assert.equal(tact.body.l, 6);

// 3h. Known heights verified against STEP top (height above board z=0)
const knownHeights: [string, number][] = [
  ["Push button 6 x 6 mm", 4.3],
  ["Screw terminal 2 pins, 5.08 mm (MKDS-1,5)", 13.8],
  ["Buzzer 12 mm, 3 holes", 9.53],
  ["LED 5 mm", 11.6],
  ["Pin header 1 x 4", 8.54],
  ["TO-92 transistor, inline", 7.3],
  ["Resistor 1/4 W", 2.5],
  ["DIP-8 chip", 3.68],
  ["Ceramic capacitor 5 mm", 5.1],
  ["Crystal HC49-U, vertical", 13.1],
];
for (const [nm, expectedH] of knownHeights) {
  const e = byName.get(nm);
  assert.ok(e, `missing known part "${nm}"`);
  assert.ok(
    Math.abs(e.body.h - expectedH) <= 0.05,
    `${nm}: expected h=${expectedH}, got ${e.body.h}`,
  );
  assert.equal(e.guess, undefined, `${nm} should not be marked guess`);
}

// 3i. Radial electrolytic capacitors must be marked guess: true
const radialEcaps = shelf.parts.filter(p => p.step?.url.includes("CP_Radial_"));
assert.ok(radialEcaps.length >= 6, `expected >= 6 radial electrolytics, got ${radialEcaps.length}`);
for (const e of radialEcaps) {
  assert.equal(e.guess, true, `radial electrolytic "${e.name}" must have guess: true`);
}

// 3j. Every non-guess entry with STEP matches cached STEP top within 0.05 mm
const SANDBOX = process.env.HOME + "/experiments/perfboard-studio-sandbox/spike-parts-case";
const kicadCachePath = `${SANDBOX}/step-heights.json`;
const adafruitCachePath = `${SANDBOX}/adafruit-step-heights.json`;
if (existsSync(kicadCachePath) && existsSync(adafruitCachePath)) {
  const kicadCache = JSON.parse(readFileSync(kicadCachePath, "utf8")) as Record<string, { height: number; maxZ: number }>;
  const adafruitCache = JSON.parse(readFileSync(adafruitCachePath, "utf8")) as Record<string, { height: number; clear: boolean }>;
  let checkedHeights = 0;
  for (const e of shelf.parts) {
    if (e.guess) continue;
    if (e.step) {
      const m = /\/repository\/files\/([^/]+)\/raw/.exec(e.step.url);
      assert.ok(m, `bad KiCad step URL on ${e.id}`);
      const rel = decodeURIComponent(m[1]).replace(/\.(step|stp)$/i, "");
      const cached = kicadCache[rel];
      assert.ok(cached, `missing cached KiCad height for ${rel}`);
      assert.ok(
        Math.abs(e.body.h - cached.height) <= 0.05,
        `${e.name}: h=${e.body.h} differs from cached STEP top ${cached.height}`,
      );
      checkedHeights++;
    } else if (e.look && !e.page) {
      const rel = decodeURIComponent(e.look.split("/main/")[1] ?? "");
      const cached = adafruitCache[rel];
      assert.ok(cached && cached.clear, `non-guess Adafruit entry ${e.name} lacks clear cached STEP height`);
      assert.ok(
        Math.abs(e.body.h - cached.height) <= 0.05,
        `${e.name}: h=${e.body.h} differs from cached Adafruit PCB top ${cached.height}`,
      );
      checkedHeights++;
    }
  }
  assert.ok(checkedHeights >= 500, `expected >= 500 cached STEP heights checked, got ${checkedHeights}`);
  console.log(`cached STEP height check ok (${checkedHeights} non-guess entries within 0.05 mm)`);
}

// 3k. Merged spread entries & dropped non-perfboard boards
const res14 = byName.get("Resistor 1/4 W");
assert.ok(res14, "missing merged Resistor 1/4 W");
assert.deepEqual(res14.pins, [[0, 0, "1"], [4, 0, "2"]]);
assert.deepEqual(res14.spread, [3, 6]);
assert.equal(byName.get("Resistor 1/4 W, 4 holes"), undefined, "old duplicate Resistor 1/4 W, 4 holes should be merged");
assert.equal(byName.get("Resistor 1/4 W, 3 holes"), undefined, "old duplicate Resistor 1/4 W, 3 holes should be merged");
for (const bad of ["Perma Proto", "Perma Pi", "FeatherWing", "Feather Wing", "DotStar Wing", "WeMos D1 Mini 1 Button Shield", "Adafruit Metro with Headers", "HiFive1"]) {
  assert.ok(
    !shelf.parts.some(p => p.name.toLowerCase().includes(bad.toLowerCase())),
    `non-perfboard entry matching "${bad}" should have been dropped`,
  );
}

// 3l. applyPartSpread, stored copy, ids, labels, values
{
  const part = shelfToPart(res14, { credit: shelf.credits[res14.from] }) as OnboardPart;
  assert.deepEqual(part.spread, [3, 6]);
  assert.equal(partSpreadSpan(part), 4);
  assert.deepEqual(part.credit, { name: shelf.credits[res14.from].name, licence: shelf.credits[res14.from].licence });
  assert.ok(part.step?.url.startsWith("https://gitlab.com/"));

  const wide = applyPartSpread(part, 6);
  assert.equal(partSpreadSpan(wide), 6);
  assert.deepEqual(wide.pins, [[0, 0, "1"], [6, 0, "2"]]);
  assert.equal(wide.w, 7);
  // Centre moved right by 1 hole (2.54 mm) -> pin1_at_mm[0] decreased by 2.54 mm
  assert.ok(Math.abs((wide.pin1_at_mm as [number, number])[0] - ((part.pin1_at_mm as [number, number])[0] - 2.54)) < 0.01);

  const narrow = applyPartSpread(part, 3);
  assert.equal(partSpreadSpan(narrow), 3);
  assert.deepEqual(narrow.pins, [[0, 0, "1"], [3, 0, "2"]]);
  assert.equal(narrow.w, 4);

  const offCopy = shelfToPart(led5, { credit: shelf.credits[led5.from], asOffboard: true });
  assert.equal(offCopy.kind, "offboard");
  assert.deepEqual(offCopy.pins, ["K", "A"]);
  assert.deepEqual(offCopy.credit, { name: shelf.credits[led5.from].name, licence: shelf.credits[led5.from].licence });

  assert.equal(makeShelfPartId("resistor", []), "r1");
  assert.equal(makeShelfPartId("resistor", ["r1"]), "r2");
  assert.equal(makeShelfPartId("capacitor", []), "c1");
  assert.equal(makeShelfPartId("led", []), "led1");
  assert.equal(makeShelfPartId("diode", []), "d1");
  assert.equal(makeShelfPartId("transistor", []), "q1");
  assert.equal(makeShelfPartId("connector", []), "j1");
  assert.equal(makeShelfPartId("ic", []), "u1");
  assert.equal(nextPartLabel("Resistor 1/4 W", []), "Resistor 1/4 W");
  assert.equal(nextPartLabel("Resistor 1/4 W", ["Resistor 1/4 W"]), "Resistor 1/4 W 2");
  assert.equal(valueLabel("Resistor 1/4 W", "resistor", "330"), "Resistor 330");
  assert.equal(valueLabel("Electrolytic capacitor 5 mm", "capacitor", "10 uF"), "Electrolytic capacitor 10 uF");
  assert.equal(valueLabel("Crystal HC49-U, vertical", "crystal", "16 MHz"), "Crystal 16 MHz");
}

// 3m. joined pins in checkLayout, analyze, build steps, bench sheet
{
  const geom4x6 = makeBoardGeom(14, 20, [40, 60]);
  const r1 = shelfToPart(res14, { credit: shelf.credits[res14.from], label: "Resistor 330" }) as OnboardPart;
  const sw1 = shelfToPart(tact, { credit: shelf.credits[tact.from] }) as OnboardPart;
  const l1 = shelfToPart(led5, { credit: shelf.credits[led5.from] }) as OnboardPart;

  // Place r1 at 02P (pins 02P, 06P), sw1 at 06M (1=06M, 1b=09M, 2=06K, 2b=09K), led1 at 11M (K=11M, A=12M)
  const layout: Layout = {
    placed: {
      r1: { side: "front", col: "02", row: "P", rot: 0, pin1_checked: "2026-12-27" },
      sw1: { side: "front", col: "06", row: "M", rot: 0, pin1_checked: "2026-12-27" },
      led1: { side: "front", col: "11", row: "M", rot: 0, pin1_checked: "2026-12-27" },
    },
    wires: [
      { id: "w1", a: "06P", b: "06M", side: "back" }, // r1.2 -> sw1.1
      { id: "w2", a: "09M", b: "11M", side: "back" }, // sw1.1b -> led1.K
    ],
  };
  const projWithJoined = createProject({
    id: "joined-test",
    name: "Joined test",
    board: geom4x6,
    parts: { r1, sw1, led1: l1 },
    nets: { SIG: ["r1.2", "sw1.1", "led1.K"], BTN_SELF: ["sw1.2", "sw1.2b"] },
    layout,
  });
  assert.equal(validateProject(projWithJoined), null, "project with joined/spread/step/credit should validate");
  const boardWith = toBoard(projWithJoined);
  const anWith = analyze(boardWith, layout);
  const sigNet = anWith.netStatus.find(n => n.net === "SIG")!;
  const selfNet = anWith.netStatus.find(n => n.net === "BTN_SELF")!;
  assert.equal(sigNet.state, "ok", "SIG should be connected through sw1.1 <-> sw1.1b");
  assert.equal(selfNet.state, "ok", "BTN_SELF between joined pins 2 and 2b needs no wire");
  assert.equal(anWith.airwires.length, 0, "no airwire requested between joined pins");
  assert.equal(anWith.check.shorts.length, 0, "no false shorts");
  assert.equal(anWith.problems.filter(p => p.code === "unplanned-pin").length, 0, "sw1.1b must not warn unplanned-pin");
  assert.ok(anWith.order.steps.length >= 5, "build steps still include parts and wires");
  const sheet = benchSheet(boardWith, layout, "2026-12-27");
  assert.ok(sheet.includes("all 2 nets complete"), "bench sheet shows all nets complete");

  // Short across joined pins: different nets on sw1.1 and sw1.1b must flag short!
  const shortBoard: Board = {
    ...boardWith,
    nets: { NETA: ["r1.2", "sw1.1"], NETB: ["sw1.1b", "led1.K"] },
  };
  const chkShort = checkLayout(shortBoard, layout);
  assert.ok(chkShort.shorts.length >= 1, "different nets on sw1.1 and sw1.1b must short");

  // Without joined field: identical to prior behavior (SIG is NOT connected across sw1)
  const swNoJoined = structuredClone(sw1);
  delete swNoJoined.joined;
  const boardWithout: Board = {
    ...boardWith,
    parts: { ...boardWith.parts, sw1: swNoJoined },
  };
  const chkWithout = checkLayout(boardWithout, layout);
  assert.equal(chkWithout.netStatus.SIG.connected, false, "without joined, r1.2 and led1.K must not be connected");
  assert.equal(chkWithout.netStatus.BTN_SELF.connected, false, "without joined, sw1.2 and sw1.2b must not be connected");
}

// 3n. URL rules in validateProject & backwards compatibility with old projects
{
  const geom4x6 = makeBoardGeom(14, 20, [40, 60]);
  assert.equal(isAllowedStepUrl("https://gitlab.com/a/b.step"), true);
  assert.equal(isAllowedStepUrl("https://raw.githubusercontent.com/adafruit/Adafruit_CAD_Parts/main/a.step"), true);
  assert.equal(isAllowedStepUrl("http://gitlab.com/a/b.step"), false);
  assert.equal(isAllowedStepUrl("https://example.com/a.step"), false);
  assert.equal(isAllowedStepUrl("https://gitlab.com/" + "a".repeat(290)), false);

  const oldProj = createProject({
    id: "old-proj",
    name: "Old project",
    board: geom4x6,
    parts: { p1: { label: "Plain part", kind: "onboard", w: 2, h: 1, pins: [[0, 0, "1"], [1, 0, "2"]] } },
    nets: {},
    layout: { placed: { p1: { side: "front", col: "02", row: "E", rot: 0 } }, wires: [] },
  });
  assert.equal(validateProject(oldProj), null, "old project without new fields still validates");

  const badUrlProj = structuredClone(oldProj);
  (badUrlProj.parts.p1 as OnboardPart).step = { url: "https://evil.example/a.step", offset: [0, 0, 0], rotate: [0, 0, 0] };
  assert.notEqual(validateProject(badUrlProj), null, "disallowed host must fail validateProject");

  const httpUrlProj = structuredClone(oldProj);
  (httpUrlProj.parts.p1 as OnboardPart).step = { url: "http://gitlab.com/a.step", offset: [0, 0, 0], rotate: [0, 0, 0] };
  assert.notEqual(validateProject(httpUrlProj), null, "http URL must fail validateProject");

  const longUrlProj = structuredClone(oldProj);
  (longUrlProj.parts.p1 as OnboardPart).step = { url: "https://gitlab.com/" + "x".repeat(290), offset: [0, 0, 0], rotate: [0, 0, 0] };
  assert.notEqual(validateProject(longUrlProj), null, "URL > 300 chars must fail validateProject");
}

// 4. Common 40 and missing list checks
const commonParts = shelf.parts.filter(p => typeof p.common === "number").sort((a, b) => (a.common as number) - (b.common as number));
assert.equal(commonParts.length, 40, `expected 40 common parts, got ${commonParts.length}`);
assert.equal(commonParts[0].common, 1);
assert.equal(commonParts[39].common, 40);

const partsJoined = shelf.parts.map(p => p.name.toLowerCase()).join(" | ");
for (const req of ["esp32-s3 supermini", "esp32 devkit v1", "raspberry pi pico", "ky-040", "tp4056", "ssd1306", "st7789", "dht22", "7805", "bc547", "atmega328p", "ne555"]) {
  assert.ok(partsJoined.includes(req), `shelf parts should include "${req}"`);
}
const missingJoined = shelf.missing.map(m => m.name.toLowerCase()).join(" | ");
assert.ok(partsJoined.includes("esp32-c3 supermini"), 'shelf parts should include "ESP32-C3 SuperMini"');
assert.ok(!missingJoined.includes("esp32-c3 supermini"), 'missing list should no longer include ESP32-C3 SuperMini');
assert.ok(!missingJoined.includes("pico"), 'missing list should no longer include Pico');
assert.ok(!missingJoined.includes("devkit"), 'missing list should no longer include ESP32 DevKit V1');
// Check that varies-by-seller entries carry check: true and Perfwright entries keep verified + roles
assert.ok(shelf.parts.some(p => p.id === "pw-st7789-13" && p.check === true && p.verified === "varies-by-seller" && Array.isArray(p.roles)));
assert.ok(shelf.parts.some(p => p.id === "real-esp32-s3-supermini-hw747" && p.check === true));

// 4b. Every sourced size (page) links to a specific file or page, never a repository front page
let sourcedPageCount = 0;
for (const e of shelf.parts) {
  if (!e.page) continue;
  sourcedPageCount++;
  const u = new URL(e.page);
  assert.equal(u.protocol, "https:", `non-https page on ${e.id}: ${e.page}`);
  const segs = u.pathname.split("/").filter(Boolean);
  assert.ok(segs.length >= 1, `root-only page URL on ${e.id}: ${e.page}`);
  if (u.hostname === "github.com" || u.hostname === "gitlab.com") {
    assert.ok(
      segs.length >= 4 && (segs[2] === "blob" || segs[2] === "raw" || segs[2] === "tree" || segs[2] === "-"),
      `page URL on ${e.id} points to a repository front page instead of a file: ${e.page}`,
    );
  }
}
assert.ok(sourcedPageCount >= 14, `expected >= 14 sourced strip module pages, got ${sourcedPageCount}`);

// 4c. No strip-body module without stripOnly flag
const STRIP_MOD_KINDS = new Set(["module", "board", "display", "sensor", "relay", "driver", "power", "wireless", "audio", "motor"]);
const TRUE_NARROW_DISCRETE = new Set(["pw-ind-axial", "pw-ferrite-bead", "pw-ntc-mf52", "pw-reed-switch-glass"]);
const unflaggedStrips: string[] = [];
for (const p of shelf.parts) {
  if (p.off || TRUE_NARROW_DISCRETE.has(p.id)) continue;
  const isStrip = Math.min(p.body.w, p.body.l) <= 2.6 || p.id === "pw-arduino-uno";
  const isMod = STRIP_MOD_KINDS.has(p.kind) || p.id === "pw-arduino-uno" || /\b(module|board|breakout|charger|sensor|display|oled|tft|relay|encoder|boost|buck|driver|gps|sd|joystick)\b/i.test(p.name);
  if (isStrip && isMod && !p.stripOnly) unflaggedStrips.push(p.id);
}
assert.deepEqual(unflaggedStrips, [], `strip-body shelf modules missing stripOnly flag: ${unflaggedStrips.join(", ")}`);
// Demoted mismatched strip modules must carry stripOnly and no page
for (const id of ["pw-st7789-13", "pw-tp4056-module", "pw-ky-009-rgb-led", "pw-ky-011-two-colour-led", "pw-uln2003-board", "pw-sdcard-bo", "pw-usb-c-bo"]) {
  const e = shelf.parts.find(p => p.id === id);
  assert.ok(e, `missing ${id}`);
  assert.equal(e.stripOnly, true, `${id} must be stripOnly`);
  assert.equal(e.page, undefined, `${id} must not have a mismatched page URL`);
}
console.log("hand-written expectations ok");

// 4b. Parts on leads, sized from datasheets/footprints (tools/shelf-extra.json): real bodies, off the board by default
const extra = JSON.parse(readFileSync(new URL("../../tools/shelf-extra.json", import.meta.url), "utf8")) as {
  fix: Record<string, { off?: boolean }>;
  parts: { id: string; off?: boolean; page: string; pins: [number, number, string][]; body: { w: number; l: number; h: number }; read: string }[];
};
const ON_LEADS: Record<string, [number, number]> = { // id -> [min, max] of the largest body side in mm
  "pw-speaker-8r": [35, 45], "ds-speaker-8r-20mm": [18, 22], "ds-speaker-8r-28mm": [26, 30], "ds-speaker-8r-oval-30x20": [28, 32],
  "ds-lipo-402030": [29, 33], "ds-lipo-502030": [29, 33], "ds-lipo-503450": [48, 55], "ds-lipo-103450": [48, 55],
  "ds-tp4056-microusb-protected": [25, 29], "ds-tp4056-usbc-protected": [27, 31], "ds-tp4056-usbc-unprotected": [20, 24], "ds-mpd-bh-18650-pc": [75, 80],
  "ds-vibration-motor-10mm": [9, 11],
};
const ON_BOARD_FIXES = Object.entries(extra.fix).filter(([, v]) => !v.off).map(([k]) => k).sort();
assert.deepEqual(ON_BOARD_FIXES, [
  "af-adafruit-esp32-feathe", "af-adafruit-feather-esp3", "af-adafruit-feather-m0-a", "af-adafruit-feather-m0-w",
  "af-adafruit-feather-nrf5", "af-adafruit-feather-rp20", "af-adafruit-huzzah32-esp", "af-adafruit-itsybitsy-es",
  "fz-arduino-fio-v22-fix-b", "fz-digital-panel-meter-v", "fz-gs1011-breakout-v11", "fz-hc-sr04-bf8299a-002",
  "fz-nrf24l01-fix", "fz-powerboost-500c-adafr", "fz-rotary-encoder-fix", "fz-si470x-eval-v11",
  "fz-sparkfun-connecto-2", "fz-stm32f103c8t6-blue-mi", "pw-ds3231-rtc", "pw-esp32-c6-devkitc-1", "pw-ws2812b-strip",
]);
for (const id of ON_BOARD_FIXES) {
  const fx = extra.fix[id] as { page?: string; read?: string };
  assert.ok(fx.page?.startsWith("https://") && (fx.read?.length ?? 0) > 20, `${id} shelf-extra fix must cite a source page and read note`);
}
const stripFix = shelf.parts.find(p => p.id === "pw-ws2812b-strip")!;
assert.ok(stripFix.body.w >= 50 && stripFix.body.w <= 53 && stripFix.body.l >= 9 && stripFix.body.l <= 11, "pw-ws2812b-strip has 8-LED stick body");
assert.equal(stripFix.guess, undefined, "pw-ws2812b-strip size is measured, not a guess");
const inmp = shelf.parts.find(p => p.id === "ds-inmp441-i2s-mic")!;
assert.ok(inmp && inmp.body.w === 12 && inmp.body.l === 14 && inmp.pins.length === 6 && !inmp.off, "ds-inmp441-i2s-mic is a 12x14 6-pin on-board module");
assert.deepEqual(Object.keys(ON_LEADS).sort(), [...Object.keys(extra.fix).filter(k => extra.fix[k].off), ...extra.parts.filter(p => p.off).map(p => p.id)].sort(), "every on-lead shelf-extra part is tested");
for (const [id, [lo, hi]] of Object.entries(ON_LEADS)) {
  const e = shelf.parts.find(p => p.id === id);
  assert.ok(e, `missing ${id}`);
  const { w, l, h } = e.body, big = Math.max(w, l);
  assert.ok(big >= lo && big <= hi, `${id} largest side ${big} mm outside [${lo}, ${hi}]`);
  assert.ok(Math.min(w, l) >= 9 && h >= 2 && h <= 25, `${id} body ${w} x ${l} x ${h} is not a real part body`);
  assert.ok(e.pins.length >= 2, `${id} needs at least 2 pins`);
  assert.equal(e.off, true, `${id} hangs on leads by default`);
  assert.ok(e.page?.startsWith("https://"), `${id} cites its size source`);
  const off = shelfToPart(e);
  assert.equal(off.kind, "offboard", `${id} defaults to off the board`);
  assert.deepEqual(off.kind === "offboard" && off.size_mm, [w, l, h], `${id} off-board size`);
  const on = shelfToPart(e, { asOffboard: false }) as OnboardPart;
  assert.equal(on.kind, "onboard");
  assert.deepEqual(on.pins.map(p => p[2]), e.pins.map(p => p[2]), `${id} on-board pins`);
  assert.deepEqual(on.size_mm, [w, l, h], `${id} on-board (glued) size`);
}
const spk = shelf.parts.find(p => p.id === "pw-speaker-8r")!;
assert.ok(Math.min(spk.body.w, spk.body.l) > 10, "pw-speaker-8r is no longer header-sized");
assert.ok(extra.parts.every(p => p.read.length > 20), "every shelf-extra part says what was read at its source");
for (const ep of extra.parts) {
  const sp = shelf.parts.find(p => p.id === ep.id);
  assert.ok(sp, `shelf-extra part ${ep.id} missing from public/shelf.json`);
  assert.equal(sp.page, ep.page, `${ep.id} page in public/shelf.json differs from tools/shelf-extra.json`);
  assert.deepEqual(sp.pins, ep.pins, `${ep.id} pins in public/shelf.json differ from tools/shelf-extra.json`);
  assert.deepEqual(sp.body, ep.body, `${ep.id} body in public/shelf.json differs from tools/shelf-extra.json`);
}
console.log(`on-lead parts ok (${Object.keys(ON_LEADS).length})`);

// 5. Negative tests for validateShelf strictness
const validMini: ShelfFile = {
  made: "2026-12-27",
  credits: [{ name: "Test", licence: "MIT", url: "https://example.com" }],
  parts: [
    {
      id: "r1",
      name: "Test resistor",
      kind: "resistor",
      pins: [[0, 0, "1"], [3, 0, "2"]],
      body: { w: 8, l: 2.5, h: 2.5 },
      at: [3.81, 0],
      from: 0,
    },
  ],
  missing: [{ name: "Unicorn", why: "no open library has its pins" }],
};
assert.equal(validateShelf(validMini), null);

const clone = () => structuredClone(validMini) as any;
const badCases: [string, unknown][] = [
  ["not-object", []],
  ["unknown-top-key", { ...clone(), extra: 1 }],
  ["bad-date", { ...clone(), made: "27-12-2026" }],
  ["bad-credit-idx", (() => { const s = clone(); s.parts[0].from = 1; return s; })()],
  ["pin1-not-origin", (() => { const s = clone(); s.parts[0].pins[0] = [1, 0, "1"]; return s; })()],
  ["non-int-pin", (() => { const s = clone(); s.parts[0].pins[1] = [1.5, 0, "2"]; return s; })()],
  ["dup-hole", (() => { const s = clone(); s.parts[0].pins[1] = [0, 0, "2"]; return s; })()],
  ["dup-pin-name", (() => { const s = clone(); s.parts[0].pins[1] = [3, 0, "1"]; return s; })()],
  ["pin-far-from-body", (() => { const s = clone(); s.parts[0].at = [50, 0]; return s; })()],
  ["body-too-small", (() => { const s = clone(); s.parts[0].body.h = 0.5; return s; })()],
  ["body-too-large", (() => { const s = clone(); s.parts[0].body.w = 250; return s; })()],
  ["bad-bend", (() => { const s = clone(); s.parts[0].bend = 2.0; return s; })()],
  ["bad-joined", (() => { const s = clone(); s.parts[0].joined = [["1", "missing"]]; return s; })()],
  ["bad-step-url", (() => { const s = clone(); s.parts[0].step = { url: "http://insecure", offset: [0,0,0], rotate: [0,0,0] }; return s; })()],
  ["dup-name", (() => { const s = clone(); s.parts.push({ ...s.parts[0], id: "r2" }); return s; })()],
  ["dup-id", (() => { const s = clone(); s.parts.push({ ...s.parts[0], name: "Other" }); return s; })()],
  ["proto-key", JSON.parse('{"__proto__":{"polluted":true},"made":"2026-12-27","credits":[],"parts":[],"missing":[]}')],
];
for (const [label, sample] of badCases) {
  assert.notEqual(validateShelf(sample), null, `expected validateShelf to reject "${label}"`);
}
console.log(`negative validator cases ok (${badCases.length})`);

// 6. Default seat height rule (header-mounted PCB modules = 2.5 mm, own packages = 0, explicit data preserved)
{
  const byId = new Map(shelf.parts.map(p => [p.id, p]));
  const expectHeader = [
    "pw-ssd1306-i2c-vcc-gnd", "pw-sh1106-oled", "pw-adafruit-tft-1-14", "pw-lcd-1602", "pw-max7219-matrix",
    "af-adafruit-oled-mon-5", "af-adafruit-0-56-inch-7", "fz-10x2-epaper-breakout",
    "pw-rpi-pico", "pw-bme280", "af-adafruit-ds3231-stemm", "pw-a4988", "real-esp32-s3-supermini-hw747", "ds-esp32-c3-supermini",
  ];
  for (const id of expectHeader) {
    const e = byId.get(id)!;
    assert.ok(e, `missing ${id}`);
    const part = shelfToPart(e) as OnboardPart;
    assert.equal(partStandoffMm(part), HEADER_BAR_MM, `${id} must sit on ${HEADER_BAR_MM} mm header bar`);
  }
  const expectFlat = [
    "kc-7segmentled-lts6760-l", "pw-sevenseg-1d-ca", "pw-ca56-12", "fz-sparkfun-displays-7-s",
    "pw-ds1307", "pw-max7219", "pw-l293d", "pw-ds18b20", "pw-7805", "pw-ldr-gl5528",
    "kc-led-d5-0mm", "kc-sw-push-6mm", "pw-mt3608-boost",
  ];
  for (const id of expectFlat) {
    const e = byId.get(id)!;
    assert.ok(e, `missing ${id}`);
    const part = shelfToPart(e) as OnboardPart;
    assert.equal(partStandoffMm(part), 0, `${id} must sit flat on the board`);
  }
  // Explicit shelf standoff wins over default (both higher and 0)
  const sampleDisp = byId.get("pw-ssd1306-i2c-vcc-gnd")!;
  assert.equal(defaultShelfStandoff({ ...sampleDisp, standoff: 8.5 }), 8.5);
  assert.equal(defaultShelfStandoff({ ...sampleDisp, standoff: 0 }), 0);
  // partStandoffMm matches bodyBoxMm on both front and back faces
  const oledPart = shelfToPart(sampleDisp) as OnboardPart;
  const b = { name: "t", board: makeBoardGeom(20, 20), parts: { oled: oledPart }, nets: {} };
  const frontBox = bodyBoxMm(b, "oled", { side: "front", col: "05", row: "J", rot: 0 });
  assert.equal(frontBox.z0, partStandoffMm(oledPart));
  assert.equal(+(frontBox.z1 - frontBox.z0).toFixed(2), sampleDisp.body.h);
  const backBox = bodyBoxMm(b, "oled", { side: "back", col: "05", row: "J", rot: 0 });
  assert.equal(+(-backBox.z1 - thickness(b)).toFixed(2), partStandoffMm(oledPart));
  console.log(`seat height rule ok (${expectHeader.length} header, ${expectFlat.length} flat)`);
}

// 7. Every look's source and URL must have an entry in public/shelf-LICENSE.md
{
  const licMd = readFileSync(new URL("../../public/shelf-LICENSE.md", import.meta.url), "utf8").toLowerCase();
  const lookIdx = JSON.parse(readFileSync(new URL("../../public/looks/index.json", import.meta.url), "utf8")) as {
    looks: { id: string; source: string; url: string; licence: string }[];
  };
  const urlKey = (u: string) => {
    const m = /^https:\/\/([^/]+\/[^/]+\/[^/]+)/i.exec(u);
    return (m && /github\.com|gitlab\.com|git\./i.test(u) ? m[1] : u).toLowerCase();
  };
  for (const lk of lookIdx.looks) {
    const pref = lk.source.split("/")[0].toLowerCase();
    const words = pref.split(/[-_]+/).filter(Boolean);
    assert.ok(
      licMd.includes(pref) || words.every(w => licMd.includes(w)),
      `look ${lk.id} source "${lk.source}" missing from public/shelf-LICENSE.md`,
    );
    assert.ok(licMd.includes(urlKey(lk.url)), `look ${lk.id} url "${lk.url}" missing from public/shelf-LICENSE.md`);
  }
}
console.log("ALL SHELF TESTS PASSED");
