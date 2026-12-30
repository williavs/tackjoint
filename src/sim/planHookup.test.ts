import assert from 'node:assert/strict';
import fs from 'node:fs';
import { type AgentEnv, checkOf, run } from '../core/agent.ts';
import { type Project, toBoard } from '../core/project.ts';
import { boardOf, codeName } from '../third_party/perfwright/core/boards.mjs';
import { erc } from '../third_party/perfwright/core/checks.mjs';
import { complete } from '../third_party/perfwright/core/smart.mjs';
import checkedBoardsJson from './checkedBoards.json' with { type: 'json' };
import { matchPerfwrightPart } from './doc.ts';
import { toHookupDoc } from './hookupDoc.ts';
import { loadCatalogNode } from './nodeLoad.ts';
import { applyPlan, chipFamily, fmtVal, HELPER_SHELF, type Plan, planHookup, railOfPin } from './planHookup.ts';
import startupPinsJson from './startupPins.json' with { type: 'json' };

const checkedBoards: Record<string, { engineId: string; logicV: number; pinNames?: Record<string, string>; supply: Record<string, string>; sources: string[]; note: string }> = checkedBoardsJson;

const cat = loadCatalogNode(), shelf = JSON.parse(fs.readFileSync(new URL('../../public/shelf.json', import.meta.url), 'utf8'));
const env: AgentEnv = { shelf, cat };
const make = (specs: (string | [string, string])[], cols = 26, rows = 31, place = true): Project => {
  let p = run('new', [], { cols: String(cols), rows: String(rows) }, null, env).project!;
  specs.forEach((s, i) => { const [id, value] = Array.isArray(s) ? s : [s, undefined]; p = run('add', [id], { id: `p${i}`, ...(value ? { value } : {}) }, p, env).project!; });
  if (place) specs.forEach((_, i) => { try { p = run('place', [`p${i}`, 'auto'], {}, p, env).project!; } catch { /* left unplaced: the plan does not need it */ } });
  return p;
};
const plan = (p: Project) => planHookup(toBoard(p), { layout: p.layout, cat });

// controller, LED, the user's own resistor, a push button: the engine adds its own 330 and leaves the user's resistor
const small = plan(make(['fz-arduino-nano3-fix', 'kc-led-d5-0mm', 'kc-r-axial-din0207-l6-3m', 'kc-sw-push-6mm']));
assert.deepEqual(small.connections.map(c => c.pins.join(' ')), ['p0.D2 +R2.1', '+R2.2 p1.A', 'p0.GND p1.K p3.2', 'p0.D3 p3.1']);
assert.deepEqual(small.helpers, [{ id: '+R2', engineId: 'res-quarter', value: '330', for: 'p1' }]);
assert.deepEqual(small.untouched.map(u => u.partId), ['p2']);

// a part the engine does not know gets no proposal; a pin already connected by the user is left to the user
const p = make(['pw-rpi-pico', 'fz-3-axis-accelerometer', 'kc-led-d5-0mm']);
p.nets = { MINE: ['p2.A', 'p0.GP15'] };
const mine = plan(p);
assert.equal(mine.untouched.find(u => u.partId === 'p1')!.reason, 'Not on the list of known parts.');
assert.ok(!mine.connections.some(c => c.pins.includes('p2.A') || c.pins.includes('p0.GP15')));

// a family-matched controller (not exact) gets no plan: one board-level refused reason, no per-part untouched list
const nonExact = plan(make(['af-adafruit-feather-328p', 'kc-led-d5-0mm']));
assert.deepEqual(nonExact.connections, []);
assert.deepEqual(nonExact.helpers, []);
assert.deepEqual(nonExact.untouched, []);
assert.equal(nonExact.refused, 'Adafruit Feather 328P is not a board the plan knows.');

// two of the same controller: the engine plans for the first, the second is the user's
const two = plan(make(['pw-rpi-pico', 'pw-rpi-pico', 'kc-led-d5-0mm']));
assert.equal(two.untouched.find(u => u.partId === 'p1')?.reason, 'The plan is for the other controller.');
assert.ok(two.connections.some(c => c.pins.includes('p2.K')) && !two.connections.some(c => c.pins.some(x => x.startsWith('p1.'))));

// 1. Reuse the user's own part on the three controllers: (a) 330 reused, (b) 220 not reused and reason names 330,
// (c) two LEDs + one 330 used once, (d) "330R", "330 Ω", "0.33k" spellings, capacitor "0.1u"/"100nF", I2C "4k7"
const CTRLS = ['fz-arduino-nano3-fix', 'pw-rpi-pico', 'pw-esp32-s3-devkitc-1'];
for (const ctrl of CTRLS) {
  // (a) user's 330 resistor: used, no helper added, nothing untouched, notes in our pin names ("1 to ...", not "A1 to ...")
  const a = plan(make([ctrl, 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330'], 'kc-sw-push-6mm']));
  assert.deepEqual(a.helpers, []);
  assert.deepEqual(a.untouched, []);
  assert.ok(a.connections.some(c => c.pins.includes('p2.1')) && a.connections.some(c => c.pins.includes('p2.2')));
  assert.ok(!a.connections.some(c => c.pins.some(x => x.startsWith('+'))));
  assert.deepEqual(a.reused, [{ partId: 'p2', engineId: 'res-quarter', value: '330', for: 'p1' }]);
  assert.ok(!a.notes.some(n => /\bA1\b/.test(n)) && !a.notes.some(n => /^[^:]+: \S+ to \S+$/.test(n)), a.notes.join(" | "));
  // (b) 220 resistor: not used, helper added, untouched reason names 330 and 220
  const b = plan(make([ctrl, 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '220'], 'kc-sw-push-6mm']));
  assert.equal(b.helpers.length, 1);
  assert.equal(b.untouched.length, 1);
  assert.equal(b.untouched[0].partId, 'p2');
  assert.match(b.untouched[0].reason, /330 Ω.*220 Ω/);
  // (c) two LEDs and one user 330 resistor: used once, one helper added for the second LED
  const c = plan(make([ctrl, 'kc-led-d5-0mm', 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330']]));
  assert.equal(c.helpers.length, 1);
  assert.equal(c.helpers[0].for, 'p2');
  assert.deepEqual(c.untouched, []);
  assert.equal(c.reused.filter(u => u.partId === 'p3').length, 1);
  // (d) "330R", "330 Ω" and "0.33k" spellings all match 330
  for (const spelling of ['330R', '330 Ω', '0.33k']) {
    const d = plan(make([ctrl, 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', spelling], 'kc-sw-push-6mm']));
    assert.deepEqual(d.helpers, [], `${ctrl} with ${spelling}`);
    assert.deepEqual(d.untouched, [], `${ctrl} with ${spelling}`);
    assert.deepEqual(d.reused.map(u => [u.partId, u.for]), [['p2', 'p1']]);
  }
}
// I2C part needing two 4.7k pull-ups with the user holding one "4k7": one used, one added
const i2c = plan(make(['fz-arduino-nano3-fix', 'pw-bme280', ['kc-r-axial-din0207-l6-3m', '4k7']]));
assert.equal(i2c.helpers.length, 1);
assert.equal(i2c.helpers[0].value, '4.7k');
assert.deepEqual(i2c.untouched, []);
assert.deepEqual(i2c.reused, [{ partId: 'p2', engineId: 'res-quarter', value: '4.7k', for: 'p1' }]);
// Capacitor value spellings ("0.1u", "100nF", "100n") reuse a user's cap-disc for 74HC595 decoupling
for (const capVal of ['100n', '0.1u', '100nF']) {
  const cap = plan(make(['fz-arduino-nano3-fix', 'pw-74hc595', ['kc-c-disc-d5-0mm-w2-5mm', capVal]]));
  assert.deepEqual(cap.helpers, [], `cap ${capVal}`);
  assert.deepEqual(cap.untouched, [], `cap ${capVal}`);
  assert.deepEqual(cap.reused.map(u => [u.partId, u.engineId, fmtVal(u.engineId, u.value), u.for]), [['p2', 'cap-disc', '100 nF', 'p1']]);
  assert.ok(['SER', 'SRCLK'].every((q, i) => cap.connections.some(c => c.pins.includes(`p1.${q}`) && c.pins.includes(['p0.D11/MOSI', 'p0.D13/SCK'][i]))));
}

// 2. Notes in our words (ERC pin translation) + placement notes dropped by code ("decoupling-far")
const noCap = plan(make(['fz-arduino-nano3-fix', 'pw-atmega8'], 40, 40));
assert.ok(noCap.warnings.some(n => /has no capacitor.* VCC/.test(n) && !/\bp1\b/.test(n)), noCap.warnings.join(' | '));
let farCap = make(['fz-arduino-nano3-fix', 'pw-atmega8', ['kc-c-disc-d5-0mm-w2-5mm', '100n']], 40, 40, false);
farCap = run('place', ['p0', 'auto'], {}, farCap, env).project!;
farCap = run('place', ['p1', '05U'], {}, farCap, env).project!;
farCap = run('place', ['p2', '30C'], {}, farCap, env).project!;
farCap.nets = { PWR: ['p0.5V', 'p2.1'], MY_GND: ['p0.GND', 'p2.2'] };
// Prove the engine's 120x80 board actually emits decoupling-far after complete(), and planHookup drops it by code.
const farSim = toHookupDoc(toBoard(farCap), farCap.layout, cat), farDoc = structuredClone(farSim.doc);
farDoc.board = { ...farDoc.board, cols: 120, rows: 80 };
farDoc.nets.push(
  { name: 'VCC', pins: [`${farSim.parts.p0.ref}.${farSim.parts.p0.pinMap['5V']}`, `${farSim.parts.p2.ref}.${farSim.parts.p2.pinMap['1']}`] },
  { name: 'GND', pins: [`${farSim.parts.p0.ref}.${farSim.parts.p0.pinMap.GND}`, `${farSim.parts.p2.ref}.${farSim.parts.p2.pinMap['2']}`] },
);
assert.ok(!erc(farDoc, farSim.cat).some((f: { code: string }) => f.code === 'decoupling-far'));
assert.ok(erc(complete(farDoc, farSim.cat, farSim.parts.p1.ref!).doc, farSim.cat).some((f: { code: string }) => f.code === 'decoupling-far'));
const farPlan = plan(farCap);
assert.ok(![...farPlan.notes, ...farPlan.warnings].some(n => /holes|20 mm|distance|decoupling-far/i.test(n)));

// 3. Existing user nets: JOIN rail, unused name on collision, CONFLICT without moving user pin
// (a) join existing controller rail nets (MY_GND, PWR) and avoid colliding with unrelated user net named N1
const joinProj = make(['fz-arduino-nano3-fix', 'kc-sw-push-6mm', 'pw-lcd-1602', ['kc-r-axial-din0207-l6-3m', '10k'], ['kc-r-axial-din0207-l6-3m', '10k']], 40, 40, false);
joinProj.nets = { MY_GND: ['p0.GND', 'p3.1'], PWR: ['p0.5V', 'p3.2'], N1: ['p4.1', 'p4.2'] };
const joinPlan = plan(joinProj);
const gndJoin = joinPlan.connections.find(c => c.name === 'MY_GND');
const pwrJoin = joinPlan.connections.find(c => c.name === 'PWR');
assert.ok(gndJoin?.joins && gndJoin.pins.includes('p1.2') && gndJoin.pins.includes('p2.VSS') && !gndJoin.pins.includes('p0.GND'));
assert.ok(pwrJoin?.joins && pwrJoin.pins.includes('p2.VDD') && !pwrJoin.pins.includes('p0.5V'));
assert.ok(!joinPlan.connections.some(c => c.name === 'N1'), 'new connection must not collide with unrelated user net N1');
assert.ok(!joinPlan.connections.some(c => c.pins.includes('p3.1') || c.pins.includes('p3.2')), 'part already on user nets is not reused');
// unrelated user net named GND must not be collided with either
const gndColl = make(['fz-arduino-nano3-fix', 'kc-sw-push-6mm', 'kc-r-axial-din0207-l6-3m'], 40, 40, false);
gndColl.nets = { GND: ['p2.1', 'p2.2'] };
assert.ok(!plan(gndColl).connections.some(c => c.name === 'GND'), 'new rail must not collide with unrelated user net GND');
// (b) conflict on a controller pin already on a user signal net: strict part wanting p0.D2 gets conflict note, not proposed
const confProj = make(['fz-arduino-nano3-fix', 'pw-tm1637-display', ['kc-r-axial-din0207-l6-3m', '10k']], 40, 40, false);
confProj.nets = { LED: ['p0.D2', 'p2.1'] };
const confPlan = plan(confProj);
assert.ok(confPlan.warnings.some(n => /^Arduino Nano D2 is already on your connection LED; the plan wanted it for \S/.test(n)), confPlan.warnings.join(' | '));
assert.ok(!confPlan.connections.some(c => c.pins.includes('p0.D2') || c.pins.includes('p1.CLK')));
assert.ok(confPlan.connections.some(c => c.pins.includes('p0.D3') && c.pins.includes('p1.DIO')));
// (c) conflict on an I2C controller pin already on a non-I2C user net: orphan SDA + pull-up not proposed
const i2cConf = make(['fz-arduino-nano3-fix', 'pw-bme280', ['kc-r-axial-din0207-l6-3m', '10k']], 40, 40, false);
i2cConf.nets = { LED: ['p0.A4', 'p2.1'] };
const i2cConfPlan = plan(i2cConf);
assert.ok(i2cConfPlan.warnings.some(n => /^Arduino Nano A4 is already on your connection LED; the plan wanted it for \S/.test(n)), i2cConfPlan.warnings.join(' | '));
assert.ok(!i2cConfPlan.connections.some(c => c.pins.includes('p0.A4') || c.pins.includes('p1.SDA')));
// (d) existing MINE test also emits the conflict note for p2.A
assert.ok(mine.warnings.includes('LED 5 mm A is already on your connection MINE; the plan wanted it for LED 5 mm.'), mine.warnings.join(' | '));

// 4. Determinism: each of the five examples gives byte-identical output on repeated runs and with reversed object keys
const revObj = (o: any): any => (!o || typeof o !== 'object' || Array.isArray(o) ? o : Object.fromEntries(Object.keys(o).reverse().map(k => [k, revObj(o[k])])));
for (const slug of ['pocket-arcade', 'weather-clock', 'message-marquee', 'step-sequencer', 'launch-console', 'synth-workstation', 'reaction-timer']) {
  const proj = JSON.parse(fs.readFileSync(new URL(`../../public/examples/${slug}/${slug}.perfboard.json`, import.meta.url), 'utf8'));
  const b1 = toBoard(proj), b2 = { ...revObj(b1), parts: Object.fromEntries(Object.keys(b1.parts).map(k => [k, revObj(b1.parts[k])])) };
  const l2 = { placed: revObj(proj.layout.placed), wires: proj.layout.wires };
  const a1 = JSON.stringify(planHookup(b1, { layout: proj.layout, cat }));
  const a2 = JSON.stringify(planHookup(b1, { layout: proj.layout, cat }));
  const a3 = JSON.stringify(planHookup(b2, { layout: l2, cat }));
  assert.equal(a1, a2, `${slug}: repeated plan differs`);
  assert.equal(a1, a3, `${slug}: key-order plan differs`);
  const bare1 = JSON.stringify(planHookup({ ...b1, nets: {} }, { layout: { placed: proj.layout.placed, wires: [] }, cat }));
  const bare2 = JSON.stringify(planHookup({ ...b2, nets: {} }, { layout: { placed: revObj(proj.layout.placed), wires: [] }, cat }));
  assert.equal(bare1, bare2, `${slug}: bare key-order plan differs`);
}

// the pin invariant: exact + checked controllers propose only real pins (signal pins by printed name); others get no plan
const parts = ['kc-led-d5-0mm', 'kc-sw-push-6mm', 'pw-bme280', 'pw-ssd1306-i2c-vcc-gnd', 'pw-dht22', 'pw-pot-9mm', 'pw-servo-sg90', 'pw-74hc595', 'pw-mcp3008', 'pw-lcd-1602', 'pw-ws2812b-strip', 'pw-buzzer-passive', 'pw-ldr-gl5528', 'pw-ds18b20', 'pw-mpu6050', 'pw-st7789-13', 'pw-a4988', 'pw-ky-040-encoder', 'pw-max7219-matrix', 'pw-ds3231'];
const boards = shelf.parts.filter((e: { id: string; name: string; pins: [number, number, string][] }) => {
  const id = matchPerfwrightPart({ label: e.name, source: e.id, pins: e.pins.map(x => x[2]), kind: 'onboard' }, cat).matchedId;
  return id && (boardOf(id) || cat.get(id)!.cat === 'board');
});
assert.equal(boards.length, 61);
let proposed = 0, plannedCount = 0, refusedCount = 0;
for (const b of boards) {
  const m = matchPerfwrightPart({ label: b.name, source: b.id, pins: b.pins.map((x: [number, number, string]) => x[2]), kind: 'onboard' }, cat);
  const checked = Object.hasOwn(checkedBoards, b.id) && checkedBoards[b.id].engineId === m.matchedId ? checkedBoards[b.id] : undefined;
  const proj = make([b.id, ...parts], 80, 80, false), board = toBoard(proj), out = planHookup(board, { layout: proj.layout, cat });
  if (!m.exact && !checked) {
    refusedCount++;
    assert.deepEqual(out.connections, [], `${b.id} non-exact must propose nothing`);
    assert.deepEqual(out.helpers, [], `${b.id} non-exact must add no helpers`);
    assert.deepEqual(out.untouched, [], `${b.id} non-exact must not repeat reason per part`);
    assert.equal(out.refused, `${b.name} is not a board the plan knows.`);
    continue;
  }
  plannedCount++;
  if (checked?.note) assert.equal(out.notes.filter(n => n === `${b.name}: ${checked.note}`).length, 1, `${b.id}: checked note missing or duplicated`);
  const sim = toHookupDoc(board, proj.layout, cat, checked?.pinNames ? { p0: checked.pinNames } : undefined), ctrl = sim.parts.p0, def = cat.get(ctrl.matchedId!)!;
  for (const pin of out.connections.flatMap(c => c.pins)) {
    if (pin.startsWith('+')) continue;
    const [part, name] = [pin.slice(0, pin.indexOf('.')), pin.slice(pin.indexOf('.') + 1)];
    const has = board.parts[part].kind === 'onboard' ? (board.parts[part] as { pins: [number, number, string][] }).pins.map(x => x[2]) : (board.parts[part].pins as string[]);
    assert.ok(has.includes(name), `${b.id}: ${pin} is not a pin of the placed part`);
    if (part !== 'p0') continue;
    proposed++;
    const q = def.pins.find(x => x.n === ctrl.pinMap[name])!, said = name.toUpperCase().replace(/\s+\d+$/, '');
    if (/^(power|power-io|ground)$/.test(q.role)) {
      assert.ok(name === q.name || checked?.pinNames?.[q.name] === name, `${b.id}: supply pin ${name} proposed for engine ${q.name} without pinNames`);
    } else {
      assert.ok([said, ...said.split('/')].some(s => s === q.name.toUpperCase() || s === codeName(def.id, q.name).toUpperCase()), `${b.id}: ${name} proposed as the engine's ${q.name}`);
    }
  }
}
assert.equal(plannedCount, 42);
assert.equal(refusedCount, 19);
assert.ok(proposed > 400, `only ${proposed} controller pins proposed`);

// checkedBoards.json freshness: every key is in shelf.json, has >=1 https source, and matches matchPerfwrightPart + boardOf()
assert.equal(Object.keys(checkedBoards).length, 5);
for (const [id, spec] of Object.entries(checkedBoards)) {
  const entry = shelf.parts.find((e: { id: string }) => e.id === id);
  assert.ok(entry, `${id}: not in shelf.json`);
  assert.ok(spec.sources.length >= 1 && spec.sources.every(u => /^https:\/\//.test(u)), `${id}: needs https source`);
  const m = matchPerfwrightPart({ label: entry.name, source: entry.id, pins: entry.pins.map((x: [number, number, string]) => x[2]), kind: 'onboard' }, cat);
  assert.equal(m.matchedId, spec.engineId, `${id}: engineId disagrees with matchPerfwrightPart`);
  assert.equal(boardOf(spec.engineId)?.high, spec.logicV, `${id}: logicV disagrees with boardOf()`);
  if (spec.pinNames) {
    const def = cat.get(spec.engineId)!, has = entry.pins.map((x: [number, number, string]) => x[2]);
    for (const [eng, ours] of Object.entries(spec.pinNames)) {
      const q = def.pins.find(x => x.name === eng);
      assert.ok(q && /^(power|power-io|ground)$/.test(q.role), `${id}: pinNames key ${eng} is not a supply/ground pin`);
      assert.ok(has.includes(ours), `${id}: pinNames value ${ours} not on shelf part`);
    }
  }
}

// 5. applyPlan: helpers added unplaced with right shelf part + value, +ids replaced, unmapped helper noted and skipped
const noResProj = make(['fz-arduino-nano3-fix', 'kc-led-d5-0mm', 'kc-sw-push-6mm'], 40, 40, true);
const noResPlan = planHookup(toBoard(noResProj), { layout: noResProj.layout, cat, shelf });
const appliedNoRes = applyPlan(noResProj, noResPlan, env);
const addedIds = Object.keys(appliedNoRes.parts).filter(k => !Object.hasOwn(noResProj.parts, k));
assert.equal(addedIds.length, 1);
assert.equal(appliedNoRes.parts[addedIds[0]].source, HELPER_SHELF['res-quarter']);
assert.equal(appliedNoRes.parts[addedIds[0]].value, '330');
assert.equal(appliedNoRes.layout.placed[addedIds[0]], undefined, 'added helper must be unplaced');
assert.deepEqual(appliedNoRes.layout, noResProj.layout, 'applyPlan must not touch placement or wires');
assert.ok(!Object.values(appliedNoRes.nets).flat().some(x => x.startsWith('+')), 'no +helper ids left in nets');
// Missing shelf part: plan notes it, applyPlan does not add it or its connections
const missingShelf = { ...shelf, parts: shelf.parts.filter((e: { id: string }) => e.id !== HELPER_SHELF['res-quarter']) };
const missPlan = planHookup(toBoard(noResProj), { layout: noResProj.layout, cat, shelf: missingShelf });
assert.ok(missPlan.notes.includes('No part on the shelf for the new resistor (330 Ω): add it yourself.'), missPlan.notes.join(' | '));
const missApplied = applyPlan(noResProj, missPlan, { shelf: missingShelf, cat });
assert.deepEqual(Object.keys(missApplied.parts), Object.keys(noResProj.parts));
assert.ok(!Object.values(missApplied.nets).flat().some(x => x.startsWith('+')));
assert.ok(Object.values(missApplied.nets).some(pins => pins.includes('p0.GND') && pins.includes('p1.K') && pins.includes('p2.2')));

// 6. Press it twice: plan -> apply -> plan again proposes nothing across (a)-(e), nets kept, check clean
const pressTwice = (label: string, p0: Project) => {
  const pl1 = planHookup(toBoard(p0), { layout: p0.layout, cat, shelf });
  const p1 = applyPlan(p0, pl1, env);
  assert.deepEqual(p1.layout, p0.layout, `${label}: layout touched`);
  for (const [k, pins] of Object.entries(p0.nets))
    for (const pin of pins) assert.ok(p1.nets[k]?.includes(pin), `${label}: lost ${pin} from ${k}`);
  const chk0 = checkOf(p0), chk1 = checkOf(p1);
  assert.equal(chk1.errors.length, chk0.errors.length, `${label}: new check errors ${JSON.stringify(chk1.errors)}`);
  assert.equal(chk1.unplaced.length, chk0.unplaced.length + pl1.helpers.length, `${label}: unplaced helper count`);
  const pl2 = planHookup(toBoard(p1), { layout: p1.layout, cat, shelf });
  assert.deepEqual(pl2.connections, [], `${label}: 2nd press proposed connections`);
  assert.deepEqual(pl2.helpers, [], `${label}: 2nd press proposed helpers`);
  const newAlready = pl2.warnings.filter(n => /already on your connection/.test(n) && !pl1.warnings.includes(n));
  assert.deepEqual(newAlready, [], `${label}: 2nd press added new conflict notes`);
};
for (const ctrl of CTRLS) {
  pressTwice(`small-${ctrl}`, make([ctrl, 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330'], 'kc-sw-push-6mm'], 40, 40));
  pressTwice(`nores-${ctrl}`, make([ctrl, 'kc-led-d5-0mm', 'kc-sw-push-6mm'], 40, 40));
  pressTwice(`helpers-${ctrl}`, make([ctrl, 'pw-lcd-1602', 'pw-bme280', 'pw-74hc595'], 40, 40));
}
for (const ctrl of Object.keys(checkedBoards))
  pressTwice(`checked-small-${ctrl}`, make([ctrl, 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330'], 'kc-sw-push-6mm'], 40, 40));
const COMBINED = ['kc-led-d5-0mm', 'kc-sw-push-6mm', 'pw-max7219', 'pw-sh1106-oled', 'pw-servo-sg90', 'pw-bme280', 'pw-ds3231', 'pw-ssd1306-i2c-gnd-vcc', 'pw-ssd1306-i2c-vcc-gnd'];
const completeCount = (ctrl: string) => parts.filter(pid => {
  const out = plan(make([ctrl, pid], 60, 60, false));
  return out.connections.length > 0 && !out.untouched.some(u => u.partId === 'p1') && !out.open.some(o => o.partId === 'p1')
    && !out.notes.some(n => /no controller pin gives this supply/.test(n))
    && !out.connections.some(c => /^(SDA|SCL)$/.test(c.name) && !c.pins.some(x => x.startsWith('p0.')));
}).length;
// "Same as the stand-in" invariant for every entry in checkedBoards.json (20 parts alone + COMBINED)
const ctrlMapOf = (pl: Plan, sim: ReturnType<typeof toHookupDoc>, engineId: string) => {
  const def = cat.get(engineId)!, out = new Map<string, string>();
  const eng = (ourPin: string) => { const n = sim.parts.p0.pinMap[ourPin], q = def.pins.find(x => x.n === n)!; return `${q.n}:${q.name}`; };
  for (const c of pl.connections) {
    const cp = c.pins.find(x => x.startsWith('p0.')); if (!cp) continue;
    const ep = eng(cp.slice(3));
    for (const x of c.pins) if (!x.startsWith('p0.') && !x.startsWith('+')) out.set(x, ep);
    if (c.rail) continue;
    for (const hp of c.pins.filter(x => x.startsWith('+'))) {
      const hid = hp.slice(0, hp.indexOf('.'));
      for (const c2 of pl.connections) if (c2 !== c && !c2.rail && c2.pins.some(x => x.startsWith(`${hid}.`)))
        for (const x of c2.pins) if (!x.startsWith('p0.') && !x.startsWith('+')) out.set(x, ep);
    }
  }
  return out;
};
const checkNoOrphanBusOrDup = (label: string, pl: Plan) => {
  const seen = new Set<string>(), busHelperIds = new Set(pl.connections.filter(c => /^(SDA|SCL)$/.test(c.name)).flatMap(c => c.pins.filter(x => x.startsWith('+')).map(x => x.slice(0, x.indexOf('.')))));
  for (const c of pl.connections) {
    if (/^(SDA|SCL)$/.test(c.name)) assert.ok(c.pins.some(x => x.startsWith('p0.')), `${label}: orphan bus ${c.name}`);
    for (const x of c.pins) if (x.startsWith('p0.')) { assert.ok(!seen.has(x), `${label}: duplicate controller pin ${x}`); seen.add(x); }
  }
  for (const h of pl.helpers) if (h.value === '4.7k') assert.ok(busHelperIds.has(h.id), `${label}: orphan 4.7k pull-up ${h.id}`);
};
for (const [ctrl, spec] of Object.entries(checkedBoards)) {
  const standIn = shelf.parts.find((e: { id: string; name: string; pins: [number, number, string][] }) => {
    const m = matchPerfwrightPart({ label: e.name, source: e.id, pins: e.pins.map(x => x[2]), kind: 'onboard' }, cat);
    return m.exact && m.matchedId === spec.engineId;
  });
  assert.ok(standIn, `${ctrl}: no exact stand-in for ${spec.engineId}`);
  const got = completeCount(ctrl), std = completeCount(standIn.id);
  console.log(`completeness ${ctrl}: ${got}/20 (stand-in ${standIn.id}: ${std}/20)`);
  assert.ok(got >= 3, `${ctrl}: only ${got}/20 complete`);
  pressTwice(`checked-5v-${ctrl}`, make([ctrl, 'pw-servo-sg90'], 40, 40));
  pressTwice(`checked-combined-${ctrl}`, make([ctrl, ...COMBINED], 80, 80, false));
  for (const [label, specParts] of [['COMBINED', COMBINED], ...parts.map(pid => [pid, [pid]] as const)] as [string, string[]][]) {
    const pL = make([ctrl, ...specParts], 80, 80, false), bL = toBoard(pL), plL = planHookup(bL, { layout: pL.layout, cat, shelf });
    const simL = toHookupDoc(bL, pL.layout, cat, spec.pinNames ? { p0: spec.pinNames } : undefined);
    const pS = make([standIn.id, ...specParts], 80, 80, false), bS = toBoard(pS), plS = planHookup(bS, { layout: pS.layout, cat, shelf });
    const simS = toHookupDoc(bS, pS.layout, cat);
    checkNoOrphanBusOrDup(`${ctrl}:${label}`, plL);
    checkNoOrphanBusOrDup(`${standIn.id}:${label}`, plS);
    const mapL = ctrlMapOf(plL, simL, spec.engineId), mapS = ctrlMapOf(plS, simS, spec.engineId);
    const avail = new Set(simL.cat.get(spec.engineId)!.pins.map(x => x.n)), openL = new Set(plL.open.flatMap(o => o.pins.map(x => `${o.partId}.${x}`)));
    for (const [pp, epL] of mapL) assert.equal(epL, mapS.get(pp), `${ctrl}:${label} (a): ${pp} got ${epL} vs ${mapS.get(pp)}`);
    const owners = new Map<string, Set<string>>();
    for (const [pp, epS] of mapS) {
      const n = Number(epS.split(':')[0]), q = cat.get(spec.engineId)!.pins.find(x => x.n === n)!;
      if (!avail.has(n)) { assert.ok(!mapL.has(pp) && openL.has(pp), `${ctrl}:${label} (b): ${pp} must be in plan.open (missing ${epS})`); }
      if (!/^(power|power-io|ground)$/.test(q.role)) (owners.get(epS) ?? owners.set(epS, new Set()).get(epS)!).add(pp);
    }
    for (const [pp, epL] of mapL) assert.ok(!owners.has(epL) || owners.get(epL)!.has(pp), `${ctrl}:${label} (e): ${pp} took ${epL}`);
  }
}
for (const b of boards) {
  const m = matchPerfwrightPart({ label: b.name, source: b.id, pins: b.pins.map((x: [number, number, string]) => x[2]), kind: 'onboard' }, cat);
  if (m.exact) checkNoOrphanBusOrDup(`exact-${b.id}`, plan(make([b.id, ...COMBINED], 80, 80, false)));
}
pressTwice('join', joinProj);
pressTwice('conf', confProj);
pressTwice('i2cConf', i2cConf);
pressTwice('mine', p);
for (const slug of ['pocket-arcade', 'weather-clock', 'message-marquee', 'step-sequencer', 'launch-console', 'synth-workstation', 'reaction-timer']) {
  const proj = JSON.parse(fs.readFileSync(new URL(`../../public/examples/${slug}/${slug}.perfboard.json`, import.meta.url), 'utf8'));
  if (slug === 'pocket-arcade' || slug === 'weather-clock') pressTwice(`intact-${slug}`, structuredClone(proj));
  proj.nets = {}; proj.layout.wires = [];
  if (slug === 'pocket-arcade' || slug === 'weather-clock') {
    const first = planHookup(toBoard(proj), { layout: proj.layout, cat, shelf });
    assert.ok(first.connections.length > 0, `${slug}: SuperMini must now propose connections`);
    assert.equal(first.notes.filter(n => n.includes(checkedBoards['real-esp32-s3-supermini-hw747'].note)).length, 1, `${slug}: SuperMini note`);
  }
  pressTwice(`ex-${slug}`, proj);
}

// 7. Rail copy invariant: for every engine board entry, railOfPin agrees with complete() on 5V (servo-sg90), 3.3V (st7735-tft-18) and GND
const engineBoards = cat.parts.filter(def => def.cat === 'board');
assert.ok(engineBoards.length >= 40);
for (const def of engineBoards) {
  const askEngine = (partId: string, rail: 'VCC' | '3V3' | 'GND') => {
    const d = { board: { cols: 120, rows: 80, maxH: 0 }, parts: [{ ref: 'U1', id: def.id, x: 2, y: 2, rot: 0 }, { ref: 'U2', id: partId, x: 40, y: 2, rot: 0 }], nets: [] as { name: string; pins: string[] }[], routes: { traces: [], wires: [] } };
    const hit = (complete(d, cat, 'U2').doc as typeof d).nets.find(n => n.name === rail)?.pins.find((x: string) => x.startsWith('U1.'));
    return hit ? def.pins.find(q => String(q.n) === hit.slice(3)) : undefined;
  };
  const p5 = askEngine('servo-sg90', 'VCC'), p3 = askEngine('st7735-tft-18', '3V3'), pg = askEngine('servo-sg90', 'GND');
  if (p5) assert.equal(railOfPin(def.id, p5), 'VCC', `${def.id} 5V pin ${p5.name}`);
  else assert.ok(!def.pins.some(q => railOfPin(def.id, q) === 'VCC'), `${def.id} has no 5V pin in engine`);
  if (p3) assert.equal(railOfPin(def.id, p3), '3V3', `${def.id} 3.3V pin ${p3.name}`);
  else assert.ok(!def.pins.some(q => railOfPin(def.id, q) === '3V3'), `${def.id} has no 3.3V pin in engine`);
  if (pg) assert.equal(railOfPin(def.id, pg), 'GND', `${def.id} GND pin ${pg.name}`);
}

// 8. Start-up pin warnings (A1-A3): stripped pocket-arcade warns once on IO3 (Status light), classic ESP32 warns on IO12,
// small Nano has no warning, startupPins.json has https sources + quotes and covers every engine controller chip family.
const startupPins = startupPinsJson as Record<string, { source: string; quote: string; pins: Record<string, { kind: string; does: string; quote: string; source: string }> }>;
for (const [fam, entry] of Object.entries(startupPins)) {
  assert.match(entry.source, /^https:\/\//, `${fam}: needs https source`);
  assert.ok(entry.quote.trim().length > 0 && entry.quote.trim().split(/\s+/).length < 25, `${fam}: quote`);
  for (const [pin, spec] of Object.entries(entry.pins)) {
    assert.match(spec.source, /^https:\/\//, `${fam}.${pin}: needs https source`);
    assert.ok(spec.quote.trim().length > 0 && spec.quote.trim().split(/\s+/).length < 25, `${fam}.${pin}: quote`);
    assert.ok(spec.does.trim().length > 0 && spec.does.trim().split(/\s+/).length < 12, `${fam}.${pin}: does`);
  }
}
for (const def of cat.parts.filter(d => d.cat === 'board' || boardOf(d.id))) {
  const fam = chipFamily(def.id);
  assert.ok(fam && Object.hasOwn(startupPins, fam), `${def.id}: chip family missing from startupPins.json`);
}
const paBare = JSON.parse(fs.readFileSync(new URL('../../public/examples/pocket-arcade/pocket-arcade.perfboard.json', import.meta.url), 'utf8'));
paBare.nets = {}; paBare.layout.wires = [];
const paPlan = planHookup(toBoard(paBare), { layout: paBare.layout, cat, shelf });
assert.deepEqual(paPlan.warnings, []);
assert.equal(JSON.stringify({ connections: paPlan.connections, helpers: paPlan.helpers, open: paPlan.open }), '{"connections":[{"name":"3V3","pins":["u1.3V3","tft.VCC","tft.LED","amp.Vin"],"why":["tft","amp"],"rail":true},{"name":"GND","pins":["u1.GND","tft.GND","amp.GND","spk.2","up.2","down.2","left.2","right.2","btnA.2","btnB.2","led.K"],"why":["tft","amp","spk","up","down","left","right","btnA","btnB","led"],"rail":true},{"name":"N1","pins":["u1.IO10","tft.CS"],"why":["tft"]},{"name":"N2","pins":["u1.IO4","tft.A0"],"why":["tft"]},{"name":"N3","pins":["u1.IO1","tft.RESET"],"why":["tft"]},{"name":"N4","pins":["u1.IO11","tft.SDA"],"why":["tft"]},{"name":"N5","pins":["u1.IO12","tft.SCK"],"why":["tft"]},{"name":"N6","pins":["u1.IO5","+R6.1"],"why":["spk"]},{"name":"N7","pins":["+R6.2","spk.1"],"why":["spk"]},{"name":"N8","pins":["u1.IO2","up.1"],"why":["up"]},{"name":"N9","pins":["u1.IO6","down.1"],"why":["down"]},{"name":"N11","pins":["u1.IO7","right.1"],"why":["right"]}],"helpers":[{"id":"+R6","engineId":"res-quarter","value":"100","for":"spk"}],"open":[{"partId":"amp","pins":["SD","GAIN","DIN","BCLK","LRC"]},{"partId":"left","pins":["1","1b"]},{"partId":"btnA","pins":["1","1b"]},{"partId":"btnB","pins":["1","1b"]},{"partId":"led","pins":["A"]}]}');
// ESP32-S3 with a part planned onto strapping pin IO3 warns once
const s3 = make(['pw-esp32-s3-devkitc-1', 'kc-led-d5-0mm'], 60, 60, false);
for (const pin of ['IO4', 'IO1', 'IO5', 'IO2', 'IO6', 'IO42', 'IO7', 'IO41', 'IO15', 'IO40', 'IO16', 'IO39', 'IO17', 'IO38', 'IO18', 'IO37', 'IO8', 'IO36', 'IO35', 'IO46', 'IO0', 'IO9', 'IO45', 'IO10', 'IO48', 'IO11', 'IO47', 'IO12', 'IO21', 'IO13', 'IO20', 'IO14', 'IO19'])
  s3.nets[`U_${pin}`] = [`p0.${pin}`];
const s3Plan = plan(s3);
assert.ok(s3Plan.connections.some(c => c.pins.includes('p0.IO3')), 'ESP32-S3 must plan onto IO3');
assert.equal(s3Plan.warnings.filter(w => w.includes('IO3') && w.includes('strapping')).length, 1, s3Plan.warnings.join(' | '));
// Classic ESP32 with a part planned onto IO12 warns once (not duplicated with mcuPinCheck)
const esp12 = make(['pw-esp32-devkitc', 'kc-led-d5-0mm'], 60, 60, false);
for (const pin of ['IO23', 'IO22', 'IO21', 'IO32', 'IO33', 'IO19', 'IO25', 'IO18', 'IO26', 'IO27', 'IO17', 'IO14', 'IO16', 'IO4', 'IO13', 'D2', 'D3', 'D1', 'D0', 'VP', 'VN', 'IO34', 'IO35', 'IO5'])
  esp12.nets[`U_${pin}`] = [`p0.${pin}`];
const esp12Plan = plan(esp12);
assert.ok(esp12Plan.connections.some(c => c.pins.includes('p0.IO12')), 'classic ESP32 must plan onto IO12');
assert.equal(esp12Plan.warnings.filter(w => w.includes('IO12')).length, 1, esp12Plan.warnings.join(' | '));
// Small Nano (LED, 330 resistor, button) has no warning and no redundant notes
const smallNano = plan(make(['fz-arduino-nano3-fix', 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330'], 'kc-sw-push-6mm']));
assert.deepEqual(smallNano.warnings, []);
assert.deepEqual(smallNano.notes, []);
// C1: redundant helper restatement notes dropped (LCD backlight resistor, trimmer, decoupling cap), while non-redundant notes stay (VMOT, divider, LDR)
const lcdPlan = plan(make(['fz-arduino-nano3-fix', 'pw-lcd-1602'], 40, 40));
assert.deepEqual(lcdPlan.notes, [], lcdPlan.notes.join(' | '));
const a4988Plan = plan(make(['fz-arduino-nano3-fix', 'pw-a4988'], 40, 40));
assert.ok(a4988Plan.notes.some(n => /VMOT is not wired/.test(n)), a4988Plan.notes.join(' | '));
// C3: user's unused resistors report "The plan needs ..." only once per kept added part of the same kind
const multiRes = plan(make(['fz-arduino-nano3-fix', 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '10k'], ['kc-r-axial-din0207-l6-3m', '4.7k'], ['kc-r-axial-din0207-l6-3m', '2.2k']]));
assert.equal(multiRes.helpers.length, 1);
assert.equal(multiRes.untouched.filter(u => /^The plan needs /.test(u.reason)).length, 1);
assert.equal(multiRes.untouched.filter(u => u.reason === 'Depends on your circuit.').length, 2);
// When no helper resistor is added (330 reused), an extra user 10k resistor does NOT say "The plan needs..."
const noNeed = plan(make(['fz-arduino-nano3-fix', 'kc-led-d5-0mm', ['kc-r-axial-din0207-l6-3m', '330'], ['kc-r-axial-din0207-l6-3m', '10k']]));
assert.deepEqual(noNeed.helpers, []);
assert.deepEqual(noNeed.untouched, [{ partId: 'p3', reason: 'Depends on your circuit.' }]);

console.log('planHookup ok');
