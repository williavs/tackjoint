import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { holeIdAt, parseHoleId } from "./board.ts";
import { MAX_BOARD_TEX_PX, applyExtras, boardTextureSize, bodyBoxMm, padsLayoutMm, padsOwner, partX } from "./extras.ts";
import { MAX_PBM_BYTES, bytesToBase64 } from "./pbm.ts";
import { loadBoard } from "./board.ts";
import {
  BOARD_PRESETS,
  MAX_CODE_BYTES,
  MAX_FIRMWARE_BYTES,
  type Project,
  applyPartEdit,
  applyPartRemove,
  boardToProject,
  buildCustomPart,
  createProject,
  dedupePinNames,
  editPartImpact,
  exportProject,
  makeBoardGeom,
  makeColLabels,
  makePartId,
  makeRowLabels,
  nextBoardName,
  onboardPinSlots,
  onboardPinTableRows,
  parseLaunchParams,
  parsePartForForm,
  pickPartColor,
  repairDuplicateNetPins,
  rowLabelAt,
  setBoardPlated,
  stripEmbeddedFirmware,
  toBoard,
  validateProject,
  validateProjectCode,
} from "./project.ts";

// 1. Geometry and labels for all presets + 26x31 + Other
assert.equal(BOARD_PRESETS.length, 5);
for (const preset of BOARD_PRESETS) {
  const g = makeBoardGeom(preset.cols, preset.rows, preset.size_mm);
  assert.equal(g.cols, preset.cols);
  assert.equal(g.rows, preset.rows);
  assert.deepEqual(g.size_mm, preset.size_mm);
  assert.equal(g.colLabels.length, preset.cols);
  assert.equal(g.rowLabels.length, preset.rows);
  assert.equal(g.colLabels[0], "01");
  assert.equal(g.colLabels[g.cols - 1], String(preset.cols).padStart(2, "0"));
  assert.equal(g.rowLabels[g.rows - 1], "A");
}

// 26 x 31 (7 x 9 cm) labels and hole parsing
assert.equal(rowLabelAt(0), "A");
assert.equal(rowLabelAt(25), "Z");
assert.equal(rowLabelAt(26), "AA");
assert.equal(rowLabelAt(30), "AE");
assert.equal(rowLabelAt(51), "AZ");
assert.equal(rowLabelAt(52), "BA");

const g7x9 = makeBoardGeom(26, 31, [70, 90]);
assert.equal(g7x9.colLabels[0], "01");
assert.equal(g7x9.colLabels[25], "26");
assert.equal(g7x9.rowLabels[30], "A");
assert.equal(g7x9.rowLabels[5], "Z");
assert.equal(g7x9.rowLabels[4], "AA");
assert.equal(g7x9.rowLabels[0], "AE");

const b7x9 = toBoard(createProject({ id: "p7x9", name: "Big", board: g7x9 }));
assert.deepEqual(parseHoleId(b7x9, "01A"), [0, 30]);
assert.deepEqual(parseHoleId(b7x9, "26AE"), [25, 0]);
assert.deepEqual(parseHoleId(b7x9, "01AA"), [0, 4]);
assert.deepEqual(parseHoleId(b7x9, "14Z"), [13, 5]);
assert.equal(parseHoleId(b7x9, "27A"), null);
assert.equal(parseHoleId(b7x9, "01AF"), null);

// Other size: body size = holes * 2.54 + 4 mm
const gOther = makeBoardGeom(12, 15);
assert.deepEqual(gOther.size_mm, [Math.round((12 * 2.54 + 4) * 100) / 100, Math.round((15 * 2.54 + 4) * 100) / 100]);
assert.equal(makeColLabels(60)[59], "60");
assert.equal(makeRowLabels(60)[0], "BH");
assert.equal(makeColLabels(80)[79], "80");
assert.equal(makeRowLabels(80)[0], "CB");

// Big board 80 x 60 validation, 81 rejection, hole round-trip, and adaptive texture density
{
  const g80x60 = makeBoardGeom(80, 60);
  const p80x60 = createProject({ id: "b_80x60", name: "Big 80x60", board: g80x60 });
  assert.equal(validateProject(p80x60), null, "80x60 board must validate");
  assert.equal(validateProject(createProject({ id: "b_60x80", name: "Tall", board: makeBoardGeom(60, 80) })), null);
  assert.equal(
    validateProject(createProject({ id: "b_81c", name: "Wide", board: makeBoardGeom(81, 60) })),
    "Board columns must be a whole number from 3 to 80.",
  );
  assert.equal(
    validateProject(createProject({ id: "b_81r", name: "Tall", board: makeBoardGeom(60, 81) })),
    "Board rows must be a whole number from 3 to 80.",
  );
  const b80x60 = toBoard(p80x60);
  for (const name of ["01A", "01BH", "80A", "80BH"]) {
    const cr = parseHoleId(b80x60, name);
    assert.ok(cr, `parseHoleId must parse ${name}`);
    assert.equal(holeIdAt(b80x60, cr[0], cr[1]), name, `holeIdAt must round-trip ${name}`);
  }
  const lastColTop = `${g80x60.colLabels[79]}${g80x60.rowLabels[0]}`;
  const lastColBot = `${g80x60.colLabels[79]}${g80x60.rowLabels[59]}`;
  assert.equal(lastColTop, "80BH");
  assert.equal(lastColBot, "80A");
  const tex80 = boardTextureSize(g80x60.size_mm![0], g80x60.size_mm![1]);
  assert.ok(tex80.w <= MAX_BOARD_TEX_PX && tex80.h <= MAX_BOARD_TEX_PX, `80x60 texture ${tex80.w}x${tex80.h} exceeds ${MAX_BOARD_TEX_PX}`);
  assert.equal(Math.max(tex80.w, tex80.h), MAX_BOARD_TEX_PX);
  assert.ok(tex80.pxPerMm < 24);
  for (const preset of BOARD_PRESETS) {
    const tex = boardTextureSize(preset.size_mm[0], preset.size_mm[1]);
    assert.equal(tex.pxPerMm, 24, `preset ${preset.key} must stay at 24 px/mm`);
    assert.equal(tex.w, Math.round(preset.size_mm[0] * 24));
    assert.equal(tex.h, Math.round(preset.size_mm[1] * 24));
  }
}
console.log("geometry & labels ok");

// 2. Part ID generation
assert.equal(makePartId("ESP32 SuperMini", [], g7x9), "esp");
assert.equal(makePartId("OLED 0.96", [], g7x9), "oled");
assert.equal(makePartId("0.96in OLED", [], g7x9), "oled");
assert.equal(makePartId("R1", [], g7x9), "r1");
assert.equal(makePartId("R1", ["r1"], g7x9), "r2");
assert.equal(makePartId("ESP32 SuperMini", ["esp", "esp2"], g7x9), "esp3");
assert.equal(makePartId("a.b.c", [], g7x9).includes("."), false);
assert.equal(parseHoleId(b7x9, makePartId("01A", [], g7x9).toUpperCase()), null);
assert.equal(parseHoleId(b7x9, makePartId("14T", [], g7x9).toUpperCase()), null);
assert.equal(makePartId("constructor", [], g7x9), "part");
assert.equal(makePartId("__proto__", [], g7x9), "part");
assert.equal(makePartId("!!!", [], g7x9), "part");
assert.equal(nextBoardName(["Board 1", "Desk clock", "Board 3"]), "Board 2");
console.log("id making ok");

// 3. Pin name suffixes
assert.deepEqual(dedupePinNames(["GND", "VCC", "GND"]), ["GND", "VCC", "GND 2"]);
assert.deepEqual(dedupePinNames(["GND", "GND", "GND"]), ["GND", "GND 2", "GND 3"]);
assert.deepEqual(dedupePinNames(["GND", "GND 2", "GND"]), ["GND", "GND 2", "GND 3"]);
assert.deepEqual(dedupePinNames(["", "A", ""]), ["1", "A", "3"]);
console.log("name suffixes ok");

// 4. DIP counting & part builder / parser
const dip8 = onboardPinSlots(4, true, 3, false);
assert.deepEqual(
  dip8.map(s => [s.pinNum, s.dx, s.dy]),
  [
    [1, 0, 0], [2, 0, 1], [3, 0, 2], [4, 0, 3],
    [5, 3, 3], [6, 3, 2], [7, 3, 1], [8, 3, 0],
  ],
);
const dip8Table = onboardPinTableRows(4, true, 3, false);
assert.deepEqual(
  dip8Table.map(r => r.map(s => s.pinNum)),
  [[1, 8], [2, 7], [3, 6], [4, 5]],
);

const down8 = onboardPinSlots(4, true, 3, true);
assert.deepEqual(
  down8.map(s => [s.pinNum, s.dx, s.dy]),
  [
    [1, 0, 0], [2, 0, 1], [3, 0, 2], [4, 0, 3],
    [5, 3, 0], [6, 3, 1], [7, 3, 2], [8, 3, 3],
  ],
);

const builtDip = buildCustomPart({
  name: "NE555",
  where: "onboard",
  twoRows: true,
  pinsPerRow: 4,
  rowsApart: 3,
  bothDown: false,
  pinNames: ["GND", "TRIG", "OUT", "RST", "CTRL", "THR", "DIS", "VCC"],
  lengthMm: 9.8,
  widthMm: 6.4,
  heightMm: 4.5,
  onHeader: true,
  color: pickPartColor({}),
});
assert.equal(builtDip.kind, "onboard");
if (builtDip.kind === "onboard") {
  assert.equal(builtDip.w, 4);
  assert.equal(builtDip.h, 4);
  assert.deepEqual(partX(builtDip).size_mm, [6.4, 9.8, 4.5]);
  assert.equal(partX(builtDip).guess, undefined);
  assert.equal(builtDip.standoff_mm, 2.5);
  assert.deepEqual(builtDip.pins[0], [0, 0, "GND"]);
  assert.deepEqual(builtDip.pins[4], [3, 3, "CTRL"]);
  assert.deepEqual(builtDip.pins[7], [3, 0, "VCC"]);
}
const reparsed = parsePartForForm(builtDip);
assert.equal(reparsed.twoRows, true);
assert.equal(reparsed.pinsPerRow, 4);
assert.equal(reparsed.rowsApart, 3);
assert.equal(reparsed.bothDown, false);
assert.equal(reparsed.onHeader, true);
assert.equal(reparsed.widthMm, 6.4);
assert.equal(reparsed.lengthMm, 9.8);
assert.equal(reparsed.heightMm, 4.5);
assert.deepEqual(reparsed.pinNames, ["GND", "TRIG", "OUT", "RST", "CTRL", "THR", "DIS", "VCC"]);

// Guess flag when sizes omitted
const guessedPart = buildCustomPart({
  name: "Header",
  where: "onboard",
  twoRows: false,
  pinsPerRow: 3,
  rowsApart: 3,
  bothDown: false,
  pinNames: ["GND", "VCC", "GND"],
  lengthMm: null,
  widthMm: null,
  heightMm: null,
  onHeader: false,
});
assert.equal(partX(guessedPart).guess, true);
assert.equal(partX(guessedPart).size_mm, undefined);
if (guessedPart.kind === "onboard") {
  assert.deepEqual(guessedPart.pins.map(p => p[2]), ["GND", "VCC", "GND 2"]);
}
console.log("DIP counting & custom parts ok");

// 5. Project validation: good projects
const goodProject: Project = createProject({
  id: "proj_clock",
  name: "Desk clock",
  board: g7x9,
  parts: {
    u1: builtDip,
    btn: buildCustomPart({
      name: "Button",
      where: "offboard",
      twoRows: false,
      pinsPerRow: 2,
      rowsApart: 3,
      bothDown: false,
      pinNames: ["A", "B"],
      lengthMm: null,
      widthMm: null,
      heightMm: null,
      onHeader: false,
    }),
  },
  nets: { GND: ["u1.GND", "btn.A"] },
  layout: {
    placed: { u1: { side: "front", col: "02", row: "AE", rot: 0 } },
    wires: [{ id: "w1", a: "02AE", b: "btn.A", side: "back" }],
  },
});
assert.equal(validateProject(goodProject), null);

// Sample board exported as project also validates cleanly
const sampleSrc = readFileSync(new URL("../../public/boards/curator-radio.js", import.meta.url), "utf8");
const sampleExtras = JSON.parse(readFileSync(new URL("../../public/boards/curator-radio.3d.json", import.meta.url), "utf8"));
const sampleBoard = applyExtras(loadBoard(sampleSrc), sampleExtras);
const sampleProj = boardToProject(sampleBoard, { placed: sampleBoard.placed!, wires: sampleBoard.wires! }, { id: "sample_copy", name: "Sample radio" });
assert.equal(validateProject(sampleProj), null);

// 6. Project validation: 15+ bad projects
const clone = () => structuredClone(goodProject) as any;
const badCases: [string, unknown][] = [
  ["not-object", "hello"],
  ["wrong-format", { ...clone(), format: "other" }],
  ["wrong-version", { ...clone(), v: 2 }],
  ["bad-id-dot", { ...clone(), id: "bad.id" }],
  ["empty-name", { ...clone(), name: "   " }],
  ["overlong-name", { ...clone(), name: "x".repeat(200) }],
  ["bad-date", { ...clone(), updated: "not-a-date" }],
  ["cols-too-small", (() => { const p = clone(); p.board = makeBoardGeom(2, 10); return p; })()],
  ["rows-too-large", (() => { const p = clone(); p.board = makeBoardGeom(10, 81); return p; })()],
  ["negative-size-mm", (() => { const p = clone(); p.parts.u1.size_mm = [6, -1, 4]; return p; })()],
  ["nan-size-mm", (() => { const p = clone(); p.parts.u1.size_mm = [6, Number.NaN, 4]; return p; })()],
  ["inf-pitch", (() => { const p = clone(); p.board.pitch_mm = Number.POSITIVE_INFINITY; return p; })()],
  ["too-many-parts", (() => {
    const p = clone();
    for (let i = 0; i < 205; i++) p.parts[`p${i}`] = { label: `P${i}`, kind: "offboard", pins: ["1"] };
    return p;
  })()],
  ["too-many-wires", (() => {
    const p = clone();
    p.layout.wires = Array.from({ length: 2001 }, (_, i) => ({ id: `w${i}`, a: "01A", b: "02A", side: "back" }));
    return p;
  })()],
  ["proto-key", JSON.parse(`{"format":"perfboard-project","v":1,"id":"x","name":"x","updated":"2026-12-26T00:00:00Z","board":${JSON.stringify(g7x9)},"parts":{"__proto__":{"label":"bad","kind":"offboard","pins":["1"]}},"nets":{},"layout":{"placed":{},"wires":[]}}`)],
  ["nested-constructor-key", (() => { const p = clone(); p.nets.constructor = []; return p; })()],
  ["part-id-dot", (() => { const p = clone(); p.parts["a.b"] = { label: "Bad", kind: "offboard", pins: ["1"] }; return p; })()],
  ["part-id-is-hole", (() => { const p = clone(); p.parts["01A"] = { label: "Bad", kind: "offboard", pins: ["1"] }; return p; })()],
  ["duplicate-pin-name", (() => { const p = clone(); p.parts.u1.pins[1][2] = "GND"; return p; })()],
  ["net-unknown-pin", (() => { const p = clone(); p.nets.BAD = ["u1.NOPE", "btn.A"]; return p; })()],
  ["layout-pin-oob", (() => { const p = clone(); p.layout.placed.u1 = { side: "front", col: "26", row: "A", rot: 0 }; return p; })()],
];
assert.ok(badCases.length >= 15);
for (const [label, bad] of badCases) {
  const err = validateProject(bad);
  assert.ok(typeof err === "string" && err.length > 0, `expected validation error for ${label}, got ${err}`);
}
console.log(`project validation ok (${badCases.length} bad cases rejected)`);

// 7. Part edit impact, applyPartEdit, applyPartRemove
const shrunk = buildCustomPart({
  name: "NE555",
  where: "onboard",
  twoRows: true,
  pinsPerRow: 2,
  rowsApart: 3,
  bothDown: false,
  pinNames: ["TRIG", "OUT", "THR", "VCC"],
  lengthMm: null,
  widthMm: null,
  heightMm: null,
  onHeader: false,
});
const projWithWires: Project = {
  ...clone(),
  layout: {
    placed: { u1: { side: "front", col: "02", row: "AE", rot: 0 } },
    wires: [
      { id: "w1", a: "02AE", b: "btn.A", side: "back" }, // hole 02AE still exists (pin 1 renamed), wire kept
      { id: "w2", a: "02AB", b: "05AB", side: "back" },  // 02AB was row 3 (pin 4 RST, now gone!)
      { id: "w3", a: "05AE", b: "08AE", side: "back" },  // 05AE still exists (pin 4 VCC)
    ],
  },
};
const impact = editPartImpact(projWithWires, "u1", shrunk);
assert.ok(impact.removedPins.includes("GND"));
assert.ok(impact.removedPins.includes("RST"));
assert.deepEqual(impact.deletedWireIds, ["w2"]);
assert.deepEqual(impact.affectedNets, ["GND"]);
assert.equal(impact.unplacedBecauseOob, false);

const edited = applyPartEdit(projWithWires, "u1", shrunk);
assert.equal(edited.layout.wires.some(w => w.id === "w2"), false);
assert.equal(edited.layout.wires.some(w => w.id === "w1"), true);
assert.equal("GND" in edited.nets, false); // dropped because <2 pins left
assert.ok(edited.layout.placed.u1);

const removedOff = applyPartRemove(projWithWires, "btn");
assert.equal("btn" in removedOff.parts, false);
assert.equal(removedOff.layout.wires.some(w => w.id === "w1"), false); // offboard wire deleted
assert.equal(removedOff.layout.wires.some(w => w.id === "w2"), true);

const removedOn = applyPartRemove(projWithWires, "u1");
assert.equal("u1" in removedOn.parts, false);
assert.equal("u1" in removedOn.layout.placed, false);
assert.equal(removedOn.layout.wires.length, 3); // onboard wires stay on holes like unplacePart
// Shrinking a default-numbered DIP (1..8 -> 1..4) still flags wires ending on removed bottom holes even though "4" is reused
const numDip8 = buildCustomPart({
  name: "IC", where: "onboard", twoRows: true, pinsPerRow: 4, rowsApart: 3, bothDown: false,
  pinNames: ["1", "2", "3", "4", "5", "6", "7", "8"], lengthMm: null, widthMm: null, heightMm: null, onHeader: false,
});
const numDip4 = buildCustomPart({
  name: "IC", where: "onboard", twoRows: true, pinsPerRow: 2, rowsApart: 3, bothDown: false,
  pinNames: ["1", "2", "3", "4"], lengthMm: null, widthMm: null, heightMm: null, onHeader: false,
});
const numProj = createProject({
  id: "p_num", name: "Num", board: g7x9,
  parts: { ic: numDip8 },
  layout: {
    placed: { ic: { side: "front", col: "03", row: "AE", rot: 0 } },
    wires: [{ id: "w_bot", a: "03AB", b: "08AB", side: "back" }],
  },
});
assert.deepEqual(editPartImpact(numProj, "ic", numDip4).deletedWireIds, ["w_bot"]);
console.log("part edit & remove ok");

// Duplicate pin across connections: refused by validateProject, merged by repairDuplicateNetPins
{
  const p = structuredClone(projWithWires);
  p.nets = { A: ["u1.VCC", "u1.GND"], B: ["u1.GND", "btn.A"] };
  const err = validateProject(p);
  assert.ok(err && err.includes("u1.GND") && err.includes("A") && err.includes("B"), `expected duplicate pin error, got: ${err}`);

  const dupInSame = structuredClone(projWithWires);
  dupInSame.nets = { A: ["u1.VCC", "u1.VCC"] };
  assert.ok(validateProject(dupInSame)?.includes("u1.VCC"));

  const repaired = repairDuplicateNetPins(p);
  assert.ok(repaired, "repairDuplicateNetPins should merge overlapping nets");
  assert.equal(validateProject(repaired.project), null);
  assert.deepEqual(Object.keys(repaired.project.nets), ["A"]);
  assert.deepEqual(repaired.project.nets.A, ["u1.VCC", "u1.GND", "btn.A"]);
  assert.ok(repaired.notice.includes("Merged"));
  assert.equal(repairDuplicateNetPins(repaired.project), null, "already clean project returns null");

  // Also handles 3-way chain merge
  const chain = structuredClone(projWithWires);
  chain.nets = { N1: ["u1.VCC", "u1.GND"], N2: ["u1.GND", "u1.RST"], N3: ["u1.RST", "btn.A"] };
  const repChain = repairDuplicateNetPins(chain);
  assert.ok(repChain);
  assert.equal(validateProject(repChain.project), null);
  assert.deepEqual(repChain.project.nets.N1, ["u1.VCC", "u1.GND", "u1.RST", "btn.A"]);

  // Does not repair if another validation error is present
  const bad = structuredClone(p);
  bad.name = "";
  assert.equal(repairDuplicateNetPins(bad), null);
}
console.log("duplicate net pin validation & repair ok");

// Project code field & 200 KB limit & part.check flag
{
  const p = createProject({
    id: "code_1",
    name: "Code test",
    board: makeBoardGeom(14, 20),
    parts: {
      rgb: { label: "RGB LED", kind: "onboard", w: 4, h: 1, pins: [[0, 0, "RA"], [1, 0, "K"], [2, 0, "GA"], [3, 0, "BA"]], check: true },
    },
    code: { name: "blink.ino", text: "void setup(){} void loop(){}" },
  });
  assert.equal(validateProject(p), null);
  assert.equal(validateProjectCode({ name: "ok.ino", text: "a".repeat(MAX_CODE_BYTES) }), null);
  assert.notEqual(validateProjectCode({ name: "big.ino", text: "a".repeat(MAX_CODE_BYTES + 1) }), null);
  assert.notEqual(validateProject({ ...p, code: { name: "big.ino", text: "a".repeat(MAX_CODE_BYTES + 1) } }), null);
  assert.notEqual(validateProject({ ...p, code: { name: "", text: "" } }), null);
  assert.notEqual(validateProject({ ...p, code: { name: "x.ino", text: "hi", extra: 1 } }), null);
  const old = structuredClone(p);
  delete old.code;
  assert.equal(validateProject(old), null);

  // Firmware metadata validation on load and import
  const fwProj = createProject({
    id: "fw_1",
    name: "ESP board",
    board: makeBoardGeom(14, 20),
    code: {
      name: "firmware.bin",
      text: "",
      firmware: { chip: "esp32s3", size: 1120000, parts: ["bootloader.bin", "partitions.bin", "firmware.bin"] },
    },
  });
  assert.equal(validateProject(fwProj), null);
  assert.deepEqual(fwProj.code?.firmware, {
    chip: "esp32s3",
    size: 1120000,
    parts: ["bootloader.bin", "partitions.bin", "firmware.bin"],
  });
  // Rejects non-empty text, bad chip, bad size, empty/invalid parts, or extra keys (like bytes)
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "bytes-here", firmware: { chip: "esp32c3", size: 1024, parts: ["fw.bin"] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "BAD CHIP!", size: 1024, parts: ["fw.bin"] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 0, parts: ["fw.bin"] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 17 * 1024 * 1024, parts: ["fw.bin"] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 1024.5, parts: ["fw.bin"] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 1024, parts: [] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 1024, parts: [""] } }), null);
  assert.notEqual(validateProjectCode({ name: "fw.bin", text: "", firmware: { chip: "esp32c3", size: 1024, parts: ["fw.bin"], bytes: [1, 2] } }), null);
  assert.notEqual(validateProject({ ...fwProj, code: { name: "fw.bin", text: "", firmware: { chip: "", size: 1024, parts: ["fw.bin"] } } }), null);

  // codePrev validation & export rule
  const withTextPrev = createProject({ ...p, codePrev: { name: "old.ino", text: "void setup(){} void loop(){}" } });
  assert.equal(validateProject(withTextPrev), null);
  assert.equal(exportProject(withTextPrev).codePrev?.name, "old.ino");
  const withFwPrev = createProject({ ...p, codePrev: fwProj.code });
  assert.equal(validateProject(withFwPrev), null);
  assert.equal(exportProject(withFwPrev).codePrev, undefined);
  assert.deepEqual(exportProject(fwProj).code?.firmware, fwProj.code?.firmware);
  assert.notEqual(validateProject({ ...p, codePrev: { name: "", text: "" } }), null);
  assert.notEqual(validateProject({ ...p, codePrev: { name: "x.ino", text: "hi", extra: 1 } }), null);
  assert.notEqual(validateProject({ ...p, codePrev: { name: "fw.bin", text: "bad", firmware: { chip: "esp32s3", size: 1024, parts: ["fw.bin"] } } }), null);
}
console.log("project code & 200 KB limit + firmware metadata ok");

// pads_of validation & padsOwner helper
{
  const mk = (parts: Project["parts"]) => createProject({ id: "pads_1", name: "Pads", board: makeBoardGeom(14, 20), parts });
  const u1 = { label: "ESP", kind: "onboard" as const, w: 1, h: 2, pins: [[0, 0, "GND"], [0, 1, "IO5"]] as [number, number, string][] };
  const valid = mk({ u1, bp: { label: "Back pads", kind: "offboard", pins: ["IO14", "IO35"], pads_of: "u1" } });
  assert.equal(validateProject(valid), null);
  assert.equal(padsOwner(toBoard(valid), "bp"), "u1");
  assert.equal(padsOwner(toBoard(valid), "u1"), null);
  assert.notEqual(validateProject(mk({ u1, bp: { label: "Back pads", kind: "offboard", pins: ["IO14"], pads_of: "nope" } })), null);
  assert.notEqual(validateProject(mk({ bp: { label: "Back pads", kind: "offboard", pins: ["IO14"], pads_of: "bp" } })), null);
  const chain = mk({
    u1,
    bp1: { label: "Pads 1", kind: "offboard", pins: ["IO14"], pads_of: "u1" },
    bp2: { label: "Pads 2", kind: "offboard", pins: ["IO35"], pads_of: "bp1" },
  });
  assert.notEqual(validateProject(chain), null);
  assert.equal(padsOwner(toBoard(chain), "bp2"), null);

  // padsLayoutMm: unplaced -> null; placed front/back -> pads on owner's outer face farthest from pin 1; glued owner -> follows glued body
  const amp = {
    label: "Amplifier", kind: "onboard" as const, w: 4, h: 1,
    pins: [[0, 0, "Vin"], [1, 0, "GND"], [2, 0, "BCLK"], [3, 0, "DIN"]] as [number, number, string][],
    size_mm: [19.4, 17.8, 8.5] as [number, number, number],
    pin1_at_mm: [-3.81, -6.36] as [number, number],
  };
  const bPads = toBoard(mk({
    amp,
    ampout: { label: "Speaker terminals", kind: "offboard", pins: ["+", "-"], pads_of: "amp" },
    spk: { label: "Speaker", kind: "offboard", pins: ["1", "2"], size_mm: [20, 20, 5], glued: { side: "back", at: "07J" } } as any,
    spkpads: { label: "Speaker pads", kind: "offboard", pins: ["A", "B"], pads_of: "spk" },
  }));
  assert.equal(padsLayoutMm(bPads, { placed: {}, wires: [] }, "ampout"), null, "unplaced owner draws no pads");
  const layFront = { placed: { amp: { side: "front" as const, col: "05", row: "G", rot: 0 } }, wires: [] };
  const pf = padsLayoutMm(bPads, layFront, "ampout")!;
  const obf = bodyBoxMm(bPads, "amp", layFront.placed.amp);
  assert.ok(pf && pf.side === "front" && Math.abs(pf.z - obf.z1) < 1e-6);
  assert.equal(pf.pads.length, 2);
  assert.ok(pf.pads.every(p => p.y > obf.cy), "pads lie on edge farthest from pin 1");
  const layBack = { placed: { amp: { side: "back" as const, col: "05", row: "G", rot: 270 } }, wires: [] };
  const pb = padsLayoutMm(bPads, layBack, "ampout")!;
  const obb = bodyBoxMm(bPads, "amp", layBack.placed.amp);
  assert.ok(pb && pb.side === "back" && Math.abs(pb.z - obb.z0) < 1e-6);
  const pg = padsLayoutMm(bPads, { placed: {}, wires: [] }, "spkpads")!;
  assert.ok(pg && pg.side === "back" && pg.z < -6 && pg.pads.length === 2);
}
console.log("pads_of validation & layout ok");

// URL launch parameter parser
{
  assert.deepEqual(parseLaunchParams("?example=weather-clock&stage=try"), {
    p: null, board: null, example: "weather-clock", stage: "try", run: false,
  });
  assert.deepEqual(parseLaunchParams("?example=pocket-arcade&stage=TRY&run=1"), {
    p: null, board: null, example: "pocket-arcade", stage: "try", run: true,
  });
  assert.deepEqual(parseLaunchParams("?p=b_abc&stage=nope&run=0"), {
    p: "b_abc", board: null, example: null, stage: null, run: false,
  });
  assert.deepEqual(parseLaunchParams(""), {
    p: null, board: null, example: null, stage: null, run: false,
  });
}
console.log("launch params parser ok");

// setBoardPlated pure helper
{
  const g0 = makeBoardGeom(14, 20, [40, 60]);
  g0.pads = "front";
  const gOn = setBoardPlated(g0, true);
  assert.equal(g0.plated, undefined, "original geom not mutated");
  assert.equal(g0.pads, "front", "original pads not mutated");
  assert.equal(gOn.pads, "both");
  assert.equal(gOn.plated, true);
  const gOff = setBoardPlated(gOn, false);
  assert.equal(gOff.plated, undefined);
  assert.equal(gOff.pads, "both");
}
console.log("setBoardPlated ok");

// Part 3D model validation
{
  const goodPbm = readFileSync(new URL("../../public/models/connector-pinheader-2-54mm-pinheader-1x02-p2-54mm-vertical.pbm", import.meta.url));
  const goodB64 = bytesToBase64(new Uint8Array(goodPbm.buffer, goodPbm.byteOffset, goodPbm.byteLength));
  const base = createProject({
    id: "b_model1",
    name: "Model test",
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      j1: {
        label: "Header",
        kind: "onboard",
        w: 1,
        h: 2,
        pins: [[0, 0, "1"], [0, 1, "2"]],
        model: { name: "header.step", pbm: goodB64, offset: [0, 0, 3], rotate: [0, 0, 0] },
      },
    },
  });
  assert.equal(validateProject(base), null, "valid model must pass validation");

  // Old files without model still pass
  const withoutModel = structuredClone(base);
  delete withoutModel.parts.j1.model;
  assert.equal(validateProject(withoutModel), null);

  // Bad base64 rejected
  const badB64 = structuredClone(base);
  badB64.parts.j1.model!.pbm = "not*valid!base64";
  assert.ok(validateProject(badB64), "malformed base64 must be rejected");

  // Over 250 KB cap rejected
  const overCap = structuredClone(base);
  overCap.parts.j1.model!.pbm = bytesToBase64(new Uint8Array(MAX_PBM_BYTES + 4));
  assert.ok(validateProject(overCap), "over-cap model must be rejected");

  // Wrong header (not PBM1) rejected
  const wrongHdr = structuredClone(base);
  const fake = new Uint8Array(64);
  fake.set([0x50, 0x42, 0x4d, 0x39]);
  wrongHdr.parts.j1.model!.pbm = bytesToBase64(fake);
  assert.ok(validateProject(wrongHdr), "non-PBM1 header must be rejected");

  // Non-finite offset / rotate rejected
  const badOff = structuredClone(base);
  badOff.parts.j1.model!.offset = [0, Number.NaN, 0];
  assert.ok(validateProject(badOff), "NaN offset must be rejected");
  const badRot = structuredClone(base);
  badRot.parts.j1.model!.rotate = [0, 0, Number.POSITIVE_INFINITY];
  assert.ok(validateProject(badRot), "Infinity rotate must be rejected");
}
console.log("part model validation ok");

// Firmware export embed & import strip round-trip
{
  const fwProj = createProject({
    id: "b_fwround",
    name: "Arcade",
    board: makeBoardGeom(14, 20, [40, 60]),
    code: { name: "arcade.bin", text: "", firmware: { chip: "esp32s3", size: 12, parts: ["boot.bin", "app.bin"] } },
  });
  const bootBytes = new Uint8Array([0xe9, 0x00, 0x02, 0x10]);
  const appBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);

  // Export embeds data as base64 on code.firmware.parts[i].data without mutating stored project
  const exported = exportProject(fwProj, [{ name: "boot.bin", bytes: bootBytes }, { name: "app.bin", bytes: appBytes }]);
  assert.equal(validateProject(exported), null, "exported project with embedded firmware must validate");
  assert.deepEqual(fwProj.code?.firmware?.parts, ["boot.bin", "app.bin"], "original project must stay stripped");
  assert.equal(typeof (exported.code?.firmware?.parts[0] as { data?: string }).data, "string");

  // Import strips bytes back out and recovers exact bytes
  const stripped = stripEmbeddedFirmware(exported);
  assert.ok(stripped.files && stripped.files.length === 2);
  assert.equal(stripped.files[0].name, "boot.bin");
  assert.deepEqual(stripped.files[0].bytes, bootBytes);
  assert.equal(stripped.files[1].name, "app.bin");
  assert.deepEqual(stripped.files[1].bytes, appBytes);
  assert.deepEqual(stripped.project.code?.firmware?.parts, ["boot.bin", "app.bin"]);
  assert.equal(validateProject(stripped.project), null);

  // Old export without data still imports cleanly
  const oldExport = exportProject(fwProj);
  assert.equal(validateProject(oldExport), null);
  const oldStrip = stripEmbeddedFirmware(oldExport);
  assert.equal(oldStrip.files, null);
  assert.deepEqual(oldStrip.project.code?.firmware?.parts, ["boot.bin", "app.bin"]);

  // Over 16 MB embedded firmware rejected
  const hugePart = "A".repeat(Math.ceil((MAX_FIRMWARE_BYTES + 3) / 3) * 4);
  const hugeProj = structuredClone(fwProj);
  hugeProj.code!.firmware!.parts = [{ name: "huge.bin", data: hugePart }];
  assert.ok(validateProject(hugeProj), "over-16MB embedded firmware must be rejected");
}
console.log("firmware embed/strip round-trip ok");
