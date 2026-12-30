// Shell front of the agent API (src/core/agent.ts): node tools/perfboard.ts <verb> <file.perfboard.json> [arguments] [--flag value]
// Prints one JSON answer. Exit 0 = ok, 1 = the request was refused (ok:false says why), 2 = could not start.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { AgentError, type AgentReply, type Flags, finish, parseTokens, run, runBatch } from "../src/core/agent.ts";
import type { LookIndex } from "../src/core/looks.ts";
import { type Project, toBoard, validateProject, validateProjectCode } from "../src/core/project.ts";
import type { ShelfFile } from "../src/core/shelf.ts";

const here = (rel: string) => new URL(rel, import.meta.url);

function parse(argv: string[]) {
  const { pos, flags } = parseTokens(argv);
  const verb = pos[0] ?? "describe";
  if (verb === "parts") {
    const hasFile = Boolean(pos[1] && pos[1].endsWith(".json"));
    return { verb, file: hasFile ? pos[1] : undefined, args: pos.slice(hasFile ? 2 : 1), flags };
  }
  return { verb, file: pos[1], args: pos.slice(2), flags };
}

function readProject(file: string): Project {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch { throw new AgentError("no-file", `Cannot read "${file}". Make one with: new ${file}`); }
  let val: unknown;
  try { val = JSON.parse(raw); }
  catch (e) { throw new AgentError("not-json", `"${file}" is not valid JSON: ${(e as Error).message}`); }
  const bad = validateProject(val);
  if (bad) throw new AgentError("invalid-project", `"${file}": ${bad}`);
  return val as Project;
}

function writeProject(file: string, p: Project) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(p, null, 2)}\n`);
  fs.renameSync(tmp, file); // whole file or nothing
}

/** A PNG from raw RGBA, with nothing but zlib. */
function png(w: number, h: number, rgba: Uint8ClampedArray): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13), rows = Buffer.alloc((w * 4 + 1) * h);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 6, 0, 0, 0], 8);
  for (let y = 0; y < h; y++) rows.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A PCM WAV from raw little-endian samples. */
function wav(pcm: Uint8Array, rate: number, channels: number, bits: number): Buffer {
  const align = channels * (bits >> 3), h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * align, 28); h.writeUInt16LE(align, 32);
  h.writeUInt16LE(bits, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

/** Run the project's code (or a firmware file) on the board as wired, and say what it did. */
async function tryBoard(p: Project, flags: Flags): Promise<AgentReply> {
  const { detectCodeKind } = await import("../src/sim/engine.ts");
  const { inspectBoardForSim } = await import("../src/sim/inspect.ts");
  const { PerfwrightSimEngine } = await import("../src/sim/live.ts");
  const { loadCatalogNode, loadEspRuntimeNode, loadWasmBytesNode } = await import("../src/sim/nodeLoad.ts");
  const { instantiatePerfsim } = await import("../src/sim/runtime.ts");
  const cat = loadCatalogNode(), board = toBoard(p);
  const fw = typeof flags.firmware === "string" ? flags.firmware.split(",") : [];
  const pre = !fw.length ? inspectBoardForSim(board, p.layout, cat).report : null;
  if (pre?.hasMcu) {
    const txt = (p.code?.text ?? "").trim();
    if (!p.code || (!txt && !p.code.firmware)) throw new AgentError("no-code", pre.mcuIsEsp ? "No code attached. Attach code with `code <file> main.py` (or `--starter`), or compile the sketch and pass `--firmware app.bin`." : "No code attached. Attach code with `code <file> <sketch.ino|main.py>` or `code <file> --starter`.");
    if ((p.code.firmware && !txt) || (pre.mcuIsEsp && detectCodeKind(p.code.name, txt) === "ino")) throw new AgentError("needs-firmware", "ESP32 needs a compiled binary here. Compile the sketch and pass `--firmware app.bin`, or attach MicroPython with `code <file> main.py`.");
  }
  const sim = new PerfwrightSimEngine(cat, await instantiatePerfsim(loadWasmBytesNode()));
  if (fw.length) sim.setEspRuntime(await loadEspRuntimeNode());
  const files = fw.map(f => ({ name: path.basename(f), bytes: new Uint8Array(fs.readFileSync(f)) }));
  const code = files.length === 1 ? { name: files[0].name, bytes: files[0].bytes }
    : files.length ? { name: files[0].name, files }
      : p.code ? { name: p.code.name, text: p.code.text } : null;
  try { sim.load({ board, layout: p.layout, code }); }
  catch (e) { throw e instanceof AgentError ? e : new AgentError("bad-code", e instanceof Error ? e.message : String(e)); }
  const report = sim.getReport();
  const controls = report?.controls ?? [];
  const seconds = Math.min(600, Math.max(0.05, Number(flags.seconds ?? 1)));
  // --press sw1@0.2 or sw1@0.2-0.5 (seconds), several with commas
  const presses = (typeof flags.press === "string" ? flags.press.split(",") : []).map(s => {
    const [id, span = "0"] = s.split("@"), [from, to] = span.split("-").map(Number);
    if (!controls.some(c => c.id === id)) throw new AgentError("unknown-control", `Nothing to press called "${id}".`, controls.map(c => c.id));
    return { id, from, to: Number.isFinite(to) ? to : Infinity, down: false };
  });
  // --set id=val[@t], several with commas (pots 0..1; sliders 0..1 or natural unit; dot or colon for sensor knobs)
  const sets = (typeof flags.set === "string" ? flags.set.split(",") : []).map(s => {
    const eq = s.indexOf("=");
    if (eq < 1) throw new AgentError("usage", `--set expects id=value[@t], got "${s}".`);
    const rawId = s.slice(0, eq), [rawVal, rawAt] = s.slice(eq + 1).split("@");
    const val = Number(rawVal), at = rawAt !== undefined ? Number(rawAt) : 0;
    if (!Number.isFinite(val) || !Number.isFinite(at) || at < 0) throw new AgentError("usage", `Bad --set value or time in "${s}".`);
    const colonId = rawId.replace(".", ":");
    let ctl = controls.find(c => c.id === rawId || c.id === colonId);
    if (!ctl && colonId.includes(":")) {
      const [pid, k] = colonId.split(":"), hits = controls.filter(c => c.partId === pid && c.knob?.startsWith(k));
      if (hits.length === 1) ctl = hits[0];
    }
    if (!ctl) throw new AgentError("unknown-control", `No control called "${rawId}".`, controls.map(c => c.id));
    let send = val;
    if (ctl.kind === "pot") {
      if (val < 0 || val > 1) throw new AgentError("bad-value", `"${rawId}" takes 0..1, got ${val}.`);
    } else if (ctl.kind === "sensor" && ctl.min !== undefined && ctl.max !== undefined) {
      if (val >= ctl.min && val <= ctl.max) send = val;
      else if (val >= 0 && val <= 1) send = ctl.min + val * (ctl.max - ctl.min);
      else throw new AgentError("bad-value", `"${rawId}" takes 0..1 or ${ctl.min}..${ctl.max}${ctl.unit ? ` ${ctl.unit}` : ""}, got ${val}.`);
    } else send = val ? 1 : 0;
    return { ctl, send, at, done: false };
  });
  const applySet = (item: (typeof sets)[number]) => {
    if (item.ctl.kind === "sensor" && item.ctl.knob) sim.setSensor(item.ctl.partId, item.ctl.knob, item.send);
    else sim.setInput(item.ctl.id, item.send);
    item.done = true;
  };
  const seenFaults = new Map<string, unknown>();
  const screens = new Map<string, { w: number; h: number; rgba: Uint8ClampedArray; frames: number }>();
  const toneHist = new Map<string, { t: number; hz: number; ms: number }[]>();
  const toneCur = new Map<string, { t: number; hz: number; ms: number } | null>();
  const soundChunks: Uint8Array[] = [];
  const soundMeta: { fmt: { sampleRateHz: number; channels: number; bits: number } | null; heard: boolean } = { fmt: null, heard: false };
  // --frames dir: one PNG of the first screen every 40 ms of board time (25 a second), for a film or a contact sheet
  const framesDir = typeof flags.frames === "string" ? flags.frames : null;
  if (framesDir) fs.mkdirSync(framesDir, { recursive: true });
  let filmed = 0;
  const keepScreens = (fromT: number) => {
    const dtMs = Math.max(0, (last.simTime - fromT) * 1000);
    for (const id of new Set([...Object.keys(last.parts), ...toneCur.keys()])) {
      const hz = last.parts[id]?.buzzerHz ? Math.round(last.parts[id].buzzerHz!) : 0;
      const cur = toneCur.get(id) ?? null;
      if (hz > 0) {
        if (cur && cur.hz === hz) cur.ms += dtMs;
        else {
          const entry = { t: fromT, hz, ms: dtMs }, list = toneHist.get(id) ?? [];
          list.push(entry);
          if (list.length > 32) list.shift();
          toneHist.set(id, list);
          toneCur.set(id, entry);
        }
      } else if (cur) toneCur.set(id, null);
    }
    for (const d of last.displays) if (d.rgba) screens.set(d.partId, { w: d.width, h: d.height, rgba: d.rgba, frames: (screens.get(d.partId)?.frames ?? 0) + 1 });
    if (last.audio?.pcm.length) {
      soundMeta.fmt = { sampleRateHz: last.audio.sampleRateHz, channels: last.audio.channels, bits: last.audio.bits };
      soundChunks.push(last.audio.pcm);
      if (last.audio.heard) soundMeta.heard = true;
    }
    const first = screens.values().next().value;
    for (; framesDir && first && filmed <= last.simTime / 0.04; filmed++) fs.writeFileSync(path.join(framesDir, `f${String(filmed).padStart(5, "0")}.png`), png(first.w, first.h, first.rgba));
  };
  sim.start();
  for (const s of sets) if (s.at <= 0) applySet(s);
  const t0 = performance.now();
  let last = sim.step(0.001, 2000), serial = "";
  keepScreens(0);
  while (last.simTime < seconds && !last.stopped && performance.now() - t0 < 1_800_000) {
    for (const s of sets) if (!s.done && last.simTime >= s.at) applySet(s);
    for (const pr of presses) {
      const want = last.simTime >= pr.from && last.simTime < pr.to;
      if (want !== pr.down) { sim.setInput(pr.id, want ? 1 : 0); pr.down = want; }
    }
    const before = last.simTime;
    last = sim.step(Math.min(0.02, seconds - last.simTime), 2000);
    serial += last.serialChunk;
    keepScreens(before);
    for (const f of last.faults) seenFaults.set(f.id, { severity: f.severity, code: f.code, parts: f.partIds, title: f.title, detail: f.detail });
    if (last.simTime <= before) break;
  }
  const r2 = (v: number) => Math.round(v * 100) / 100, r4 = (v: number) => Math.round(v * 10000) / 10000;
  let sound: Record<string, unknown> | undefined;
  if (soundMeta.fmt && soundChunks.length) {
    const fmt = soundMeta.fmt, pcm = Buffer.concat(soundChunks), bps = fmt.bits >> 3, n = Math.floor(pcm.length / bps);
    const frames = Math.floor(n / Math.max(1, fmt.channels));
    let peak = 0, sumSq = 0;
    for (let i = 0; i < n; i++) {
      const o = i * bps;
      const s = bps === 2 ? pcm.readInt16LE(o) / 32768 : bps === 3 ? pcm.readIntLE(o, 3) / 8388608 : bps === 4 ? pcm.readInt32LE(o) / 2147483648 : 0;
      const a = Math.abs(s); if (a > peak) peak = a; sumSq += s * s;
    }
    const wrote = typeof flags.sound === "string" ? flags.sound : undefined;
    if (wrote) fs.writeFileSync(wrote, wav(pcm, fmt.sampleRateHz, fmt.channels, fmt.bits));
    sound = { heard: soundMeta.heard, ...fmt, seconds: r2(frames / fmt.sampleRateHz), peak: r4(peak), rms: r4(Math.sqrt(sumSq / Math.max(1, n))), ...(wrote ? { wrote } : {}) };
  }
  const reply: AgentReply = {
    ok: true,
    ran: { seconds: r2(last.simTime), wallMs: Math.round(performance.now() - t0), code: code?.name ?? null },
    controller: report?.hasMcu ? { part: report.mcuPartId, board: report.mcuLabel ?? report.mcuSpecName, language: report.mcuLanguage, ...(report.mcuSpecName && report.mcuSpecName !== report.mcuLabel ? { simulatedAs: report.mcuSpecName } : {}) } : null,
    powered: last.powered,
    ...(last.crashed ? { crashed: last.crashed } : {}),
    serial: (sim.serial() || serial).slice(-4000),
    parts: Object.fromEntries([...new Set([...Object.keys(last.parts), ...toneHist.keys()])].map(id => {
      const s = last.parts[id] ?? {}, hist = toneHist.get(id);
      return [id, {
        ...(s.led ? { led: { brightness: r2(s.led.brightness), mA: r2(s.led.currentMa) } } : {}),
        ...(s.pressed !== undefined ? { pressed: s.pressed } : {}), ...(s.switchPos !== undefined ? { switchPos: s.switchPos } : {}),
        ...(s.servoAngle != null ? { servoAngle: r2(s.servoAngle) } : {}), ...(s.motorSpeed ? { motorSpeed: r2(s.motorSpeed) } : {}),
        ...(s.buzzerHz ? { buzzerHz: Math.round(s.buzzerHz) } : {}),
        ...(hist?.length ? { tones: hist.map(x => ({ t: r2(x.t), hz: x.hz, ms: Math.round(x.ms) })) } : {}),
        ...(s.burned ? { burned: true } : {}),
      }];
    }).filter(([, v]) => Object.keys(v as object).length)),
    displays: [...screens].map(([part, d], i) => {
      let lit = 0;
      for (let k = 0; k < d.rgba.length; k += 4) if (d.rgba[k] > 40 || d.rgba[k + 1] > 40 || d.rgba[k + 2] > 40) lit++;
      const file = typeof flags.screen === "string" ? (i ? flags.screen.replace(/(\.png)?$/, `-${part}.png`) : flags.screen) : null;
      if (file) fs.writeFileSync(file, png(d.w, d.h, d.rgba));
      return { part, size: [d.w, d.h], framesDrawn: d.frames, litPixels: lit, ...(file ? { wrote: file } : {}) };
    }),
    pinVolts: Object.fromEntries(last.pins.filter(x => x.joinedTo.length).map(x => [`${x.partId}.${x.pinName}`, r2(x.volts)])),
    faults: [...seenFaults.values()],
    notes: last.missingNotes,
    ...(framesDir ? { frames: { dir: framesDir, count: filmed, perSecond: 25 } } : {}),
    ...(sound ? { sound } : {}),
    canPress: controls.map(c => ({
      id: c.id, kind: c.kind, label: c.label,
      ...(c.kind === "pot" ? { range: [0, 1] } : c.min !== undefined && c.max !== undefined ? { range: [c.min, c.max], ...(c.unit ? { unit: c.unit } : {}) } : {}),
    })),
    ...(fw.length ? { codeDrove: sim.codePins() } : {}),
  };
  sim.dispose();
  return reply;
}

/** JSON, with lists of plain values and small records kept on one line: easier to read, fewer tokens. */
function show(v: unknown, pad = ""): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  const flat = JSON.stringify(v);
  const plain = (x: unknown) => x === null || typeof x !== "object";
  if ((Array.isArray(v) ? v.every(plain) : Object.values(v).every(plain) && flat.length < 110) || flat.length < 60) return flat;
  const inner = `${pad} `;
  const rows = Array.isArray(v) ? v.map(x => show(x, inner)) : Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}: ${show(x, inner)}`);
  return `${Array.isArray(v) ? "[" : "{"}\n${rows.map(r => inner + r).join(",\n")}\n${pad}${Array.isArray(v) ? "]" : "}"}`;
}

async function main(): Promise<number> {
  const say = process.stdout.write.bind(process.stdout);
  console.log = console.info = console.error; // libraries that log must not break the JSON answer
  const { verb, file, args, flags } = parse(process.argv.slice(2));
  let reply: AgentReply;
  try {
    const shelf = JSON.parse(fs.readFileSync(here("../public/shelf.json"), "utf8")) as ShelfFile;
    if (verb !== "describe" && verb !== "parts" && !file) throw new AgentError("usage", `${verb} needs a project file. See: node tools/perfboard.ts describe`);
    if (verb === "new" && fs.existsSync(file!) && !flags.force) throw new AgentError("file-exists", `"${file}" exists. Add --force to replace it.`);
    const project = verb === "describe" || verb === "new" || verb === "parts" ? null : readProject(file!);
    let out: { reply: AgentReply; project?: Project };
    if (verb === "try") out = { reply: await tryBoard(project!, flags) };
    else if (verb === "batch") {
      let raw: string;
      if (typeof flags.from === "string") {
        try { raw = fs.readFileSync(flags.from, "utf8"); }
        catch { throw new AgentError("no-file", `Cannot read "${flags.from}".`); }
      } else raw = fs.readFileSync(0, "utf8");
      const looks = JSON.parse(fs.readFileSync(here("../public/looks/index.json"), "utf8")) as LookIndex;
      out = runBatch(raw.split(/\r?\n/), project!, { shelf, looks }, flags);
    } else if (verb === "code") {
      const p = structuredClone(project!);
      if (flags.starter) {
        const { generateStarterCode } = await import("../src/sim/inspect.ts");
        const { loadCatalogNode } = await import("../src/sim/nodeLoad.ts");
        const made = generateStarterCode(toBoard(p), p.layout, loadCatalogNode());
        if ("error" in made) throw new AgentError("no-starter", made.error);
        p.code = made;
      } else {
        if (!args[0]) throw new AgentError("usage", "code <file> <sketch.ino|main.py>, or code <file> --starter");
        p.code = { name: path.basename(args[0]), text: fs.readFileSync(args[0], "utf8") };
      }
      const bad = validateProjectCode(p.code);
      if (bad) throw new AgentError("bad-code", bad);
      out = finish(p, `code is ${p.code.name}`, { code: { name: p.code.name, lines: p.code.text.split("\n").length, text: flags.starter ? p.code.text : undefined } }, flags.quiet === true);
    } else if (verb === "model") {
      let bakedModel: { name: string; pbm: Uint8Array; triangles: number } | undefined;
      if (!flags.clear && args[1]) {
        let raw: Buffer;
        try { raw = fs.readFileSync(args[1]); }
        catch { throw new AgentError("no-file", `Cannot read "${args[1]}".`); }
        const { bakeStepBytes } = await import("../src/stepCache.ts");
        try {
          const ab = Uint8Array.from(raw).buffer;
          const baked = await bakeStepBytes(ab);
          bakedModel = { name: path.basename(args[1]), pbm: baked.pbm, triangles: baked.triangles };
        } catch (err) {
          throw new AgentError("bad-model", err instanceof Error ? err.message : String(err));
        }
      }
      out = run("model", args, flags, project, { shelf, bakedModel });
    } else if (verb === "picture") {
      const { boardSvg } = await import("../src/core/picture.ts");
      if (!args[0]) throw new AgentError("usage", "picture <file> <out.svg> [--side front|back]");
      const side = flags.side === "back" ? "back" : "front";
      fs.writeFileSync(args[0], boardSvg(project!, side));
      out = { reply: { ok: true, wrote: args[0], side, note: "Solid = on this face, dashed = on the other face. Thick pale lines are solder trails, thin lines are wires." } };
    } else {
      const cat = verb === "parts" || verb === "show" ? (await import("../src/sim/nodeLoad.ts")).loadCatalogNode() : undefined;
      const looks = verb === "show" || verb === "place" ? (JSON.parse(fs.readFileSync(here("../public/looks/index.json"), "utf8")) as LookIndex) : undefined;
      out = run(verb, args, flags, project, { shelf, cat, looks });
    }
    if (out.project) writeProject(file!, out.project);
    reply = out.reply;
  } catch (e) {
    if (!(e instanceof AgentError)) throw e;
    reply = { ok: false, error: { code: e.code, message: e.message, ...(e.choices?.length ? { choices: e.choices } : {}) } };
  }
  say(`${show(reply)}\n`);
  return reply.ok ? 0 : 1;
}

main().then(code => process.exit(code), err => { process.stderr.write(`${err?.stack ?? err}\n`); process.exit(2); });
