import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyze, check, cover, fittedAt, joints } from '../core/access.ts';
import { loadBoard, parseHoleId, pinCoords } from '../core/board.ts';
import { applyExtras } from '../core/extras.ts';
import { makeBoardGeom, toBoard } from '../core/project.ts';
import { type ShelfEntry, shelfToPart } from '../core/shelf.ts';
import type { Board, Layout, OnboardPart, Side } from '../core/types.ts';
import { isResistor, parseValue } from '../third_party/perfwright/core/names.mjs';
import {
  type BenchReadingValue,
  type BenchSimOptions,
  type FaultCause,
  expectedBoardVolts,
  findBoardFault,
  meterPlan,
  meterPlanWithSim,
  realBoardNeighbours,
} from './bench.ts';
import { PerfwrightSimEngine } from './live.ts';
import { loadCatalogNode, loadWasmBytesNode } from './nodeLoad.ts';
import { instantiatePerfsim } from './runtime.ts';

const ROOT = new URL('../..', import.meta.url);
const readText = (rel: string) => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const readJson = (rel: string) => JSON.parse(readText(rel));

const cat = loadCatalogNode();
const wasm = await instantiatePerfsim(loadWasmBytesNode());
const shelfRaw = readJson('public/shelf.json');
const shelfById = new Map<string, ShelfEntry>(shelfRaw.parts.map((e: ShelfEntry) => [e.id, e]));
const getShelf = (id: string) => {
  const hit = shelfById.get(id);
  if (!hit) throw new Error(`Missing shelf entry: ${id}`);
  return hit;
};

const holeOf = (board: Board, placed: Layout['placed'], pid: string, pinName: string): string => {
  const pc = pinCoords(board, pid, placed[pid]).find(p => p.pinName === pinName);
  if (!pc?.node) throw new Error(`Missing pin ${pid}.${pinName}`);
  return pc.node;
};

/** Deterministic seeded PRNG (mulberry32) so noise is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Run PerfwrightSimEngine without active user code (idle sketch for MCU boards, null for non-MCU) and return netVolts + pinVolts. */
function liveIdleVolts(
  board: Board,
  layout: Layout,
  opts: BenchSimOptions = {},
): { netVolts: Record<string, number>; pinVolts: Record<string, number>; holeVolts: Record<string, number>; powered: boolean } {
  const eng = new PerfwrightSimEngine(cat, wasm);
  // Determine whether board has an MCU and which language idle code it accepts
  const probe = expectedBoardVolts(board, layout, cat, wasm.exports, opts);
  const mcuPart = Object.values(probe.translated.parts).find(
    p => p.matchedId && /^(arduino|esp|rpi|atmega|attiny|pro-mini|seeed|nodemcu|wemos)/.test(p.matchedId),
  );
  let idleCode: { name: string; text: string } | null = null;
  if (mcuPart?.matchedId) {
    const isPy = /^(esp|rpi|seeed-xiao-rp|nodemcu|wemos)/.test(mcuPart.matchedId);
    idleCode = isPy
      ? { name: 'idle.py', text: 'pass\n' }
      : { name: 'idle.ino', text: 'void setup(){}\nvoid loop(){}\n' };
  }
  try {
    eng.load({
      board,
      layout,
      code: idleCode,
      power: opts.power,
      supplyVolts: opts.supplyVolts,
      values: opts.values,
    });
    for (const [k, v] of Object.entries(opts.state ?? {})) {
      eng.setInput(k, v);
    }
    eng.start();
    const st = eng.step(0.25, 800);
    eng.dispose();
    return { netVolts: st.netVolts, pinVolts: st.pinVolts, holeVolts: st.holeVolts, powered: st.powered };
  } catch {
    // Dead short across an ideal voltage source (e.g. +9V bridged straight to GND): supply collapses to 0 V
    eng.dispose();
    return { netVolts: {}, pinVolts: {}, holeVolts: {}, powered: false };
  }
}

/** Verify every probe point in every meterPlan card is a real soldered, uncovered hole at that step. */
function assertMeterPlanValid(name: string, board: Board, layout: Layout) {
  const a = analyze(board, layout);
  const steps = a.order.steps;
  const plan = meterPlan(board, layout);
  const cov: Record<Side, Map<string, { partId: string; standoff_mm: number }[]>> = {
    front: cover(board, layout, 'front'),
    back: cover(board, layout, 'back'),
  };
  const allJoints = joints(board, layout);

  for (const card of plan.cards) {
    assert.ok(card.afterStepIndex >= 0 && card.afterStepIndex < steps.length, `${name}: bad stepIndex`);
    assert.equal(card.afterStepId, steps[card.afterStepIndex].id, `${name}: afterStepId mismatch`);
    const fitted = fittedAt(board, layout, card.afterStepIndex);
    const fittedPartsSet = new Set(fitted.parts);
    const solderedOnFace: Record<Side, Set<string>> = { front: new Set(), back: new Set() };
    for (const j of allJoints) {
      if (fittedPartsSet.has(j.partId)) solderedOnFace[j.face].add(j.node);
    }
    for (let i = 0; i <= card.afterStepIndex; i++) {
      for (const h of steps[i].holes) solderedOnFace[steps[i].solderFace].add(h);
    }
    for (const p of card.pairs) {
      assert.ok(parseHoleId(board, p.holeA), `${name}: holeA ${p.holeA} is valid hole`);
      assert.ok(parseHoleId(board, p.holeB), `${name}: holeB ${p.holeB} is valid hole`);
      assert.notEqual(p.holeA, p.holeB, `${name}: distinct probe holes`);
      assert.ok(
        solderedOnFace[p.face].has(p.holeA) || solderedOnFace.front.has(p.holeA) || solderedOnFace.back.has(p.holeA),
        `${name}: holeA ${p.holeA} must be soldered by step ${card.afterStepIndex}`,
      );
      assert.ok(
        solderedOnFace[p.face].has(p.holeB) || solderedOnFace.front.has(p.holeB) || solderedOnFace.back.has(p.holeB),
        `${name}: holeB ${p.holeB} must be soldered by step ${card.afterStepIndex}`,
      );
      // Must not be covered on probe face by another already-fitted part
      for (const h of [p.holeA, p.holeB]) {
        const ownParts = new Set((a.check.nodeToPins.get(h) ?? []).map(r => r.split('.')[0]));
        const blockers = (cov[p.face].get(h) ?? []).filter(
          e => fittedPartsSet.has(e.partId) && !ownParts.has(e.partId),
        );
        assert.equal(blockers.length, 0, `${name}: probe ${h} on ${p.face} covered by ${blockers.map(b => b.partId)}`);
      }
      // Plain words check: no jargon, no emojis, no exclamation marks
      for (const txt of [card.title, card.how, p.expect, p.note ?? '', p.help]) {
        assert.ok(!/!/.test(txt), `${name}: no exclamation mark in "${txt}"`);
        assert.ok(!/\b(net|node|continuity)\b/i.test(txt), `${name}: no jargon in "${txt}"`);
      }
    }
  }
  return plan;
}

// ============================================================================
// Load example boards
// ============================================================================
const nlProj = readJson('examples/night-light.perfboard.json');
const nlBoard = toBoard(nlProj);
const nlLayout: Layout = nlProj.layout;

const crBoard = applyExtras(
  loadBoard(readText('public/boards/curator-radio.js')),
  readJson('public/boards/curator-radio.3d.json'),
);
const crComplete: Layout = readJson('examples/curator-radio.rev2-complete.layout.json');
const crCorrected: Layout = readJson('examples/curator-radio.rev2-corrected.layout.json');
const crFitted: Layout = readJson('examples/curator-radio.rev2-fitted.layout.json');

// ============================================================================
// 1. meterPlan on every example board + edge cases (low-R, coil, no supply, skipped part)
// ============================================================================
{
  const nlPlan = assertMeterPlanValid('night-light', nlBoard, nlLayout);
  const crCompPlan = assertMeterPlanValid('curator-radio-complete', crBoard, crComplete);
  const crCorrPlan = assertMeterPlanValid('curator-radio-corrected', crBoard, crCorrected);
  const crFitPlan = assertMeterPlanValid('curator-radio-fitted', crBoard, crFitted);

  // Typical 20-step board gets 3-5 cards (incl. power card)
  const nlTotalCards = nlPlan.cards.length + (nlPlan.power ? 1 : 0);
  assert.ok(nlTotalCards >= 2 && nlTotalCards <= 6, `night-light cards=${nlTotalCards}`);
  // Night light has capacitor c1 across VIN_SW and GND -> must mention capacitor chirp
  assert.ok(
    nlPlan.cards.some(c => c.pairs.some(p => /capacitor/i.test(p.note ?? ''))),
    'night-light short check must mention capacitor chirp',
  );
  // curator-radio-complete has tft covering joints -> must have a covered card right before tft
  const covCards = crCompPlan.cards.filter(c => c.kind === 'covered');
  assert.equal(covCards.length, 1, `curator-radio-complete should have 1 covered card, got ${covCards.length}`);
  assert.equal(covCards[0].face, 'front', 'covered check is on front face before tft goes on');
  assert.ok(
    covCards[0].pairs.some(p => (p.holeA === '07L' && p.holeB === '14L') || (p.holeA === '14L' && p.holeB === '07L')),
    'covered card tests 07L to 14L before tft covers 14L',
  );

  // Low-resistance (< 50 ohm) path: 10 ohm resistor across 5V and GND -> asks for ohms, not beep!
  const lowRBoard: Board = {
    name: 'low-r-test',
    project: true,
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      j1: shelfToPart(getShelf('kc-1x02-p2-54mm-vertical'), { label: 'Power header' }) as OnboardPart,
      r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10R', value: '10' }) as OnboardPart,
    },
    nets: { '5V': ['j1.1', 'r1.1'], GND: ['j1.2', 'r1.2'] },
  };
  const lowRPlaced: Layout['placed'] = {
    j1: { side: 'front', col: '02', row: 'P', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '05', row: 'P', rot: 0, pin1_checked: 'yes' },
  };
  const lowRLayout: Layout = {
    placed: lowRPlaced,
    wires: [
      { id: 'w1', a: holeOf(lowRBoard, lowRPlaced, 'j1', '1'), b: holeOf(lowRBoard, lowRPlaced, 'r1', '1'), side: 'back' },
      { id: 'w2', a: holeOf(lowRBoard, lowRPlaced, 'j1', '2'), b: holeOf(lowRBoard, lowRPlaced, 'r1', '2'), side: 'back' },
    ],
  };
  const lowRPlan = meterPlan(lowRBoard, lowRLayout);
  const lowRPair = lowRPlan.cards.at(-1)?.pairs[0];
  assert.ok(lowRPair, 'low-R board should still produce a check pair');
  assert.equal(lowRPair.mode, 'ohms', '10 ohm path must switch to ohms mode, not beep');
  assert.match(lowRPair.expect, /10 ohms/i);

  // Inductor/coil (< 2 ohm DC) across supply & ground -> omitted from beep check with honest note
  const coilBoard = structuredClone(lowRBoard);
  coilBoard.parts.r1 = { ...coilBoard.parts.r1, label: 'Inductor 100 uH', source: 'pw-ind-axial', value: '100uH' } as OnboardPart;
  const coilPlan = meterPlan(coilBoard, lowRLayout);
  assert.equal(coilPlan.cards.length, 0, 'direct inductor across power & ground must not produce false-alarm beep check');
  assert.ok(coilPlan.issues.some(s => /Inductor|coil|low-resistance/i.test(s)), 'coil omission must be explained');

  // Board with no supply and no ground -> plain sentence, no crash
  const noPwrBoard: Board = {
    name: 'no-power',
    project: true,
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 1k', value: '1k' }) as OnboardPart,
      r2: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 2k', value: '2k' }) as OnboardPart,
    },
    nets: { A: ['r1.1', 'r2.1'] },
  };
  const noPwrPlaced: Layout['placed'] = {
    r1: { side: 'front', col: '02', row: 'P', rot: 0, pin1_checked: 'yes' },
    r2: { side: 'front', col: '02', row: 'M', rot: 0, pin1_checked: 'yes' },
  };
  const noPwrLayout: Layout = {
    placed: noPwrPlaced,
    wires: [{ id: 'w1', a: holeOf(noPwrBoard, noPwrPlaced, 'r1', '1'), b: holeOf(noPwrBoard, noPwrPlaced, 'r2', '1'), side: 'back' }],
  };
  const noPwrExp = expectedBoardVolts(noPwrBoard, noPwrLayout, cat, wasm.exports);
  assert.equal(noPwrExp.ok, false);
  assert.ok(noPwrExp.reason && /ground|power/i.test(noPwrExp.reason));

  // Unmodelled ("skipped") part -> never guess a voltage for its net!
  const skipBoard: Board = {
    name: 'skip-test',
    project: true,
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      bat: shelfToPart(getShelf('pw-battery-9v'), { label: '9V Battery' }) as OnboardPart,
      myst: {
        label: 'Mystery Flux Module',
        kind: 'onboard',
        w: 3,
        h: 1,
        pins: [
          [0, 0, 'VCC'],
          [1, 0, 'OUT'],
          [2, 0, 'GND'],
        ],
      },
      r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10k', value: '10k' }) as OnboardPart,
    },
    nets: {},
  };
  const skipPlaced: Layout['placed'] = {
    bat: { side: 'front', col: '02', row: 'P', rot: 0, pin1_checked: 'yes' },
    myst: { side: 'front', col: '06', row: 'P', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '06', row: 'L', rot: 0, pin1_checked: 'yes' },
  };
  const skipLayout: Layout = {
    placed: skipPlaced,
    wires: [
      { id: 'w1', a: holeOf(skipBoard, skipPlaced, 'bat', '+'), b: holeOf(skipBoard, skipPlaced, 'myst', 'VCC'), side: 'back' },
      { id: 'w2', a: holeOf(skipBoard, skipPlaced, 'bat', '-'), b: holeOf(skipBoard, skipPlaced, 'myst', 'GND'), side: 'back' },
      { id: 'w3', a: holeOf(skipBoard, skipPlaced, 'myst', 'OUT'), b: holeOf(skipBoard, skipPlaced, 'r1', '1'), side: 'back' },
      { id: 'w4', a: holeOf(skipBoard, skipPlaced, 'r1', '2'), b: holeOf(skipBoard, skipPlaced, 'bat', '-'), side: 'back' },
    ],
  };
  const skipExp = expectedBoardVolts(skipBoard, skipLayout, cat, wasm.exports);
  assert.equal(skipExp.ok, true);
  assert.ok(skipExp.skippedParts.includes('Mystery Flux Module'), 'unmodelled part reported');
  assert.ok(
    !skipExp.rows.some(r => r.label.includes('OUT')),
    'must never print a guessed voltage for an unmodelled part OUT pin',
  );

  // Print summary of example plans + full text of every card for night-light
  console.log('=== 1. METER PLAN SUMMARY ===');
  for (const [label, p] of [
    ['night-light', nlPlan],
    ['curator-radio-complete', crCompPlan],
    ['curator-radio-corrected', crCorrPlan],
    ['curator-radio-fitted', crFitPlan],
  ] as const) {
    console.log(
      `  ${label}: ${p.cards.length} unpowered cards (${p.cards.map(c => `${c.kind}@${c.afterStepId}`).join(', ')}) + power=${Boolean(p.power)}`,
    );
  }
  const nlFull = meterPlanWithSim(nlBoard, nlLayout, cat, wasm.exports, { power: 'usb:u1' });
  console.log('\n--- NIGHT LIGHT FULL CARDS (USB power) ---');
  for (const c of nlFull.plan.cards) {
    console.log(`CARD [${c.kind}] after=${c.afterStepId}: ${c.title} | ${c.how}`);
    for (const pr of c.pairs) {
      console.log(`  PAIR: ${pr.holeA} (${pr.labelA}) <-> ${pr.holeB} (${pr.labelB}) | ${pr.expect}${pr.note ? ' | ' + pr.note : ''}`);
      console.log(`    NOT RIGHT: ${pr.help}`);
    }
  }
  if (nlFull.plan.power) {
    console.log(`CARD [power] after=${nlFull.plan.power.afterStepId}: ${nlFull.plan.power.title} | ${nlFull.plan.power.how}`);
    for (const r of nlFull.plan.power.rows) {
      console.log(`  ROW: ${r.hole} (${r.label}) -> ${r.expectedText} [${r.tolLow}..${r.tolHigh} V] supply=${r.isSupply}`);
    }
    if (nlFull.plan.power.codePoints.length) {
      console.log(`  CODE-DRIVEN (no number): ${nlFull.plan.power.codePoints.map(x => `${x.hole} (${x.label})`).join(', ')}`);
    }
  }
}

// ============================================================================
// Build our 4 benchmark boards (Nano+LED+btn, ESP32-C3+OLED, Battery+switch+LED+R, plus Night light)
// ============================================================================

// Board A: Nano with 9V supply option (header + battery + switch) AND live 5V LED+R, 5V divider, button
function makeNanoPowerBoard(powerSource: 'usb' | 'header9v' | 'battery9v') {
  const nano = shelfToPart(getShelf('fz-arduino-nano3-fix'), { label: 'Arduino Nano' }) as OnboardPart;
  const rLed = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 330', value: '330' }) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm'), { label: 'Red LED', value: 'red' }) as OnboardPart;
  const rDiv1 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10k top', value: '10k' }) as OnboardPart;
  const rDiv2 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10k bot', value: '10k' }) as OnboardPart;
  const swBtn = shelfToPart(getShelf('kc-sw-push-6mm'), { label: 'Push button' }) as OnboardPart;

  const parts: Board['parts'] = {
    u1: nano,
    r1: rLed,
    led1: led,
    r2: rDiv1,
    r3: rDiv2,
    sw1: swBtn,
  };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'T', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '11', row: 'R', rot: 0, pin1_checked: 'yes' },
    led1: { side: 'front', col: '11', row: 'O', rot: 0, pin1_checked: 'yes' },
    r2: { side: 'front', col: '11', row: 'L', rot: 0, pin1_checked: 'yes' },
    r3: { side: 'front', col: '11', row: 'I', rot: 0, pin1_checked: 'yes' },
    sw1: { side: 'front', col: '11', row: 'F', rot: 0, pin1_checked: 'yes' },
  };
  if (powerSource === 'header9v') {
    parts.j1 = shelfToPart(getShelf('kc-1x02-p2-54mm-vertical'), { label: '9V Header' }) as OnboardPart;
    placed.j1 = { side: 'front', col: '17', row: 'T', rot: 0, pin1_checked: 'yes' };
  } else if (powerSource === 'battery9v') {
    parts.bt1 = shelfToPart(getShelf('pw-battery-9v'), { label: '9V Battery' }) as OnboardPart;
    placed.bt1 = { side: 'front', col: '16', row: 'T', rot: 0, pin1_checked: 'yes' };
    parts.pwrsw = { kind: 'offboard', label: 'Power switch', pins: ['1', '2'] };
  }

  const board: Board = {
    name: `nano-${powerSource}`,
    project: true,
    board: makeBoardGeom(18, 24, [50, 70]),
    parts,
    nets: {},
  };
  const h = (pid: string, pin: string) => holeOf(board, placed, pid, pin);
  const wires: Layout['wires'] = [
    // 5V -> r1 -> led1 -> GND (live power LED)
    { id: 'w1', a: h('u1', '5V'), b: h('r1', '1'), side: 'back' },
    { id: 'w2', a: h('r1', '2'), b: h('led1', 'A'), side: 'back' },
    { id: 'w3', a: h('led1', 'K'), b: h('u1', 'GND 2'), side: 'back' },
    // 5V -> r2 -> MID -> r3 -> GND (2.5V divider)
    { id: 'w4', a: h('r1', '1'), b: h('r2', '1'), side: 'back' },
    { id: 'w5', a: h('r2', '2'), b: h('r3', '1'), side: 'back' },
    { id: 'w6', a: h('r3', '2'), b: h('u1', 'GND 2'), side: 'back' },
    // Button on D2 -> GND
    { id: 'w7', a: h('u1', 'D2'), b: h('sw1', '1'), side: 'back' },
    { id: 'w8', a: h('sw1', '2'), b: h('u1', 'GND'), side: 'back' },
  ];
  if (powerSource === 'header9v') {
    wires.push(
      { id: 'w_vin', a: h('j1', '1'), b: h('u1', 'VIN'), side: 'back' },
      { id: 'w_jgnd', a: h('j1', '2'), b: h('u1', 'GND 2'), side: 'back' },
    );
  } else if (powerSource === 'battery9v') {
    wires.push(
      { id: 'w_b1', a: h('bt1', '+'), b: 'pwrsw.1', side: 'back' },
      { id: 'w_b2', a: h('u1', 'VIN'), b: 'pwrsw.2', side: 'back' },
      { id: 'w_bgnd', a: h('bt1', '-'), b: h('u1', 'GND 2'), side: 'back' },
    );
  }
  return { board, layout: { placed, wires } };
}

// Board B: ESP32-C3 with SSD1306 OLED + 3.3V power LED + resistor + 4.7k I2C pull-up divider
function makeEsp32OledBoard() {
  const mcu = shelfToPart(getShelf('pw-esp32-c3-devkitc-02'), { label: 'ESP32-C3 DevKit' }) as OnboardPart;
  const oled = shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc'), { label: 'OLED Display' }) as OnboardPart;
  const r1 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 330', value: '330' }) as OnboardPart;
  const led1 = shelfToPart(getShelf('kc-led-d5-0mm'), { label: 'Red LED', value: 'red' }) as OnboardPart;
  const r2 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10k', value: '10k' }) as OnboardPart;
  const r3 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 10k B', value: '10k' }) as OnboardPart;

  const board: Board = {
    name: 'esp32-c3-oled',
    project: true,
    board: makeBoardGeom(20, 24, [60, 70]),
    parts: { u1: mcu, oled, r1, led1, r2, r3 },
    nets: {},
  };
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '01', row: 'X', rot: 0, pin1_checked: 'yes' },
    oled: { side: 'front', col: '13', row: 'X', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '13', row: 'P', rot: 0, pin1_checked: 'yes' },
    led1: { side: 'front', col: '13', row: 'M', rot: 0, pin1_checked: 'yes' },
    r2: { side: 'front', col: '13', row: 'J', rot: 0, pin1_checked: 'yes' },
    r3: { side: 'front', col: '13', row: 'G', rot: 0, pin1_checked: 'yes' },
  };
  const h = (pid: string, pin: string) => holeOf(board, placed, pid, pin);
  const wires: Layout['wires'] = [
    { id: 'w1', a: h('u1', '3V3'), b: h('oled', 'VCC'), side: 'back' },
    { id: 'w2', a: h('u1', 'GND'), b: h('oled', 'GND'), side: 'back' },
    { id: 'w3', a: h('u1', 'IO8'), b: h('oled', 'SDA'), side: 'back' },
    { id: 'w4', a: h('u1', 'IO9'), b: h('oled', 'SCL'), side: 'back' },
    // Power LED on 3V3
    { id: 'w5', a: h('oled', 'VCC'), b: h('r1', '1'), side: 'back' },
    { id: 'w6', a: h('r1', '2'), b: h('led1', 'A'), side: 'back' },
    { id: 'w7', a: h('led1', 'K'), b: h('oled', 'GND'), side: 'back' },
    // Voltage divider on 3V3
    { id: 'w8', a: h('r1', '1'), b: h('r2', '1'), side: 'back' },
    { id: 'w9', a: h('r2', '2'), b: h('r3', '1'), side: 'back' },
    { id: 'w10', a: h('r3', '2'), b: h('oled', 'GND'), side: 'back' },
  ];
  return { board, layout: { placed, wires } };
}

// Board C: Plain 9V battery + switch + LED + resistor + 2nd divider branch (no MCU)
function makeBatteryLedBoard() {
  const bat = shelfToPart(getShelf('pw-battery-9v'), { label: '9V Battery' }) as OnboardPart;
  const r1 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 470', value: '470' }) as OnboardPart;
  const led1 = shelfToPart(getShelf('kc-led-d5-0mm'), { label: 'Red LED', value: 'red' }) as OnboardPart;
  const r2 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 4k7', value: '4k7' }) as OnboardPart;
  const r3 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 4k7 B', value: '4k7' }) as OnboardPart;

  const board: Board = {
    name: 'battery-led',
    project: true,
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      bt1: bat,
      sw1: { kind: 'offboard', label: 'Power switch', pins: ['1', '2'] },
      r1,
      led1,
      r2,
      r3,
    },
    nets: {},
  };
  const placed: Layout['placed'] = {
    bt1: { side: 'front', col: '02', row: 'R', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '02', row: 'N', rot: 0, pin1_checked: 'yes' },
    led1: { side: 'front', col: '02', row: 'K', rot: 0, pin1_checked: 'yes' },
    r2: { side: 'front', col: '08', row: 'N', rot: 0, pin1_checked: 'yes' },
    r3: { side: 'front', col: '08', row: 'K', rot: 0, pin1_checked: 'yes' },
  };
  const h = (pid: string, pin: string) => holeOf(board, placed, pid, pin);
  const wires: Layout['wires'] = [
    { id: 'w1', a: h('bt1', '+'), b: 'sw1.1', side: 'back' },
    { id: 'w2', a: h('r1', '1'), b: 'sw1.2', side: 'back' },
    { id: 'w3', a: h('r1', '2'), b: h('led1', 'A'), side: 'back' },
    { id: 'w4', a: h('led1', 'K'), b: h('bt1', '-'), side: 'back' },
    { id: 'w5', a: h('r1', '1'), b: h('r2', '1'), side: 'back' },
    { id: 'w6', a: h('r2', '2'), b: h('r3', '1'), side: 'back' },
    { id: 'w7', a: h('r3', '2'), b: h('bt1', '-'), side: 'back' },
  ];
  return { board, layout: { placed, wires } };
}

// ============================================================================
// 2. Voltage comparison: expectedBoardVolts vs PerfwrightSimEngine (within 0.05 V!)
// ============================================================================
{
  const nanoUsb = makeNanoPowerBoard('usb');
  const nanoHdr9 = makeNanoPowerBoard('header9v');
  const nanoBat9 = makeNanoPowerBoard('battery9v');
  const espOled = makeEsp32OledBoard();
  const batLed = makeBatteryLedBoard();

  const cases: Array<{ label: string; board: Board; layout: Layout; opts: BenchSimOptions; checks?: (exp: ReturnType<typeof expectedBoardVolts>) => void }> = [
    {
      label: 'night-light (USB)',
      board: nlBoard,
      layout: nlLayout,
      opts: { power: 'usb:u1', values: { led1: 'red' } },
      checks: exp => {
        // Requirement 1: USB must NOT emit VIN_SW or PWR_IN rows (unfed rails / regulator input)
        assert.equal(exp.rows.length, 1, `night-light USB should have only 5V row, got ${exp.rows.map(r => r.hole + ':' + r.netName)}`);
        assert.equal(exp.rows[0].hole, '13Q');
        assert.ok(Math.abs(exp.rows[0].expectedMean - 5.0) < 0.05);
        assert.ok(!exp.rows.some(r => /VIN|PWR_IN/.test(r.netName)), 'no VIN/PWR_IN row on USB');
      },
    },
    {
      label: 'night-light (9V hdr, sw OFF)',
      board: nlBoard,
      layout: nlLayout,
      opts: { power: 'header:j1', supplyVolts: 9, state: { slide: 0 }, values: { led1: 'red' } },
      checks: exp => {
        // With switch OFF, only +9V before switch is fed; VIN_SW and 5V are NOT fed -> no rows!
        assert.equal(exp.rows.length, 1, `sw OFF should only list fed +9V row, got ${exp.rows.map(r => r.netName)}`);
        assert.equal(exp.rows[0].hole, '16T');
        assert.ok(Math.abs(exp.rows[0].expectedMean - 9.0) < 0.05);
      },
    },
    {
      label: 'night-light (9V hdr, sw ON)',
      board: nlBoard,
      layout: nlLayout,
      opts: { power: 'header:j1', supplyVolts: 9, state: { slide: 1 }, values: { led1: 'red' } },
      checks: exp => {
        const pin5 = exp.rows.find(r => r.label.includes('5V'));
        assert.ok(pin5 && Math.abs(pin5.expectedMean - 5.0) < 0.1, `night-light sw ON 5V should be ~5V, got ${pin5?.expectedMean}`);
        // Code-driven nets (D3_R1, R1_LED, BTN) must NOT have numeric rows
        assert.ok(!exp.rows.some(r => /D3_R1|R1_LED|BTN/.test(r.netName)), 'night-light code nets must not print voltages');
        assert.ok(exp.codePoints.length >= 2, 'night-light should flag code-driven nets');
      },
    },
    {
      label: 'curator-radio (complete)',
      board: crBoard,
      layout: crComplete,
      opts: {},
      checks: exp => {
        assert.ok(exp.rows.every(r => r.expectedMean >= -0.05), 'no spurious negative voltages');
        assert.ok(exp.rows.some(r => r.netName === '3V3' && Math.abs(r.expectedMean - 3.3) < 0.05));
      },
    },
    { label: 'curator-radio (corrected)', board: crBoard, layout: crCorrected, opts: {} },
    {
      label: 'curator-radio (fitted)',
      board: crBoard,
      layout: crFitted,
      opts: {},
      checks: exp => {
        // Requirement 1: no -0.19V on AUDIO_L_GPIO; 3V3 is 3.30V after solder-trail GND expansion
        assert.ok(exp.rows.every(r => r.expectedMean >= -0.05), 'curator-radio fitted must never show negative voltages');
        assert.ok(Math.abs((exp.netVolts['AUDIO_L_GPIO']?.mean ?? 99) - 0) < 0.05, `AUDIO_L_GPIO should be ~0V, got ${exp.netVolts['AUDIO_L_GPIO']?.mean}`);
        assert.ok(exp.rows.some(r => r.netName === '3V3' && Math.abs(r.expectedMean - 3.3) < 0.05), '3V3 must be 3.30V');
      },
    },
    {
      label: 'Nano (USB)',
      board: nanoUsb.board,
      layout: nanoUsb.layout,
      opts: { power: 'usb:u1' },
      checks: exp => {
        const r5 = exp.rows.find(r => r.label.includes('5V'));
        assert.ok(r5 && Math.abs(r5.expectedMean - 5) < 0.05, `Nano USB 5V=${r5?.expectedMean}`);
      },
    },
    {
      label: 'Nano (9V header on USB -> no VIN)',
      board: nanoHdr9.board,
      layout: nanoHdr9.layout,
      opts: { power: 'usb:u1' },
      checks: exp => {
        // Requirement 1: VIN / header rail NOT fed by USB -> no row!
        const vinHole = holeOf(nanoHdr9.board, nanoHdr9.layout.placed, 'u1', 'VIN');
        const j1Hole = holeOf(nanoHdr9.board, nanoHdr9.layout.placed, 'j1', '1');
        assert.ok(!exp.rows.some(r => r.hole === vinHole || r.hole === j1Hole), 'Nano on USB must not show VIN/header row');
      },
    },
    {
      label: 'Nano (9V header -> 5V reg)',
      board: nanoHdr9.board,
      layout: nanoHdr9.layout,
      opts: { power: 'header:j1', supplyVolts: 9 },
      checks: exp => {
        const r5 = exp.rows.find(r => r.label.includes('5V'));
        assert.ok(r5 && Math.abs(r5.expectedMean - 5) < 0.1, `Nano 9V hdr 5V should be ~5V, got ${r5?.expectedMean}`);
      },
    },
    {
      label: 'Nano (9V battery, sw ON)',
      board: nanoBat9.board,
      layout: nanoBat9.layout,
      opts: { power: 'battery:bt1', state: { pwrsw: 1 } },
      checks: exp => {
        const r5 = exp.rows.find(r => r.label.includes('5V'));
        assert.ok(r5 && Math.abs(r5.expectedMean - 5) < 0.1, `Nano 9V bat ON 5V should be ~5V, got ${r5?.expectedMean}`);
      },
    },
    {
      label: 'Nano (9V battery, sw OFF)',
      board: nanoBat9.board,
      layout: nanoBat9.layout,
      opts: { power: 'battery:bt1', state: { pwrsw: 0 } },
      checks: exp => {
        // Only battery + before the open switch is fed; 5V and VIN are unfed -> no rows!
        assert.ok(!exp.rows.some(r => r.label.includes('5V')), 'sw OFF must not emit unfed 5V row');
        assert.ok(exp.rows.some(r => Math.abs(r.expectedMean - 9) < 0.1), 'battery + before open switch is fed at 9V');
      },
    },
    { label: 'ESP32-C3 + OLED', board: espOled.board, layout: espOled.layout, opts: {} },
    { label: 'Battery + sw ON + LED + R', board: batLed.board, layout: batLed.layout, opts: { state: { sw1: 1 } } },
  ];

  console.log('\n=== 2. VOLTAGE COMPARISON (bench.ts vs PerfwrightSimEngine without code) ===');
  console.log('Board                          | Nets | Max |delta| | Sample (bench vs live)');
  console.log('-------------------------------|------|-------------|-----------------------------------------');
  for (const c of cases) {
    const exp = expectedBoardVolts(c.board, c.layout, cat, wasm.exports, c.opts);
    assert.equal(exp.ok, true, `${c.label}: expectedBoardVolts failed (${exp.reason})`);
    if (c.checks) c.checks(exp);
    const live = liveIdleVolts(c.board, c.layout, c.opts);
    let maxDiff = 0;
    const samples: string[] = [];
    for (const [netName, mv] of Object.entries(exp.netVolts)) {
      const lv = live.netVolts[netName];
      assert.ok(lv !== undefined, `${c.label}: live missing net ${netName}`);
      const diff = Math.abs(mv.mean - lv);
      if (diff > maxDiff) maxDiff = diff;
      if (samples.length < 3 && netName !== 'GND') {
        samples.push(`${netName}:${mv.mean.toFixed(2)}/${lv.toFixed(2)}V`);
      }
      assert.ok(
        diff <= 0.05,
        `${c.label} net ${netName}: bench=${mv.mean.toFixed(3)}V vs live=${lv.toFixed(3)}V (diff=${diff.toFixed(3)}V > 0.05V)`,
      );
    }
    console.log(
      `${c.label.padEnd(30)} | ${String(Object.keys(exp.netVolts).length).padStart(4)} | ${maxDiff.toFixed(4).padStart(9)} V | ${samples.join(', ')}`,
    );
  }
}

// ============================================================================
// 3. Automatic exhaustive fault-finder benchmark on 5 wired boards (structural matching, 0.01 V rounding, <=3% seeded noise)
// ============================================================================
{
  type BenchFaultKind = 'open-joint' | 'remove-wire' | 'reversed-part' | 'neighbour-blob' | 'wrong-resistor';
  interface GeneratedFault {
    kind: BenchFaultKind;
    desc: string;
    /** Structural truth: hole(s), partId, wireId, and display label that MUST be structurally present & visible in text. */
    truth: {
      hole?: string;
      holes?: string[];
      partId?: string;
      partLabel?: string;
      wireId?: string;
      wireHoles?: string[];
      dir?: 'big' | 'small';
    };
    mutate: (b: Board, l: Layout) => { board: Board; layout: Layout };
  }

  const runFinder = (board: Board, layout: Layout, readings: Record<string, BenchReadingValue>, opts: BenchSimOptions) => {
    const gen = findBoardFault(board, layout, readings, cat, wasm.exports, opts);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  };

  /** Verify plain-English & 1-to-1 hole-highlight invariants on every returned FaultCause. */
  const assertCleanResult = (ctx: string, board: Board, res: ReturnType<typeof runFinder>) => {
    assert.ok(!/!/.test(res.message), `${ctx}: exclamation mark in message "${res.message}"`);
    assert.ok(!/\b(net|node|continuity)\b/i.test(res.message), `${ctx}: jargon in message "${res.message}"`);
    if (res.blindSpotsNote) {
      assert.ok(!/!/.test(res.blindSpotsNote), `${ctx}: exclamation mark in blindSpotsNote`);
      assert.ok(!/\b(net|node|continuity)\b/i.test(res.blindSpotsNote), `${ctx}: jargon in blindSpotsNote`);
    }
    assert.ok(res.causes.length <= 3, `${ctx}: returned ${res.causes.length} > 3 causes`);
    for (const c of res.causes) {
      assert.ok(!/\(\d+,\d+\)/.test(c.text), `${ctx}: leaked (x,y) coords in "${c.text}"`);
      assert.ok(!/\b[A-Z]{1,3}\d+\.\d+\b/.test(c.text), `${ctx}: leaked Perfwright ref in "${c.text}"`);
      assert.ok(!/\bN\d+\b/.test(c.text), `${ctx}: leaked internal net name in "${c.text}"`);
      assert.ok(!/!/.test(c.text), `${ctx}: exclamation mark in "${c.text}"`);
      assert.ok(!/\b(net|node|continuity)\b/i.test(c.text), `${ctx}: jargon in "${c.text}"`);
      // Requirement 5: lower case after "or" on every continuation line
      for (let i = 1; i < c.lines.length; i++) {
        assert.match(c.lines[i], /^or [a-z]/, `${ctx}: line ${i} must be lower case after "or": "${c.lines[i]}"`);
      }
      // Requirement 5: every highlighted hole is named in the text and the other way round
      for (const h of c.holes) {
        assert.ok(c.text.includes(h), `${ctx}: highlighted hole ${h} missing from text "${c.text}"`);
      }
      const holesInText = new Set<string>();
      for (const m of c.text.matchAll(/\b(\d{2}[A-Z])\b/g)) {
        if (parseHoleId(board, m[1])) holesInText.add(m[1]);
      }
      for (const h of holesInText) {
        assert.ok(c.holes.includes(h), `${ctx}: hole ${h} in text "${c.text}" is not in cause.holes=${JSON.stringify(c.holes)}`);
      }
    }
  };

  /** Generate EVERY single open joint, removed wire, reversed LED/diode, neighbouring-pad blob, and resistor x10 & /10. */
  const generateAllFaults = (
    board: Board,
    layout: Layout,
    healthyExp: ReturnType<typeof expectedBoardVolts>,
  ): GeneratedFault[] => {
    const out: GeneratedFault[] = [];
    const chk = check(board, layout);
    const wires = layout.wires ?? [];

    // 1. EVERY single open joint (every wired onboard pin + every wired offboard pin)
    const wiredHoles = new Set<string>();
    const wiredOffPins = new Set<string>();
    for (const w of wires) {
      if (w.a.includes('.')) wiredOffPins.add(w.a);
      else wiredHoles.add(w.a);
      if (w.b.includes('.')) wiredOffPins.add(w.b);
      else wiredHoles.add(w.b);
    }
    for (const j of joints(board, layout)) {
      if (!wiredHoles.has(j.node)) continue;
      const partLabel = board.parts[j.partId]?.label ?? j.partId;
      const jPinName = j.pinRef.slice(j.partId.length + 1);
      out.push({
        kind: 'open-joint',
        desc: `open joint ${j.pinRef} @ ${j.node}`,
        truth: { hole: j.node, partId: j.partId, partLabel },
        mutate: (b, l) => {
          const nb = structuredClone(b);
          const p = nb.parts[j.partId];
          if (p && p.kind === 'onboard') {
            p.pins = p.pins.map(([dx, dy, pn]) => (pn === jPinName ? [dx, dy, '__OPEN__'] : [dx, dy, pn]));
          }
          return { board: nb, layout: structuredClone(l) };
        },
      });
    }
    for (const offPin of [...wiredOffPins].sort()) {
      const dot = offPin.indexOf('.');
      const pid = offPin.slice(0, dot);
      const partLabel = board.parts[pid]?.label ?? pid;
      const lead = wires.find(w => w.a === offPin || w.b === offPin);
      const other = lead ? (lead.a === offPin ? lead.b : lead.a) : null;
      const boardHole = other && parseHoleId(board, other) ? other : undefined;
      out.push({
        kind: 'open-joint',
        desc: `open joint ${offPin}${boardHole ? ' @ ' + boardHole : ''}`,
        truth: { hole: boardHole, partId: pid, partLabel },
        mutate: (b, l) => ({
          board: structuredClone(b),
          layout: {
            placed: structuredClone(l.placed),
            wires: (l.wires ?? []).filter(w => w.a !== offPin && w.b !== offPin),
          },
        }),
      });
    }

    // 2. EVERY removed wire
    for (const w of wires) {
      const wHoles = [w.a, w.b].filter(x => Boolean(parseHoleId(board, x)));
      out.push({
        kind: 'remove-wire',
        desc: `remove wire ${w.id} (${w.a} -> ${w.b})`,
        truth: { wireId: w.id, wireHoles: wHoles },
        mutate: (b, l) => ({
          board: structuredClone(b),
          layout: {
            placed: structuredClone(l.placed),
            wires: (l.wires ?? []).filter(x => x.id !== w.id),
          },
        }),
      });
    }

    // 3. EVERY reversed LED or diode
    for (const [pid, rep] of Object.entries(healthyExp.translated.parts)) {
      if (!rep.matchedId) continue;
      const def = cat.get(rep.matchedId);
      if (!def || (def.cat !== 'led' && def.cat !== 'diode') || def.pins.length !== 2) continue;
      const p = board.parts[pid];
      if (!p || p.kind !== 'onboard' || p.pins.length !== 2) continue;
      out.push({
        kind: 'reversed-part',
        desc: `reverse ${pid} (${p.label})`,
        truth: { partId: pid, partLabel: p.label },
        mutate: (b, l) => {
          const nb = structuredClone(b);
          const lp = nb.parts[pid] as OnboardPart;
          lp.pins = [
            [lp.pins[0][0], lp.pins[0][1], lp.pins[1][2]],
            [lp.pins[1][0], lp.pins[1][1], lp.pins[0][2]],
          ];
          return { board: nb, layout: structuredClone(l) };
        },
      });
    }

    // 4. EVERY neighbouring-pad blob (deduplicated by unordered hole pair)
    const seenPairs = new Set<string>();
    for (const nbr of realBoardNeighbours(board, layout, chk)) {
      const key = [nbr.holeA, nbr.holeB].sort().join('|');
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      out.push({
        kind: 'neighbour-blob',
        desc: `blob ${nbr.holeA} (${nbr.labelA}) <-> ${nbr.holeB} (${nbr.labelB})`,
        truth: { holes: [nbr.holeA, nbr.holeB] },
        mutate: (b, l) => ({
          board: structuredClone(b),
          layout: {
            placed: structuredClone(l.placed),
            wires: [...structuredClone(l.wires ?? []), { id: '__blob__', a: nbr.holeA, b: nbr.holeB, side: 'back', kind: 'solder' }],
          },
        }),
      });
    }

    // 5. x10 and /10 for EVERY resistor
    for (const [pid, rep] of Object.entries(healthyExp.translated.parts)) {
      if (!rep.matchedId || !isResistor(rep.matchedId)) continue;
      const p = board.parts[pid];
      if (!p) continue;
      const baseOhms = parseValue(rep.value ?? (typeof p.value === 'string' ? p.value : ''), -1);
      if (!(baseOhms > 0)) continue;
      for (const [mult, tag, dir] of [
        [10, 'x10', 'big'],
        [0.1, '/10', 'small'],
      ] as const) {
        out.push({
          kind: 'wrong-resistor',
          desc: `${pid} (${p.label}) ${tag}`,
          truth: { partId: pid, partLabel: p.label, dir },
          mutate: (b, l) => {
            const nb = structuredClone(b);
            nb.parts[pid].value = String(+(baseOhms * mult).toPrecision(4));
            return { board: nb, layout: structuredClone(l) };
          },
        });
      }
    }

    return out;
  };

  /** Structural-only hit test (NEVER regexes). Candidate count > 4 is always a miss! */
  const isCauseHit = (cause: FaultCause, f: GeneratedFault): boolean => {
    if (cause.candidates.length > 4) return false;
    const shown = cause.candidates.slice(0, 4);
    const t = f.truth;
    if (f.kind === 'open-joint') {
      return shown.some(c => {
        if (c.kind !== 'open-joint') return false;
        if (t.hole) return c.holes.includes(t.hole) && cause.text.includes(t.hole);
        return Boolean(t.partId && c.partIds.includes(t.partId) && t.partLabel && cause.text.includes(t.partLabel));
      });
    }
    if (f.kind === 'remove-wire') {
      return shown.some(c => {
        if (t.wireId && c.wireIds.includes(t.wireId)) {
          return (t.wireHoles ?? []).every(h => !c.holes.includes(h) || cause.text.includes(h));
        }
        if (c.kind === 'open-joint') {
          return (t.wireHoles ?? []).some(h => c.holes.includes(h) && cause.text.includes(h));
        }
        return false;
      });
    }
    if (f.kind === 'reversed-part') {
      return shown.some(
        c => c.kind === 'reversed-part' && Boolean(t.partId && c.partIds.includes(t.partId) && t.partLabel && cause.text.includes(t.partLabel)),
      );
    }
    if (f.kind === 'neighbour-blob') {
      const [hA, hB] = t.holes ?? [];
      return shown.some(
        c =>
          c.kind === 'solder-bridge' &&
          Boolean(hA && hB && c.holes.includes(hA) && c.holes.includes(hB) && cause.text.includes(hA) && cause.text.includes(hB)),
      );
    }
    if (f.kind === 'wrong-resistor') {
      return shown.some(
        c =>
          c.kind === 'wrong-resistor' &&
          Boolean(t.partId && c.partIds.includes(t.partId) && t.partLabel && cause.text.includes(t.partLabel)),
      );
    }
    return false;
  };

  const nanoUsb = makeNanoPowerBoard('usb');
  const espOled = makeEsp32OledBoard();
  const batLed = makeBatteryLedBoard();

  const benchBoards: Array<{ name: string; board: Board; layout: Layout; opts: BenchSimOptions }> = [
    { name: 'night-light', board: nlBoard, layout: nlLayout, opts: { power: 'header:j1', supplyVolts: 9, state: { slide: 1 }, values: { led1: 'red' } } },
    { name: 'nano-led-button', board: nanoUsb.board, layout: nanoUsb.layout, opts: { power: 'usb:u1' } },
    { name: 'esp32-c3-oled', board: espOled.board, layout: espOled.layout, opts: {} },
    { name: 'battery-switch-led', board: batLed.board, layout: batLed.layout, opts: { state: { sw1: 1 } } },
    { name: 'curator-radio-complete', board: crBoard, layout: crComplete, opts: {} },
  ];

  // ---- Healthy boards with 20 different noise seeds each (5 * 20 = 100 runs) ----
  let healthyCalledBroken = 0;
  for (let bi = 0; bi < benchBoards.length; bi++) {
    const bSpec = benchBoards[bi];
    const healthyExp = expectedBoardVolts(bSpec.board, bSpec.layout, cat, wasm.exports, bSpec.opts);
    assert.equal(healthyExp.ok, true, `${bSpec.name}: healthy expected ok`);
    const healthyLive = liveIdleVolts(bSpec.board, bSpec.layout, bSpec.opts);
    for (let seed = 1; seed <= 20; seed++) {
      const rSeed = mulberry32(10000 * (bi + 1) + seed);
      const readings: Record<string, BenchReadingValue> = {};
      for (const row of healthyExp.rows) {
        const rawV =
          healthyLive.holeVolts[row.hole] ??
          (row.netName.startsWith('pin:') ? healthyLive.pinVolts[row.netName.slice(4)] : healthyLive.netVolts[row.netName]) ??
          0;
        const pct = (rSeed() * 2 - 1) * 0.03;
        readings[row.hole] = Math.round(rawV * (1 + pct) * 100) / 100;
      }
      const verdict = runFinder(bSpec.board, bSpec.layout, readings, bSpec.opts);
      assertCleanResult(`${bSpec.name}:healthy-seed-${seed}`, bSpec.board, verdict);
      if (!verdict.healthy) healthyCalledBroken++;
      if (seed === 1) {
        assert.equal(verdict.message, 'Your readings look right.');
        // Requirement 3: honest blind spots per board
        if (bSpec.name === 'night-light') {
          assert.ok(verdict.blindSpotsNote && /code drives/.test(verdict.blindSpotsNote) && /capacitor/.test(verdict.blindSpotsNote));
          assert.ok(!/LED resistor/i.test(verdict.blindSpotsNote));
        } else if (bSpec.name === 'battery-switch-led') {
          assert.ok(verdict.blindSpotsNote && /LED resistor/i.test(verdict.blindSpotsNote));
          assert.ok(!/code drives|capacitor/i.test(verdict.blindSpotsNote));
        } else if (bSpec.name === 'nano-led-button') {
          assert.ok(verdict.blindSpotsNote && /code drives/.test(verdict.blindSpotsNote) && /LED resistor/i.test(verdict.blindSpotsNote));
          assert.ok(!/capacitor/i.test(verdict.blindSpotsNote));
        }
      }
    }
  }
  assert.equal(healthyCalledBroken, 0, `Healthy boards called broken across 100 seeded noise runs: ${healthyCalledBroken}`);

  // ---- Exhaustive fault benchmark across all 5 boards (full with --full; seeded sample under 60s by default) ----
  const fullBench = process.argv.includes('--full');
  const tStart = performance.now();
  const rand = mulberry32(20261227);
  const addNoise = (v: number): number => {
    const pct = (rand() * 2 - 1) * 0.03;
    return Math.round(v * (1 + pct) * 100) / 100;
  };

  interface KindBucket {
    total: number;
    cannotShow: number;
    canShow: number;
    firstRight: number;
    withinThree: number;
    wrongOnly: number;
    toldHealthy: number;
    hitGroupSizes: number[];
  }
  const newBucket = (): KindBucket => ({
    total: 0,
    cannotShow: 0,
    canShow: 0,
    firstRight: 0,
    withinThree: 0,
    wrongOnly: 0,
    toldHealthy: 0,
    hitGroupSizes: [],
  });

  const byKind = new Map<BenchFaultKind, KindBucket>();
  const byBoard = new Map<string, KindBucket>();
  const wrongOnlyList: Array<{ board: string; kind: BenchFaultKind; desc: string; readings: Record<string, BenchReadingValue>; causes: string[]; sizes: number[] }> = [];

  for (let bIdx = 0; bIdx < benchBoards.length; bIdx++) {
    const bSpec = benchBoards[bIdx];
    const healthyExp = expectedBoardVolts(bSpec.board, bSpec.layout, cat, wasm.exports, bSpec.opts);
    const allGenerated = generateAllFaults(bSpec.board, bSpec.layout, healthyExp);
    let allFaults = allGenerated;
    if (!fullBench) {
      // Deterministic seeded sample (~30% of open-joint/neighbour-blob, 50% of remove-wire, 100% of reversed-part/wrong-resistor)
      // Keeps normal test run well under 60s while exercising all 5 boards and all 5 fault kinds.
      const sampleRng = mulberry32(5500 + bIdx);
      allFaults = allGenerated.filter(f => {
        if (f.kind === 'reversed-part' || f.kind === 'wrong-resistor') return true;
        if (f.kind === 'remove-wire') return sampleRng() < 0.5;
        return sampleRng() < 0.3;
      });
    }
    const bb = byBoard.get(bSpec.name) ?? (byBoard.set(bSpec.name, newBucket()), byBoard.get(bSpec.name)!);

    const readHoleFromLive = (live: ReturnType<typeof liveIdleVolts>, hole: string): number => {
      const row = healthyExp.holeRows[hole];
      const v =
        live.holeVolts[hole] ??
        (row?.netName.startsWith('pin:') ? live.pinVolts[row.netName.slice(4)] : row ? live.netVolts[row.netName] : undefined) ??
        0;
      return v;
    };

    for (const f of allFaults) {
      const kb = byKind.get(f.kind) ?? (byKind.set(f.kind, newBucket()), byKind.get(f.kind)!);
      kb.total++;
      bb.total++;

      const { board: fb, layout: fl } = f.mutate(bSpec.board, bSpec.layout);
      const liveBroken = liveIdleVolts(fb, fl, bSpec.opts);

      // Split "cannot show" vs "can show" on all rows of the Power on card (computed exact voltages)
      const readings: Record<string, BenchReadingValue> = {};
      let exactCanShow = false;
      for (const row of healthyExp.rows) {
        const vExact = readHoleFromLive(liveBroken, row.hole);
        if (vExact < row.tolLow || vExact > row.tolHigh) exactCanShow = true;
        readings[row.hole] = addNoise(vExact);
      }

      if (!exactCanShow) {
        kb.cannotShow++;
        bb.cannotShow++;
        continue;
      }

      kb.canShow++;
      bb.canShow++;

      // Run finder, then follow up to 2 suggested nextPoints just as a person would
      let res = runFinder(bSpec.board, bSpec.layout, readings, bSpec.opts);
      for (let extra = 0; extra < 2; extra++) {
        if (res.healthy || !res.nextPoint || res.nextPoint.hole in readings) break;
        const vExtra = readHoleFromLive(liveBroken, res.nextPoint.hole);
        readings[res.nextPoint.hole] = addNoise(vExtra);
        res = runFinder(bSpec.board, bSpec.layout, readings, bSpec.opts);
      }

      assertCleanResult(`${bSpec.name}:${f.desc}`, bSpec.board, res);

      if (res.healthy) {
        kb.toldHealthy++;
        bb.toldHealthy++;
        wrongOnlyList.push({
          board: bSpec.name,
          kind: f.kind,
          desc: f.desc,
          readings,
          causes: ['(TOLD HEALTHY)'],
          sizes: [],
        });
        continue;
      }

      const hitIdx = res.causes.findIndex(c => isCauseHit(c, f));
      if (hitIdx === 0) {
        kb.firstRight++;
        bb.firstRight++;
        kb.withinThree++;
        bb.withinThree++;
        kb.hitGroupSizes.push(res.causes[0].candidates.length);
        bb.hitGroupSizes.push(res.causes[0].candidates.length);
      } else if (hitIdx > 0 && hitIdx < 3) {
        kb.withinThree++;
        bb.withinThree++;
        kb.hitGroupSizes.push(res.causes[hitIdx].candidates.length);
        bb.hitGroupSizes.push(res.causes[hitIdx].candidates.length);
      } else {
        kb.wrongOnly++;
        bb.wrongOnly++;
        wrongOnlyList.push({
          board: bSpec.name,
          kind: f.kind,
          desc: f.desc,
          readings,
          causes: res.causes.map(c => c.text.replace(/\n/g, ' | ')),
          sizes: res.causes.map(c => c.candidates.length),
        });
      }
    }
  }

  const elapsedS = ((performance.now() - tStart) / 1000).toFixed(1);
  console.log(`\n=== 3. AUTOMATIC ${fullBench ? 'EXHAUSTIVE' : 'SEEDED SAMPLE'} BENCHMARK (${elapsedS}s) ===`);
  console.log(`Healthy boards (5 boards x 20 noise seeds = 100 runs): called broken = ${healthyCalledBroken}/100`);

  const avgSize = (arr: number[]) => (arr.length ? (arr.reduce((s, n) => s + n, 0) / arr.length).toFixed(2) : '-');
  const maxSize = (arr: number[]) => (arr.length ? String(Math.max(...arr)) : '-');

  console.log('\nBy fault kind:');
  console.log('Kind             | Total | NoShow | CanShow | 1stOK | Top3 | Wrong | ToldOK | AvgGrp | MaxGrp');
  console.log('-----------------|-------|--------|---------|-------|------|-------|--------|--------|-------');
  const tot = newBucket();
  for (const kind of ['open-joint', 'remove-wire', 'reversed-part', 'neighbour-blob', 'wrong-resistor'] as BenchFaultKind[]) {
    const b = byKind.get(kind) ?? newBucket();
    tot.total += b.total;
    tot.cannotShow += b.cannotShow;
    tot.canShow += b.canShow;
    tot.firstRight += b.firstRight;
    tot.withinThree += b.withinThree;
    tot.wrongOnly += b.wrongOnly;
    tot.toldHealthy += b.toldHealthy;
    tot.hitGroupSizes.push(...b.hitGroupSizes);
    console.log(
      `${kind.padEnd(16)} | ${String(b.total).padStart(5)} | ${String(b.cannotShow).padStart(6)} | ${String(b.canShow).padStart(7)} | ${String(b.firstRight).padStart(5)} | ${String(b.withinThree).padStart(4)} | ${String(b.wrongOnly).padStart(5)} | ${String(b.toldHealthy).padStart(6)} | ${avgSize(b.hitGroupSizes).padStart(6)} | ${maxSize(b.hitGroupSizes).padStart(6)}`,
    );
  }
  console.log(
    `${'TOTAL'.padEnd(16)} | ${String(tot.total).padStart(5)} | ${String(tot.cannotShow).padStart(6)} | ${String(tot.canShow).padStart(7)} | ${String(tot.firstRight).padStart(5)} | ${String(tot.withinThree).padStart(4)} | ${String(tot.wrongOnly).padStart(5)} | ${String(tot.toldHealthy).padStart(6)} | ${avgSize(tot.hitGroupSizes).padStart(6)} | ${maxSize(tot.hitGroupSizes).padStart(6)}`,
  );

  console.log('\nBy board:');
  console.log('Board                  | Total | NoShow | CanShow | 1stOK | Top3 | Wrong | ToldOK | AvgGrp');
  console.log('-----------------------|-------|--------|---------|-------|------|-------|--------|-------');
  for (const [name, b] of byBoard) {
    console.log(
      `${name.padEnd(22)} | ${String(b.total).padStart(5)} | ${String(b.cannotShow).padStart(6)} | ${String(b.canShow).padStart(7)} | ${String(b.firstRight).padStart(5)} | ${String(b.withinThree).padStart(4)} | ${String(b.wrongOnly).padStart(5)} | ${String(b.toldHealthy).padStart(6)} | ${avgSize(b.hitGroupSizes).padStart(6)}`,
    );
  }

  if (wrongOnlyList.length > 0) {
    console.log(`\nWRONG ONLY / TOLD HEALTHY (${wrongOnlyList.length}):`);
    for (const m of wrongOnlyList) {
      console.log(`  - [${m.board}] ${m.kind}: ${m.desc}`);
      console.log(`      readings=${JSON.stringify(m.readings)}`);
      console.log(`      causes (sizes=${JSON.stringify(m.sizes)})=${JSON.stringify(m.causes)}`);
    }
  }

  assert.equal(tot.toldHealthy, 0, `told healthy on can-show faults must be 0, got ${tot.toldHealthy}`);
  // Regression floors slightly under measured totals (full: 79/95 firstRight, 83/95 top3; sample: proportional)
  if (fullBench) {
    assert.ok(tot.canShow >= 90, `expected >= 90 canShow faults in full run, got ${tot.canShow}`);
    assert.ok(tot.firstRight >= 74, `full benchmark firstRight regression: ${tot.firstRight}/${tot.canShow} < 74`);
    assert.ok(tot.withinThree >= 78, `full benchmark withinThree regression: ${tot.withinThree}/${tot.canShow} < 78`);
  } else {
    assert.ok(tot.canShow >= 40, `expected >= 40 canShow faults in sample run, got ${tot.canShow}`);
    assert.ok(tot.firstRight / tot.canShow >= 0.74, `sample firstRight regression: ${tot.firstRight}/${tot.canShow}`);
    assert.ok(tot.withinThree / tot.canShow >= 0.80, `sample withinThree regression: ${tot.withinThree}/${tot.canShow}`);
  }
}

console.log('\nALL BENCH TESTS PASSED');
