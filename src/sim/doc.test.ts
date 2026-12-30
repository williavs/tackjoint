import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadBoard } from '../core/board.ts';
import { makeBoardGeom, toBoard } from '../core/project.ts';
import type { Board, Layout, OnboardPart } from '../core/types.ts';
import { isSimulated } from '../third_party/perfwright/core/sim.mjs';
import { extractPartValue, matchPerfwrightPart, matchPinsByName, toSimDoc, useSimTest } from './doc.ts';
import { loadCatalogNode } from './nodeLoad.ts';

const cat = loadCatalogNode();
useSimTest(isSimulated);

// 1. Night light: real wired connectivity, joined pins, both faces, off-board switch, values, power options
{
  const proj = JSON.parse(fs.readFileSync(new URL('../../examples/night-light.perfboard.json', import.meta.url), 'utf8'));
  const board = toBoard(proj);
  const res = toSimDoc(board, proj.layout, cat);

  assert.equal(res.parts.u1.status, 'simulated');
  assert.equal(res.parts.u1.matchedId, 'arduino-nano');
  assert.equal(res.parts.u1.unmatchedPins.length, 0);
  // Nano GND and GND 2 map to two distinct Perfwright pins (4 and 17)
  assert.notEqual(res.parts.u1.pinMap['GND'], res.parts.u1.pinMap['GND 2']);
  assert.equal(res.parts.u1.pinMap['D3'], 6);
  assert.equal(res.parts.u1.pinMap['D2'], 5);

  assert.equal(res.parts.r1.status, 'simulated');
  assert.equal(res.parts.r1.matchedId, 'res-quarter');
  assert.equal(res.parts.r1.value, '330');

  assert.equal(res.parts.c1.status, 'simulated');
  assert.equal(res.parts.c1.value, '100u');

  assert.equal(res.parts.led1.status, 'simulated');
  assert.equal(res.parts.led1.matchedId, 'led-5mm');
  // LED 5 mm has no colour -> reported in needsValue, not guessed!
  assert.ok(res.needsValue.some(n => n.partId === 'led1' && n.kind === 'led'));
  // Polarity matched by name: K -> pin 2, A -> pin 1 (even though our shelf lists K first!)
  assert.equal(res.parts.led1.pinMap['A'], 1);
  assert.equal(res.parts.led1.pinMap['K'], 2);

  assert.equal(res.parts.sw1.status, 'simulated');
  assert.equal(res.parts.sw1.matchedId, 'tact-6x6');
  assert.equal(res.parts.j1.status, 'passive');
  assert.equal(res.parts.j1.matchedId, 'hdr-1x2');
  assert.equal(res.parts.slide.status, 'simulated');
  assert.equal(res.parts.slide.matchedId, 'slide-spdt');

  // 6 wired cross-part nets + Nano's internal joined RESET/RESET 2 pair = 7 electrically joined groups
  assert.equal(res.doc.nets.length, 7);
  const crossPartNets = Object.values(res.netPins).filter(ps => new Set(ps.map(p => p.split('.')[0])).size >= 2);
  assert.equal(crossPartNets.length, 6);
  const gndNet = res.doc.nets.find(n => n.name === 'GND');
  assert.ok(gndNet, 'GND net present');
  assert.ok(res.netPins['GND'].includes('u1.GND'));
  assert.ok(res.netPins['GND'].includes('u1.GND 2'));
  assert.ok(res.netPins['GND'].includes('led1.K'));
  assert.ok(res.netPins['GND'].includes('sw1.2'));
  assert.ok(res.netPins['GND'].includes('sw1.2b'));
  assert.ok(res.netPins['GND'].includes('c1.-'));
  assert.ok(res.netPins['GND'].includes('j1.2'));

  // Power options include USB on Nano (default) and header j1
  assert.ok(res.powerOptions.some(o => o.id === 'usb:u1' && o.default));
  assert.ok(res.powerOptions.some(o => o.id === 'header:j1'));
  assert.equal(res.selectedPower, 'usb:u1');

  // Supplying LED colour via opts.values removes it from needsValue
  const resWithColor = toSimDoc(board, proj.layout, cat, { values: { led1: 'red' } });
  assert.equal(resWithColor.needsValue.length, 0);
  assert.equal(resWithColor.parts.led1.value, 'red');

  // Selecting header power option marks j1's non-GND net as +9V
  const resHdr = toSimDoc(board, proj.layout, cat, { power: 'header:j1', supplyVolts: 9 });
  assert.ok(resHdr.doc.nets.some(n => n.name === '+9V'), 'header power creates +9V net');
}

// 2. Planned nets are IGNORED when there are no real wires!
{
  const proj = JSON.parse(fs.readFileSync(new URL('../../examples/night-light.perfboard.json', import.meta.url), 'utf8'));
  const board = toBoard(proj);
  const unwired: Layout = { placed: proj.layout.placed, wires: [] };
  const res = toSimDoc(board, unwired, cat);

  // Only internal joined pairs on single parts (Nano GND+GND 2, RESET+RESET 2; button 1+1b, 2+2b) form nets;
  // NO cross-part connections exist!
  for (const pins of Object.values(res.netPins)) {
    const partIds = new Set(pins.map(p => p.split('.')[0]));
    assert.equal(partIds.size, 1, `No cross-part net without wires, got: ${pins.join(', ')}`);
  }
}

// 3. Disconnected VCC pins wired to each other (NOT to MCU/battery) must NOT be named 5V or VCC
{
  const board: Board = {
    name: 'unpowered-i2c',
    project: true,
    board: makeBoardGeom(14, 20),
    parts: {
      u1: {
        label: 'Arduino Nano', kind: 'onboard', w: 7, h: 15,
        pins: [[0, 0, '5V'], [0, 1, 'GND'], [0, 2, 'A4'], [0, 3, 'A5']],
      },
      s1: {
        label: 'BME280', kind: 'onboard', w: 4, h: 1,
        pins: [[0, 0, 'VCC'], [1, 0, 'GND'], [2, 0, 'SCL'], [3, 0, 'SDA']],
      },
      d1: {
        label: 'SSD1306', kind: 'onboard', w: 4, h: 1,
        pins: [[0, 0, 'GND'], [1, 0, 'VCC'], [2, 0, 'SCL'], [3, 0, 'SDA']],
      },
    },
    nets: { '5V': ['u1.5V', 's1.VCC', 'd1.VCC'], GND: ['u1.GND', 's1.GND', 'd1.GND'] },
  };
  const layout: Layout = {
    placed: {
      u1: { side: 'front', col: '01', row: 'T', rot: 0 },
      s1: { side: 'front', col: '09', row: 'T', rot: 0 },
      d1: { side: 'front', col: '09', row: 'R', rot: 0 },
    },
    // s1.VCC (09T) wired to d1.VCC (10R), but NOT to u1.5V (01T)!
    wires: [{ id: 'w1', a: '09T', b: '10R', side: 'back' }],
  };
  const res = toSimDoc(board, layout, cat);
  const vccNet = Object.entries(res.netPins).find(([, ps]) => ps.includes('s1.VCC'))?.[0];
  assert.ok(vccNet, 's1.VCC + d1.VCC wired group exists');
  assert.ok(!/^(5V|3V3|VCC|VDD|VIN|\+5V)$/i.test(vccNet!), `Unpowered rail group must not get supply name, got ${vccNet}`);
}

// 4. Curator Radio: custom parts matched by name & pin names (ESP32-S3, ST7789, 470R, 220uF, KY-040, buttons, jack)
{
  const src = fs.readFileSync(new URL('../../public/boards/curator-radio.js', import.meta.url), 'utf8');
  const board = loadBoard(src);
  const complete: Layout = JSON.parse(
    fs.readFileSync(new URL('../../examples/curator-radio.rev2-complete.layout.json', import.meta.url), 'utf8'),
  );
  const res = toSimDoc(board, complete, cat);

  assert.equal(res.parts.mcu.status, 'simulated');
  assert.equal(res.parts.mcu.matchedId, 'esp32-s3-devkitc-1');
  assert.equal(res.parts.mcu.unmatchedPins.length, 0);
  assert.equal(res.parts.tft.status, 'simulated');
  assert.equal(res.parts.tft.matchedId, 'st7789-13');
  assert.equal(res.parts.tft.unmatchedPins.length, 0);
  assert.equal(res.parts.rl.value, '470R');
  assert.equal(res.parts.rr.value, '470R');
  assert.equal(res.parts.el.value, '220u');
  assert.equal(res.parts.er.value, '220u');
  assert.equal(res.parts.enc.matchedId, 'ky-040-encoder');
  assert.equal(res.parts.bnext.matchedId, 'tact-6x6');
  assert.equal(res.parts.bprev.matchedId, 'tact-6x6');
  assert.equal(res.parts.jack.status, 'passive');
}

// 5. Value parsing & missing value detection (older projects + explicit part.value)
{
  assert.equal(extractPartValue({ label: 'Resistor 330' }, 'res-quarter', cat).value, '330');
  assert.equal(extractPartValue({ label: 'Resistor 10k' }, 'res-quarter', cat).value, '10k');
  assert.equal(extractPartValue({ label: 'Resistor 4k7' }, 'res-quarter', cat).value, '4k7');
  assert.equal(extractPartValue({ label: 'Resistor 1/4 W' }, 'res-quarter', cat).value, null);
  assert.equal(extractPartValue({ label: 'Resistor 1/4 W 2' }, 'res-quarter', cat).value, null);
  assert.equal(extractPartValue({ label: 'Resistor 1/4 W', value: '470' }, 'res-quarter', cat).value, '470');

  assert.equal(extractPartValue({ label: 'Electrolytic capacitor 100 uF' }, 'cap-elec-10', cat).value, '100u');
  assert.equal(extractPartValue({ label: 'Ceramic capacitor 100 nF' }, 'cap-disc', cat).value, '100n');
  assert.equal(extractPartValue({ label: 'Electrolytic capacitor 10 mm' }, 'cap-elec-10', cat).value, null);
  assert.equal(extractPartValue({ label: 'Electrolytic capacitor 10 mm', value: '47 uF' }, 'cap-elec-10', cat).value, '47u');

  assert.equal(extractPartValue({ label: 'LED 5 mm' }, 'led-5mm', cat).value, null);
  assert.equal(extractPartValue({ label: 'Blue LED 5 mm' }, 'led-5mm', cat).value, 'blue');
  assert.equal(extractPartValue({ label: 'LED 5 mm', value: 'green' }, 'led-5mm', cat).value, 'green');
}

// 6. Pin matching is BY NAME ONLY (never position): unknown pin names stay unmatched
{
  const nano = cat.get('arduino-nano')!;
  const m = matchPinsByName(['D3', 'GND', 'VIN', '3V3', 'BOGUS_PIN'], nano);
  assert.equal(m.pinMap['D3'], 6);
  assert.equal(m.pinMap['GND'], 4);
  assert.equal(m.pinMap['VIN'], 16);
  assert.equal(m.pinMap['3V3'], 29);
  assert.deepEqual(m.unmatchedPins, ['BOGUS_PIN']);

  // SSD1306 in both 4-pin orders picks the matching catalog variant
  const gndFirst = matchPerfwrightPart({ label: 'SSD1306 OLED', pins: ['GND', 'VCC', 'SCL', 'SDA'] }, cat);
  const vccFirst = matchPerfwrightPart({ label: 'SSD1306 OLED', pins: ['VCC', 'GND', 'SCL', 'SDA'] }, cat);
  assert.equal(gndFirst.matchedId, 'ssd1306-i2c-gnd-vcc');
  assert.equal(vccFirst.matchedId, 'ssd1306-i2c-vcc-gnd');

  // Unknown custom chip returns unknown
  const unk = matchPerfwrightPart({ label: 'Mystery ASIC XYZ-999', pins: ['P1', 'P2', 'P3'] }, cat);
  assert.equal(unk.status, 'unknown');
  assert.equal(unk.matchedId, null);
}

console.log('sim/doc tests ok');
