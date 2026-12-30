import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyze, problems } from "./access.ts";
import { loadBoard } from "./board.ts";
import {
  addPinsToNet,
  connectPins,
  createNetFromPins,
  isGroundName,
  isSupplyName,
  mergeNets,
  mergePrompt,
  removeNet,
  removePin,
  renameNet,
} from "./connect.ts";
import { applyExtras } from "./extras.ts";
import { buildCustomPart, createProject, makeBoardGeom, toBoard } from "./project.ts";
import type { Board, Layout } from "./types.ts";

// 1. Naming table
{
  // Ground aliases (case-insensitive)
  for (const g of ["GND", "gnd", "G", "g", "VSS", "vss", "-"]) {
    const r = connectPins({}, `a.${g}`, "b.1");
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.net, "GND", `ground alias ${g}`);
  }
  // Ground beats supply
  {
    const r = connectPins({}, "a.3V3", "b.GND");
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.net, "GND");
  }
  // Supply table (case-insensitive, 3.3V -> 3V3)
  const supplyCases: [string, string][] = [
    ["3V3", "3V3"],
    ["3.3V", "3V3"],
    ["3.3v", "3V3"],
    ["+3.3V", "3V3"],
    ["5V", "5V"],
    ["5v", "5V"],
    ["5.0V", "5V"],
    ["VCC", "VCC"],
    ["vcc", "VCC"],
    ["VDD", "VCC"],
    ["VIN", "VIN"],
    ["vin", "VIN"],
    ["BAT", "BAT"],
    ["bat", "BAT"],
    ["VBAT", "BAT"],
  ];
  for (const [pin, expected] of supplyCases) {
    const r = connectPins({}, "r1.1", `mcu.${pin}`);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.net, expected, `supply alias ${pin}`);
  }
  // Telling pin name: letters beat plain numbers; signal names beat numbered IO
  {
    const r1 = connectPins({}, "r1.1", "oled.SCL");
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.net, "SCL");

    const r2 = connectPins({}, "r1.2", "esp.IO9");
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.net, "IO9");

    const r3 = connectPins({}, "esp.IO9", "oled.SCL");
    assert.equal(r3.ok, true);
    if (r3.ok) assert.equal(r3.net, "SCL");
  }
  // Uniqueness with " 2", " 3"
  {
    let nets: Record<string, string[]> = {};
    const r1 = connectPins(nets, "a.SCL", "b.1");
    assert.equal(r1.ok, true);
    if (r1.ok) { assert.equal(r1.net, "SCL"); nets = r1.nets; }

    const r2 = connectPins(nets, "c.SCL", "d.1");
    assert.equal(r2.ok, true);
    if (r2.ok) { assert.equal(r2.net, "SCL 2"); nets = r2.nets; }

    const r3 = connectPins(nets, "e.scl", "f.1");
    assert.equal(r3.ok, true);
    if (r3.ok) { assert.equal(r3.net, "scl 3"); nets = r3.nets; }
  }
  // Number-only pin names: name after the parts instead of "1"
  {
    const r1 = connectPins({}, "slide.1", "j1.2");
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.net, "slide to j1");

    // Second connection between the same two parts gets a unique suffix; existing connection keeps its name
    const existing = { "1": ["r1.1", "r2.2"], "slide to j1": ["slide.1", "j1.2"] };
    const r2 = connectPins(existing, "slide.3", "j1.4");
    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.net, "slide to j1 2");
      assert.deepEqual(r2.nets["1"], ["r1.1", "r2.2"]);
    }

    // Adding a number-only pin to an existing connection keeps the existing name
    const r3 = connectPins(existing, "r1.1", "j1.5");
    assert.equal(r3.ok, true);
    if (r3.ok) assert.equal(r3.net, "1");
  }
  // Prototype-key pin name is never used raw as a net name
  {
    const r = connectPins({}, "a.constructor", "b.__proto__");
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.net, "Connection");
  }
}
console.log("naming table ok");

// 2. Every branch of connectPins
{
  // Same pin refused
  const self = connectPins({}, "esp.IO9", "esp.IO9");
  assert.equal(self.ok, false);
  if (!self.ok) assert.equal(self.reason, "same-pin");

  // Neither in a net -> new
  const c1 = connectPins({}, "esp.GND", "r1.1");
  assert.equal(c1.ok, true);
  assert.ok(c1.ok && c1.created && c1.net === "GND");
  assert.deepEqual(c1.nets.GND, ["esp.GND", "r1.1"]);

  // Pin a in net, b not -> b joins
  const c2 = connectPins(c1.nets, "esp.GND", "led.2");
  assert.equal(c2.ok, true);
  assert.ok(c2.ok && !c2.created && c2.net === "GND");
  assert.deepEqual(c2.nets.GND, ["esp.GND", "r1.1", "led.2"]);

  // Pin b in net, a not -> a joins
  const c3 = connectPins(c2.nets, "oled.G", "led.2");
  assert.equal(c3.ok, true);
  assert.ok(c3.ok && !c3.created && c3.net === "GND");
  assert.deepEqual(c3.nets.GND, ["esp.GND", "r1.1", "led.2", "oled.G"]);

  // Both in same net -> Already connected.
  const same = connectPins(c3.nets, "esp.GND", "oled.G");
  assert.equal(same.ok, false);
  if (!same.ok) {
    assert.equal(same.reason, "already-connected");
    assert.equal(same.message, "Already connected.");
  }

  // Two different nets -> needs-merge
  const c4 = connectPins(c3.nets, "esp.3V3", "oled.VCC");
  assert.equal(c4.ok, true);
  assert.ok(c4.ok && c4.net === "3V3");

  const m = connectPins(c4.nets, "esp.GND", "esp.3V3");
  assert.equal(m.ok, false);
  if (!m.ok) {
    assert.equal(m.reason, "needs-merge");
    if (m.reason === "needs-merge") {
      assert.equal(m.aNet, "GND");
      assert.equal(m.bNet, "3V3");
    }
  }
}
console.log("connectPins branches ok");

// 3. mergeNets & mergePrompt
{
  const nets = { GND: ["a.GND", "b.G"], "3V3": ["a.3V3", "b.VCC"], SCL: ["a.SCL", "b.SCL"] };

  // Normal merge
  const pNormal = mergePrompt("SCL", "3V3");
  assert.equal(pNormal.shortRisk, false);
  assert.equal(pNormal.text, "This joins SCL and 3V3. Make them one?");
  assert.equal(pNormal.confirmLabel, "Join them");
  assert.equal(pNormal.cancelLabel, "Cancel");

  // Ground + supply short warning (both orders put supply before ground)
  const pShort1 = mergePrompt("GND", "3V3");
  assert.equal(pShort1.shortRisk, true);
  assert.equal(pShort1.text, "This would short 3V3 to GND.");
  assert.equal(pShort1.confirmLabel, "Join anyway");
  assert.equal(pShort1.cancelLabel, "Cancel");

  const pShort2 = mergePrompt("5V", "VSS");
  assert.equal(pShort2.shortRisk, true);
  assert.equal(pShort2.text, "This would short 5V to VSS.");
  assert.equal(isGroundName("GND 2"), true);
  assert.equal(isSupplyName("3.3V"), true);
  assert.equal(isSupplyName("GND"), false);

  const merged = mergeNets(nets, "SCL", "3V3");
  assert.deepEqual(merged.SCL, ["a.SCL", "b.SCL", "a.3V3", "b.VCC"]);
  assert.equal("3V3" in merged, false);
  assert.deepEqual(merged.GND, ["a.GND", "b.G"]);
}
console.log("merge ok");

// 4. removePin, removeNet, renameNet, prototype names
{
  const nets = { GND: ["a.GND", "b.G", "c.1"], SCL: ["a.SCL", "b.SCL"] };

  // removePin leaves >= 2 -> stays
  const after1 = removePin(nets, "GND", "c.1");
  assert.deepEqual(after1.GND, ["a.GND", "b.G"]);

  // removePin leaves 1 -> connection removed
  const after2 = removePin(after1, "GND", "b.G");
  assert.equal("GND" in after2, false);
  assert.deepEqual(after2.SCL, ["a.SCL", "b.SCL"]);

  // removeNet
  const afterRm = removeNet(nets, "SCL");
  assert.equal("SCL" in afterRm, false);
  assert.deepEqual(afterRm.GND, ["a.GND", "b.G", "c.1"]);

  // renameNet valid + trimmed
  const rn1 = renameNet(nets, "SCL", "  I2C clock  ");
  assert.equal(rn1.ok, true);
  if (rn1.ok) {
    assert.equal(rn1.name, "I2C clock");
    assert.deepEqual(rn1.nets["I2C clock"], ["a.SCL", "b.SCL"]);
    assert.equal("SCL" in rn1.nets, false);
  }

  // Case-only self-rename allowed
  const rnCase = renameNet(nets, "SCL", "scl");
  assert.equal(rnCase.ok, true);
  if (rnCase.ok) assert.equal(rnCase.name, "scl");

  // Duplicate rejected (exact and case-insensitive)
  assert.equal(renameNet(nets, "SCL", "GND").ok, false);
  assert.equal(renameNet(nets, "SCL", "gnd").ok, false);

  // Empty rejected
  assert.equal(renameNet(nets, "SCL", "   ").ok, false);

  // Max 40 characters
  const exact40 = "a".repeat(40);
  const tooLong = "a".repeat(41);
  assert.equal(renameNet(nets, "SCL", exact40).ok, true);
  assert.equal(renameNet(nets, "SCL", tooLong).ok, false);

  // Prototype keys rejected
  for (const bad of ["__proto__", "constructor", "prototype"]) {
    assert.equal(renameNet(nets, "SCL", bad).ok, false, `proto key ${bad} rejected`);
  }
}
console.log("remove & rename ok");

// 5. Checker project flag on vs off (sample results unchanged)
{
  const r1 = buildCustomPart({
    name: "Resistor 1", where: "onboard", twoRows: false, pinsPerRow: 2, rowsApart: 1, bothDown: false,
    pinNames: ["1", "2"], widthMm: null, lengthMm: null, heightMm: null, onHeader: false, color: "#1b1f24",
  });
  const led = buildCustomPart({
    name: "LED", where: "onboard", twoRows: false, pinsPerRow: 2, rowsApart: 1, bothDown: false,
    pinNames: ["1", "2"], widthMm: null, lengthMm: null, heightMm: null, onHeader: false, color: "#26204a",
  });
  const esp = buildCustomPart({
    name: "ESP", where: "onboard", twoRows: false, pinsPerRow: 3, rowsApart: 1, bothDown: false,
    pinNames: ["GND", "3V3", "IO9"], widthMm: null, lengthMm: null, heightMm: null, onHeader: false, color: "#1d3b53",
  });

  const proj = createProject({
    id: "p-test",
    name: "Test",
    board: makeBoardGeom(14, 20),
    parts: { r1, led, esp },
    nets: { GND: ["esp.GND", "r1.2"], "3V3": ["esp.3V3", "led.1"] },
    layout: {
      placed: {
        esp: { side: "front", col: "02", row: "J", rot: 0, pin1_checked: "2026-12-26" }, // GND=02J, 3V3=02I, IO9=02H
        r1: { side: "front", col: "06", row: "J", rot: 0, pin1_checked: "2026-12-26" },  // 1=06J, 2=06I
        led: { side: "front", col: "10", row: "J", rot: 0, pin1_checked: "2026-12-26" }, // 1=10J, 2=10I
      },
      wires: [],
    },
  });

  // Case A: r1.1 (06J, unnetted) wired to GND (02J) on back face
  const layA: Layout = {
    placed: proj.layout.placed,
    wires: [{ id: "w1", a: "02J", b: "06J", side: "back" }],
  };
  const projBoard = toBoard(proj);
  assert.equal(projBoard.project, true);
  const anProjA = analyze(projBoard, layA);
  assert.equal(anProjA.problems.filter(p => p.level === "error").length, 0, "no blocking error on project");
  const noteA = anProjA.problems.find(p => p.code === "unplanned-pin");
  assert.ok(noteA, "unplanned-pin warn emitted");
  assert.equal(noteA.level, "warn");
  assert.equal(noteA.text, "r1.1 is wired to GND but is not in your connections. Add it, or remove the wire.");
  assert.deepEqual(noteA.addNet, { net: "GND", pins: ["r1.1"] });
  assert.equal(anProjA.netStatus.find(n => n.net === "GND")!.state, "open", "GND not marked short");

  // Applying "Add it" adds r1.1 to GND and clears the note
  const netsAfterA = addPinsToNet(projBoard.nets, noteA.addNet!.net!, noteA.addNet!.pins);
  assert.ok(netsAfterA.GND.includes("r1.1"));
  const anProjA2 = analyze({ ...projBoard, nets: netsAfterA }, layA);
  assert.equal(anProjA2.problems.some(p => p.code === "unplanned-pin"), false);

  // Same board with project flag OFF -> ERROR unused-pin (existing behavior)
  const nonProjBoard: Board = { ...projBoard, project: false };
  const anOffA = analyze(nonProjBoard, layA);
  const errOff = anOffA.problems.find(p => p.code === "unused-pin");
  assert.ok(errOff, "unused-pin error when flag off");
  assert.equal(errOff.level, "error");
  assert.equal(anOffA.netStatus.find(n => n.net === "GND")!.state, "short");

  // Case B: two unnetted pins wired together (r1.1 at 06J and led.2 at 10I)
  const layB: Layout = {
    placed: proj.layout.placed,
    wires: [{ id: "w2", a: "06J", b: "10I", side: "back" }],
  };
  const anProjB = analyze(projBoard, layB);
  assert.equal(anProjB.problems.filter(p => p.level === "error").length, 0, "does not block building");
  const notesB = anProjB.problems.filter(p => p.code === "unplanned-pin");
  assert.equal(notesB.length, 1, "once per group");
  assert.equal(notesB[0].level, "warn");
  assert.equal(notesB[0].text, "led.2 and r1.1 are wired together but not in your connections.");
  assert.deepEqual(notesB[0].addNet, { net: null, pins: ["led.2", "r1.1"] });

  // Applying "Add it" creates a new connection named after the parts and clears the note
  const created = createNetFromPins(projBoard.nets, notesB[0].addNet!.pins);
  assert.equal(created.net, "led to r1");
  const anProjB2 = analyze({ ...projBoard, nets: created.nets }, layB);
  assert.equal(anProjB2.problems.some(p => p.code === "unplanned-pin"), false);
  assert.equal(anProjB2.netStatus.find(n => n.net === created.net)!.state, "ok");

  // Flag OFF -> no unplanned-pin note for two unnetted pins
  const anOffB = analyze(nonProjBoard, layB);
  assert.equal(anOffB.problems.some(p => p.code === "unplanned-pin"), false);

  // Case C: wiring two different connections (GND 02J to 3V3 02I) stays an ERROR on projects too
  const layShort: Layout = {
    placed: proj.layout.placed,
    wires: [{ id: "ws", a: "02J", b: "02I", side: "back" }],
  };
  const anShort = analyze(projBoard, layShort);
  const shortErr = anShort.problems.find(p => p.code === "net-short");
  assert.ok(shortErr && shortErr.level === "error", "net-short stays error on projects");

  // Sample board untouched (flag defaults off)
  const sampleRaw = loadBoard(readFileSync("public/boards/curator-radio.js", "utf8"));
  const sampleExtras = JSON.parse(readFileSync("public/boards/curator-radio.3d.json", "utf8"));
  const sampleBoard = applyExtras(sampleRaw, sampleExtras);
  assert.equal(Boolean(sampleBoard.project), false);
  const sampleLayout = JSON.parse(readFileSync("examples/curator-radio.rev2-corrected.layout.json", "utf8"));
  const sampleProbs = problems(sampleBoard, sampleLayout);
  assert.equal(sampleProbs.filter(p => p.level === "error").length, 0);
  assert.equal(sampleProbs.some(p => p.code === "unplanned-pin"), false);
}
console.log("checker project flag ok");
