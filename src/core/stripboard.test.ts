import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { segments as pwSegments } from '../third_party/perfwright/core/copper.mjs';
import { analyze, fittedAt, isStripboard, stripSegments, validateLayout } from './access.ts';
import { defaultLayout, holeIdAt } from './board.ts';
import { AgentError, run } from './agent.ts';
import { autowire } from './autowire.ts';
import { boardSvg } from './picture.ts';
import { boardToProject, createProject, makeBoardGeom, setBoardStrips, toBoard, validateProject } from './project.ts';
import { benchSheet } from './sheet.ts';
import { type ShelfFile, shelfToPart } from './shelf.ts';
import type { Board, Layout, OnboardPart } from './types.ts';

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const shelf = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/shelf.json'), 'utf8')) as ShelfFile;
const env = { shelf };

// 1. Canonical Perfwright stripSegments: unbroken, middle cut, edge cuts
{
  const geom = setBoardStrips(makeBoardGeom(8, 4), true);
  const b: Board = { name: 'strip-test', project: true, board: geom, parts: {}, nets: {} };
  assert.equal(isStripboard(b), true);
  const full = stripSegments(b, []);
  assert.equal(full.length, 4);
  assert.deepEqual(full[0], { r: 0, c0: 0, c1: 7 });

  // Cut at col 3 (04D on row 0) splits row 0 into [0..2] and [4..7]; edge cut at 01C (c=0,r=1) leaves [1..7]
  const split = stripSegments(b, ['04D', '01C', '08B']);
  assert.deepEqual(split.filter(s => s.r === 0), [{ r: 0, c0: 0, c1: 2 }, { r: 0, c0: 4, c1: 7 }]);
  assert.deepEqual(split.filter(s => s.r === 1), [{ r: 1, c0: 1, c1: 7 }]);
  assert.deepEqual(split.filter(s => s.r === 2), [{ r: 2, c0: 0, c1: 6 }]);

  // Exact parity against vendored Perfwright copper.mjs segments() across 40 pseudo-random boards WITH mounting holes on and off
  let seed = 42;
  const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  for (let trial = 0; trial < 40; trial++) {
    const cols = 6 + rnd(20), rows = 4 + rnd(16);
    const withMounts = trial % 2 === 1;
    const pwMounts: [number, number][] = withMounts
      ? [[1, 1], [cols - 2, 1], [1, rows - 2], [cols - 2, rows - 2], [rnd(cols), rnd(rows)]]
      : [];
    const baseGeom = setBoardStrips(makeBoardGeom(cols, rows), true);
    const tb: Board = {
      name: 't', project: true,
      board: withMounts ? { ...baseGeom, mounts: pwMounts } : baseGeom,
      parts: {}, nets: {},
    };
    const kCuts = rnd(Math.min(25, cols * rows));
    const cuts: string[] = [];
    const pwCuts: { x: number; y: number }[] = [];
    for (let k = 0; k < kCuts; k++) {
      const c = rnd(cols), r = rnd(rows);
      cuts.push(holeIdAt(tb, c, r)!);
      pwCuts.push({ x: c, y: r });
    }
    const expected = pwSegments({ board: { cols, rows, ...(withMounts ? { mounts: pwMounts } : { mounts: false }) }, routes: { cuts: pwCuts } }).map(s => ({ r: s.y, c0: s.x0, c1: s.x1 }));
    assert.deepEqual(stripSegments(tb, cuts), expected, `trial ${trial} (mounts=${withMounts}) differed from Perfwright copper.mjs`);
  }

  // A board with a mounting hole in a strip reports no connection across it in Check
  const pin1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const mbGeom = setBoardStrips(makeBoardGeom(8, 4), true);
  const mb: Board = {
    name: 'mount-break', project: true,
    board: { ...mbGeom, mounts: ['04D'] },
    parts: { a: pin1, b: pin1 },
    nets: { SIG: ['a.1', 'b.1'] },
  };
  const mLay: Layout = {
    placed: {
      a: { side: 'front', col: '02', row: 'D', rot: 0, pin1_checked: 'yes' },
      b: { side: 'front', col: '06', row: 'D', rot: 0, pin1_checked: 'yes' },
    },
    wires: [],
  };
  const anMount = analyze(mb, mLay);
  assert.notEqual(anMount.netStatus.find(n => n.net === 'SIG')?.state, 'ok', 'mounting hole at 04D must break strip between 02D and 06D');
  assert.ok(anMount.airwires.length > 0, 'expected open airwire across mounting hole break');
  // Same board without the mounting hole joins a.1 and b.1 via the unbroken strip
  const anNoMount = analyze({ ...mb, board: mbGeom }, mLay);
  assert.equal(anNoMount.netStatus.find(n => n.net === 'SIG')?.state, 'ok');

  // Non-stripboard analyze() output stays byte-identical to the baseline hashes for all six examples
  const expected2f6fc5e: Record<string, string> = {
    'launch-console': 'fea07c24b87ed1af6954b448bca36fb1feae5b793dbe5eca5ae2e9fa793d1485',
    'message-marquee': '8ed1e72dfa417f10f6d59bd0aaed77716d31a63697dbfdcd92cdafecf1071635',
    'pocket-arcade': '579db97f3bb945c676373f1e22d7f3580a98a8118d67b8150e7760a7abde63f9',
    'step-sequencer': '45022ca79fcc706682fa6c2263f5396feb95c2bc18484b2fc618785dc53a3adc',
    'synth-workstation': 'ce1171193108c8a6c7de47ca3161731e52bd096d2dc7e93117172f28ae86d542',
    'weather-clock': '22105337819cd3cc68014728813af13a1212c0ed0353101cafd850dea2c04546',
  };
  for (const [slug, wantHash] of Object.entries(expected2f6fc5e)) {
    const proj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'public/examples', slug, `${slug}.perfboard.json`), 'utf8'));
    const a = analyze(toBoard(proj), proj.layout);
    const payload = JSON.stringify({
      problems: a.problems, netStatus: a.netStatus, airwires: a.airwires,
      order: a.order, cutList: a.cutList, testSheet: a.testSheet,
      unusableWires: [...a.unusableWires].sort(), threads: a.threads,
      check: {
        ok: a.check.ok, missing: a.check.missing, shorts: a.check.shorts, warnings: a.check.warnings,
        netStatus: a.check.netStatus, pinToNode: [...a.check.pinToNode.entries()],
        nodeToPins: [...a.check.nodeToPins.entries()], pinToNet: [...a.check.pinToNet.entries()],
        holeNet: [...a.check.holeNet.entries()], shortedNodes: [...a.check.shortedNodes].sort(),
      },
    });
    const gotHash = crypto.createHash('sha256').update(payload).digest('hex');
    assert.equal(gotHash, wantHash, `non-stripboard analyze() drifted from 2f6fc5e on ${slug}`);
  }
}

// 2. Same-strip auto-join, uncut-strip net-short, cut-has-pin, cut-has-wire, pushed-through front jumper, and Build order
{
  const pin1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const dip4: OnboardPart = {
    label: 'IC4', kind: 'onboard', w: 4, h: 2,
    pins: [[0, 0, '1'], [0, 1, '2'], [3, 1, '3'], [3, 0, '4']],
    standoff_mm: 0, size_mm: [9, 5, 4],
  };
  const geom = setBoardStrips(makeBoardGeom(10, 6), true);
  const b: Board = {
    name: 'vero-ic',
    project: true,
    board: geom,
    parts: { u1: dip4, p1: pin1, p2: pin1 },
    nets: { VCC: ['u1.1', 'p1.1'], GND: ['u1.4', 'p2.1'], OUT: ['u1.2', 'u1.3'] },
  };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '03', row: 'E', rot: 0, pin1_checked: 'yes' }, // pins 1@03E, 4@06E (same row E!), 2@03D, 3@06D (same row D -> OUT joined by strip!)
    p1: { side: 'front', col: '01', row: 'E', rot: 0, pin1_checked: 'yes' }, // 01E shares strip left of cut with u1.1@03E!
    p2: { side: 'front', col: '09', row: 'B', rot: 0, pin1_checked: 'yes' }, // 09B on row B needs front jumper from row E right segment!
  };

  // Without cut on row E: VCC (03E) and GND (06E) short through uncut copper strip!
  const anUncut = analyze(b, { placed, wires: [] });
  const shortProb = anUncut.problems.find(p => p.code === 'net-short');
  assert.ok(shortProb && shortProb.text.includes('uncut copper strip'), `expected uncut strip short, got ${JSON.stringify(anUncut.problems)}`);
  // Meanwhile OUT (u1.2@03D and u1.3@06D) is ALREADY joined by row D's strip with 0 wires!
  assert.equal(anUncut.netStatus.find(n => n.net === 'OUT')?.state, 'ok');

  // Cut on a pin hole -> cut-has-pin error
  const anPinCut = analyze(b, { placed, wires: [], cuts: ['03E'] });
  assert.ok(anPinCut.problems.some(p => p.code === 'cut-has-pin'));

  // Cut at 05E + front jumper 08E -> 08B: 0 errors, 3/3 nets ok, 0 board turns, cut step comes FIRST!
  const cleanLay: Layout = {
    placed,
    wires: [{ id: 'j1', a: '08E', b: '08B', side: 'front', kind: 'jumper' }],
    cuts: ['05E'],
  };
  const anClean = analyze(b, cleanLay);
  assert.deepEqual(anClean.problems.filter(p => p.level === 'error'), []);
  assert.ok(anClean.netStatus.every(n => n.state === 'ok'), JSON.stringify(anClean.netStatus));
  assert.equal(anClean.order.steps[0].kind, 'cut');
  assert.equal(anClean.order.steps[0].id, '05E');
  assert.equal(anClean.order.steps.filter(s => s.kind === 'turn').length, 0, 'all stripboard work solders/cuts on back -> 0 turns');
  assert.deepEqual(fittedAt(b, cleanLay, -1).cuts, []);
  assert.deepEqual(fittedAt(b, cleanLay, 0).cuts, ['05E']);

  const sheet = benchSheet(b, cleanLay, '2026-12-29');
  assert.ok(sheet.includes('(stripboard)') && sheet.includes('Cut on the back face: 05E'));

  // Wire landing on cut hole -> cut-has-wire error
  const anWireCut = analyze(b, { placed, wires: [{ id: 'jbad', a: '05E', b: '08B', side: 'front', kind: 'jumper' }], cuts: ['05E'] });
  assert.ok(anWireCut.problems.some(p => p.code === 'cut-has-wire'));

  // Validation rejects duplicate or invalid cut holes
  assert.ok(validateLayout(b, { placed: {}, wires: [], cuts: ['99Z'] }).length > 0);
  assert.ok(validateLayout(b, { placed: {}, wires: [], cuts: ['05E', '05E'] }).length > 0);
  const validProj = createProject({ id: 'b_strip1', name: 'Vero', board: geom, parts: b.parts, nets: b.nets, layout: cleanLay });
  assert.equal(validateProject(validProj), null);
}

// 3. Auto-wirer + Agent CLI + Live Simulator on Stripboard!
{
  let p = run('new', [], { board: '4x6', stripboard: true, name: 'Strip Blink' }, null, env).project!;
  assert.equal(p.board.strips, true);
  p = run('add', ['fz-arduino-nano3-fix'], { id: 'u1' }, p, env).project!;
  p = run('add', ['kc-r-axial-din0207-l6-3m'], { id: 'r1', value: '220' }, p, env).project!;
  p = run('add', ['kc-led-d5-0mm'], { id: 'led1', value: 'red' }, p, env).project!;
  p = run('connect', ['DRV', 'u1.D3', 'r1.1'], {}, p, env).project!;
  p = run('connect', ['MID', 'r1.2', 'led1.A'], {}, p, env).project!;
  p = run('connect', ['GND', 'led1.K', 'u1.GND'], {}, p, env).project!;
  // Place Nano vertically (pins straddle columns 04 and 10 across rows S..E -> needs 15 automatic track cuts under Nano!)
  p = run('place', ['u1', '04S'], { side: 'front', rot: '0' }, p, env).project!;
  p = run('place', ['r1', '02H'], { side: 'front', rot: '90' }, p, env).project!;
  p = run('place', ['led1', '12C'], { side: 'front', rot: '90' }, p, env).project!;

  const wired = run('wire', [], {}, p, env);
  assert.equal(wired.reply.ok, true);
  p = wired.project!;
  assert.ok((p.layout.cuts?.length ?? 0) >= 10, `expected >=10 auto cuts under Nano, got ${p.layout.cuts?.length}`);
  const chk = (wired.reply.check as any);
  assert.equal(chk.done, true, `expected stripboard done=true, got ${JSON.stringify(chk)}`);
  assert.equal(chk.errors.length, 0);

  // Manual cut / uncut verbs
  const cutRes = run('cut', ['01A'], {}, p, env);
  assert.ok((cutRes.project!.layout.cuts ?? []).includes('01A'));
  const uncutRes = run('uncut', ['01A'], {}, cutRes.project!, env);
  assert.ok(!(uncutRes.project!.layout.cuts ?? []).includes('01A'));

  // Run live AVR Arduino simulation on the stripboard project via tools/perfboard.ts try!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-sim-'));
  const projPath = path.join(tmpDir, 'strip-blink.perfboard.json');
  const inoPath = path.join(tmpDir, 'blink.ino');
  fs.writeFileSync(projPath, JSON.stringify(p, null, 2));
  fs.writeFileSync(inoPath, 'void setup(){ pinMode(3, OUTPUT); digitalWrite(3, HIGH); } void loop(){}');
  const cli = (...a: string[]) => JSON.parse(execFileSync('node', [path.join(REPO_ROOT, 'tools/perfboard.ts'), ...a], { encoding: 'utf8' }));
  cli('code', projPath, inoPath);
  const simRes = cli('try', projPath, '--seconds', '0.3');
  assert.equal(simRes.ok, true);
  assert.deepEqual(simRes.faults, []);
  assert.ok(simRes.parts.led1.led.mA > 5, `expected stripboard LED lit (>5 mA), got ${JSON.stringify(simRes.parts.led1)}`);
}

// 4. cuts preserved through place auto, wire, boardToProject, defaultLayout; honest open reporting
{
  let p = run('new', [], { board: '4x6', stripboard: true }, null, env).project!;
  for (const id of ['r1', 'r2', 'r3']) p = run('add', ['kc-r-axial-din0207-l6-3m'], { id, value: '220' }, p, env).project!;
  p = run('add', ['kc-led-d5-0mm'], { id: 'led1' }, p, env).project!;
  p = run('place', ['r1', '03D'], {}, p, env).project!;
  p = run('place', ['led1', '09D'], {}, p, env).project!;
  p = run('connect', ['NA', 'r1.1', 'r2.1'], {}, p, env).project!;
  p = run('connect', ['NB', 'r1.2', 'r3.1'], {}, p, env).project!;
  p = run('connect', ['NC', 'led1.K', 'r2.2'], {}, p, env).project!;
  const cutOut = run('cut', ['05D', '08D'], {}, p, env);
  p = cutOut.project!;
  assert.deepEqual((cutOut.reply.check as any).errors, []);
  assert.deepEqual(p.layout.cuts, ['05D', '08D']);

  // Calling wire while r2 and r3 are unplaced must fail with place-parts-first (not fake 0/3 wired plan) and keep cuts
  assert.throws(
    () => run('wire', [], {}, p, env),
    (e: unknown) => e instanceof AgentError && e.code === 'place-parts-first' && Boolean(e.choices?.includes('r2') && e.choices?.includes('r3')),
  );
  assert.deepEqual(p.layout.cuts, ['05D', '08D']);

  // place r2 auto and place r3 auto succeed, cuts still ["05D","08D"], 0 errors
  const pr2 = run('place', ['r2', 'auto'], {}, p, env);
  assert.equal(pr2.reply.ok, true);
  p = pr2.project!;
  const pr3 = run('place', ['r3', 'auto'], {}, p, env);
  assert.equal(pr3.reply.ok, true);
  p = pr3.project!;
  assert.deepEqual(p.layout.cuts, ['05D', '08D']);
  assert.deepEqual((pr3.reply.check as any).errors, []);

  // wire keeps existing cuts; every connection is either joined or named as open in couldNotJoin and check.connections.open
  const wired = run('wire', [], {}, p, env);
  assert.equal(wired.reply.ok, true);
  p = wired.project!;
  for (const c of ['05D', '08D']) assert.ok(p.layout.cuts?.includes(c), `wire must keep existing cut ${c}`);
  const chk = wired.reply.check as any;
  const openNets = new Set<string>(chk.connections.open.map((o: any) => o.net));
  const couldNotJoinNets = new Set<string>(((wired.reply.couldNotJoin as any[]) ?? []).map((u: any) => u.net));
  assert.equal(chk.connections.joined + openNets.size, 3);
  assert.deepEqual(couldNotJoinNets, openNets, 'every open connection after wire must be named in couldNotJoin');
  for (const net of ['NA', 'NB', 'NC']) assert.ok(!openNets.has(net) || couldNotJoinNets.has(net));

  // boardToProject and defaultLayout preserve cuts
  const exported = boardToProject(toBoard(p), p.layout, { id: 'b_exp' });
  assert.deepEqual(exported.layout.cuts, p.layout.cuts);
  assert.deepEqual(defaultLayout({ ...toBoard(p), cuts: ['05D', '08D'] }).cuts, ['05D', '08D']);

  // --redo-all may replace user cuts
  const redone = run('wire', [], { 'redo-all': true }, p, env);
  assert.equal(redone.reply.ok, true);
  assert.ok(redone.project!.layout.cuts?.includes('04D'), '--redo-all recomputes stripboard cuts');
}

// 5. Property test: 2 random valid cuts survive every editing verb across 30 fixed-seed trials
{
  let seed = 7001;
  const rnd = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const base = run('new', [], { board: '4x6', stripboard: true }, null, env).project!;
  const allHoles: string[] = [];
  for (let r = 0; r < base.board.rows; r++) for (let c = 0; c < base.board.cols; c++) allHoles.push(holeIdAt(toBoard(base), c, r)!);
  const keepCuts = (p: typeof base, cuts: string[], verb: string, trial: number) => {
    for (const c of cuts) assert.ok(p.layout.cuts?.includes(c), `trial ${trial}: ${verb} dropped cut ${c} (got ${JSON.stringify(p.layout.cuts)})`);
  };
  let wireApplied = 0;
  for (let trial = 0; trial < 30; trial++) {
    let p = run('new', [], { board: '4x6', stripboard: true }, null, env).project!;
    p = run('add', ['kc-r-axial-din0207-l6-3m'], { id: 'r1', value: '220' }, p, env).project!;
    p = run('add', ['kc-r-axial-din0207-l6-3m'], { id: 'r2', value: '220' }, p, env).project!;
    p = run('add', ['kc-led-d5-0mm'], { id: 'led1' }, p, env).project!;
    p = run('place', ['r1', '02D'], {}, p, env).project!; // pins 02D, 06D
    const forbidden = new Set(['02D', '06D', '02M', '06M']);
    const pool = allHoles.filter(h => !forbidden.has(h));
    const i1 = rnd(pool.length);
    let i2 = rnd(pool.length - 1);
    if (i2 >= i1) i2++;
    const cuts = [pool[i1], pool[i2]];
    p = run('cut', cuts, {}, p, env).project!;
    keepCuts(p, cuts, 'cut', trial);

    // place (hole)
    p = run('place', ['r2', '02M'], {}, p, env).project!;
    keepCuts(p, cuts, 'place (hole)', trial);

    // place auto
    p = run('place', ['led1', 'auto'], {}, p, env).project!;
    keepCuts(p, cuts, 'place auto', trial);

    // connect
    p = run('connect', ['NA', 'r1.1', 'r2.1'], {}, p, env).project!;
    p = run('connect', ['NB', 'r2.2', 'led1.K'], {}, p, env).project!;
    keepCuts(p, cuts, 'connect', trial);

    // link
    p = run('link', ['r1.1', 'r2.1'], { side: 'front' }, p, env).project!;
    keepCuts(p, cuts, 'link', trial);

    // unwire
    p = run('unwire', [], {}, p, env).project!;
    keepCuts(p, cuts, 'unwire', trial);

    // wire (may apply plan or refuse if random cuts completely box in a pin; either way original cuts remain)
    try {
      const w = run('wire', [], {}, p, env);
      if (w.project) { p = w.project; wireApplied++; }
    } catch (e) {
      if (!(e instanceof AgentError)) throw e;
    }
    keepCuts(p, cuts, 'wire', trial);

    // disconnect
    p = run('disconnect', ['NB'], {}, p, env).project!;
    keepCuts(p, cuts, 'disconnect', trial);

    // remove
    p = run('remove', ['led1'], {}, p, env).project!;
    keepCuts(p, cuts, 'remove', trial);
  }
  assert.ok(wireApplied >= 25, `expected wire to apply on most trials, got ${wireApplied}/30`);
}

// 6. stripboard net-short distinguishes uncut copper strip from shorting wire
{
  const pin1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const b: Board = {
    name: 'short-cause',
    project: true,
    board: setBoardStrips(makeBoardGeom(10, 8), true),
    parts: { a1: pin1, a2: pin1, b1: pin1, b2: pin1, c1: pin1, d1: pin1 },
    nets: { NA: ['a1.1', 'a2.1'], NB: ['b1.1', 'b2.1'], NC: ['c1.1'], ND: ['d1.1'] },
  };
  const placed: Layout['placed'] = {
    a1: { side: 'front', col: '02', row: 'G', rot: 0, pin1_checked: 'yes' },
    a2: { side: 'front', col: '02', row: 'F', rot: 0, pin1_checked: 'yes' },
    b1: { side: 'front', col: '08', row: 'G', rot: 0, pin1_checked: 'yes' },
    b2: { side: 'front', col: '08', row: 'E', rot: 0, pin1_checked: 'yes' },
    c1: { side: 'front', col: '02', row: 'C', rot: 0, pin1_checked: 'yes' },
    d1: { side: 'front', col: '02', row: 'B', rot: 0, pin1_checked: 'yes' },
  };
  const baseWires: Layout['wires'] = [
    { id: 'wa', a: '01G', b: '01F', side: 'front', kind: 'jumper' },
    { id: 'wb', a: '09G', b: '09E', side: 'front', kind: 'jumper' },
  ];
  const badWire = { id: 'wbad', a: '02C', b: '02B', side: 'front' as const, kind: 'jumper' as const };

  // Clean baseline with separating cut at 05G
  assert.deepEqual(analyze(b, { placed, wires: baseWires, cuts: ['05G'] }).problems.filter(p => p.level === 'error'), []);

  // (a) Wired stripboard, remove separating cut 05G: uncut copper strip message, no wires named or in refs
  const shortsA = analyze(b, { placed, wires: baseWires, cuts: [] }).problems.filter(p => p.code === 'net-short');
  assert.equal(shortsA.length, 1);
  assert.match(shortsA[0].text, /joined by an uncut copper strip/);
  assert.ok(!shortsA[0].text.includes('remove or move one of') && !shortsA[0].text.includes('01G') && !shortsA[0].text.includes('09G'), shortsA[0].text);
  assert.deepEqual(shortsA[0].refs.wires, []);

  // (b) Jumper wire joins two connections on otherwise separated strips: keeps "remove or move one of" and names wire
  const shortsB = analyze(b, { placed, wires: [...baseWires, badWire], cuts: ['05G'] }).problems.filter(p => p.code === 'net-short');
  assert.equal(shortsB.length, 1);
  assert.ok(shortsB[0].text.includes('remove or move one of') && shortsB[0].text.includes('02C to 02B (front)'), shortsB[0].text);
  assert.deepEqual(shortsB[0].refs.wires, ['wbad']);

  // (c) Both at once on one board: one message of each kind
  const shortsC = analyze(b, { placed, wires: [...baseWires, badWire], cuts: [] }).problems.filter(p => p.code === 'net-short');
  assert.equal(shortsC.length, 2);
  const stripMsg = shortsC.find(p => /joined by an uncut copper strip/.test(p.text));
  const wireMsg = shortsC.find(p => p.text.includes('remove or move one of'));
  assert.ok(stripMsg && stripMsg.text.includes('NA') && stripMsg.text.includes('NB') && stripMsg.refs.wires.length === 0, JSON.stringify(shortsC));
  assert.ok(wireMsg && wireMsg.text.includes('NC') && wireMsg.text.includes('ND') && wireMsg.text.includes('02C to 02B (front)'), JSON.stringify(shortsC));
  assert.deepEqual(wireMsg.refs.wires, ['wbad']);
}

// 7. three-way stripboard net-short classification (strip alone, wire alone, strip + wire)
{
  // (a) Exact reproduction sequence: jumper between two free strip holes
  let p = run('new', [], { board: '4x6', stripboard: true }, null, env).project!;
  for (const id of ['r1', 'r2', 'r3', 'r4']) p = run('add', ['kc-r-axial-din0207-l6-3m'], { id, value: '220' }, p, env).project!;
  for (const [id, hole] of [['r1', '03D'], ['r2', '03H'], ['r3', '03L'], ['r4', '03P']]) p = run('place', [id, hole], {}, p, env).project!;
  p = run('cut', ['05D', '05H', '05L', '05P'], {}, p, env).project!;
  p = run('connect', ['NA', 'r1.2', 'r3.2'], {}, p, env).project!;
  const connB = run('connect', ['NB', 'r2.2', 'r4.2'], {}, p, env);
  p = connB.project!;
  assert.deepEqual((connB.reply.check as any).errors, []);
  const linked = run('link', ['10D', '10H'], {}, p, env);
  p = linked.project!;
  const shortsA = analyze(toBoard(p), p.layout).problems.filter(pr => pr.code === 'net-short');
  assert.equal(shortsA.length, 1);
  assert.equal(shortsA[0].text, 'Nets NA and NB are joined through a copper strip and a wire: cut the strip between them, or remove or move one of: 10D to 10H (front).');
  assert.deepEqual(shortsA[0].refs.wires, ['m1']);

  const pin1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const b: Board = {
    name: 'short-three-way',
    project: true,
    board: setBoardStrips(makeBoardGeom(10, 10), true),
    parts: { a1: pin1, a2: pin1, b1: pin1, b2: pin1, c1: pin1, d1: pin1, e1: pin1, f1: pin1 },
    nets: { NA: ['a1.1', 'a2.1'], NB: ['b1.1', 'b2.1'], NC: ['c1.1'], ND: ['d1.1'], NE: ['e1.1'], NF: ['f1.1'] },
  };
  const placed: Layout['placed'] = {
    a1: { side: 'front', col: '02', row: 'J', rot: 0, pin1_checked: 'yes' },
    a2: { side: 'front', col: '02', row: 'I', rot: 0, pin1_checked: 'yes' },
    b1: { side: 'front', col: '08', row: 'J', rot: 0, pin1_checked: 'yes' },
    b2: { side: 'front', col: '08', row: 'H', rot: 0, pin1_checked: 'yes' },
    c1: { side: 'front', col: '02', row: 'F', rot: 0, pin1_checked: 'yes' },
    d1: { side: 'front', col: '02', row: 'E', rot: 0, pin1_checked: 'yes' },
    e1: { side: 'front', col: '02', row: 'C', rot: 0, pin1_checked: 'yes' },
    f1: { side: 'front', col: '02', row: 'B', rot: 0, pin1_checked: 'yes' },
  };
  const baseWires: Layout['wires'] = [
    { id: 'wa', a: '01J', b: '01I', side: 'front', kind: 'jumper' },
    { id: 'wb', a: '09J', b: '09H', side: 'front', kind: 'jumper' },
  ];
  const wcd = { id: 'wcd', a: '02F', b: '02E', side: 'front' as const, kind: 'jumper' as const };
  const wef = { id: 'wef', a: '08C', b: '08B', side: 'front' as const, kind: 'jumper' as const };
  assert.deepEqual(analyze(b, { placed, wires: baseWires, cuts: ['05J'] }).problems.filter(pr => pr.level === 'error'), []);

  // (b) Wired stripboard, remove cut between two pins on one strip: strip-alone wording, no wires
  const shortsB = analyze(b, { placed, wires: baseWires, cuts: [] }).problems.filter(pr => pr.code === 'net-short');
  assert.equal(shortsB.length, 1);
  assert.equal(shortsB[0].text, 'Nets NA and NB are joined by an uncut copper strip on row J: cut the strip between them.');
  assert.deepEqual(shortsB[0].refs.wires, []);

  // (c) Jumper soldered pin hole to pin hole across two connections: wire wording, names that wire
  const shortsC = analyze(b, { placed, wires: [...baseWires, wcd], cuts: ['05J'] }).problems.filter(pr => pr.code === 'net-short');
  assert.equal(shortsC.length, 1);
  assert.equal(shortsC[0].text, 'Nets NC and ND are joined: remove or move one of: 02F to 02E (front).');
  assert.deepEqual(shortsC[0].refs.wires, ['wcd']);

  // (d) All three on one board give one message of each kind
  const shortsD = analyze(b, { placed, wires: [...baseWires, wcd, wef], cuts: [] }).problems.filter(pr => pr.code === 'net-short');
  assert.equal(shortsD.length, 3);
  const sStrip = shortsD.find(pr => pr.text.includes('NA and NB'));
  const sWire = shortsD.find(pr => pr.text.includes('NC and ND'));
  const sBoth = shortsD.find(pr => pr.text.includes('NE and NF'));
  assert.equal(sStrip?.text, 'Nets NA and NB are joined by an uncut copper strip on row J: cut the strip between them.');
  assert.deepEqual(sStrip?.refs.wires, []);
  assert.equal(sWire?.text, 'Nets NC and ND are joined: remove or move one of: 02F to 02E (front).');
  assert.deepEqual(sWire?.refs.wires, ['wcd']);
  assert.equal(sBoth?.text, 'Nets NE and NF are joined through a copper strip and a wire: cut the strip between them, or remove or move one of: 08C to 08B (front).');
  assert.deepEqual(sBoth?.refs.wires, ['wef']);

  // Pins sharing a hole on a stripboard keep unchanged wording
  const overlapShorts = analyze(b, { placed: { ...placed, d1: { ...placed.c1 } }, wires: baseWires, cuts: ['05J'] }).problems.filter(pr => pr.code === 'net-short');
  assert.equal(overlapShorts.length, 1);
  assert.equal(overlapShorts[0].text, 'Nets NC and ND are joined by pins sharing a hole.');
  assert.deepEqual(overlapShorts[0].refs.wires, []);
}

// 8. stripboard SVG strips/cuts, CLI mkdir, stripboard wire cut/joint fixes, Arduino open-drain TM1637
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-b20-'));
  const cli = (...a: string[]) => JSON.parse(execFileSync('node', [path.join(REPO_ROOT, 'tools/perfboard.ts'), ...a], { encoding: 'utf8' }));
  assert.equal(cli('new', path.join(tmpDir, 'nested', 'board.perfboard.json'), '--board', '4x6', '--stripboard').ok, true);
  let p = run('new', [], { cols: '32', rows: '20', stripboard: true }, null, env).project!;
  p = run('cut', ['05D'], {}, p, env).project!;
  const svgBack = boardSvg(p, 'back');
  assert.ok(svgBack.includes('<title>cut 05D</title>') && svgBack.includes('data-strip='), 'stripboard back SVG must draw strips and cut markers');
  for (const [id, sid, fl] of [['u1', 'fz-arduino-nano3-fix', {}], ['digits', 'pw-tm1637-display', { raised: '2.5' }], ['c1', 'kc-c-disc-d5-0mm-w2-5mm', { value: '100nF' }], ['sw', 'kc-sw-push-6mm', {}]] as const)
    p = run('add', [sid], { id, ...fl }, p, env).project!;
  for (const net of [['VCC', 'u1.5V', 'digits.VCC', 'c1.1'], ['GND', 'u1.GND', 'digits.GND', 'c1.2', 'sw.2'], ['CLK', 'u1.D8', 'digits.CLK'], ['DIO', 'u1.D9', 'digits.DIO'], ['BTN', 'u1.D10', 'sw.1']])
    p = run('connect', net, {}, p, env).project!;
  for (const [id, h, rot] of [['u1', '09C', '180'], ['digits', '28M', '270'], ['c1', '30O', '270'], ['sw', '16E', '0']])
    p = run('place', [id, h], { rot }, p, env).project!;
  const w = run('wire', [], {}, p, env);
  assert.equal((w.reply.check as any).done, true, `stripboard wire failed: ${JSON.stringify(w.reply.check)}`);
  assert.ok(!w.project!.layout.cuts?.includes('10O'), `cut squeezed next to u1.D10: ${JSON.stringify(w.project!.layout.cuts)}`);
  assert.equal((w.reply.check as any).warnings.kinds?.['wire-over-joint']?.count ?? 0, 0, 'stripboard wire-over-joint');
  const tmProj = path.join(tmpDir, 'tm.perfboard.json'), tmIno = path.join(tmpDir, 'tm.ino');
  fs.writeFileSync(tmProj, JSON.stringify(w.project!, null, 2));
  fs.writeFileSync(tmIno, '#include <TM1637Display.h>\nTM1637Display d(8, 9);\nvoid setup(){ d.setBrightness(5); d.showNumberDec(1234, true); }\nvoid loop(){}');
  cli('code', tmProj, tmIno);
  const sim = cli('try', tmProj, '--seconds', '0.4');
  assert.equal(sim.ok, true);
  assert.deepEqual(sim.notes, [], `false TM1637 note: ${JSON.stringify(sim.notes)}`);
  assert.ok(sim.displays[0].litPixels > 100, `TM1637 blank: ${JSON.stringify(sim.displays)}`);
}

// 9A. stripboard unplanned-pin on uncut strips (with or without wires)
{
  const mcu: OnboardPart = { label: 'MCU', kind: 'onboard', w: 5, h: 6, standoff_mm: 2, size_mm: [12, 14, 3],
    pins: [[0, 0, 'SIG'], [4, 0, 'A1'], [0, 1, 'TX'], [4, 1, 'VIN'], [0, 2, 'RESET'], [4, 2, 'RESET 2'], [0, 3, 'RST'], [4, 3, 'RST'], [0, 4, 'AUX'], [0, 5, 'LONE']],
    joined: [['RESET', 'RESET 2']] };
  const p1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const b: Board = { name: 'b22a', project: true, board: setBoardStrips(makeBoardGeom(12, 8), true), parts: { u1: mcu, r1: p1, p2: p1 }, nets: { SIG: ['u1.SIG', 'r1.1'] } };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'H', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '01', row: 'H', rot: 0, pin1_checked: 'yes' },
    p2: { side: 'front', col: '10', row: 'D', rot: 0, pin1_checked: 'yes' },
  };
  const checkW = (wires: Layout['wires'], cuts: string[]) => analyze(b, { placed, wires, cuts }).problems.filter(pr => pr.code === 'unplanned-pin');
  for (const wires of [[] as Layout['wires'], [{ id: 'w1', a: '03H', b: '03B', side: 'front' as const, kind: 'jumper' as const }]]) {
    const ws = checkW(wires, []);
    assert.equal(ws.length, 3, `expected 3 unplanned-pin warnings (wires=${wires.length}), got ${JSON.stringify(ws.map(w => w.text))}`);
    assert.ok(ws.some(w => w.text.includes('u1.A1') && w.text.includes('SIG') && /\brow H\b/.test(w.text) && w.at?.endsWith('H')));
    assert.ok(ws.some(w => w.text.includes('u1.TX') && w.text.includes('u1.VIN') && /\brow G\b/.test(w.text) && w.at?.endsWith('G')));
    assert.ok(ws.some(w => w.text.includes('u1.AUX') && w.text.includes('p2.1') && /\brow D\b/.test(w.text) && w.at?.endsWith('D')));
  }
  assert.deepEqual(checkW([], ['04H', '04G', '06D']), []);
  assert.deepEqual(analyze({ ...b, board: setBoardStrips(makeBoardGeom(12, 8), false) }, { placed, wires: [] }).problems.filter(pr => pr.code === 'unplanned-pin'), []);
}

// 9B. strip net-short errors get a hole location and name the strip row
{
  const p1: OnboardPart = { label: 'Pin', kind: 'onboard', w: 1, h: 1, pins: [[0, 0, '1']], standoff_mm: 0, size_mm: [2, 2, 3] };
  const b: Board = { name: 'b22b', project: true, board: setBoardStrips(makeBoardGeom(10, 6), true), parts: { a1: p1, a2: p1, b1: p1, b2: p1 }, nets: { NA: ['a1.1', 'a2.1'], NB: ['b1.1', 'b2.1'] } };
  const placed: Layout['placed'] = { a1: { side: 'front', col: '02', row: 'E', rot: 0, pin1_checked: 'yes' }, a2: { side: 'front', col: '02', row: 'D', rot: 0, pin1_checked: 'yes' }, b1: { side: 'front', col: '08', row: 'E', rot: 0, pin1_checked: 'yes' }, b2: { side: 'front', col: '08', row: 'D', rot: 0, pin1_checked: 'yes' } };
  for (const wires of [[] as Layout['wires'], [{ id: 'w1', a: '01E', b: '01D', side: 'front' as const, kind: 'jumper' as const }]]) {
    const sh = analyze(b, { placed, wires, cuts: [] }).problems.filter(pr => pr.code === 'net-short');
    assert.equal(sh.length, 2);
    assert.equal(new Set(sh.map(s => s.text)).size, 2);
    for (const row of ['D', 'E']) assert.ok(sh.some(s => new RegExp(`\\brow ${row}\\b`).test(s.text) && s.at?.endsWith(row) && s.items.includes(s.at)));
  }
}

// 9C. link defaults to front on stripboard, back on perfboard, --side overrides
{
  let ps = run('new', [], { board: '4x6', stripboard: true }, null, env).project!;
  ps = run('link', ['01A', '01C'], {}, ps, env).project!;
  ps = run('link', ['02A', '02C'], { side: 'back' }, ps, env).project!;
  assert.equal(ps.layout.wires[0].side, 'front');
  assert.equal(ps.layout.wires[1].side, 'back');
  let pp = run('new', [], { board: '4x6' }, null, env).project!;
  pp = run('link', ['01A', '01C'], {}, pp, env).project!;
  assert.equal(pp.layout.wires[0].side, 'back');
}

// 9D. auto-cutter chooses a cut that leaves front-free holes beside flat bodies
{
  let p = run('new', [], { cols: '24', rows: '12', stripboard: true }, null, env).project!;
  for (const [id, sid] of [['l1', 'kc-led-d5-0mm'], ['l2', 'kc-led-d5-0mm'], ['l3', 'kc-led-d5-0mm'], ['r1', 'kc-r-axial-din0207-l6-3m'], ['r2', 'kc-r-axial-din0207-l6-3m'], ['r3', 'kc-r-axial-din0207-l6-3m']])
    p = run('add', [sid], { id }, p, env).project!;
  for (const net of [['N1', 'l1.A', 'r1.1'], ['N2', 'l2.A', 'r2.1'], ['N3', 'l3.A', 'r3.1'], ['GND', 'l1.K', 'l2.K', 'l3.K', 'r1.2', 'r2.2', 'r3.2']])
    p = run('connect', net, {}, p, env).project!;
  for (const [id, h] of [['l1', '06I'], ['l2', '10I'], ['l3', '14I'], ['r1', '05D'], ['r2', '10D'], ['r3', '15D']])
    p = run('place', [id, h], { rot: '270' }, p, env).project!;
  const w = run('wire', [], {}, p, env);
  assert.equal((w.reply.check as any).done, true, `expected all LEDs wired: ${JSON.stringify(w.reply.couldNotJoin ?? w.reply.check)}`);
}

console.log('stripboard.test.ts ok');
