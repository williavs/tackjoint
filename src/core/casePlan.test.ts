import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import Module from "manifold-3d";
import { defaultLayout, loadBoard } from "./board.ts";
import {
  type CaseLid,
  type CaseSettings,
  type CaseShape,
  type PartGlass,
  DEFAULT_CASE_SETTINGS,
  casePlan,
  classifyPart,
  defaultUpSide,
  normalizeCaseSettings,
  plainCapBlocker,
  plainCaseWarning,
  validateCaseSettings,
} from "./casePlan.ts";
import { type CaseEngine, DEEP_DISPLAY_MM, buildAndProveCase, groundMesh, packCaseZip } from "./caseProof.ts";
import { type BoardExtras, applyExtras } from "./extras.ts";
import { createProject, makeBoardGeom, toBoard, validateProject } from "./project.ts";
import { shelfToPart } from "./shelf.ts";
import type { Board, Layout, OffboardPart, OnboardPart } from "./types.ts";

// The pinned shellsmith in node_modules; Node 26 will not type-strip there, so the load hook strips it.
const SS_BASE = `${fs.realpathSync(new URL("../../node_modules/shellsmith", import.meta.url))}/src`;
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(pathToFileURL(SS_BASE).href) || !url.endsWith(".ts")) return nextLoad(url, context);
    return { format: "module", source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), "utf8")), shortCircuit: true };
  },
});
const [
  { box },
  { DEFAULTS: SS_DEFAULTS },
  { mark, release, track },
  mountMod,
  { SCREWS, buy },
  { stl },
  { zip },
  { coupon },
] = await Promise.all([
  import(`${SS_BASE}/box.ts`),
  import(`${SS_BASE}/geom.ts`),
  import(`${SS_BASE}/gc.ts`),
  import(`${SS_BASE}/mount.ts`),
  import(`${SS_BASE}/screws.ts`),
  import(`${SS_BASE}/stl.ts`),
  import(`${SS_BASE}/zip.ts`),
  import(`${SS_BASE}/coupon.ts`),
]);

const capClear = (mountMod as { capClear?: (w: number, tol?: number) => number }).capClear;
const engine: CaseEngine = { DEFAULTS: SS_DEFAULTS, box, ...(capClear ? { capClear } : {}), mark, release, SCREWS, buy, stl, zip };

// Parse a binary STL buffer: returns triangle count and bounding box.
function parseBinaryStl(buf: Uint8Array): { tris: number; min: [number, number, number]; max: [number, number, number] } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tris = dv.getUint32(80, true);
  assert.equal(buf.byteLength, 84 + tris * 50, `STL size mismatch: ${buf.byteLength} vs ${84 + tris * 50}`);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < tris; t++) {
    for (let v = 0; v < 3; v++) {
      const off = 84 + t * 50 + 12 + v * 12;
      for (let a = 0; a < 3; a++) {
        const val = dv.getFloat32(off + a * 4, true);
        assert.ok(Number.isFinite(val), "non-finite vertex in STL");
        if (val < min[a]) min[a] = val;
        if (val > max[a]) max[a] = val;
      }
    }
  }
  return { tris, min, max };
}

// Parse store-only zip archive into filename -> bytes map.
function parseStoreZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const out = new Map<string, Uint8Array>();
  let at = 0;
  while (at + 30 <= bytes.byteLength && dv.getUint32(at, true) === 0x04034b50) {
    const comp = dv.getUint16(at + 8, true);
    assert.equal(comp, 0, "expected store-only zip");
    const size = dv.getUint32(at + 18, true);
    const nameLen = dv.getUint16(at + 26, true);
    const extraLen = dv.getUint16(at + 28, true);
    const name = dec.decode(bytes.subarray(at + 30, at + 30 + nameLen));
    const dataStart = at + 30 + nameLen + extraLen;
    out.set(name, bytes.subarray(dataStart, dataStart + size));
    at = dataStart + size;
  }
  return out;
}

// Load sample curator-radio board + finished layout
const sampleSrc = fs.readFileSync(new URL("../../public/boards/curator-radio.js", import.meta.url), "utf8");
const sampleExtras = JSON.parse(fs.readFileSync(new URL("../../public/boards/curator-radio.3d.json", import.meta.url), "utf8")) as BoardExtras;
const sampleBoard = applyExtras(loadBoard(sampleSrc), sampleExtras);
const sampleLayout = JSON.parse(fs.readFileSync(new URL("../../examples/curator-radio.rev2-complete.layout.json", import.meta.url), "utf8")) as Layout;

// Build a second test board: parts on both faces (more reachable parts on back -> default up='back') + off-board jack, button, light
const customBoard: Board = {
  name: "Dual Face Synth",
  board: makeBoardGeom(14, 20, [40, 60]),
  parts: {
    oled: {
      label: "SSD1306 0.96in OLED",
      kind: "onboard",
      w: 4, h: 1, body: { w: 10, h: 10 },
      pins: [[0, 0, "GND"], [1, 0, "VCC"], [2, 0, "SCL"], [3, 0, "SDA"]],
      size_mm: [27, 27, 4],
      standoff_mm: 2,
    } as OnboardPart,
    led1: {
      label: "LED 5 mm",
      kind: "onboard",
      w: 2, h: 1,
      pins: [[0, 0, "K"], [1, 0, "A"]],
      size_mm: [5, 5, 8.6],
    } as OnboardPart,
    r1: {
      label: "Resistor 330",
      kind: "onboard",
      w: 5, h: 1,
      pins: [[0, 0, "1"], [4, 0, "2"]],
      size_mm: [6.5, 2.5, 2.5],
    } as OnboardPart,
    jack1: {
      label: "3.5mm audio jack",
      kind: "offboard",
      pins: ["TIP", "SLEEVE"],
      size_mm: [12, 10, 8],
    } as OffboardPart,
    btn1: {
      label: "Trigger button",
      kind: "offboard",
      pins: ["1", "2"],
    } as OffboardPart,
    ind1: {
      label: "Status LED 5 mm",
      kind: "offboard",
      pins: ["K", "A"],
      size_mm: [5, 5, 8.6],
    } as OffboardPart,
  },
  nets: {
    GND: ["oled.GND", "led1.K", "jack1.SLEEVE"],
  },
};
const customLayout: Layout = {
  placed: {
    oled: { side: "back", col: "12", row: "R", rot: 0 },
    led1: { side: "back", col: "03", row: "D", rot: 0 },
    r1: { side: "front", col: "02", row: "F", rot: 0 },
  },
  wires: [
    { id: "w0", a: "02F", b: "06F", side: "front" },
    { id: "w1", a: "03D", b: "08D", side: "back" },
  ],
};

// =========================================================================
// 1. Pure planning tests (empty, sample, dual-face, offboard defaults)
// =========================================================================
{
  // Empty board (nothing placed)
  const emptyPlan = casePlan(sampleBoard, { placed: {}, wires: [] });
  assert.equal(emptyPlan.empty, true);
  assert.equal(emptyPlan.parts.length, 0);

  // Sample board plan
  const sp = casePlan(sampleBoard, sampleLayout);
  assert.equal(sp.empty, false);
  assert.equal(sp.up, "front", "curator-radio has TFT display on front -> default up is front");
  assert.equal(sp.parts.length, 5, "1 merged board + 4 off-board parts");
  assert.equal(sp.hasTopOpening, true, "TFT window + off-board buttons/encoder go through top");
  assert.ok(sp.slidesDisabledReason, "Slides must be disabled when top openings exist");
  const tftRow = sp.rows.find(r => r.id === "tft");
  assert.equal(tftRow?.opening, "window");
  assert.equal(tftRow?.openingW, 13.8);
  assert.equal(tftRow?.openingH, 29);
  assert.equal(tftRow?.openingIsGuess, true);
  const mcuRow = sp.rows.find(r => r.id === "mcu");
  assert.equal(mcuRow?.opening, "side");
  assert.equal(mcuRow?.openingW, 12);
  assert.equal(mcuRow?.openingH, 7);
  assert.equal(mcuRow?.place, "left");
  const jackRow = sp.rows.find(r => r.id === "jack");
  assert.equal(jackRow?.opening, "hole");
  assert.equal(jackRow?.place, "right");
  assert.equal(jackRow?.sizeIsGuess, true);
  assert.deepEqual(jackRow?.sizeMm, [15, 15, 10]);

  // Dual-face board: OLED + LED on back, only resistor on front -> default up is 'back'
  assert.equal(defaultUpSide(customBoard, customLayout), "back");
  const cp = casePlan(customBoard, customLayout);
  assert.equal(cp.up, "back");
  assert.equal(cp.parts.length, 4, "1 board + 3 offboard (jack1, btn1, ind1)");
  const jack1 = cp.rows.find(r => r.id === "jack1");
  const btn1 = cp.rows.find(r => r.id === "btn1");
  const ind1 = cp.rows.find(r => r.id === "ind1");
  const led1 = cp.rows.find(r => r.id === "led1");
  assert.equal(jack1?.place, "right");
  assert.equal(jack1?.opening, "hole");
  assert.equal(jack1?.sizeIsGuess, false);
  assert.equal(btn1?.place, "top");
  assert.equal(btn1?.opening, "hole");
  assert.equal(btn1?.sizeIsGuess, true);
  assert.deepEqual(btn1?.sizeMm, [15, 15, 10]);
  assert.equal(ind1?.place, "top");
  assert.equal(ind1?.opening, "hole");
  assert.equal(ind1?.openingW, 5.4);
  assert.equal(led1?.opening, "hole");
  assert.equal(led1?.openingW, 5.4);

  // Corner hole refusal (< 1.95 mm)
  const refused = casePlan(sampleBoard, sampleLayout, { cornerHoles: true, holeSize: 1.5, holeInset: 2.0 });
  assert.ok(refused.cornerHoleError && refused.cornerHoleError.includes("1.95"));
  assert.equal(refused.parts[0].holes, undefined, "refused corner holes must not be sent to shellsmith");

  // Valid corner holes (>= 1.95 mm)
  const validHoles = casePlan(sampleBoard, sampleLayout, { cornerHoles: true, holeSize: 2.2, holeInset: 2.0 });
  assert.equal(validHoles.cornerHoleError, null);
  assert.equal(validHoles.parts[0].holes?.length, 20, "4 corners x 5 floats");

  // Classification sanity
  assert.equal(classifyPart("r1", customBoard.parts.r1).defaultOpening, "none");
  assert.ok(plainCaseWarning("Only 2 of 4 screws found room.").includes("2 of 4"));
  console.log("a. planning & defaults ok");
}

// =========================================================================
// 2. Settings validation & old project compatibility
// =========================================================================
{
  assert.equal(validateCaseSettings(DEFAULT_CASE_SETTINGS), null);
  assert.equal(
    validateCaseSettings({
      lid: "snap",
      shape: "hug",
      up: "back",
      wall: 2.4,
      room: 0.8,
      cornerHoles: true,
      holeSize: 2.2,
      holeInset: 2.5,
      parts: { tft: { opening: "window", w: 14, h: 28 }, jack: { place: "left", opening: "hole", w: 6.5 } },
    }),
    null,
  );

  // Bad settings rejected
  const badCases: unknown[] = [
    null,
    [],
    { unknownKey: 1 },
    { lid: "hinge" },
    { shape: "round" },
    { up: "left" },
    { wall: 0.8 },
    { wall: 5.0 },
    { wall: NaN },
    { room: 0.1 },
    { room: 2.0 },
    { cornerHoles: "yes" },
    { holeSize: 0.1 },
    { holeSize: 20 },
    { holeInset: 0.1 },
    { parts: { tft: { bogus: 1 } } },
    { parts: { tft: { opening: "slot" } } },
    { parts: { tft: { place: "bottom" } } },
    { parts: { tft: { w: -2 } } },
  ];
  for (const bc of badCases) {
    assert.notEqual(validateCaseSettings(bc), null, `expected rejection for ${JSON.stringify(bc)}`);
  }

  // Old project without `case` validates cleanly
  const oldProj = createProject({
    id: "b_old123",
    name: "Old board",
    board: customBoard.board,
    parts: customBoard.parts,
    nets: customBoard.nets,
    layout: customLayout,
  });
  assert.equal(oldProj.case, undefined);
  assert.equal(validateProject(oldProj), null);

  // Project with valid `case` validates cleanly
  const withCase = createProject({
    id: "b_new123",
    name: "New board",
    board: customBoard.board,
    parts: customBoard.parts,
    nets: customBoard.nets,
    layout: customLayout,
    case: normalizeCaseSettings({ lid: "press", wall: 2.4, room: 0.6 }),
  });
  assert.equal(validateProject(withCase), null);
  assert.equal(validateProject({ ...withCase, case: { wall: 99 } }) !== null, true);
  assert.equal(validateProject({ ...withCase, case: { extra: true } }) !== null, true);
  console.log("b. settings validation & old project compatibility ok");
}

// =========================================================================
// 3. Real Manifold + shellsmith builds: every lid x shape on two boards
// =========================================================================
const m = await Module();
m.setup();
track(m);

const LIDS: CaseLid[] = ["screws", "snap", "press", "slide"];
const SHAPES: CaseShape[] = ["box", "hug"];

// Helper to turn off top openings when testing sliding lid (since Slides is disabled when anything goes through top)
function noTopOverrides(board: Board, layout: Layout): Record<string, { opening: "none"; place?: "inside" | "right" }> {
  const ov: Record<string, { opening: "none"; place?: "inside" | "right" }> = {};
  for (const [id, part] of Object.entries(board.parts)) {
    if (part.kind === "onboard" && layout.placed[id]) {
      const cls = classifyPart(id, part);
      if (cls.defaultOpening === "window" || cls.defaultOpening === "hole") ov[id] = { opening: "none" };
    } else if (part.kind === "offboard") {
      const cls = classifyPart(id, part);
      if (cls.defaultOffboardPlace === "top") ov[id] = { opening: "none", place: "inside" };
    }
  }
  return ov;
}

const boardsToTest: [string, Board, Layout][] = [
  ["curator-radio", sampleBoard, sampleLayout],
  ["dual-face-synth", customBoard, customLayout],
];

for (const [label, b, lay] of boardsToTest) {
  for (const lid of LIDS) {
    for (const shape of SHAPES) {
      const settings: Partial<CaseSettings> = {
        lid,
        shape,
        wall: 2.0,
        room: 0.4,
        ...(lid === "slide" ? { parts: noTopOverrides(b, lay) } : {}),
      };
      const res = buildAndProveCase(m, engine, b, lay, settings);
      assert.equal(res.proof.bodyValid, true, `${label} ${lid}/${shape}: body invalid (lumps=${res.proof.bodyLumps})`);
      assert.equal(res.proof.bottomValid, true, `${label} ${lid}/${shape}: bottom invalid (lumps=${res.proof.bottomLumps})`);
      assert.equal(res.proof.collisions.length, 0, `${label} ${lid}/${shape}: collisions ${JSON.stringify(res.proof.collisions)}`);
      assert.equal(res.proof.blockedOpenings.length, 0, `${label} ${lid}/${shape}: blocked ${JSON.stringify(res.proof.blockedOpenings)}`);
      assert.equal(res.proof.thinWall, false, `${label} ${lid}/${shape}: thin wall detected`);
      assert.equal(res.proof.ok, true, `${label} ${lid}/${shape}: proof errors ${JSON.stringify(res.proof.errors)}`);
      assert.equal(res.proof.downloadBlocked, false);
      console.log(`  built ${label} ${lid}/${shape}: ${res.size.join("x")} mm, overlap=${res.proof.maxOverlapMm3} mm3, ${res.ms} ms`);
    }
  }
}
console.log("c. all 4 lids x 2 shapes x 2 boards proved valid, collision-free, open, wall>=1.2mm");

// =========================================================================
// 4. Corner holes, wall/room sliders, zip + STL z=0, and test piece coupon
// =========================================================================
{
  // Corner holes (2.2 mm, 2 mm from edge) -> 4 standoffs, zero collisions
  const chRes = buildAndProveCase(m, engine, sampleBoard, sampleLayout, {
    lid: "screws", shape: "box", cornerHoles: true, holeSize: 2.2, holeInset: 2.0,
  });
  assert.equal(chRes.proof.ok, true, `corner holes failed: ${JSON.stringify(chRes.proof.errors)}`);
  assert.equal(chRes.standoffs.length, 4, `expected 4 standoffs, got ${chRes.standoffs.length}`);

  // Refused corner holes (1.5 mm) -> does not crash, produces refusal message, still builds seated case
  const refRes = buildAndProveCase(m, engine, sampleBoard, sampleLayout, {
    lid: "screws", shape: "box", cornerHoles: true, holeSize: 1.5, holeInset: 2.0,
  });
  assert.ok(refRes.plan.cornerHoleError);
  assert.equal(refRes.standoffs.length, 0);
  assert.equal(refRes.proof.ok, true);

  // Wall slider extremes (1.2 mm and 4.0 mm) & Room slider extremes (0.2 mm and 1.5 mm)
  const tight = buildAndProveCase(m, engine, customBoard, customLayout, { wall: 1.2, room: 0.2 });
  assert.equal(tight.proof.ok, true, `wall=1.2 room=0.2 failed: ${JSON.stringify(tight.proof)}`);
  const roomy = buildAndProveCase(m, engine, customBoard, customLayout, { wall: 4.0, room: 1.5 });
  assert.equal(roomy.proof.ok, true, `wall=4.0 room=1.5 failed: ${JSON.stringify(roomy.proof)}`);
  assert.ok(roomy.size[0] > tight.size[0] + 6, "wall+room sliders must visibly grow outside size");

  // Zip + binary STL parsing + z=0 grounding + read me.txt
  const packed = packCaseZip(engine, sampleBoard.name, chRes);
  assert.equal(packed.fileName, "curator-radio case.zip");
  const files = parseStoreZip(packed.bytes);
  assert.ok(files.has("body.stl") && files.has("bottom.stl") && files.has("read me.txt"));
  const bodyStl = parseBinaryStl(files.get("body.stl")!);
  const botStl = parseBinaryStl(files.get("bottom.stl")!);
  assert.ok(bodyStl.tris > 100, `too few body triangles: ${bodyStl.tris}`);
  assert.ok(botStl.tris > 50, `too few bottom triangles: ${botStl.tris}`);
  assert.ok(Math.abs(bodyStl.min[2]) < 1e-3, `body.stl min.z not 0: ${bodyStl.min[2]}`);
  assert.ok(Math.abs(botStl.min[2]) < 1e-3, `bottom.stl min.z not 0: ${botStl.min[2]}`);
  const bodyDx = bodyStl.max[0] - bodyStl.min[0];
  const bodyDy = bodyStl.max[1] - bodyStl.min[1];
  const botDx = botStl.max[0] - botStl.min[0];
  const botDy = botStl.max[1] - botStl.min[1];
  assert.ok(Math.abs(Math.max(bodyDx, botDx) - chRes.size[0]) < 0.5, `STL width ${Math.max(bodyDx, botDx)} vs size ${chRes.size[0]}`);
  assert.ok(Math.abs(Math.max(bodyDy, botDy) - chRes.size[1]) < 0.5, `STL length ${Math.max(bodyDy, botDy)} vs size ${chRes.size[1]}`);

  const readme = new TextDecoder().decode(files.get("read me.txt")!);
  assert.ok(readme.includes("Outside size:"), "read me missing outside size");
  assert.ok(readme.includes("How it closes: Screws"), "read me missing closing method");
  assert.ok(readme.includes("M3"), "read me missing plate screws");
  assert.ok(readme.includes("M2"), "read me missing standoff screws");
  assert.ok(readme.includes("test piece"), "read me missing test piece note");
  assert.ok(readme.includes("Newxie ST7789"), "read me missing guessed part names");
  assert.ok(readme.includes("shellsmith, GPL-3.0"), "read me missing credit");

  // Coupon (test piece) STL
  const cFrom = mark();
  const cMesh = groundMesh(coupon(m, 0), false);
  release(cFrom);
  const cStl = parseBinaryStl(new Uint8Array(stl(cMesh, false)));
  assert.ok(cStl.tris > 100);
  assert.ok(Math.abs(cStl.min[2]) < 1e-3, `coupon min.z not 0: ${cStl.min[2]}`);
  console.log("d. corner holes, sliders, zip/STL z=0, readme, coupon ok");
}

// e. a lead to a part off the board bends as it leaves its joint: the case leaves 4.5 mm for it, 2 mm for a wire lying flat
{
  const only = { rl: defaultLayout(sampleBoard).placed.rl };   // one flat part on the back, so only the wire decides how tall the front is
  const tall = (b: string) => {
    const pts = casePlan(sampleBoard, { placed: only, wires: [{ id: "x", a: "01A", b, side: "front" }] }, { up: "front" }).parts[0].points as ArrayLike<number>;
    let lo = Infinity, hi = -Infinity;
    for (let k = 2; k < pts.length; k += 3) { lo = Math.min(lo, pts[k]); hi = Math.max(hi, pts[k]); }
    return hi - lo;
  };
  assert.ok(Math.abs(tall("jack.TIP") - tall("02A") - 2.5) < 1e-3, `lead ${tall("jack.TIP")} vs flat ${tall("02A")}`);
  console.log("e. room for leads ok");
}

// f. off-board jack on all four walls x all lids x both shapes: bottom never stands out past body by > 0.3 mm, and overhang check fires without blocking download
{
  const walls = ["right", "left", "near", "far"] as const;
  for (const lid of LIDS) {
    for (const shape of SHAPES) {
      for (const wall of walls) {
        const baseOverrides = lid === "slide" ? noTopOverrides(sampleBoard, sampleLayout) : {};
        const res = buildAndProveCase(m, engine, sampleBoard, sampleLayout, {
          lid,
          shape,
          wall: 2.0,
          room: 0.4,
          parts: { ...baseOverrides, jack: { place: wall, opening: "hole" } },
        });
        assert.equal(res.proof.bottomOverhang, false, `jack on ${wall} (${lid}/${shape}): bottom overhang`);
        assert.equal(res.proof.ok, true, `jack on ${wall} (${lid}/${shape}): ${JSON.stringify(res.proof.errors)}`);
        assert.equal(res.proof.downloadBlocked, false);
        if (lid !== "slide") {
          const bStl = parseBinaryStl(new Uint8Array(stl(groundMesh(res.body, true), false)));
          const pStl = parseBinaryStl(new Uint8Array(stl(groundMesh(res.bottom, false), false)));
          const bW = bStl.max[0] - bStl.min[0], pW = pStl.max[0] - pStl.min[0];
          const bL = bStl.max[1] - bStl.min[1], pL = pStl.max[1] - pStl.min[1];
          assert.ok(pW <= bW + 0.3, `jack on ${wall} (${lid}/${shape}): bottom width ${pW.toFixed(2)} > body ${bW.toFixed(2)}`);
          assert.ok(pL <= bL + 0.3, `jack on ${wall} (${lid}/${shape}): bottom length ${pL.toFixed(2)} > body ${bL.toFixed(2)}`);
        }
      }
    }
  }

  // Verify the bottomOverhang check flags a protruding tab in plain words while keeping download enabled
  const tabEngine: CaseEngine = {
    ...engine,
    box(mod, p, parts) {
      const r = engine.box(mod, p, parts);
      const bb = r.base.boundingBox();
      const tab = mod.Manifold.cube([2.0, 6.0, 4.0]).translate([bb.max[0] - 0.2, (bb.min[1] + bb.max[1]) / 2 - 3, 0]);
      return { ...r, base: r.base.add(tab) };
    },
  };
  const bad = buildAndProveCase(m, tabEngine, sampleBoard, sampleLayout, { lid: "screws", shape: "box" });
  assert.equal(bad.proof.bottomOverhang, true, "expected bottomOverhang to detect a 1.8 mm protruding tab");
  assert.equal(bad.proof.ok, false);
  assert.equal(bad.proof.downloadBlocked, false, "bottomOverhang must not block download");
  assert.ok(bad.proof.errors.some(e => e.includes("bottom plate sticks out")), `unexpected errors: ${JSON.stringify(bad.proof.errors)}`);
  console.log("f. jack on all 4 walls x 4 lids x 2 shapes + bottom overhang check ok");
}

// g. glued off-board parts: part of the board assembly (depth, overhang, rows/offboard3D, opening override)
{
  const mkGlueBoard = (glued?: { side: "front" | "back"; at: string }, size: [number, number, number] = [20, 20, 10]): Board => {
    const b: Board = {
      name: "Glue Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: {
        led1: { label: "LED 5 mm", kind: "onboard", w: 2, h: 1, pins: [[0, 0, "K"], [1, 0, "A"]], size_mm: [5, 5, 8.6] } as OnboardPart,
        spk: { label: "Speaker 8R", kind: "offboard", pins: ["+", "-"], size_mm: size } as OffboardPart,
      },
      nets: { GND: ["led1.K", "spk.-"] },
    };
    if (glued) (b.parts.spk as any).glued = glued;
    return b;
  };
  const lay: Layout = { placed: { led1: { side: "front", col: "05", row: "E", rot: 0 } }, wires: [] };
  const spanX = (pts: Float32Array) => {
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < pts.length; k += 3) { lo = Math.min(lo, pts[k]); hi = Math.max(hi, pts[k]); }
    return hi - lo;
  };
  const unglued = buildAndProveCase(m, engine, mkGlueBoard(), lay);
  const backGlued = buildAndProveCase(m, engine, mkGlueBoard({ side: "back", at: "07J" }), lay);
  const edgeGlued = buildAndProveCase(m, engine, mkGlueBoard({ side: "back", at: "14J" }, [24, 20, 10]), lay);
  assert.equal(backGlued.proof.ok, true, JSON.stringify(backGlued.proof.errors));
  assert.equal(edgeGlued.proof.ok, true, JSON.stringify(edgeGlued.proof.errors));
  assert.ok(backGlued.height - unglued.height >= 5, `back glue depth: ${backGlued.height} vs ${unglued.height}`);
  assert.ok(spanX(edgeGlued.plan.parts[0].points) - spanX(unglued.plan.parts[0].points) >= 5, "overhang must widen board envelope");
  assert.ok(edgeGlued.size[0] - unglued.size[0] >= 5, `overhang case width: ${edgeGlued.size[0]} vs ${unglued.size[0]}`);
  const rowG = backGlued.plan.rows.find(r => r.id === "spk");
  assert.equal(rowG?.kind, "offboard");
  assert.equal(rowG?.place, "glued");
  assert.equal(rowG?.opening, "none");
  assert.deepEqual(rowG?.sizeMm, [20, 20, 10]);
  assert.equal(backGlued.plan.offboard3D.some(o => o.partId === "spk"), false);
  assert.equal(unglued.plan.offboard3D.some(o => o.partId === "spk"), true);
  const ovBuild = buildAndProveCase(m, engine, mkGlueBoard({ side: "front", at: "07J" }), lay, { parts: { spk: { opening: "hole", w: 12 } } });
  assert.equal(ovBuild.proof.ok, true, JSON.stringify(ovBuild.proof.errors));
  assert.equal(ovBuild.plan.rows.find(r => r.id === "spk")?.opening, "hole");
  assert.equal(ovBuild.plan.probes.some(p => p.partId === "spk" && p.kind === "top-round"), true);
  console.log(`g. glued parts ok (inner H: unglued=${unglued.height.toFixed(1)}, back=${backGlued.height.toFixed(1)}; X: unglued=${spanX(unglued.plan.parts[0].points).toFixed(1)}, edge=${spanX(edgeGlued.plan.parts[0].points).toFixed(1)}, outerW=${unglued.size[0]}->${edgeGlued.size[0]})`);

  // h. pads_of off-board parts belong to their owner and reserve no loose compartment
  const bPads = mkGlueBoard({ side: "back", at: "07J" });
  bPads.parts.ampout = { label: "Speaker terminals", kind: "offboard", pins: ["+", "-"], pads_of: "led1" } as OffboardPart;
  const padsPlan = casePlan(bPads, lay);
  assert.equal(padsPlan.offboard3D.some(o => o.partId === "ampout"), false, "pads_of part must not reserve an off-board compartment");
  assert.equal(padsPlan.rows.some(r => r.id === "ampout"), false, "pads_of part must not appear as a separate case part");
  assert.equal(padsPlan.parts.length, 1, "only the board assembly part is planned");
  console.log("h. pads_of no loose compartment ok");
}

// i. display glass window: matrix module -> ~32x32 at LED end; no rect -> body-4; bad rect -> body-4; user size wins
{
  const marqueeProj = JSON.parse(fs.readFileSync(new URL("../../public/examples/message-marquee/message-marquee.perfboard.json", import.meta.url), "utf8"));
  const marqueeBoard = toBoard(marqueeProj);
  const marqueeLayout = marqueeProj.layout as Layout;

  // Derived pw-max7219-matrix glass rect (body-centred own frame, +y up)
  const matGlass: PartGlass = {
    rect: [-16.54, -7.96, 32.01, 32.76],
    zTop: 13.0,
  };
  const allMatGlass: Record<string, PartGlass> = { m1: matGlass, m2: matGlass, m3: matGlass, m4: matGlass };

  // No rectangle -> old behaviour (28 x 46 at body centre, guess=true)
  const noGlass = casePlan(marqueeBoard, marqueeLayout);
  const m1No = noGlass.rows.find(r => r.id === "m1")!;
  const p1No = noGlass.probes.find(p => p.partId === "m1")!;
  assert.equal(m1No.openingW, 28);
  assert.equal(m1No.openingH, 46);
  assert.equal(m1No.openingIsGuess, true);

  // Valid matrix glass -> ~30.7 x 32.0 at LED end (+y shifted > 8 mm from body centre), guess=false
  const withGlass = casePlan(marqueeBoard, marqueeLayout, undefined, allMatGlass);
  const m1Yes = withGlass.rows.find(r => r.id === "m1")!;
  const p1Yes = withGlass.probes.find(p => p.partId === "m1")!;
  assert.ok(m1Yes.openingW >= 30.5 && m1Yes.openingW <= 32.5, `expected ~31-32 mm wide, got ${m1Yes.openingW}`);
  assert.ok(m1Yes.openingH >= 31 && m1Yes.openingH <= 33, `expected ~31-33 mm tall, got ${m1Yes.openingH}`);
  assert.equal(m1Yes.openingIsGuess, false);
  assert.ok(p1Yes.cy - p1No.cy > 8, `expected window shifted to LED end (+y), delta=${(p1Yes.cy - p1No.cy).toFixed(2)}`);

  // Real build with glass windows proves clean (0 collisions, 0 blocked openings)
  const mRes = buildAndProveCase(m, engine, marqueeBoard, marqueeLayout, undefined, allMatGlass);
  assert.equal(mRes.proof.ok, true, `marquee glass build failed: ${JSON.stringify(mRes.proof.errors)}`);
  assert.equal(mRes.proof.blockedOpenings.length, 0);

  // Sanity failures -> fall back to old 28 x 46 at body centre
  const badOutside: Record<string, PartGlass> = { m1: { rect: [-20, -3.6, 32, 32], zTop: 13 } };
  const badTiny: Record<string, PartGlass> = { m1: { rect: [-2, -2, 4, 4], zTop: 13 } };
  for (const bad of [badOutside, badTiny]) {
    const bp = casePlan(marqueeBoard, marqueeLayout, undefined, bad);
    const r = bp.rows.find(x => x.id === "m1")!;
    const pr = bp.probes.find(x => x.partId === "m1")!;
    assert.equal(r.openingW, 28);
    assert.equal(r.openingH, 46);
    assert.equal(r.openingIsGuess, true);
    assert.ok(Math.abs(pr.cy - p1No.cy) < 1e-6);
  }

  // User-typed size still wins and keeps body centre
  const typed = casePlan(marqueeBoard, marqueeLayout, { parts: { m1: { opening: "window", w: 20, h: 22 } } }, allMatGlass);
  const rTyped = typed.rows.find(x => x.id === "m1")!;
  const pTyped = typed.probes.find(x => x.partId === "m1")!;
  assert.equal(rTyped.openingW, 20);
  assert.equal(rTyped.openingH, 22);
  assert.ok(Math.abs(pTyped.cy - p1No.cy) < 1e-6);
  console.log("i. display glass windows ok");

  // j. reach check in proof: marquee buttons get printed caps (excluded from unreachable), knob without shaft stays unreachable
  const uIds = new Map(mRes.proof.unreachable.map(u => [u.partId, u]));
  assert.ok(uIds.has("knob") && uIds.get("knob")!.depthMm > 1.5, `knob depth: ${JSON.stringify(uIds.get("knob"))}`);
  if (capClear) {
    assert.deepEqual(mRes.proof.capped.sort(), ["mode", "msg"]);
    assert.equal(mRes.capsCount, 2);
    assert.equal(mRes.proof.unreachable.length, 1, `expected only knob unreachable once buttons get caps, got ${JSON.stringify(mRes.proof.unreachable)}`);
    const mZip = parseStoreZip(packCaseZip(engine, marqueeBoard.name, mRes).bytes);
    assert.ok(mZip.has("caps.stl"), "zip must include caps.stl");
    const cStl = parseBinaryStl(mZip.get("caps.stl")!);
    assert.ok(Math.abs(cStl.min[2]) < 1e-3, `caps.stl min.z not 0: ${cStl.min[2]}`);
    const mReadme = new TextDecoder().decode(mZip.get("read me.txt")!);
    assert.ok(mReadme.includes("Print 2 button caps"), `read me missing cap count: ${mReadme}`);
  } else {
    assert.equal(mRes.proof.unreachable.length, 3);
  }
  assert.equal(mRes.proof.downloadBlocked, false, "unreachable must not block download");

  const lowBtnBoard: Board = {
    name: "Single Button",
    board: makeBoardGeom(10, 10, [30, 30]),
    parts: {
      btn: {
        label: "Push button",
        kind: "onboard",
        w: 3, h: 3,
        pins: [[0, 0, "1"], [2, 0, "2"], [0, 2, "3"], [2, 2, "4"]],
        size_mm: [6, 6, 4.3],
      } as OnboardPart,
    },
    nets: {},
  };
  const lowBtnLayout: Layout = { placed: { btn: { side: "front", col: "04", row: "E", rot: 0 } }, wires: [] };
  // Under a 1.2 mm roof (depth = 1.6 mm), a 12 mm finger hole dips 12*12/64 = 2.25 mm >= 1.6 mm -> reachable
  const lowRes = buildAndProveCase(m, engine, lowBtnBoard, lowBtnLayout, { lid: "press", wall: 1.2, parts: { btn: { opening: "hole", w: 12 } } });
  assert.equal(lowRes.proof.ok, true, JSON.stringify(lowRes.proof.errors));
  assert.equal(lowRes.proof.unreachable.length, 0, `expected 0 unreachable, got ${JSON.stringify(lowRes.proof.unreachable)}`);
  console.log("j. reach check in proof ok");

  // k. display depth under the lid in proof (weather-clock OLED > 5 mm, pocket-arcade TFT <= 5 mm)
  const wcProj = JSON.parse(fs.readFileSync(new URL("../../public/examples/weather-clock/weather-clock.perfboard.json", import.meta.url), "utf8"));
  const wcBoard = toBoard(wcProj);
  const wcGlass: Record<string, PartGlass> = { oled: { rect: [-13.65, -8.1, 27.3, 16.2], zTop: 2.1 } };
  const wcRes = buildAndProveCase(m, engine, wcBoard, wcProj.layout, undefined, wcGlass);
  assert.equal(wcRes.proof.ok, true, JSON.stringify(wcRes.proof.errors));
  assert.equal(wcRes.proof.displayDepths.length, 1);
  const wcOled = wcRes.proof.displayDepths[0];
  assert.equal(wcOled.partId, "oled");
  assert.ok(wcOled.depthMm > DEEP_DISPLAY_MM, `expected weather-clock OLED deeper than ${DEEP_DISPLAY_MM} mm, got ${wcOled.depthMm}`);
  assert.ok(Math.abs(wcOled.depthMm - 6.0) < 0.2, `expected weather-clock OLED ~6.0 mm under lid, got ${wcOled.depthMm}`);

  // User-resized window over a display still measures glass depth
  const wcResized = buildAndProveCase(m, engine, wcBoard, wcProj.layout, { parts: { oled: { opening: "window", w: 20, h: 12 } } }, wcGlass);
  assert.equal(wcResized.proof.displayDepths.length, 1);
  assert.ok(Math.abs(wcResized.proof.displayDepths[0].depthMm - wcOled.depthMm) < 0.1);

  // pocket-arcade TFT sits <= 5 mm under the lid (not deep)
  const paProj = JSON.parse(fs.readFileSync(new URL("../../public/examples/pocket-arcade/pocket-arcade.perfboard.json", import.meta.url), "utf8"));
  const paBoard = toBoard(paProj);
  const paRes = buildAndProveCase(m, engine, paBoard, paProj.layout);
  assert.equal(paRes.proof.displayDepths.length, 1);
  assert.equal(paRes.proof.displayDepths[0].partId, "tft");
  assert.ok(paRes.proof.displayDepths[0].depthMm <= DEEP_DISPLAY_MM, `expected pocket-arcade TFT <= ${DEEP_DISPLAY_MM} mm, got ${paRes.proof.displayDepths[0].depthMm}`);
  console.log(`k. display depth in proof ok (weather-clock oled ${wcOled.depthMm} mm, pocket-arcade tft ${paRes.proof.displayDepths[0].depthMm} mm)`);

  // l. pieces, opening kinds (window / button / shaft), and slide/toggle switch guard
  {
    const sp = casePlan(sampleBoard, sampleLayout);
    assert.ok(sp.parts[0].pieces && sp.parts[0].pieces.length >= 2, "board part must send pieces");
    for (const pc of sp.parts[0].pieces!) assert.equal(pc.length, 24, "each piece must be 8 corners (24 floats)");
    const jackSp = sp.parts.find(p => p.name === sampleBoard.parts.jack.label)!;
    assert.equal(jackSp.pieces?.length, 2, "two-box panel-mount off-board part must send 2 pieces");

    const kindBoard: Board = {
      name: "Kinds Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: {
        oled: { label: "OLED 0.96", kind: "onboard", w: 4, h: 1, body: { w: 10, h: 6 }, pins: [[0, 0, "1"], [3, 0, "2"]], size_mm: [25, 15, 4] } as OnboardPart,
        led: { label: "LED 5 mm", kind: "onboard", w: 2, h: 1, pins: [[0, 0, "K"], [1, 0, "A"]], size_mm: [5, 5, 8.6] } as OnboardPart,
        btn: { label: "Push button", source: "kc-sw-push-6mm", kind: "onboard", w: 3, h: 3, pins: [[0, 0, "1"], [2, 2, "2"]], size_mm: [6, 6, 4.3] } as OnboardPart,
        sw: { label: "Slide switch SPDT", source: "pw-slide-spdt", kind: "onboard", w: 3, h: 1, pins: [[0, 0, "1"], [2, 0, "2"]], size_mm: [7.62, 2.54, 5] } as OnboardPart,
        tog: { label: "Toggle switch", source: "pw-toggle-spdt", kind: "onboard", w: 3, h: 1, pins: [[0, 0, "1"], [2, 0, "2"]], size_mm: [7.62, 2.54, 5] } as OnboardPart,
      },
      nets: {},
    };
    const kindLay: Layout = {
      placed: {
        oled: { side: "front", col: "05", row: "D", rot: 0 },
        led: { side: "front", col: "02", row: "J", rot: 0 },
        btn: { side: "front", col: "05", row: "N", rot: 0 },
        sw: { side: "front", col: "10", row: "J", rot: 0 },
        tog: { side: "front", col: "10", row: "N", rot: 0 },
      },
      wires: [],
    };
    assert.equal(classifyPart("sw", kindBoard.parts.sw).category, "other");
    assert.equal(classifyPart("tog", kindBoard.parts.tog).category, "other");
    const kp = casePlan(kindBoard, kindLay, { parts: { sw: { opening: "hole", w: 4 } } }, { btn: { stem: { cx: -0.1, cy: 0, w: 3.5, l: 3.5, lo: 4.1, hi: 4.3 } } });
    const bits = kp.parts[0].bits!;
    assert.equal(bits[0].kind, "window", "display window must be kind 'window'");
    assert.ok(Math.abs(bits[0].hi - 4) < 1e-3, "display hi must be exact top");
    assert.equal(bits[1].kind, "window", "LED hole must be kind 'window'");
    assert.ok(Math.abs(bits[1].hi - 8.6) < 1e-3, "LED hi must be exact top");
    assert.equal(bits[2].kind, "button", "push button must be kind 'button'");
    assert.ok(Math.abs(bits[2].hi - 4.3) < 1e-3, "button hi must be exact plunger top");
    assert.equal(kp.rows.find(r => r.id === "btn")?.openingIsGuess, false);
    assert.equal(bits[3].kind, "window", "slide switch overridden to hole must be 'window', never cappable 'button'");
    console.log("l. pieces, opening kinds & switch guard ok");
  }

  // m. shaft bit: body box ends at shaft start, shaft left out of points/pieces, lid height drops, knob reachable
  if (capClear) {
    const withShaft: Record<string, PartGlass> = {
      ...allMatGlass,
      knob: { stem: { cx: 0, cy: 0, w: 5.94, l: 5.94, lo: 10, hi: 20 }, guess: true },
      msg: { stem: { cx: -0.1, cy: 0, w: 3.5, l: 3.5, lo: 4.1, hi: 4.3 } },
      mode: { stem: { cx: -0.1, cy: 0, w: 3.5, l: 3.5, lo: 4.1, hi: 4.3 } },
    };
    const pShaft = casePlan(marqueeBoard, marqueeLayout, undefined, withShaft, capClear);
    const shaftBit = pShaft.parts[0].bits?.find(b => b.kind === "shaft");
    assert.ok(shaftBit && Math.abs(shaftBit.lo - 10) < 1e-3 && Math.abs(shaftBit.hi - 20) < 1e-3, `bad shaft bit ${JSON.stringify(shaftBit)}`);
    let maxZ = -Infinity;
    for (let k = 2; k < pShaft.parts[0].points.length; k += 3) maxZ = Math.max(maxZ, pShaft.parts[0].points[k]);
    assert.ok(maxZ < 18, `shaft must be left out of points/pieces, got maxZ=${maxZ}`);
    const sRes = buildAndProveCase(m, engine, marqueeBoard, marqueeLayout, undefined, withShaft);
    assert.equal(sRes.proof.ok, true, JSON.stringify(sRes.proof.errors));
    assert.ok(sRes.height < mRes.height - 2.0, `expected lid drop with shaft: ${sRes.height} vs ${mRes.height}`);
    assert.equal(sRes.proof.unreachable.length, 0, `knob with shaft through lid must be reachable, got ${JSON.stringify(sRes.proof.unreachable)}`);
    console.log(`m. shaft bit ok (H dropped ${mRes.height.toFixed(1)} -> ${sRes.height.toFixed(1)} mm)`);
  }

  // n. wire-air slab cut: a 4.5 mm wire slab over a 4.3 mm button no longer blocks its cap
  if (capClear) {
    const slabBoard: Board = {
      name: "Slab Cut Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: {
        tall: { label: "Tall module", kind: "onboard", w: 4, h: 4, pins: [[0, 0, "1"], [3, 3, "2"]], size_mm: [12, 12, 15] } as OnboardPart,
        btn: { label: "Go button", source: "kc-sw-push-6mm", kind: "onboard", w: 3, h: 3, pins: [[0, 0, "1"], [2, 2, "2"]], size_mm: [6, 6, 4.3] } as OnboardPart,
        ext: { label: "Offboard sensor", kind: "offboard", pins: ["1", "2"], size_mm: [10, 10, 6] } as OffboardPart,
      },
      nets: {},
    };
    const slabLay: Layout = {
      placed: {
        tall: { side: "front", col: "02", row: "B", rot: 0 },
        btn: { side: "front", col: "08", row: "N", rot: 0 },
      },
      // Lead to off-board part on front face creates a 4.5 mm front wire-air slab spanning over btn (col 08, row N)
      wires: [
        { id: "w1", a: "02M", b: "ext.1", side: "front" },
        { id: "w2", a: "13Q", b: "ext.2", side: "front" },
      ],
    };
    const slabRes = buildAndProveCase(m, engine, slabBoard, slabLay, { parts: { ext: { place: "inside", opening: "none" } } }, {
      btn: { stem: { cx: 0, cy: 0, w: 3.5, l: 3.5, lo: 4.1, hi: 4.3 } },
    });
    assert.equal(slabRes.proof.ok, true, JSON.stringify(slabRes.proof.errors));
    assert.deepEqual(slabRes.proof.capped, ["btn"], `4.5 mm wire slab must not block 4.3 mm button cap; warn=${JSON.stringify(slabRes.warnings)}`);
    assert.equal(slabRes.proof.unreachable.length, 0);
    console.log("n. wire-air slab cut around button cap ok");
  }

  // o. blocked cap keeps its red line with plain reason + all blocker X mappings in plainCaseWarning
  if (capClear) {
    const blkBoard: Board = {
      name: "Blocked Cap Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: {
        bz: { label: "Buzzer", kind: "onboard", w: 4, h: 4, pins: [[0, 0, "1"], [3, 3, "2"]], size_mm: [12, 12, 14] } as OnboardPart,
        bClose: { label: "Near buzzer", source: "kc-sw-push-6mm", kind: "onboard", w: 3, h: 3, pins: [[0, 0, "1"], [2, 2, "2"]], size_mm: [6, 6, 4.3] } as OnboardPart,
        b1: { label: "Button 1", source: "kc-sw-push-6mm", kind: "onboard", w: 3, h: 3, pins: [[0, 0, "1"], [2, 2, "2"]], size_mm: [6, 6, 4.3] } as OnboardPart,
        b2: { label: "Button 2", source: "kc-sw-push-6mm", kind: "onboard", w: 3, h: 3, pins: [[0, 0, "1"], [2, 2, "2"]], size_mm: [6, 6, 4.3] } as OnboardPart,
      },
      nets: {},
    };
    const blkLay: Layout = {
      placed: {
        bz: { side: "front", col: "02", row: "C", rot: 0 },
        bClose: { side: "front", col: "06", row: "D", rot: 0 },
        b1: { side: "front", col: "03", row: "O", rot: 0 },
        b2: { side: "front", col: "06", row: "O", rot: 0 },
      },
      wires: [],
    };
    const stem6 = { stem: { cx: 0, cy: 0, w: 3.5, l: 3.5, lo: 4.1, hi: 4.3 } };
    const blkRes = buildAndProveCase(m, engine, blkBoard, blkLay, undefined, { bClose: stem6, b1: stem6, b2: stem6 });
    assert.equal(blkRes.proof.ok, true, JSON.stringify(blkRes.proof.errors));
    // b1 (col 03) and b2 (col 06) sit 3 pitches = 7.62 mm apart centre-to-centre, so both get caps with narrowed flanges
    assert.deepEqual(blkRes.proof.capped.sort(), ["b1", "b2"]);
    assert.equal(blkRes.capsCount, 2);
    const b1Pr = blkRes.plan.probes.find(p => p.partId === "b1")!;
    assert.equal(blkRes.plan.parts[0].bits![b1Pr.bitIndex!].kind, "button");
    const uMap = new Map(blkRes.proof.unreachable.map(u => [u.partId, u]));
    assert.equal(uMap.get("bClose")?.reason, "Cap blocked by Buzzer");
    assert.equal(uMap.has("b2"), false);

    // Two buttons under 6.2 mm apart (2 pitches = 5.08 mm): both appear in uncapped with by "another cap" and get the plain reason
    const tightBoard: Board = {
      name: "Tight Buttons Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: {
        bz: { label: "Buzzer", kind: "onboard", w: 4, h: 4, pins: [[0, 0, "1"], [3, 3, "2"]], size_mm: [12, 12, 14] } as OnboardPart,
        t1: { label: "Tight 1", source: "kc-sw-push-6mm", kind: "onboard", w: 2, h: 2, pins: [[0, 0, "1"], [1, 1, "2"]], size_mm: [4.5, 4.5, 4.3] } as OnboardPart,
        t2: { label: "Tight 2", source: "kc-sw-push-6mm", kind: "onboard", w: 2, h: 2, pins: [[0, 0, "1"], [1, 1, "2"]], size_mm: [4.5, 4.5, 4.3] } as OnboardPart,
      },
      nets: {},
    };
    const tightLay: Layout = {
      placed: {
        bz: { side: "front", col: "02", row: "C", rot: 0 },
        t1: { side: "front", col: "03", row: "O", rot: 0 },
        t2: { side: "front", col: "05", row: "O", rot: 0 },
      },
      wires: [],
    };
    let lastUncapped: { part: number | string; bit: number; by: string; piece?: number }[] | undefined;
    const spyEngine: CaseEngine = { ...engine, box(mod, p, parts) { const out = engine.box(mod, p, parts); lastUncapped = out.uncapped; return out; } };
    const tightRes = buildAndProveCase(m, spyEngine, tightBoard, tightLay, undefined, { t1: stem6, t2: stem6 });
    assert.equal(tightRes.proof.ok, true, JSON.stringify(tightRes.proof.errors));
    assert.deepEqual(tightRes.proof.capped, []);
    assert.equal(tightRes.capsCount, 0);
    assert.equal(lastUncapped?.length, 2, `expected 2 uncapped entries, got ${JSON.stringify(lastUncapped)}`);
    assert.ok(lastUncapped!.every(u => u.by === "another cap"), `expected by "another cap", got ${JSON.stringify(lastUncapped)}`);
    const tMap = new Map(tightRes.proof.unreachable.map(u => [u.partId, u]));
    assert.equal(tMap.get("t1")?.reason, "Cap blocked: two buttons too close");
    assert.equal(tMap.get("t2")?.reason, "Cap blocked: two buttons too close");

    // Absent r.capped and r.uncapped (old library) yields capsCount 0 and keeps deep buttons in unreachable with no reason
    const noCappedEngine: CaseEngine = { ...engine, box(mod, p, parts) { const { capped: _c, uncapped: _u, ...rest } = engine.box(mod, p, parts); return rest; } };
    const ncRes = buildAndProveCase(m, noCappedEngine, blkBoard, blkLay, undefined, { bClose: stem6, b1: stem6, b2: stem6 });
    assert.equal(ncRes.capsCount, 0);
    assert.deepEqual(ncRes.proof.capped, []);
    assert.ok(ncRes.proof.unreachable.some(u => u.partId === "b1"));
    assert.equal(ncRes.proof.unreachable.find(u => u.partId === "bClose")?.reason, undefined);

    // Verify all 8 blocker X values from box.ts map to plain words (including direct piece index)
    assert.equal(plainCapBlocker("piece 2 of Board", ["the board", "MCU", "the buzzer"]), "Cap blocked by the buzzer");
    assert.equal(plainCapBlocker("piece 2 of Board", ["the board", "MCU", "the buzzer"], 2), "Cap blocked by the buzzer");
    assert.equal(plainCapBlocker("a shaft of Board"), "Cap blocked by a knob shaft");
    assert.equal(plainCapBlocker("Audio jack"), "Cap blocked by Audio jack");
    assert.equal(plainCapBlocker("another opening"), "Cap blocked by another opening");
    assert.equal(plainCapBlocker("another cap"), "Cap blocked: two buttons too close");
    assert.equal(plainCapBlocker("the bottom plate lip"), "Cap blocked by the bottom lip");
    assert.equal(plainCapBlocker("the sliding lid"), "Cap blocked: sliding lid cannot take caps");
    assert.equal(plainCapBlocker("the roof"), "Cap blocked: too close to the roof");
    assert.ok(plainCaseWarning("Board (Go) ends 10.0 mm under the top, too deep for a finger in a 3.5 mm hole (cap blocked by another cap).").includes("two buttons too close"));
    console.log("o. blocked cap reasons & all X mappings ok");
  }

  // p. round display window: inscribed ellipse plan, area ~pi/4 of square, rectangular unchanged, overrides, real engine build
  {
    const polyArea = (pts: number[]) => {
      let s = 0;
      for (let i = 0, n = pts.length / 2; i < n; i++) {
        const j = (i + 1) % n;
        s += pts[i * 2] * pts[j * 2 + 1] - pts[j * 2] * pts[i * 2 + 1];
      }
      return Math.abs(s) / 2;
    };
    const maxEllipseErr = (pts: number[], cx: number, cy: number, rx: number, ry: number) => {
      let maxErr = 0;
      for (let i = 0; i < pts.length; i += 2) {
        const dx = pts[i] - cx, dy = pts[i + 1] - cy, d = Math.hypot(dx, dy);
        const re = d > 0 ? 1 / Math.hypot((dx / d) / rx, (dy / d) / ry) : 0;
        maxErr = Math.max(maxErr, Math.abs(d - re));
      }
      return maxErr;
    };

    const shelf = JSON.parse(fs.readFileSync(new URL("../../public/shelf.json", import.meta.url), "utf8"));
    const spRound = shelf.parts.find((p: { id: string }) => p.id === "af-adafruit-1-28-240x240");
    assert.ok(spRound, "missing af-adafruit-1-28-240x240 on shelf");
    const roundPart = shelfToPart(spRound, { asOffboard: false }) as OnboardPart;
    const roundBoard: Board = {
      name: "Round TFT Test",
      board: makeBoardGeom(14, 20, [40, 60]),
      parts: { disp: roundPart },
      nets: {},
    };
    const roundLay: Layout = { placed: { disp: { side: "front", col: "02", row: "R", rot: 0 } }, wires: [] };
    const roundGlass: PartGlass = { rect: [-17.52, -14.5, 35.11, 35.19], zTop: 2.8, round: true };

    const rp = casePlan(roundBoard, roundLay, undefined, { disp: roundGlass });
    const sqP = casePlan(roundBoard, roundLay, undefined, { disp: { rect: roundGlass.rect, zTop: roundGlass.zTop } });
    const row = rp.rows.find(r => r.id === "disp")!;
    const pr = rp.probes.find(p => p.partId === "disp")!;
    const winBit = rp.parts[0].bits![pr.bitIndex!];
    const sqBit = sqP.parts[0].bits![sqP.probes.find(p => p.partId === "disp")!.bitIndex!];

    assert.equal(row.openingW, 34.3);
    assert.equal(row.openingH, 34.4);
    assert.equal(winBit.kind, "window");
    assert.equal(pr.kind, "top-round");
    assert.ok(winBit.plan.length / 2 > 8, `expected > 8 points, got ${winBit.plan.length / 2}`);
    const rx = (row.openingW - 0.8) / 2, ry = (row.openingH - 0.8) / 2;
    const err = maxEllipseErr(winBit.plan, pr.cx, pr.cy, rx, ry);
    assert.ok(err < 0.05, `ellipse vertex error ${err} mm >= 0.05 mm`);
    const roundArea = polyArea(winBit.plan), sqArea = polyArea(sqBit.plan);
    assert.ok(Math.abs(roundArea / sqArea - Math.PI / 4) < 0.01, `area ratio ${(roundArea / sqArea).toFixed(4)} vs pi/4`);

    // Derived-default override ({ opening: "window" } without w/h) stays round; typed w/h override gives a rectangle
    const defOv = casePlan(roundBoard, roundLay, { parts: { disp: { opening: "window" } } }, { disp: roundGlass });
    assert.equal(defOv.parts[0].bits![0].plan.length, winBit.plan.length);
    assert.equal(defOv.probes[0].kind, "top-round");
    const typedOv = casePlan(roundBoard, roundLay, { parts: { disp: { opening: "window", w: 20, h: 22 } } }, { disp: roundGlass });
    assert.equal(typedOv.parts[0].bits![0].plan.length, 8, "typed override must give 4-point rectangle");
    assert.equal(typedOv.probes[0].kind, "top-rect");
    assert.equal(typedOv.rows[0].openingW, 20);
    assert.equal(typedOv.rows[0].openingH, 22);

    // Rectangular display already used in tests (weather-clock OLED) is byte-for-byte unchanged in plan
    const wcPlan = casePlan(wcBoard, wcProj.layout, undefined, wcGlass);
    const wcPr = wcPlan.probes.find(p => p.partId === "oled")!;
    const wcBit = wcPlan.parts[0].bits![wcPr.bitIndex!];
    const wcRow = wcPlan.rows.find(r => r.id === "oled")!;
    const ehw = (wcRow.openingW - 0.8) / 2, ehh = (wcRow.openingH - 0.8) / 2;
    const expectedWcPlan = [
      wcPr.cx - ehw, wcPr.cy - ehh,
      wcPr.cx + ehw, wcPr.cy - ehh,
      wcPr.cx + ehw, wcPr.cy + ehh,
      wcPr.cx - ehw, wcPr.cy + ehh,
    ];
    assert.equal(wcPr.kind, "top-rect");
    assert.equal(
      Buffer.compare(Buffer.from(new Float64Array(wcBit.plan).buffer), Buffer.from(new Float64Array(expectedWcPlan).buffer)),
      0,
      "rectangular display plan must be byte-for-byte unchanged",
    );

    // Real Manifold + shellsmith build for the round TFT: 0 collisions, 0 blocked openings, display depth reported
    const roundRes = buildAndProveCase(m, engine, roundBoard, roundLay, undefined, { disp: roundGlass });
    assert.equal(roundRes.proof.ok, true, `round TFT build failed: ${JSON.stringify(roundRes.proof.errors)}`);
    assert.equal(roundRes.proof.collisions.length, 0);
    assert.equal(roundRes.proof.blockedOpenings.length, 0);
    assert.equal(roundRes.proof.displayDepths.length, 1);

    // Non-square elliptical round glass also builds cleanly with elliptical plan and probe
    const ovalGlass: PartGlass = { rect: [-15, -9, 30, 18], zTop: 2.8, round: true };
    const ovalRes = buildAndProveCase(m, engine, roundBoard, roundLay, undefined, { disp: ovalGlass });
    assert.equal(ovalRes.proof.ok, true, `oval display build failed: ${JSON.stringify(ovalRes.proof.errors)}`);
    assert.equal(ovalRes.proof.collisions.length, 0);
    assert.equal(ovalRes.proof.blockedOpenings.length, 0);
    const ovalPr = ovalRes.plan.probes.find(p => p.partId === "disp")!;
    const ovalBit = ovalRes.plan.parts[0].bits![ovalPr.bitIndex!];
    assert.ok(maxEllipseErr(ovalBit.plan, ovalPr.cx, ovalPr.cy, (29.2 - 0.8) / 2, (17.2 - 0.8) / 2) < 0.05);

    console.log(`p. round display window ok (plan area ${roundArea.toFixed(2)} vs square ${sqArea.toFixed(2)} mm2, ratio ${(roundArea / sqArea).toFixed(4)}, ${winBit.plan.length / 2} pts, err=${err.toFixed(4)} mm)`);
  }
}
