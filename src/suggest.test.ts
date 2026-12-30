import assert from 'node:assert/strict';
import fs from 'node:fs';
import { type AgentEnv, run } from './core/agent.ts';
import type { Project } from './core/project.ts';
import { loadCatalogNode } from './sim/nodeLoad.ts';
import { suggest } from './suggest.ts';

const cat = loadCatalogNode(), shelf = JSON.parse(fs.readFileSync(new URL('../public/shelf.json', import.meta.url), 'utf8'));
const env: AgentEnv = { shelf, cat };
const make = (specs: [string, string, string?][]): Project => {
  let p = run('new', [], { cols: '30', rows: '20' }, null, env).project!;
  for (const [sid, id, value] of specs) p = run('add', [sid], { id, ...(value ? { value } : {}) }, p, env).project!;
  for (const [, id] of specs) p = run('place', [id, 'auto'], {}, p, env).project!;
  return p;
};
const bare = (slug: string): Project => {
  const p = JSON.parse(fs.readFileSync(new URL(`../public/examples/${slug}/${slug}.perfboard.json`, import.meta.url), 'utf8'));
  p.nets = {}; p.layout.wires = [];
  return p;
};
const view = (s: ReturnType<typeof suggest>) => ({ title: s.title, lines: s.lines, warnings: s.warnings, yours: s.yours, notes: s.notes, status: s.status });

// (a) controller, LED, the user's 330 resistor, a button: one line per part, the resistor folded into the LED's line
const a = make([['fz-arduino-nano3-fix', 'u1'], ['kc-led-d5-0mm', 'led1'], ['kc-r-axial-din0207-l6-3m', 'r1', '330'], ['kc-sw-push-6mm', 'sw1']]);
const sa = suggest(a, cat, shelf);
assert.deepEqual(view(sa), {
  title: '4 connections to add', warnings: [], yours: [], notes: [], status: '4 connections added.',
  lines: ['LED 5 mm: A to D2 through your 330 Ω resistor, K to GND', 'Push button 6 x 6 mm: 1 to D3, 2 to GND'],
});
assert.deepEqual(sa.next.layout, a.layout, 'placement and wires untouched');
assert.equal(suggest(sa.next, cat, shelf).count, 0, 'a second press proposes nothing');

// a connection the user made: new pins join it, the user's own pins are not repeated, and it counts as extended
const so = suggest(run('connect', ['GND', 'u1.GND', 'sw1.2'], {}, a, env).project!, cat, shelf);
assert.deepEqual([so.title, so.lines, so.status], ['3 connections to add, 1 to extend', ['LED 5 mm: A to D2 through your 330 Ω resistor, K to GND', 'Push button 6 x 6 mm: 1 to D3'], '3 connections added, 1 extended.']);
assert.deepEqual(so.next.nets.GND, ['u1.GND', 'sw1.2', 'led1.K']);

// (b) no resistor: the plan adds one, unplaced
const sb = suggest(make([['fz-arduino-nano3-fix', 'u1'], ['kc-led-d5-0mm', 'led1'], ['kc-sw-push-6mm', 'sw1']]), cat, shelf);
assert.deepEqual(view(sb), {
  title: '4 connections to add', warnings: [], yours: [], notes: [], status: '4 connections added, 1 part to place.',
  lines: ['LED 5 mm: A to D2 through a 330 Ω resistor, K to GND', 'Push button 6 x 6 mm: 1 to D3, 2 to GND'],
});
assert.ok(!sb.next.layout.placed.r1);

// (c) a controller the plan does not know: one sentence for the board, no per-part list
const sc = suggest(make([['af-adafruit-feather-328p', 'u1'], ['kc-led-d5-0mm', 'led1']]), cat, shelf);
assert.deepEqual([sc.count, sc.title, sc.lines, sc.yours, sc.notes], [0, 'Nothing to suggest', ['Adafruit Feather 328P is not a board the plan knows.'], [], []]);

// a pin the user already used for something else: told under "Check first"
const conf = make([['fz-arduino-nano3-fix', 'u1'], ['pw-tm1637-display', 'd1'], ['kc-r-axial-din0207-l6-3m', 'r1', '10k']]);
conf.nets = { LED: ['u1.D2', 'r1.1'] };
assert.deepEqual(suggest(conf, cat, shelf).warnings, ['Arduino Nano D2 is already on your connection LED; the plan wanted it for TM1637 4-digit display module (on a header).']);

// (d) message-marquee with its connections taken away: open pins on the part's own line
const sm = suggest(bare('message-marquee'), cat, shelf);
assert.deepEqual(view(sm), {
  title: '10 connections to add', warnings: [], notes: [], status: '10 connections added.',
  lines: [
    'Matrix 1: DIN to GP19, CS to GP17, CLK to GP18, VCC to VBUS, GND to GND',
    'Matrix 2: VCC to VBUS, GND to GND. You connect DIN, CS, CLK.',
    'Matrix 3: VCC to VBUS, GND to GND. You connect DIN, CS, CLK.',
    'Matrix 4: VCC to VBUS, GND to GND. You connect DIN, CS, CLK.',
    'Speed knob: W to GP26, 1 to GND, 3 to 3V3',
    'Next message: 1 to GP2, 2 to GND',
    'Mode: 1 to GP3, 2 to GND',
    'Beeper: + to GP6, - to GND',
  ],
  yours: ['Electrolytic capacitor 6.3 mm: depends on your circuit.'],
});

const sp = suggest(bare('pocket-arcade'), cat, shelf);
assert.deepEqual(view(sp), {
  title: '12 connections to add',
  warnings: [],
  notes: ['ESP32-S3 SuperMini (HW-747): a clone board with no single maker; its 5V pin is not 5 V on battery power'],
  status: '12 connections added, 1 part to place.',
  lines: [
    'Screen 1.8in: CS to IO10, RESET to IO1, A0 to IO4, SDA to IO11, SCK to IO12, VCC to 3V3, GND to GND, LED to 3V3',
    'Amplifier: Vin to 3V3, GND to GND. You connect SD, GAIN, DIN, BCLK, LRC.',
    'Speaker 28mm 8 ohm: 1 to IO5 through a 100 Ω resistor, 2 to GND',
    'Up: 1 to IO2, 2 to GND',
    'Down: 1 to IO6, 2 to GND',
    'Left: 2 to GND. You connect 1, 1b.',
    'Right: 1 to IO7, 2 to GND',
    'A: 2 to GND. You connect 1, 1b.',
    'B: 2 to GND. You connect 1, 1b.',
    'Status light: K to GND. You connect A.',
  ],
  yours: [
    'Speaker terminals: not on the list of known parts.',
    'Resistor 1/4 W (rpu): the plan needs 100 Ω; yours is 10 kΩ.',
    'Resistor 1/4 W (rup): depends on your circuit.',
    'Resistor 1/4 W (rdn): depends on your circuit.',
    'Resistor 1/4 W (rlt): depends on your circuit.',
    'Resistor 1/4 W (rled): depends on your circuit.',
  ],
});

const sw = suggest(bare('weather-clock'), cat, shelf);
assert.deepEqual(view(sw), {
  title: '10 connections to add', warnings: [], yours: [], status: '10 connections added, 3 parts to place.',
  notes: [
    'ESP32-S3 SuperMini (HW-747): a clone board with no single maker; its 5V pin is not 5 V on battery power',
    'Room light: Resistor 1/4 W (rldr) 10 kΩ from 1 to GND, so that it reads as a voltage',
  ],
  lines: [
    'Screen 0.96in: SCL to IO9 with a 4.7 kΩ resistor to 3V3, SDA to IO8 with a 4.7 kΩ resistor to 3V3, VCC to 3V3, GND to GND',
    'Climate sensor: SCL to IO9, SDA to IO8, VCC to 3V3, GND to GND. You connect CSB, SDO.',
    'Clock with coin cell: SCL to IO9, SDA to IO8, VCC to 3V3, GND to GND, with a 100 nF capacitor across VCC and GND. You connect SQW.',
    '8-light bar: DIN to IO4 through your 330 Ω resistor, +5V to 5V, GND to GND',
    'Back: 1 to IO1, 2 to GND',
    'Next: 1 to IO5, 2 to GND',
    'Room light: 1 to IO2 with your 10 kΩ resistor to GND, 2 to 3V3',
  ],
});

// no screen text names the engine, a part id outside "(id)", or a "net"
const all = [sa, so, sb, sc, sm, sp, sw].flatMap(s => [s.title, ...s.lines, ...s.yours, ...s.warnings, ...s.notes]);
assert.deepEqual(all.filter(t => /engine|passive|\bnet\b|\b(r|led|sw|u|m)\d+\b(?!\))/i.test(t)), []);
for (const [label, s] of [['small Nano with resistor', sa], ['small Nano without resistor', sb], ['message-marquee', sm], ['pocket-arcade', sp], ['weather-clock', sw]] as const) {
  console.log(`\n--- ${label} ---\n${s.title}`);
  if (s.warnings.length) console.log(`Check first:\n  ${s.warnings.join('\n  ')}`);
  if (s.lines.length) console.log(s.lines.map(l => `  ${l}`).join('\n'));
  if (s.yours.length) console.log(`You connect these:\n  ${s.yours.join('\n  ')}`);
  if (s.notes.length) console.log(`Notes (${s.notes.length}):\n  ${s.notes.join('\n  ')}`);
}
console.log('suggest ok');
