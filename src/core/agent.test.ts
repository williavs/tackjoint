// The agent API from an empty project to a wired board, and the answers it gives when a name is wrong.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentError, DESCRIBE, parseTokens, nearest, run, runBatch } from "./agent.ts";
import { packPbm } from "./pbm.ts";
import { boardSvg } from "./picture.ts";
import type { Project } from "./project.ts";
import { loadCatalogNode } from "../sim/nodeLoad.ts";

const shelf = JSON.parse(fs.readFileSync(new URL("../../public/shelf.json", import.meta.url), "utf8"));
const cat = loadCatalogNode();
const env = { shelf, cat };
let project: Project | null = null;
const go = (line: string) => {
  const { pos: [verb, ...args], flags } = parseTokens(line.split(" "));
  const out = run(verb, args, flags, project, env);
  if (out.project) project = out.project;
  return out.reply as any;
};
const refused = (line: string, code: string): AgentError => {
  const before = JSON.stringify(project);
  try { go(line); } catch (e) {
    assert.ok(e instanceof AgentError, `${line}: threw ${e}`);
    assert.equal(e.code, code, line);
    assert.equal(JSON.stringify(project), before, `${line}: a refused request must change nothing`);
    return e;
  }
  throw new Error(`${line}: should have been refused with ${code}`);
};

// 1. the worked example in describe really ends in a finished board (file name and try/code are the shell's part)
for (const line of DESCRIBE.example) {
  const words = line.replace(/ night\.perfboard\.json/, "").replace(/'Night light'/, "Night").split(" ");
  if (["try", "code", "parts"].includes(words[0])) continue;
  assert.equal(go(words.join(" ")).ok, true, line);
}
let chk = go("check").check;
assert.equal(chk.done, true, `the describe example must end done: ${JSON.stringify(chk)}`);
assert.equal(chk.connections.joined, 3);

// 2. wrong names are refused with the valid or nearest ones, and nothing changes
assert.ok(refused("add kc-led-5mm", "unknown-shelf-part").choices!.includes("kc-led-d5-0mm"));
assert.deepEqual(refused("connect X u1.D99 r1.1", "unknown-pin").choices!.slice(0, 2), ["u1.D1/TX", "u1.D0/RX"]);
assert.ok(refused("place nope auto", "unknown-part").choices!.includes("u1"));
assert.deepEqual(refused("place r1 99Z", "unknown-hole").choices, ["01X", "18A"]);
assert.deepEqual(refused("connect OTHER u1.D3 led1.K", "pin-in-other-connection").choices, ["LED_DRIVE"]);
assert.deepEqual(refused("disconnect NOPE", "unknown-connection").choices!.sort(), ["GND", "LED_DRIVE", "LED_MID"]);
refused("place r1 01X --rot 45", "bad-rot");
refused("frobnicate", "unknown-verb");

// 3. show names every pin's hole; steps gives a solder order; remove takes connections and wires with it
const shown = go("show");
assert.equal(shown.parts.u1.pins.D3, `${shown.parts.u1.at.slice(0, 2)}${shown.board.rowLabels[shown.board.rowLabels.indexOf(shown.parts.u1.at.slice(2)) + 5]}`);
assert.ok(go("steps").steps.length >= 3);
assert.equal(go("check --all").check.warnings.length, go("check").check.warnings.total);
assert.equal(go("remove r1").check.connections.total, 1, "only GND is left when the resistor goes");
assert.equal(go("show").wires.every((w: any) => w.from && w.to), true);

// 4. search finds real parts by plain words, common ones first
const found = go("parts push button");
assert.ok(found.found >= 1 && found.parts[0].pins.length >= 2, JSON.stringify(found.parts[0]));
assert.deepEqual(nearest("resistor", ["kc-r-axial", "resistor-pack", "led"]), ["resistor-pack"]);

// 5. a part that is not on the shelf: two rows of pins facing each other
project = null;
go("new --board 4x6");
const mic = go("custom Mic --pins L,WS,SCK --pins2 SD,VDD,GND --apart 4 --size 14,14,4");
assert.deepEqual(mic.pins.find((x: any) => x.pin === "SD"), { pin: "SD", across: 4, down: 0 });
const micAt = go(`place ${mic.part} auto`);
assert.equal(micAt.check.warnings.kinds["body-overhang"], undefined, "auto keeps the body on the board");

// 6. hand wires, and plated holes: a wire on the other face of a pin's hole is an error on a plain board, a joint on a plated one
for (const plated of [false, true]) {
  project = null;
  go(`new --board 4x6${plated ? " --plated" : ""}`);
  go("add kc-led-d5-0mm --raised 3"); go("add kc-r-axial-din0207-l6-3m --raised 3");
  go("connect N led1.A r1.1"); go("place led1 03C"); go("place r1 03H");
  const linked = go("link led1.A r1.1 --side front"); // both parts sit on the front, so their joints are on the back
  assert.equal(linked.check.errors.some((e: any) => e.code === "wire-wrong-face"), !plated, `plated=${plated}`);
  assert.equal(linked.check.connections.joined, plated ? 1 : 0, `plated=${plated}: joined`);
  assert.equal(go(`unlink ${linked.wire}`).check.connections.joined, 0);
}
refused("unlink nope", "unknown-wire");

// 6b. a glued part: a body on the board with its pins on leads; may hang over the edge, covers what is under it
{
  project = null;
  go("new --board 4x6");
  go("add kc-led-d5-0mm"); go("add pw-speaker-8r --id spk --offboard");
  go("place led1 03C");
  refused("glue led1 05F", "in-holes");
  refused("glue spk ZZ9", "unknown-hole");
  refused("unglue spk", "not-glued");
  const edge = go("glue spk 01A --side back");   // centre on the corner hole: the body hangs over two edges
  assert.equal(edge.check.warnings.kinds["body-overhang"], undefined, "a glued part may hang over the edge");
  assert.deepEqual(go("show").parts.spk.glued, { side: "back", at: "01A" });
  const over = go("glue spk 03C --side back");   // the back is where led1's joints are: they must be soldered first
  assert.ok(over.check.warnings.kinds["solder-first"], "a glued part covers the joints under it");
  assert.equal(over.check.errors.length, 0, JSON.stringify(over.check.errors));
  const steps = go("steps").steps.map((s: any) => s.title ?? s.text);
  assert.ok(steps.findIndex((t: string) => /Glue/.test(t)) > steps.findIndex((t: string) => /Fit/.test(t)), `glue comes after fitting: ${steps.join(" | ")}`);
  const hit = go("glue spk 03C --side front --lift 0");   // flat on top of the LED body
  assert.ok(hit.check.errors.some((e: any) => e.code === "body-overlap"), "glued bodies collide like any other");
  assert.equal(go("unglue spk").check.errors.length, 0);
  const auto = go("glue spk auto");
  assert.equal(auto.check.errors.length, 0);
  assert.equal(auto.glued.side, "back", "auto tries the back first");
}

// 6c. pads_of on off-board parts: round trip and the three errors
{
  project = null;
  go("new --board 4x6");
  go("add real-esp32-s3-supermini-hw747 --id u1");
  refused("custom Pads --pins IO14 --pads-of u1", "not-offboard");
  refused("custom Pads --pins IO14 --offboard --pads-of nope", "unknown-part");
  const bp = go("custom BackPads --id bp --pins IO14,IO35 --offboard --pads-of u1");
  assert.equal(bp.pads_of, "u1");
  assert.equal(go("show").parts.bp.pads_of, "u1");
  assert.ok(DESCRIBE.verbs.custom.includes("--pads-of"));
  refused("custom MorePads --pins IO36 --offboard --pads-of bp", "pads-chain");
}

// 7. a part that does not fit is refused, not squeezed in
project = null;
go("new --cols 3 --rows 3");
go("add fz-arduino-nano3-fix");
refused("place u1 auto", "no-room");

// 8. batch, --quiet, parts without file, simulated/body/covers, picture glued, amp note, board --plated, steps cutList, describe length
{
  // parts works with no project file and returns simulated + body
  const noFile = run("parts", ["ssd1306"], {}, null, env).reply as any;
  assert.ok(noFile.found >= 1);
  const oledRow = noFile.parts.find((x: any) => x.id === "pw-ssd1306-i2c-gnd-vcc");
  assert.equal(oledRow.simulated, true);
  assert.equal(oledRow.simNote, undefined);
  assert.equal(oledRow.controls, undefined);
  assert.deepEqual(oledRow.body, { cols: 12, rows: 11, from: [-4, 0] });
  const ampRow = (run("parts", ["max98357a"], {}, null, env).reply as any).parts.find((x: any) => x.id === "af-adafruit-max98357a");
  assert.equal(ampRow.simulated, true);
  assert.equal(ampRow.simNote, "sound-only");
  const pwAmpRow = (run("parts", ["max98357"], {}, null, env).reply as any).parts.find((x: any) => x.id === "pw-adafruit-max98357");
  assert.equal(pwAmpRow.simulated, true);
  assert.equal(pwAmpRow.simNote, "sound-only");
  const ec11Row = (run("parts", ["ec11"], {}, null, env).reply as any).parts.find((x: any) => x.id === "pw-ec11-encoder");
  assert.equal(ec11Row.simulated, false);
  assert.equal(ec11Row.simNote, undefined);
  const ky040Row = (run("parts", ["ky-040"], {}, null, env).reply as any).parts.find((x: any) => x.id === "pw-ky-040-encoder");
  assert.equal(ky040Row.simulated, false);
  const btnRow = (run("parts", ["kc-sw-push-6mm"], {}, null, env).reply as any).parts.find((x: any) => x.id === "kc-sw-push-6mm");
  assert.equal(btnRow.simulated, true);
  assert.deepEqual(btnRow.controls, ["press"]);
  const potRow = (run("parts", ["rv09"], {}, null, env).reply as any).parts.find((x: any) => x.id === "pw-rv09-pot");
  assert.equal(potRow.simulated, true);
  assert.deepEqual(potRow.controls, ["turn"]);
  const bmeRow = (run("parts", ["pw-bme280"], {}, null, env).reply as any).parts.find((x: any) => x.id === "pw-bme280");
  assert.equal(bmeRow.simulated, true);
  assert.deepEqual(bmeRow.controls, ["slide"]);
  assert.ok((run("parts", [], {}, null, env).reply as any).parts.length >= 1, "parts with no query lists common parts");

  // new & show plated + rowLabels (no rows_), board --plated on|off, --quiet, covers, amp note
  project = null;
  const made = go("new --board 4x6");
  assert.equal(made.board.plated, false);
  assert.ok(Array.isArray(made.board.rowLabels) && made.board.rows_ === undefined);
  assert.equal(go("show").board.plated, false);
  const ampAdded = go("add af-adafruit-max98357a --id amp");
  assert.ok(ampAdded.note.includes("--pads-of amp"), ampAdded.note);
  const ledQuiet = go("add kc-led-d5-0mm --id led1 --raised 3 --quiet");
  assert.equal(ledQuiet.note, undefined);
  assert.equal(typeof ledQuiet.check.connections.open, "number");
  assert.equal(ledQuiet.check.warnings.kinds, undefined);
  go("add kc-r-axial-din0207-l6-3m --id r1 --raised 3");
  const pl = go("place led1 03C");
  assert.match(pl.covers, /^03[A-T]-04[A-T]$/);
  const sh = go("show");
  assert.equal(sh.parts.led1.simulated, true);
  assert.equal(sh.parts.led1.simNote, undefined);
  assert.equal(sh.parts.amp.simulated, true);
  assert.equal(sh.parts.amp.simNote, "sound-only");
  assert.deepEqual(sh.parts.led1.body, { cols: 2, rows: 3, from: [0, -1] });
  assert.equal(sh.parts.led1.covers, pl.covers);
  go("place r1 03H");
  go("connect N led1.A r1.1");
  const badLink = go("link led1.A r1.1 --side front");
  assert.ok(badLink.check.errors.some((e: any) => e.code === "wire-wrong-face"));
  const plOn = go("board --plated on");
  assert.equal(plOn.board.plated, true);
  assert.equal(plOn.check.errors.length, 0);
  assert.equal(go("show").board.plated, true);
  const plOff = go("board --plated off");
  assert.equal(plOff.board.plated, false);
  assert.ok(plOff.check.errors.some((e: any) => e.code === "wire-wrong-face"));

  // picture shows glued parts on their own face (dashed, expanded bounds) and not the other face
  go("add pw-speaker-8r --id spk --offboard");
  go("glue spk 01A --side back");
  const svgBack = boardSvg(project!, "back"), svgFront = boardSvg(project!, "front");
  assert.ok(svgBack.includes(">spk</text>") && svgBack.includes('stroke-dasharray="6 4"'));
  assert.ok(!svgFront.includes(">spk</text>"), "glued part must not appear on opposite face");

  // steps cutList combines threaded two-face wire into ONE piece with 6 mm allowance counted once
  project = null;
  go("new --board 4x6");
  go("add kc-led-d5-0mm --id led1");
  go("place led1 03C --side front");
  go("link 03C 06C --side back");   // 3 * 2.54 = 7.62 mm
  go("link 06C 06F --side front");  // 3 * 2.54 = 7.62 mm (thread through 06C)
  const st = go("steps");
  assert.ok(st.steps.some((s: any) => s.text.includes("One piece of wire does this step")));
  assert.equal(st.cutList.length, 1, `expected 1 combined cut item, got ${JSON.stringify(st.cutList)}`);
  assert.equal(st.cutList[0].through, "06C");
  assert.equal(st.cutList[0].length_mm, Math.ceil(7.62 + 7.62 + 1.6 + 6 - 1e-9)); // 23 mm, not 14+14=28

  // batch: success, quoting, comments, refused verbs, and failedAt with partial file state
  const base = run("new", [], { board: "4x6" }, null, env).project!;
  const okBatch = runBatch([
    "# setup",
    "",
    'add kc-led-d5-0mm --id led1 --label "Main LED"',
    "add kc-r-axial-din0207-l6-3m --id r1 --value 330",
    "connect LED_A led1.A r1.1",
  ], base, env, { quiet: true });
  assert.equal(okBatch.reply.ok, true);
  assert.equal(okBatch.reply.applied, 3);
  assert.deepEqual(okBatch.reply.results, [
    { verb: "add", id: "led1", ok: true },
    { verb: "add", id: "r1", ok: true },
    { verb: "connect", net: "LED_A", ok: true },
  ]);
  assert.equal(okBatch.project!.parts.led1.label, "Main LED");
  assert.equal(typeof (okBatch.reply.check as any).connections.open, "number");

  for (const badVerb of ["describe", "parts led", "show", "try", "picture a.svg", "steps", "code --starter"]) {
    const ref = runBatch([badVerb], base, env);
    assert.equal(ref.reply.ok, false);
    assert.equal((ref.reply.error as any).code, "batch-refused", badVerb);
  }

  // CLI end-to-end: batch --from partial failure leaves file at last good command, parts with no file, describe <= 6200
  const cli = new URL("../../tools/perfboard.ts", import.meta.url).pathname;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-agent-"));
  const projPath = path.join(dir, "t.perfboard.json"), cmdPath = path.join(dir, "cmds.txt");
  const runCli = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const descOut = runCli(["describe"]);
  assert.ok(descOut.length <= 6200, `describe too long: ${descOut.length}`);
  assert.ok(DESCRIBE.verbs.custom.includes("--id"));
  assert.ok(DESCRIBE.verbs.try.includes("ssd1306") && DESCRIBE.verbs.try.includes(".bin"));
  const partsCli = JSON.parse(runCli(["parts", "ssd1306"]));
  assert.equal(partsCli.ok, true);
  assert.ok(partsCli.parts.some((x: any) => x.simulated === true));

  // CLI try on ESP32 with no code or .ino text returns clean JSON errors (no stack trace)
  const espProj = path.join(dir, "esp.perfboard.json"), inoPath = path.join(dir, "blink.ino");
  runCli(["new", espProj, "--board", "5x7"]);
  runCli(["add", espProj, "real-esp32-s3-supermini-hw747", "--id", "u1"]);
  runCli(["place", espProj, "u1", "auto"]);
  const runCliFail = (args: string[]) => {
    try { runCli(args); throw new Error(`expected failure for ${args.join(" ")}`); }
    catch (e: any) {
      assert.equal(e.status, 1, `expected exit 1, got ${e.status}; stderr=${e.stderr}`);
      assert.ok(!String(e.stderr ?? "").includes("    at "), `unexpected stack trace: ${e.stderr}`);
      return JSON.parse(e.stdout);
    }
  };
  const noCodeErr = runCliFail(["try", espProj]);
  assert.equal(noCodeErr.ok, false);
  assert.equal(noCodeErr.error.code, "no-code");
  assert.match(noCodeErr.error.message, /code/i);
  fs.writeFileSync(inoPath, "void setup() {}\nvoid loop() {}\n");
  runCli(["code", espProj, inoPath]);
  const inoErr = runCliFail(["try", espProj]);
  assert.equal(inoErr.ok, false);
  assert.equal(inoErr.error.code, "needs-firmware");
  assert.match(inoErr.error.message, /--firmware app\.bin/);
  runCli(["new", projPath, "--board", "4x6"]);
  fs.writeFileSync(cmdPath, "# two good then one bad\nadd kc-led-d5-0mm --id led1\nadd kc-r-axial-din0207-l6-3m --id r1\nadd no-such-part\n");
  let failJson: any = null;
  try { runCli(["batch", projPath, "--from", cmdPath]); } catch (e: any) { failJson = JSON.parse(e.stdout); }
  assert.equal(failJson.ok, false);
  assert.equal(failJson.failedAt, 4);
  assert.equal(failJson.applied, 2);
  assert.equal(failJson.error.code, "unknown-shelf-part");
  const saved = JSON.parse(fs.readFileSync(projPath, "utf8"));
  assert.deepEqual(Object.keys(saved.parts).sort(), ["led1", "r1"]);

  // Item 4: parts search shares picker synonyms (both positional and --find)
  const knobRes = JSON.parse(runCli(["parts", "--find", "knob"]));
  assert.equal(knobRes.ok, true);
  assert.ok(knobRes.parts.some((x: any) => x.kind === "potentiometer"), `parts --find knob must return potentiometers: ${JSON.stringify(knobRes.parts)}`);
  const capRes = JSON.parse(runCli(["parts", "--find", "cap"]));
  assert.equal(capRes.ok, true);
  assert.ok(capRes.parts.some((x: any) => x.kind === "capacitor"), `parts --find cap must return capacitors: ${JSON.stringify(capRes.parts)}`);
  const neoRes = JSON.parse(runCli(["parts", "neopixel"]));
  assert.ok(neoRes.parts.some((x: any) => x.id === "pw-ws2812b-strip"), "parts neopixel must find pw-ws2812b-strip");

  // Item 2 & 3: try --set drives pots (0..1) and sensors (natural unit & 0..1), reports control ranges and beeper tones
  const seqFile = new URL("../../public/examples/step-sequencer/step-sequencer.perfboard.json", import.meta.url).pathname;
  const setPot = JSON.parse(runCli(["try", seqFile, "--seconds", "0.5", "--set", "knob=0.1"]));
  assert.equal(setPot.ok, true);
  assert.ok(setPot.pinVolts["u1.GP26"] > 0.2 && setPot.pinVolts["u1.GP26"] < 0.5, `knob=0.1 wiper volts ${setPot.pinVolts["u1.GP26"]}`);
  assert.deepEqual(setPot.canPress.find((c: any) => c.id === "knob")?.range, [0, 1]);
  assert.ok(Array.isArray(setPot.parts.bz?.tones) && setPot.parts.bz.tones.length >= 1, `expected tones history: ${JSON.stringify(setPot.parts.bz)}`);
  const wcFile = new URL("../../public/examples/weather-clock/weather-clock.perfboard.json", import.meta.url).pathname;
  const setSens = JSON.parse(runCli(["try", wcFile, "--seconds", "0.3", "--set", "bme.temp=32,ldr=0.1"]));
  assert.equal(setSens.ok, true);
  const tempCtl = setSens.canPress.find((c: any) => c.id === "bme:temperature");
  assert.ok(Array.isArray(tempCtl?.range) && tempCtl.unit === "°C", `expected sensor range+unit: ${JSON.stringify(tempCtl)}`);
  const badSet = runCliFail(["try", seqFile, "--seconds", "0.1", "--set", "knob=2"]);
  assert.equal(badSet.error.code, "bad-value");
}

// 9. wire keeps hand links (m1, m2, ...) unless --redo-all, and never loses joined nets or adds errors
{
  assert.ok(DESCRIBE.verbs.wire.includes("--redo-all"), "DESCRIBE must document --redo-all");
  project = null;
  go("new --board 5x7 --plated");
  go("add kc-led-d5-0mm --id led1");
  go("add kc-r-axial-din0207-l6-3m --id r1 --value 330");
  go("add kc-r-axial-din0207-l6-3m --id r2 --value 330");
  go("connect A led1.A r1.1");
  go("connect B r1.2 r2.1");
  go("connect C r2.2 led1.K");
  go("place led1 03C");
  go("place r1 03H");
  go("place r2 08H");
  const hand = go("link led1.A r1.1 --side back");
  assert.equal(hand.wire, "m1");
  // wire keeps m1 and routes around it
  const w1 = go("wire");
  assert.equal(w1.check.connections.joined, 3);
  assert.equal(w1.check.errors.length, 0);
  assert.ok(project!.layout.wires.some(w => w.id === "m1"), "wire must keep hand link m1");
  // running wire again on already-wired board keeps m1 and does not lose joined connections
  const w2 = go("wire");
  assert.equal(w2.check.connections.joined, 3);
  assert.equal(w2.check.errors.length, 0);
  assert.ok(project!.layout.wires.some(w => w.id === "m1"), "second wire run must keep hand link m1");
  // --redo-all replaces hand links too
  const w3 = go("wire --redo-all");
  assert.equal(w3.check.connections.joined, 3);
  assert.equal(w3.check.errors.length, 0);
  assert.ok(!project!.layout.wires.some(w => w.id === "m1"), "--redo-all must replace hand link m1");

  // When a file already has wires and the router cannot improve (e.g. remaining net blocked), wire keeps what was there and says so
  project = null;
  go("new --board 7x9 --plated");
  const wcSetup = fs.readFileSync(new URL("../../public/examples/weather-clock/setup.txt", import.meta.url), "utf8")
    .replace("af-adafruit-ds3231-stemm", "pw-ds3231")
    .replace(/ --raised 2\.5/g, " --raised 0");
  project = runBatch(wcSetup.split("\n"), project!, env).project!;
  const wc1 = go("wire");
  const beforeJoined = wc1.check.connections.joined;
  const beforeErrors = wc1.check.errors.length;
  const beforeWires = JSON.stringify(project!.layout.wires);
  assert.ok(beforeJoined > 0, `expected some joined nets on flat weather clock, got ${beforeJoined}`);
  // Calling wire again must NOT throw away work, must NOT return fewer joined or more errors
  const wc2 = go("wire");
  assert.equal(wc2.ok, true, "second wire run on partially routed board must succeed");
  assert.ok(wc2.check.connections.joined >= beforeJoined, `joined dropped: ${wc2.check.connections.joined} < ${beforeJoined}`);
  assert.ok(wc2.check.errors.length <= beforeErrors, `errors grew: ${wc2.check.errors.length} > ${beforeErrors}`);

  // Weather-clock returns only complete 10/10 plans (the old broken 8/10 plan 3 was removed):
  // plan 3 does not exist, and every returned plan joins all 10 nets
  project = JSON.parse(fs.readFileSync(new URL("../../public/examples/weather-clock/weather-clock.perfboard.json", import.meta.url), "utf8"));
  assert.equal(go("check").check.connections.joined, 10);
  const fullWires = JSON.stringify(project!.layout.wires);
  assert.throws(() => go("wire --plan 3"), (e: any) => e.code === "no-such-plan");
  assert.equal(JSON.stringify(project!.layout.wires), fullWires);
  const rewired = go("wire --redo-all");
  assert.equal(rewired.ok, true);
  assert.equal(rewired.plans.length, 2, `expected 2 complete plans on weather-clock, got ${rewired.plans.length}`);
  for (const pl of rewired.plans) assert.equal(pl.joined, "10/10", `plan ${pl.plan} must join every net: ${pl.joined}`);
  assert.equal(rewired.check.connections.joined, 10);

  // Item 2: place auto --side back avoids covering front solder joints & overhanging when a clean spot exists
  project = null;
  go("new --board 7x9 --plated");
  const wcNoRtc = wcSetup.split("\n").filter(l => !/^place (rtc|rldr|rbar)\b/.test(l)).join("\n");
  project = runBatch(wcNoRtc.split("\n"), project!, env).project!;
  (project!.parts.rtc as any).standoff_mm = 2.5;
  const rtcAuto = go("place rtc auto --side back");
  assert.equal(rtcAuto.check.errors.length, 0, "place auto --side back must not add errors");
  assert.equal(rtcAuto.check.warnings.kinds["body-overhang"], undefined, "place auto --side back must not overhang board edge");
  assert.equal(rtcAuto.check.warnings.kinds["solder-first"], undefined, "place auto --side back must not cover front solder joints when a clean spot exists");

  // Item 2: shelf entries marked "(on a header)" default to 2.5 mm header lift; --raised 0 overrides it
  project = null;
  go("new --board 7x9");
  go("add pw-max7219-matrix --id m1");
  assert.equal((project!.parts.m1 as any).standoff_mm, 2.5, "on-a-header shelf part must get 2.5 mm standoff by default");
  go("add pw-max7219-matrix --id m2 --raised 0");
  assert.equal((project!.parts.m2 as any).standoff_mm, 0, "--raised 0 must override default header lift");

  // Item 3: wire --fix <wireId> repairs a wire-wrong-face wire in one command while keeping other hand links
  project = null;
  go("new --board 4x6");
  go("add kc-r-axial-din0207-l6-3m --id r1");
  go("add kc-r-axial-din0207-l6-3m --id r2");
  go("connect A r1.1 r2.1");
  go("connect B r1.2 r2.2");
  go("place r1 03C --side front");
  go("place r2 08H --side back");
  const bad = go("link r1.1 r2.1 --side back");
  assert.equal(bad.wire, "m1");
  const wwf = bad.check.errors.find((e: any) => e.code === "wire-wrong-face");
  assert.ok(wwf, "expected wire-wrong-face on unplated board");
  assert.match(wwf.text, /--fix m1/, "wire-wrong-face hint must mention --fix m1");
  // Add a second valid hand link on B via a spare hole (m2 + m3) and verify --fix m1 keeps them
  const keep1 = go("link r1.2 05F --side back");
  const keep2 = go("link 05F r2.2 --side front");
  const fixed = go("wire --fix m1");
  assert.equal(fixed.check.errors.length, 0, "wire --fix m1 must clear wire-wrong-face error");
  assert.equal(fixed.check.connections.joined, 2, "wire --fix m1 must join net A");
  assert.ok(!project!.layout.wires.some(w => w.id === "m1"), "broken wire m1 must be replaced");
  assert.ok(project!.layout.wires.some(w => w.id === keep1.wire), "other hand link m2 must be kept");
  assert.ok(project!.layout.wires.some(w => w.id === keep2.wire), "other hand link m3 must be kept");

  // Item 3 & 4b: DESCRIBE mentions --fix, --set, tones and ESP32 merged/split firmware files, and stays under 6,400 bytes
  const desc = run("describe", [], {}, null, env).reply as any;
  assert.match(desc.verbs.wire, /--fix/);
  assert.match(desc.verbs.try, /--set/);
  assert.match(desc.verbs.try, /tones/);
  assert.match(desc.verbs.try, /merged/i);
  assert.match(desc.verbs.try, /bootloader/i);

  // Item 5: show reports facing (usb edge + display upright); place warns when display is not upright
  const looks = JSON.parse(fs.readFileSync(new URL("../../public/looks/index.json", import.meta.url), "utf8"));
  const envLooks = { ...env, looks };
  const seqProj = JSON.parse(fs.readFileSync(new URL("../../public/examples/step-sequencer/step-sequencer.perfboard.json", import.meta.url), "utf8"));
  const seqShow = run("show", [], {}, seqProj, envLooks).reply as any;
  assert.equal(seqShow.parts.u1.facing?.usb, "left edge");
  assert.equal(seqShow.parts.oled.facing?.upright, true);
  assert.equal(seqShow.parts.bpm.facing?.upright, true);
  const faceProj = run("new", [], { board: "7x9" }, null, envLooks).project!;
  let fp = run("add", ["pw-rpi-pico"], { id: "pico" }, faceProj, envLooks).project!;
  fp = run("add", ["fz-arduino-nano3-fix"], { id: "nano" }, fp, envLooks).project!;
  fp = run("add", ["pw-tm1637-display"], { id: "seg" }, fp, envLooks).project!;
  fp = run("place", ["pico", "02AA"], { side: "front", rot: "0" }, fp, envLooks).project!;
  fp = run("place", ["nano", "12AA"], { side: "front", rot: "0" }, fp, envLooks).project!;
  const badRot = run("place", ["seg", "20Z"], { side: "front", rot: "0" }, fp, envLooks);
  assert.match(String(badRot.reply.hint ?? ""), /--rot 270/, `expected upright hint on rot 0: ${JSON.stringify(badRot.reply)}`);
  const faceShow = run("show", [], {}, badRot.project!, envLooks).reply as any;
  assert.equal(faceShow.parts.pico.facing?.usb, "back edge");
  assert.equal(faceShow.parts.nano.facing?.usb, "front edge");
  assert.equal(faceShow.parts.seg.facing?.upright, false);
  const goodRot = run("place", ["seg", "18E"], { side: "front", rot: "270" }, badRot.project!, envLooks);
  assert.equal(goodRot.reply.hint, undefined, "upright display place must not emit hint");
  assert.equal((run("show", [], {}, goodRot.project!, envLooks).reply as any).parts.seg.facing?.upright, true);

  // model verb via CLI on the committed fixture + body-overlap check with a bigger model
  const mCli = new URL("../../tools/perfboard.ts", import.meta.url).pathname;
  const mDir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-agent-model-"));
  const runModelCli = (args: string[]) => execFileSync(process.execPath, [mCli, ...args], { encoding: "utf8" });
  const modelProjFile = path.join(mDir, "model.perfboard.json");
  const fixtureStep = path.resolve(new URL("./fixtures/PinHeader_1x02_P2.54mm_Vertical.step", import.meta.url).pathname);
  const modelIdx = JSON.parse(fs.readFileSync(new URL("../../public/models/index.json", import.meta.url), "utf8")) as {
    models: Record<string, { file: string; bytes: number; triangles: number; bbox: number[] }>;
  };
  const fixEntry = Object.entries(modelIdx.models).find(([u]) => decodeURIComponent(u).includes("PinHeader_1x02_P2.54mm_Vertical.step"))![1];
  const fixExpected = [
    Math.round((fixEntry.bbox[3] - fixEntry.bbox[0]) * 1000) / 1000,
    Math.round((fixEntry.bbox[4] - fixEntry.bbox[1]) * 1000) / 1000,
    Math.round((fixEntry.bbox[5] - fixEntry.bbox[2]) * 1000) / 1000,
  ];
  runModelCli(["new", modelProjFile, "--board", "4x6"]);
  runModelCli(["add", modelProjFile, "kc-1x02-p2-54mm-vertical", "--id", "j1"]);
  runModelCli(["add", modelProjFile, "kc-r-axial-din0207-l6-3m", "--id", "r1"]);
  runModelCli(["place", modelProjFile, "j1", "05J"]);
  const j1Before = JSON.parse(fs.readFileSync(modelProjFile, "utf8")).parts.j1;
  const r1Before = JSON.parse(fs.readFileSync(modelProjFile, "utf8")).parts.r1;
  const mRes = JSON.parse(runModelCli(["model", modelProjFile, "j1", fixtureStep]));
  assert.equal(mRes.ok, true);
  assert.equal(mRes.model.fit, "origin");
  assert.deepEqual(mRes.model.offset, [0, 0, 0]);
  assert.ok(Math.abs(mRes.model.below_board_mm - 3) < 0.05);
  assert.equal(mRes.model.triangles, fixEntry.triangles);
  assert.equal(mRes.model.bytes, fixEntry.bytes);
  assert.ok(Math.abs(mRes.model.size_mm[0] - fixExpected[0]) < 0.02);
  assert.ok(Math.abs(mRes.model.size_mm[1] - fixExpected[1]) < 0.02);
  assert.ok(Math.abs(mRes.model.size_mm[2] - 8.54) < 0.05);

  // --fit centre overrides to centred-on-pins, lifting leads above board
  const mCentre = JSON.parse(runModelCli(["model", modelProjFile, "j1", "--fit", "centre"]));
  assert.equal(mCentre.ok, true);
  assert.equal(mCentre.model.fit, "centre");
  assert.equal(mCentre.model.below_board_mm, 0);
  assert.ok(Math.abs(mCentre.model.size_mm[2] - fixExpected[2]) < 0.02);

  // --turn x swaps Y and Z and falls back to centre; --move nudges after auto-fit
  const mTurn = JSON.parse(runModelCli(["model", modelProjFile, "j1", fixtureStep, "--turn", "x", "--move", "1,-0.5,0"]));
  assert.equal(mTurn.ok, true);
  assert.equal(mTurn.model.fit, "centre");
  assert.equal(mTurn.model.below_board_mm, 0);
  assert.ok(Math.abs(mTurn.model.size_mm[1] - fixExpected[2]) < 0.02);
  assert.ok(Math.abs(mTurn.model.size_mm[2] - fixExpected[1]) < 0.02);
  assert.deepEqual(mTurn.model.rotate, [90, 0, 0]);

  // show lists model metadata without base64
  const mShowRaw = runModelCli(["show", modelProjFile]);
  const mShow = JSON.parse(mShowRaw);
  assert.equal(mShow.parts.j1.model?.name, "PinHeader_1x02_P2.54mm_Vertical.step");
  assert.equal(mShow.parts.j1.model?.bytes, fixEntry.bytes);
  assert.equal(mShow.parts.j1.model?.fit, "centre");
  assert.equal("pbm" in mShow.parts.j1.model, false);
  assert.equal(mShowRaw.includes("UEJNMQ"), false, "show must never include base64 PBM1");

  // --clear removes model and restores exact original part JSON (even after re-attaching)
  const mClr = JSON.parse(runModelCli(["model", modelProjFile, "j1", "--clear"]));
  assert.equal(mClr.ok, true);
  assert.equal(JSON.parse(runModelCli(["show", modelProjFile])).parts.j1.model, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(modelProjFile, "utf8")).parts.j1, j1Before);
  runModelCli(["model", modelProjFile, "r1", fixtureStep]);
  runModelCli(["model", modelProjFile, "r1", "--clear"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(modelProjFile, "utf8")).parts.r1, r1Before);
  runModelCli(["model", modelProjFile, "r1", fixtureStep]);
  runModelCli(["model", modelProjFile, "r1", fixtureStep, "--turn", "x"]);
  runModelCli(["model", modelProjFile, "r1", "--clear"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(modelProjFile, "utf8")).parts.r1, r1Before);

  // Check uses the real fitted body size: a big model next to another part reports body-overlap
  let bigP = run("new", [], { board: "4x6" }, null, env).project!;
  bigP = run("add", ["kc-1x02-p2-54mm-vertical"], { id: "a" }, bigP, env).project!;
  bigP = run("add", ["kc-1x02-p2-54mm-vertical"], { id: "b" }, bigP, env).project!;
  bigP = run("place", ["a", "04J"], { side: "front", rot: "0" }, bigP, env).project!;
  bigP = run("place", ["b", "07J"], { side: "front", rot: "0" }, bigP, env).project!;
  assert.equal((run("check", [], {}, bigP, env).reply.check as any).errors.some((e: any) => e.code === "body-overlap"), false);
  const bigBox = packPbm({
    pos: new Float32Array([0, 0, 0, 20, 0, 0, 20, 20, 0, 0, 20, 5]),
    idx: new Uint16Array([0, 1, 2, 0, 2, 3]),
    color: new Float32Array(12).fill(0.5),
    triangles: 2,
  });
  const bigOut = run("model", ["a"], {}, bigP, { ...env, bakedModel: { name: "big.step", pbm: bigBox, triangles: 2 } });
  assert.equal((bigOut.reply.check as any).errors.some((e: any) => e.code === "body-overlap"), true, "big attached model must trigger body-overlap");

  // Portrait-header LCD (pw-lcd-1602-i2c) faces upright at rot 270, matching 3D Try view
  let lcdP = run("new", [], { cols: "40", rows: "30" }, null, env).project!;
  lcdP = run("add", ["pw-lcd-1602-i2c"], { id: "lcd" }, lcdP, env).project!;
  const badLcd = run("place", ["lcd", "20P"], { side: "front", rot: "0" }, lcdP, env);
  assert.match(String(badLcd.reply.hint ?? ""), /--rot 270/);
  assert.equal((run("show", [], {}, badLcd.project!, env).reply as any).parts.lcd.facing?.upright, false);
  const goodLcd = run("place", ["lcd", "20P"], { side: "front", rot: "270" }, badLcd.project!, env);
  assert.equal(goodLcd.reply.hint, undefined);
  assert.equal((run("show", [], {}, goodLcd.project!, env).reply as any).parts.lcd.facing?.upright, true);
}

console.log("agent api ok");
