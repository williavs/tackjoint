import assert from 'node:assert/strict';
import { generateHookup, type GenResult } from './hookupGen.ts';
import type { Pin } from './types.ts';

const pins = (...labels: string[]): Pin[] => labels.map((l, i) => [i, 0, l]);
const ok = (r: GenResult) => (assert.ok(r.ok, r.ok ? '' : r.reason), r as Extract<GenResult, { ok: true }>);

// a four-leg button: one side to a pin, the other to ground (Perfwright's button shape); the joined legs stay as they are
const tact = ok(generateHookup({ kind: 'switch', pins: pins('1', '1b', '2', '2b'), joined: [['1', '1b'], ['2', '2b']] }, 'rpi-pico'));
assert.deepEqual(tact.hookup, { pins: { 1: 'D2' }, ties: { 2: 'GND' } });

// an I2C breakout with VCC and 3.3V: the 3.3V pin may be its regulator output, so it is left open; VCC has no stated voltage
const i2c = ok(generateHookup({ kind: 'sensor', pins: pins('VCC', '3.3V', 'GND', 'SCL', 'SDA', 'XYZ') }, 'rpi-pico'));
assert.deepEqual(i2c.open.map(o => o.pin), ['3.3V', 'XYZ']);
assert.deepEqual(i2c.unconfirmed, ['supply voltage']);
assert.equal(i2c.hookup.pins, undefined); // SDA and SCL are Perfwright's to wire, by name
// a pin left open is no power pin to complete(), which wires 3.3V by its name (smart.mjs:225)
assert.deepEqual(i2c.def.pins.map(p => p.role), ['power', 'passive', 'ground', 'in', 'io', 'passive']);

// a stated 3 V pin on a 5 V board goes on 3V3, never on what complete() would pick for an unknown name
assert.deepEqual(ok(generateHookup({ kind: 'module', pins: pins('3V', 'GND', 'OUT') }, 'arduino-nano')).hookup, { pins: { OUT: 'D2' }, ties: { '3V': '3V3' } });

// a two-lead LED: the anode becomes pin 1, which complete() feeds through its resistor
assert.deepEqual(ok(generateHookup({ kind: 'led', pins: pins('K', 'A') }, 'arduino-nano')).def.pins.map(p => p.name), ['A', 'K']);

// SDA beside SCK on a display is SPI data
assert.deepEqual(ok(generateHookup({ kind: 'display', pins: pins('VCC', 'GND', 'SCK', 'SDA', 'CS', 'DC') }, 'arduino-nano')).hookup.pins, { SCK: 'SCK', SDA: 'MOSI', CS: 'CS', DC: 'D2' });

// refusals: several LEDs, a kind that depends on the circuit, a 5 V part whose output would reach a 3.3 V pin
const no = (r: GenResult, re: RegExp) => assert.ok(!r.ok && re.test(r.reason), JSON.stringify(r));
no(generateHookup({ kind: 'display', pins: pins('A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP', 'CC') }, 'arduino-nano'), /several LEDs/);
no(generateHookup({ kind: 'led', pins: pins('R', 'G', 'B', '-') }, 'arduino-nano'), /several LEDs/);
no(generateHookup({ kind: 'resistor', pins: pins('1', '2') }, 'arduino-nano'), /depends on the circuit/);
no(generateHookup({ kind: 'relay', pins: pins('VCC', 'GND', 'IN', 'OUT') }, 'rpi-pico'), /OUT can send its 5 V back/);
no(generateHookup({ kind: 'module', pins: pins('VCC', 'GND', 'SDA_5V', 'SCL_5V', 'SDA_LV', 'SCL_LV') }, 'rpi-pico'), /several SDA pins/);
ok(generateHookup({ kind: 'relay', pins: pins('VCC', 'GND', 'IN', 'OUT') }, 'arduino-nano'));
ok(generateHookup({ kind: 'relay', pins: pins('VCC', 'GND', 'IN') }, 'rpi-pico')); // an input only listens
console.log('hookupGen ok');
