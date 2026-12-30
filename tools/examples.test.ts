// The showcase examples in public/examples: each board file is valid and finished, and each one visibly does what its README says when run.
// Run: node tools/examples.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { validateProject } from "../src/core/project.ts";

const root = path.resolve(import.meta.dirname, "..");
const dir = path.join(root, "public/examples");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "examples-test-"));
const t0 = Date.now();

const cli = (...args: string[]) => {
  const out = execFileSync("node", ["tools/perfboard.ts", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  return JSON.parse(out);
};

/** RGBA pixels of a PNG written by tools/perfboard.ts (8-bit RGBA, filter 0 on every row). */
function readPng(file: string) {
  const buf = fs.readFileSync(file);
  let at = 8, w = 0, h = 0;
  const idat: Buffer[] = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), type = buf.toString("ascii", at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); }
    if (type === "IDAT") idat.push(data);
    at += len + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    assert.equal(raw[y * (w * 4 + 1)], 0, `${file}: unexpected PNG row filter`);
    raw.copy(px, y * w * 4, y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1));
  }
  const at_ = (x: number, y: number) => px.subarray((y * w + x) * 4, (y * w + x) * 4 + 3);
  const bright = (min = 160) => { let n = 0; for (let k = 0; k < px.length; k += 4) if (px[k] > min || px[k + 1] > min || px[k + 2] > min) n++; return n; };
  return { w, h, px, at: at_, bright };
}

interface Entry { slug: string; title: string; blurb: string; board: string; file: string; code: "micropython" | "arduino" | "firmware"; firmware?: string; firmwareName?: string; press?: string[] }
const index: Entry[] = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
assert.deepEqual(index.map(e => e.slug).sort(), ["launch-console", "message-marquee", "pocket-arcade", "reaction-timer", "step-sequencer", "synth-workstation", "weather-clock"]);

// 1. every board file is valid, finished and solderable: all placed, all joined, no errors
for (const e of index) {
  assert.ok(e.blurb.length <= 90, `${e.slug}: blurb over 90 characters`);
  const file = path.join(dir, e.file);
  const bad = validateProject(JSON.parse(fs.readFileSync(file, "utf8")));
  assert.equal(bad, null, `${e.slug}: ${bad}`);
  const { check } = cli("check", file);
  assert.equal(check.done, true, `${e.slug}: not done ${JSON.stringify(check)}`);
  assert.equal(check.errors.length, 0, `${e.slug}: errors ${JSON.stringify(check.errors)}`);
  assert.equal(check.unplaced.length, 0, `${e.slug}: unplaced`);
  assert.equal(check.connections.open.length, 0, `${e.slug}: open connections`);
  assert.equal(check.connections.joined, check.connections.total);
  if (e.firmware) assert.ok(fs.existsSync(path.join(dir, e.firmware)), `${e.slug}: firmware missing`);
  console.log(`PASS ${e.slug}: valid, done, ${check.connections.joined}/${check.connections.total} joined, 0 errors`);
}

const run = (slug: string, name: string, ...args: string[]) => {
  const e = index.find(x => x.slug === slug)!;
  const screen = path.join(tmp, `${slug}-${name}.png`);
  const r = cli("try", path.join(dir, e.file), ...args, "--screen", screen,
    ...(e.firmware ? ["--firmware", path.join(dir, e.firmware), "--sound", path.join(tmp, `${slug}-${name}.wav`)] : []));
  assert.equal(r.ok, true, `${slug} ${name}: ${JSON.stringify(r.error)}`);
  assert.equal(r.crashed, undefined, `${slug} ${name}: crashed ${JSON.stringify(r.crashed)}`);
  assert.deepEqual(r.faults, [], `${slug} ${name}: faults ${JSON.stringify(r.faults)}`);
  return { r, png: (part = "") => readPng(part ? screen.replace(/\.png$/, `-${part}.png`) : screen) };
};
const same = (a: { px: Buffer }, b: { px: Buffer }) => a.px.equals(b.px);

// 2. pocket arcade: title screen (breathing LED), A starts the game (solid LED) with sound, the pad moves the player, A again phases
{
  const title = run("pocket-arcade", "title", "--seconds", "2");
  assert.ok(title.png().bright() > 1500, `arcade title: ${title.png().bright()} bright pixels`);
  assert.equal(title.r.sound.heard, true, "arcade: the start tune is heard through amplifier and speaker");

  const game = run("pocket-arcade", "game", "--seconds", "2.5", "--press", "btnA@0.5-0.7");
  assert.equal(game.r.sound.heard, true);
  assert.ok(game.r.sound.rms > 0.02, `arcade: sound rms ${game.r.sound.rms}`);
  assert.ok(!same(title.png(), game.png()), "arcade: A must leave the title screen");
  assert.ok(game.png().bright() > 150, "arcade: the game field is drawn");

  const moved = run("pocket-arcade", "moved", "--seconds", "2.5", "--press", "btnA@0.5-0.7,right@1.2-1.6");
  assert.ok(!same(game.png(), moved.png()), "arcade: holding right (a resistor-ladder pad button) must move the player");

  const phase = run("pocket-arcade", "phase", "--seconds", "2.5", "--press", "btnA@0.5-0.7,btnA@1.5-1.7");
  assert.ok(!same(game.png(), phase.png()), "arcade: A during play must activate phase and update the display");
  assert.ok(title.r.parts.led.led.mA > 0.2 && title.r.parts.led.led.mA < 2.5, `arcade: status light breathing on title ${JSON.stringify(title.r.parts.led)}`);
  assert.ok(game.r.parts.led.led.mA > 2, `arcade: status light solid while playing ${JSON.stringify(game.r.parts.led)}`);
  assert.ok(game.r.parts.led.led.mA > title.r.parts.led.led.mA + 1, `arcade: status light rises from title (${title.r.parts.led.led.mA} mA) to play (${game.r.parts.led.led.mA} mA)`);

  const hudLeft = (p: ReturnType<typeof readPng>) => {
    let cyan = 0, white = 0;
    for (let y = 3; y < 11; y++) for (let x = 2; x < 30; x++) {
      const [r, g, b] = p.at(x, y);
      if (r < 40 && g > 200 && b > 200) cyan++;
      else if (r > 200 && g > 200 && b > 200) white++;
    }
    return { cyan, white };
  };
  const demo = run("pocket-arcade", "demo", "--seconds", "5.5");
  const demoHud = hudLeft(demo.png());
  assert.ok(demoHud.cyan > 20 && demoHud.white === 0, `arcade: attract mode should show cyan DEMO in top bar, got ${JSON.stringify(demoHud)}`);
  const fromDemo = run("pocket-arcade", "from-demo", "--seconds", "7", "--press", "btnA@5.5-5.7");
  const playHud = hudLeft(fromDemo.png());
  assert.ok(playHud.white > 20 && playHud.cyan === 0, `arcade: pressing A during demo must start a game (not DEMO), got ${JSON.stringify(playHud)}`);
  assert.equal(fromDemo.r.sound.heard, true, "arcade: pressing A during demo must play sound");
  assert.ok(fromDemo.r.sound.rms > 0.02, `arcade: demo->A sound rms ${fromDemo.r.sound.rms}`);
  console.log(`PASS pocket-arcade: title ${title.png().bright()} px, sound rms ${game.r.sound.rms}, demo->A rms ${fromDemo.r.sound.rms}, pad moves, light ${title.r.parts.led.led.mA}->${game.r.parts.led.led.mA} mA`);
}

// 3. weather clock: big time on page 1, the light bar is lit, Next moves the page dot
{
  const first = run("weather-clock", "first", "--seconds", "2");
  const oled = first.png(), bar = first.png("bar");
  assert.ok(oled.bright() > 400, `clock: ${oled.bright()} lit pixels`);
  assert.ok(bar.bright(20) > 0, "clock: the light bar shows the temperature");
  const dot = (p: ReturnType<typeof readPng>, i: number) => p.at(106 + 8 * i, 60)[0] > 100;
  assert.deepEqual([0, 1, 2].map(i => dot(oled, i)), [true, false, false], "clock: page 1 dot");
  const next = run("weather-clock", "next", "--seconds", "2", "--press", "next@0.5-0.7");
  assert.deepEqual([0, 1, 2].map(i => dot(next.png(), i)), [false, true, false], "clock: Next must go to page 2");
  const back = run("weather-clock", "back", "--seconds", "2", "--press", "prev@0.5-0.7");
  assert.deepEqual([0, 1, 2].map(i => dot(back.png(), i)), [false, false, true], "clock: Back from page 1 wraps to page 3");
  const bright = run("weather-clock", "bright-room", "--seconds", "2", "--press", "ldr@0-2");
  assert.ok(!same(bar, bright.png("bar")), "clock: a brighter room must change the light bar");
  console.log(`PASS weather-clock: ${oled.bright()} lit pixels, bar lit and follows the room light, Next and Back change the page`);
}

// 4. marquee: text across all four matrices; Mode, Next message and the knob each change the sign
{
  const sign = (t: ReturnType<typeof run>) => ["", "m2", "m3", "m4"].map(m => t.png(m));
  const lit = (ps: ReturnType<typeof readPng>[]) => ps.reduce((n, p) => { let k = 0; for (let i = 0; i < p.px.length; i += 4) if (p.px[i] > 200) k++; return n + k; }, 0);
  const differs = (a: ReturnType<typeof readPng>[], b: ReturnType<typeof readPng>[]) => a.some((p, i) => !same(p, b[i]));
  const plain = sign(run("message-marquee", "plain", "--seconds", "2"));
  assert.ok(lit(plain) > 300, `marquee: ${lit(plain)} lit pixels`);
  assert.ok(plain.filter(p => lit([p]) > 0).length >= 3, "marquee: the text spans the matrices");
  for (const press of ["mode@0.5-0.6", "msg@0.5-0.6", "knob@0-2"]) {
    const other = sign(run("message-marquee", press.split("@")[0], "--seconds", "2", "--press", press));
    assert.ok(differs(plain, other), `marquee: ${press} must change the sign`);
  }
  const start = run("message-marquee", "start", "--seconds", "0.05");
  assert.ok(start.r.parts.bz?.buzzerHz > 0, `marquee: the start chirp sounds on the beeper ${JSON.stringify(start.r.parts.bz)}`);
  console.log(`PASS message-marquee: ${lit(plain)} lit pixels, Mode, Next message and the knob change the sign, start chirp ${start.r.parts.bz.buzzerHz} Hz`);
}

// 5. step sequencer: OLED grid, BPM digits, playhead moves on headbar and freezes on Play/Stop,
// step button toggles patbar, Track switches track colour, knob changes BPM digits, beeper plays distinct voices
{
  const ledLit = (p: ReturnType<typeof readPng>) =>
    Array.from({ length: 8 }, (_, i) => { const c = p.at(i * 8 + 4, 4); return c[0] > 60 || c[1] > 60 || c[2] > 60; });
  const early = run("step-sequencer", "early", "--seconds", "0.5");
  const oled = early.png(), bpm0 = early.png("bpm"), head0 = early.png("headbar"), pat0 = early.png("patbar");
  assert.ok(oled.bright() > 400, `sequencer: OLED ${oled.bright()} lit pixels`);
  assert.ok(bpm0.bright() > 100, `sequencer: BPM digits ${bpm0.bright()} lit pixels`);
  const pos0 = ledLit(head0).indexOf(true);
  assert.ok(pos0 >= 0, `sequencer: playhead lit ${JSON.stringify(ledLit(head0))}`);
  assert.ok(ledLit(pat0).filter(Boolean).length >= 3, `sequencer: pattern bar lit ${JSON.stringify(ledLit(pat0))}`);

  const later = run("step-sequencer", "later", "--seconds", "1.1");
  const pos1 = ledLit(later.png("headbar")).indexOf(true);
  assert.ok(pos1 >= 0 && pos1 !== pos0, `sequencer: playhead must move over time (${pos0} -> ${pos1})`);

  const paused = run("step-sequencer", "paused", "--seconds", "1.1", "--press", "play@0.4-0.55");
  const posPaused = ledLit(paused.png("headbar")).indexOf(true);
  assert.equal(posPaused, pos0, `sequencer: Play/Stop must freeze playhead (${posPaused} vs ${pos0})`);

  const toggled = run("step-sequencer", "step", "--seconds", "0.8", "--press", "s2@0.4-0.55");
  assert.equal(ledLit(pat0)[1], false, "sequencer: step 2 starts off on kick");
  assert.equal(ledLit(toggled.png("patbar"))[1], true, "sequencer: pressing s2 must light step 2 on pattern bar");

  const nextTrack = run("step-sequencer", "track", "--seconds", "0.8", "--press", "track@0.4-0.55");
  assert.ok(!same(pat0, nextTrack.png("patbar")), "sequencer: pressing Track must change the pattern bar");

  const fast = run("step-sequencer", "fast", "--seconds", "0.6", "--set", "knob=0.95");
  assert.ok(!same(bpm0, fast.png("bpm")), "sequencer: turning the tempo knob with --set must change the BPM digits");

  const toneList = (later.r.parts.bz?.tones ?? []) as { t: number; hz: number; ms: number }[];
  const freqs = [...new Set(toneList.map(x => x.hz).filter(hz => hz > 0))];
  assert.ok(freqs.length >= 3, `sequencer: beeper must produce >=3 distinct frequencies in tones, got ${JSON.stringify(toneList)}`);
  console.log(`PASS step-sequencer: OLED ${oled.bright()} px, playhead ${pos0}->${pos1} (paused ${posPaused}), s2 toggles, knob changes BPM, voices ${freqs.join("/")} Hz`);
}

// 6. launch console: rebuild matches committed file; idle -> 4 switches READY -> countdown ticks -> lift-off & flight thrust bar follows knob -> abort falling tone & Arm reset
{
  const rebuiltPath = path.join(tmp, "launch-console-rebuilt.perfboard.json");
  execFileSync("bash", ["public/examples/launch-console/build.sh"], {
    cwd: root,
    env: { ...process.env, PB_OUT: rebuiltPath },
    stdio: "pipe",
  });
  const norm = (file: string) => { const o = JSON.parse(fs.readFileSync(file, "utf8")); delete o.id; delete o.updated; return o; };
  assert.deepEqual(norm(rebuiltPath), norm(path.join(dir, "launch-console/launch-console.perfboard.json")), "launch-console: build.sh output must equal committed file");

  const barLit = (p: ReturnType<typeof readPng>) =>
    Array.from({ length: 8 }, (_, i) => { const c = p.at(i * 8 + 4, 4); return c[0] > 40 || c[1] > 40 || c[2] > 40; }).filter(Boolean).length;
  const swIds = ["lfuel", "lpwr", "lguid", "larm"] as const;
  const swOn = "fuel=1@0.1,pwr=1@0.1,guid=1@0.1,arm=1@0.1";

  // (1) idle: status lamps off, screen lit
  const idle = run("launch-console", "idle", "--seconds", "0.5");
  for (const id of [...swIds, "lgo", "labort"]) assert.equal(idle.r.parts[id].led.mA, 0, `launch idle: ${id} should be off`);
  const idleOled = idle.png(), idleDigits = idle.png("digits");
  assert.ok(idleOled.bright() > 400, `launch idle: OLED ${idleOled.bright()} lit pixels`);
  assert.ok(idleDigits.bright() > 100, `launch idle: digits ${idleDigits.bright()} lit pixels`);
  assert.equal(barLit(idle.png("thrust")), 0, "launch idle: thrust bar off");

  // (2) flip the four switches -> lamps draw current, state READY
  const ready = run("launch-console", "ready", "--seconds", "0.6", "--set", swOn);
  const readyMa = swIds.map(id => ready.r.parts[id].led.mA as number);
  for (let i = 0; i < swIds.length; i++) assert.ok(readyMa[i] > 3, `launch ready: ${swIds[i]} ${readyMa[i]} mA`);
  assert.ok(ready.r.serial.includes("ready"), `launch ready: serial ${JSON.stringify(ready.r.serial)}`);
  assert.ok(!same(idleOled, ready.png()), "launch ready: OLED must update from CHECK to READY");
  const readyDigits = ready.png("digits");
  assert.ok(!same(idleDigits, readyDigits), "launch ready: digits must update from chck to rdy");
  assert.equal(barLit(ready.png("fuelbar")), 8, "launch ready: fuel bar full when Fuel switch is on");

  // (3) press Launch: countdown ticks at ~1 s spacing and digits change
  const count = run("launch-console", "count", "--seconds", "3.2", "--set", swOn, "--press", "launch@0.4-0.6");
  const ticks = ((count.r.parts.bz?.tones ?? []) as { t: number; hz: number; ms: number }[]).filter(x => x.hz === 880);
  assert.ok(ticks.length >= 3, `launch count: expected >=3 ticks at 880 Hz, got ${JSON.stringify(ticks)}`);
  const gaps = ticks.slice(1).map((x, i) => +(x.t - ticks[i].t).toFixed(2));
  for (const g of gaps) assert.ok(g >= 0.85 && g <= 1.15, `launch count: tick gap ${g} s not ~1 s`);
  assert.ok(count.r.serial.includes("T-5") && count.r.serial.includes("T-3"), `launch count: serial ${JSON.stringify(count.r.serial)}`);
  assert.ok(!same(readyDigits, count.png("digits")), "launch count: digits must change during countdown");

  // (4) at zero: lift-off rising tone and flight; thrust bar follows knob (low vs high)
  const low = run("launch-console", "flight-low", "--seconds", "6.3", "--set", `${swOn},throttle=0.15@5.4`, "--press", "launch@0.4-0.6");
  const high = run("launch-console", "flight-high", "--seconds", "6.3", "--set", `${swOn},throttle=0.95@5.4`, "--press", "launch@0.4-0.6");
  assert.ok(low.r.serial.includes("lift-off"), `launch flight: serial ${JSON.stringify(low.r.serial)}`);
  const liftTones = ((low.r.parts.bz?.tones ?? []) as { t: number; hz: number; ms: number }[]).filter(x => x.t >= 5.2 && x.t <= 6.1).map(x => x.hz);
  assert.deepEqual(liftTones.slice(0, 4), [440, 660, 880, 1175], `launch lift-off: rising tone expected, got ${JSON.stringify(liftTones)}`);
  const thrLow = barLit(low.png("thrust")), thrHigh = barLit(high.png("thrust"));
  assert.ok(thrLow >= 1 && thrLow <= 3, `launch flight low throttle: expected 1..3 thrust LEDs, got ${thrLow}`);
  assert.ok(thrHigh >= 7 && thrHigh > thrLow, `launch flight high throttle: expected >=7 thrust LEDs (> ${thrLow}), got ${thrHigh}`);
  assert.ok(!same(low.png(), high.png()), "launch flight: OLED scene must reflect throttle change");

  // (5) Abort during countdown gives falling tone and Arm off/on resets
  const ab = run("launch-console", "abort", "--seconds", "4.5", "--set", `${swOn},arm=0@3.3,arm=1@3.8`, "--press", "launch@0.4-0.6,abort@2.1-2.3");
  const fall = ((ab.r.parts.bz?.tones ?? []) as { t: number; hz: number; ms: number }[]).filter(x => x.t >= 2.0).map(x => x.hz);
  assert.deepEqual(fall, [420, 300, 200, 130], `launch abort: falling tone expected, got ${JSON.stringify(fall)}`);
  const lines = ab.r.serial.trim().split(/\r?\n/);
  assert.ok(lines.includes("abort") && lines[lines.length - 1] === "ready", `launch abort+reset: serial ${JSON.stringify(lines)}`);
  assert.equal(ab.r.parts.labort.led.mA, 0, "launch abort+reset: abort lamp clears after Arm reset");
  console.log(`PASS launch-console: rebuild ok, idle ${idleOled.bright()} px, lamps ${readyMa.join("/")} mA, ticks ${gaps.join("/")} s, thrust ${thrLow}->${thrHigh} LEDs, abort ${fall.join("->")} Hz`);
}

// 7. synth workstation: rebuild matches committed file; idle displays lit & lamps off; keys play exact scale Hz;
// Patch cycles LEAD -> BASS; Hold latches released key; Arp steps notes and lights hardware-switched lamp; knobs shift octave and scope waveform
{
  const rebuiltPath = path.join(tmp, "synth-workstation-rebuilt.perfboard.json");
  execFileSync("bash", ["public/examples/synth-workstation/build.sh"], {
    cwd: root,
    env: { ...process.env, PB_OUT: rebuiltPath },
    stdio: "pipe",
  });
  const norm = (file: string) => { const o = JSON.parse(fs.readFileSync(file, "utf8")); delete o.id; delete o.updated; return o; };
  assert.deepEqual(norm(rebuiltPath), norm(path.join(dir, "synth-workstation/synth-workstation.perfboard.json")), "synth-workstation: build.sh output must equal committed file");

  const idle = run("synth-workstation", "idle", "--seconds", "0.5");
  for (const id of ["larp", "lhold", "lgate"]) assert.equal(idle.r.parts[id].led.mA, 0, `synth idle: ${id} should be off`);
  const idleLcd = idle.png(), idleOled = idle.png("oled"), idleDigits = idle.png("digits");
  assert.ok(idleLcd.bright(80) > 1000, `synth idle: LCD ${idleLcd.bright(80)} lit pixels`);
  assert.ok(idleOled.bright() > 300, `synth idle: OLED ${idleOled.bright()} lit pixels`);
  assert.ok(idleDigits.bright() > 100, `synth idle: digits ${idleDigits.bright()} lit pixels`);

  const noteC = run("synth-workstation", "noteC", "--seconds", "0.7", "--press", "k1@0.2-0.7");
  const noteG = run("synth-workstation", "noteG", "--seconds", "0.7", "--press", "k5@0.2-0.7");
  assert.equal(noteC.r.parts.bz?.buzzerHz, 262, `synth k1 expected 262 Hz, got ${JSON.stringify(noteC.r.parts.bz)}`);
  assert.equal(noteG.r.parts.bz?.buzzerHz, 392, `synth k5 expected 392 Hz, got ${JSON.stringify(noteG.r.parts.bz)}`);
  assert.ok(noteC.r.parts.lgate.led.mA > 3, `synth k1: gate lamp should light (${noteC.r.parts.lgate.led.mA} mA)`);
  assert.ok(!same(noteC.png("digits"), noteG.png("digits")), "synth: k1 vs k5 must show different Hz on digits");
  assert.ok(!same(noteC.png("vbar"), noteG.png("vbar")), "synth: k1 vs k5 must light different positions on Note bar");

  const bass = run("synth-workstation", "bass", "--seconds", "0.9", "--press", "patch@0.2-0.35,k1@0.5-0.9");
  assert.ok(bass.r.serial.includes("patch:BASS"), `synth patch: serial ${JSON.stringify(bass.r.serial)}`);
  assert.equal(bass.r.parts.bz?.buzzerHz, 131, `synth BASS k1 expected 131 Hz, got ${JSON.stringify(bass.r.parts.bz)}`);
  assert.ok(!same(noteC.png(), bass.png()), "synth: Patch must update LCD text");

  const oct5 = run("synth-workstation", "oct5", "--seconds", "0.7", "--set", "pitch=0.95@0.1,wave=0.95@0.1", "--press", "k1@0.25-0.7");
  assert.equal(oct5.r.parts.bz?.buzzerHz, 524, `synth oct5 k1 expected 524 Hz, got ${JSON.stringify(oct5.r.parts.bz)}`);
  assert.ok(!same(noteC.png("oled"), oct5.png("oled")), "synth: Waveform knob must change oscilloscope wave");

  const held = run("synth-workstation", "held", "--seconds", "1.1", "--set", "hold=1@0.1", "--press", "k3@0.25-0.4");
  assert.ok(held.r.parts.lhold.led.mA > 3, `synth hold: lhold mA ${held.r.parts.lhold.led.mA}`);
  assert.equal(held.r.parts.bz?.buzzerHz, 330, `synth hold: k3 must stay latched at 330 Hz after release, got ${JSON.stringify(held.r.parts.bz)}`);

  const arp = run("synth-workstation", "arp", "--seconds", "1.4", "--set", "arp=1@0.1,hold=1@0.1,rate=0.9@0.1", "--press", "k1@0.2-0.35");
  assert.ok(arp.r.parts.larp.led.mA > 3, `synth arp: larp mA ${arp.r.parts.larp.led.mA}`);
  const arpHz = [...new Set(((arp.r.parts.bz?.tones ?? []) as { hz: number }[]).map(t => t.hz).filter(h => h > 0))];
  assert.ok(arpHz.length >= 3, `synth arp: expected >=3 distinct arpeggio pitches, got ${JSON.stringify(arpHz)}`);
  console.log(`PASS synth-workstation: rebuild ok, C=262/G=392/BASS=131/OCT5=524 Hz, hold=330 Hz, arp=${arpHz.join("/")} Hz`);
}

// 8. reaction timer (stripboard): rebuild, idle sweep, Pace knob, Start->Go, Stop->best fanfare, early Stop->foul
{
  const rebuiltPath = path.join(tmp, "reaction-timer-rebuilt.perfboard.json");
  execFileSync("bash", ["public/examples/reaction-timer/build.sh"], { cwd: root, env: { ...process.env, PB_OUT: rebuiltPath }, stdio: "pipe" });
  const norm = (file: string) => { const o = JSON.parse(fs.readFileSync(file, "utf8")); delete o.id; delete o.updated; return o; };
  const committed = norm(path.join(dir, "reaction-timer/reaction-timer.perfboard.json"));
  assert.deepEqual(norm(rebuiltPath), committed, "reaction-timer: build.sh output must equal committed file");
  assert.ok(committed.board.strips === true && (committed.layout.cuts?.length ?? 0) >= 20, "reaction-timer must be stripboard with cuts");
  const idle = run("reaction-timer", "idle", "--seconds", "0.5");
  assert.ok(idle.r.serial.includes("ready") && idle.r.notes.length === 0 && idle.png().bright() > 200, "reaction idle");
  assert.ok(["l1", "l2", "l3", "l4", "l5"].some(id => idle.r.parts[id].led.mA > 5), "reaction idle LED sweep");
  const slow = run("reaction-timer", "slow", "--seconds", "0.5", "--set", "pace=0.95@0.05");
  assert.ok(!same(idle.png(), slow.png()), "reaction: Pace knob must update 4-digit wait readout");
  const go = run("reaction-timer", "go", "--seconds", "0.9", "--set", "pace=0.0@0.05", "--press", "start@0.15-0.25");
  assert.ok(go.r.serial.includes("start") && go.r.serial.includes("go") && go.r.parts.l4.led.mA > 5 && go.r.parts.l1.led.mA === 0, "reaction go");
  const win = run("reaction-timer", "win", "--seconds", "1.3", "--set", "pace=0.0@0.05", "--press", "start@0.15-0.25,stop@0.8-0.9");
  assert.ok(win.r.serial.includes("time:") && win.r.serial.includes("best:") && win.r.parts.l4.led.mA > 5 && win.r.parts.l5.led.mA > 5, "reaction win");
  const fanfare = ((win.r.parts.bz?.tones ?? []) as { hz: number }[]).slice(-3).map(t => t.hz);
  assert.deepEqual(fanfare, [880, 1175, 1568], `reaction win fanfare ${JSON.stringify(fanfare)}`);
  const foul = run("reaction-timer", "foul", "--seconds", "0.9", "--set", "pace=0.5@0.05", "--press", "start@0.15-0.25,stop@0.35-0.45");
  assert.ok(foul.r.serial.includes("foul") && foul.r.parts.l1.led.mA > 5 && foul.r.parts.l5.led.mA > 5 && foul.r.parts.l4.led.mA === 0, "reaction foul");
  assert.ok(!same(win.png(), foul.png()), "reaction foul: display must show F0UL");
  console.log(`PASS reaction-timer: stripboard rebuild ok, ${committed.layout.cuts.length} cuts, idle ${idle.png().bright()} px, win fanfare ${fanfare.join("/")} Hz, foul ok`);
}

console.log(`all examples pass in ${((Date.now() - t0) / 1000).toFixed(1)} s (pictures in ${tmp})`);
