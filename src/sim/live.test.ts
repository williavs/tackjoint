import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeBoardGeom, toBoard } from '../core/project.ts';
import { type ShelfEntry, shelfToPart } from '../core/shelf.ts';
import type { Board, Layout, OnboardPart } from '../core/types.ts';
import { ESP32_BIN_MESSAGE, detectCodeKind, parseCodeError, voltageColor } from './engine.ts';
import { checkCodeForBoard, generateStarterCode, inspectBoardForSim, switchPositionLabel } from './inspect.ts';
import { PerfwrightSimEngine, renderDigitsRgba, renderDotsRgba, renderStripRgba } from './live.ts';
import { loadCatalogNode, loadWasmBytesNode } from './nodeLoad.ts';
import { instantiatePerfsim } from './runtime.ts';

const ROOT = new URL('../..', import.meta.url);
const readJson = (rel: string) => JSON.parse(fs.readFileSync(new URL(rel, ROOT), 'utf8'));

const cat = loadCatalogNode();
const wasm = await instantiatePerfsim(loadWasmBytesNode());
const shelfRaw = readJson('public/shelf.json');
const shelfById = new Map<string, ShelfEntry>(shelfRaw.parts.map((e: ShelfEntry) => [e.id, e]));
const getShelf = (id: string) => {
  const hit = shelfById.get(id);
  if (!hit) throw new Error(`Missing shelf entry: ${id}`);
  return hit;
};

// 1. Pure helpers
assert.equal(detectCodeKind('firmware.bin', ''), 'bin');
assert.equal(detectCodeKind('blink.ino', 'void setup(){} void loop(){}'), 'ino');
assert.equal(detectCodeKind('main.py', 'print(1)'), 'py');
assert.equal(detectCodeKind('sketch.hex', ':00000001FF'), 'hex');
assert.equal(voltageColor(0, 5), '#3a4a7a');
assert.equal(voltageColor(5, 5), '#d8453a');
assert.equal(parseCodeError({ message: 'Unexpected token (line 7)', line: 7 }).line, 7);

// 2. Night light inspection + starter code + live button press/release (no restart!)
const nlProj = readJson('examples/night-light.perfboard.json');
const nlBoard = toBoard(nlProj);
const nlLayout: Layout = nlProj.layout;

{
  const { report } = inspectBoardForSim(nlBoard, nlLayout, cat);
  assert.equal(report.hasMcu, true);
  assert.equal(report.mcuSpecName, 'Arduino Nano');
  assert.equal(report.mcuLanguage, 'arduino');
  assert.equal(report.acceptsHex, true);
  assert.equal(report.parts.find(p => p.partId === 'u1')?.role, 'runs code');
  assert.equal(report.parts.find(p => p.partId === 'led1')?.role, 'lights up');
  assert.equal(report.parts.find(p => p.partId === 'sw1')?.role, 'you press it');
  assert.equal(report.powerOptions.length, 2);

  // Starter sketch generates, uses real part ids, polls buttons at 50 ms, and compiles
  const starter = generateStarterCode(nlBoard, nlLayout, cat);
  assert.ok('text' in starter, `starter error: ${'error' in starter ? starter.error : ''}`);
  assert.ok(starter.name.endsWith('.ino'));
  assert.ok(starter.text.includes('u1') && starter.text.includes('led1') && starter.text.includes('sw1'));
  assert.ok(!/\b(?:M1|D1|SW1)\b/.test(starter.text), `unexpected generic ref in Arduino starter:\n${starter.text}`);
  assert.ok(starter.text.includes('>= 50'), 'Arduino starter should poll buttons every 50 ms');
  assert.equal(checkCodeForBoard(report, starter).ok, true);

  // .bin rejected with exact message
  const binCheck = checkCodeForBoard(report, { name: 'app.bin', text: 'abc' });
  assert.equal(binCheck.ok, false);
  assert.equal(binCheck.error, ESP32_BIN_MESSAGE);

  // Compile error returns line number
  const badCheck = checkCodeForBoard(report, { name: 'bad.ino', text: 'void setup() {\n  int x = ;\n}\nvoid loop(){}' });
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.line, 2);

  // Live simulation: button press turns LED on, release turns it off, NO restart
  const sketch = `
const int LED_PIN = 3;
const int BTN_PIN = 2;
int last = -1;
void setup() {
  Serial.begin(9600);
  pinMode(LED_PIN, OUTPUT);
  pinMode(BTN_PIN, INPUT_PULLUP);
  Serial.println("READY");
}
void loop() {
  int pressed = digitalRead(BTN_PIN) == LOW ? 1 : 0;
  digitalWrite(LED_PIN, pressed ? HIGH : LOW);
  if (pressed != last) {
    last = pressed;
    Serial.println(pressed ? "ON" : "OFF");
  }
  delay(5);
}
`.trim();

  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board: nlBoard, layout: nlLayout, code: { name: 'night_light.ino', text: sketch }, values: { led1: 'red' } });
  sim.start();
  let step = sim.step(0.05, 500);
  assert.equal(step.parts.led1?.led?.brightness, 0, 'LED starts off');
  assert.ok(sim.serial().includes('READY'), 'serial printed READY');
  assert.equal(step.faults.length, 0, `unexpected faults on clean night-light: ${JSON.stringify(step.faults)}`);

  // Press button live
  sim.setInput('sw1', 1);
  step = sim.step(0.05, 500);
  assert.ok((step.parts.led1?.led?.brightness ?? 0) > 0.5, `LED should glow on live press, got ${step.parts.led1?.led?.brightness}`);
  assert.ok((step.pinVolts['u1.D3'] ?? 0) > 4.0, `D3 should be high, got ${step.pinVolts['u1.D3']}`);
  assert.ok(sim.serial().includes('ON'), 'serial printed ON');

  // Release button live
  sim.setInput('sw1', 0);
  step = sim.step(0.05, 500);
  assert.equal(step.parts.led1?.led?.brightness, 0, 'LED turns off on live release');
  assert.ok(sim.serial().includes('OFF'), 'serial printed OFF');

  // Check pins in use
  assert.ok(step.pins.length >= 2, `expected >= 2 pins in use, got ${step.pins.length}`);
  sim.dispose();
}

// 3. LED without resistor -> burnout fault + persistent burn mark until restart
{
  const badBoard = structuredClone(nlBoard);
  const badLayout: Layout = structuredClone(nlLayout);
  delete badBoard.parts.r1;
  delete badLayout.placed.r1;
  // Rewire directly from u1.D3 (07O) to led1.A (03K)
  badLayout.wires = badLayout.wires.filter(w => w.id !== 'w1' && w.id !== 'w2');
  badLayout.wires.push({ id: 'w_direct', a: '07O', b: '03K', side: 'back' });

  const sketch = `
void setup() { pinMode(3, OUTPUT); digitalWrite(3, HIGH); }
void loop() { delay(10); }
`.trim();
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board: badBoard, layout: badLayout, code: { name: 'burn.ino', text: sketch }, values: { led1: 'red' } });
  sim.start();
  const step = sim.step(0.03, 500);
  assert.ok(step.faults.length >= 1, 'should report fault for LED without resistor');
  assert.equal(step.faults[0].code, 'led-burnout', `top fault should be led-burnout, got ${step.faults[0].code}`);
  assert.equal(step.parts.led1?.burned, true, 'burned mark set on led1');
  sim.dispose();
}

// 4. ESP32 board: rejects .ino (does not fake it!), accepts .py
{
  const esp = shelfToPart(getShelf('real-esp32-s3-supermini-hw747')) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart;
  const board: Board = {
    name: 'ESP test',
    board: makeBoardGeom(18, 24),
    parts: { u1: esp, r1: res, d1: led },
    nets: {},
  };
  const layout: Layout = {
    placed: {
      u1: { side: 'front', col: '03', row: 'T', rot: 0 },
      r1: { side: 'front', col: '12', row: 'P', rot: 0 },
      d1: { side: 'front', col: '12', row: 'L', rot: 0 },
    },
    wires: [
      { id: 'w1', a: '09R', b: '12P', side: 'back' }, // IO1 -> r1.1
      { id: 'w2', a: '16P', b: '13L', side: 'back' }, // r1.2 -> d1.A
      { id: 'w3', a: '12L', b: '03S', side: 'back' }, // d1.K -> GND
    ],
  };
  const { report } = inspectBoardForSim(board, layout, cat);
  assert.equal(report.mcuIsEsp, true);
  assert.equal(report.mcuLanguage, 'micropython');
  const inoCheck = checkCodeForBoard(report, { name: 'test.ino', text: 'void setup(){} void loop(){}' });
  assert.equal(inoCheck.ok, false);
  assert.ok(inoCheck.error?.includes('MicroPython'), `ESP32 .ino message: ${inoCheck.error}`);
  const pyCheck = checkCodeForBoard(report, { name: 'main.py', text: 'from machine import Pin\nprint("hi")\n' });
  assert.equal(pyCheck.ok, true);
}

// 5. Python on Pico board
{
  const pico = shelfToPart(getShelf('pw-rpi-pico')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const board: Board = {
    name: 'Pico blink',
    board: makeBoardGeom(18, 24),
    parts: { u1: pico, r1: res, d1: led },
    nets: {},
  };
  // Pico pin 0 (GP0) is at [0,0], pin 2 (GND) is at [0,2]
  const layout: Layout = {
    placed: {
      u1: { side: 'front', col: '02', row: 'V', rot: 0 },
      r1: { side: 'front', col: '11', row: 'V', rot: 0 },
      d1: { side: 'front', col: '11', row: 'T', rot: 0 },
    },
    wires: [
      { id: 'w1', a: '02V', b: '11V', side: 'back' }, // GP0 -> r1.1
      { id: 'w2', a: '15V', b: '12T', side: 'back' }, // r1.2 -> d1.A (anode is pin 1 at +1,0)
      { id: 'w3', a: '11T', b: '02T', side: 'back' }, // d1.K -> GND
    ],
  };
  const py = `
from machine import Pin
import time
led = Pin(0, Pin.OUT)
led.value(1)
print("PICO OK")
while True:
    time.sleep(0.05)
`.trim();
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board, layout, code: { name: 'main.py', text: py }, values: { d1: 'green' } });
  sim.start();
  const step = sim.step(0.05, 500);
  assert.ok(sim.serial().includes('PICO OK'), `Pico serial: ${sim.serial()}`);
  assert.ok((step.parts.d1?.led?.brightness ?? 0) > 0.25, `Pico LED should glow, got ${step.parts.d1?.led?.brightness}`);
  sim.dispose();
}

// 6. OLED on Nano + missing SDA note when unwired
{
  const nano = shelfToPart(getShelf('fz-arduino-nano3-fix')) as OnboardPart;
  const oled = shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc')) as OnboardPart;
  const board: Board = {
    name: 'Nano OLED',
    board: makeBoardGeom(18, 24),
    parts: { u1: nano, disp: oled },
    nets: {},
  };
  // Nano placed at 02T (rot 0):
  // Let's find exact pin holes for 5V, GND, A4, A5 on Nano and GND, VCC, SCL, SDA on OLED
  const layoutMissingSda: Layout = {
    placed: {
      u1: { side: 'front', col: '02', row: 'T', rot: 0 },
      disp: { side: 'front', col: '12', row: 'T', rot: 0 },
    },
    wires: [
      { id: 'w_gnd', a: '02Q', b: '12T', side: 'back' }, // Nano GND -> OLED GND
      { id: 'w_5v', a: '08Q', b: '13T', side: 'back' },  // Nano 5V -> OLED VCC
      { id: 'w_scl', a: '08N', b: '14T', side: 'back' }, // Nano A5 -> OLED SCL
    ],
  };
  const { report: repMissing } = inspectBoardForSim(board, layoutMissingSda, cat);
  assert.ok(
    repMissing.missingNotes.some(n => n.includes('SDA') && n.includes('not wired to anything')),
    `expected missing SDA note, got: ${JSON.stringify(repMissing.missingNotes)}`,
  );

  // Now wire SDA too (Nano A4 is 08M, OLED SDA is 15T)
  const layoutFull: Layout = {
    ...layoutMissingSda,
    wires: [...layoutMissingSda.wires, { id: 'w_sda', a: '08M', b: '15T', side: 'back' }],
  };
  const oledSketch = `
#include <Wire.h>
#include <Adafruit_SSD1306.h>
Adafruit_SSD1306 display(128, 64, &Wire, -1);
void setup() {
  display.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  display.clearDisplay();
  display.setTextSize(2);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(4, 12);
  display.println("HELLO");
  display.display();
}
void loop() { delay(50); }
`.trim();
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board, layout: layoutFull, code: { name: 'oled.ino', text: oledSketch } });
  sim.start();
  const step = sim.step(0.08, 1000);
  const oledFrame = step.displays.find(d => d.partId === 'disp');
  assert.ok(oledFrame && oledFrame.rgba, 'expected OLED display frame');
  // Count lit pixels (bright cyan R=224)
  let lit = 0;
  for (let i = 0; i < oledFrame.rgba.length; i += 4) if (oledFrame.rgba[i] > 100) lit++;
  assert.ok(lit > 30, `expected >30 lit OLED pixels, got ${lit}`);
  sim.dispose();
}

// 7. Board without MCU ("Switch it on"): battery + resistor + LED
{
  const bat = shelfToPart(getShelf('pw-battery-9v')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '1k' }) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const board: Board = {
    name: 'Torch',
    board: makeBoardGeom(14, 20),
    parts: { bt1: bat, r1: res, d1: led },
    nets: {},
  };
  const layout: Layout = {
    placed: {
      bt1: { side: 'front', col: '02', row: 'P', rot: 0 },
      r1: { side: 'front', col: '06', row: 'P', rot: 0 },
      d1: { side: 'front', col: '06', row: 'M', rot: 0 },
    },
    wires: [
      { id: 'w1', a: '02P', b: '06P', side: 'back' }, // + -> r1.1
      { id: 'w2', a: '10P', b: '07M', side: 'back' }, // r1.2 -> d1.A
      { id: 'w3', a: '06M', b: '03P', side: 'back' }, // d1.K -> -
    ],
  };
  const { report } = inspectBoardForSim(board, layout, cat);
  assert.equal(report.hasMcu, false);
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board, layout });
  sim.start();
  const step = sim.step(0.05, 500);
  assert.ok((step.parts.d1?.led?.brightness ?? 0) > 0.3, `no-MCU LED should glow, got ${step.parts.d1?.led?.brightness}`);
  assert.equal(step.powered, true, 'no-MCU board keeps powered=true');
  sim.dispose();
}

// 8. Night light power gating: USB vs header + Slide switch + 100 uF cap discharge + reboot + 9V reg + 3V undervolt + unwired
{
  const sketch = `
const int LED_PIN = 3;
const int BTN_PIN = 2;
void setup() {
  Serial.begin(9600);
  pinMode(LED_PIN, OUTPUT);
  pinMode(BTN_PIN, INPUT_PULLUP);
  digitalWrite(LED_PIN, HIGH);
  Serial.println("BOOT");
}
void loop() {
  delay(10);
}
`.trim();

  // 8a. USB power runs even with the Slide switch open (0)
  {
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({
      board: nlBoard,
      layout: nlLayout,
      code: { name: 'nl.ino', text: sketch },
      power: 'usb:u1',
      values: { led1: 'red' },
    });
    sim.start();
    const step = sim.step(0.05, 500);
    assert.equal(step.powered, true, 'USB-powered Nano runs with slide switch open');
    assert.ok((step.pinVolts['u1.5V'] ?? 0) > 4.9, `USB 5V rail expected ~5V, got ${step.pinVolts['u1.5V']}`);
    assert.ok(sim.serial().includes('BOOT'), 'USB-powered sketch logs BOOT');
    assert.ok((step.parts.led1?.led?.currentMa ?? 0) > 7, `USB LED mA expected >7, got ${step.parts.led1?.led?.currentMa}`);
    assert.equal(step.faults.length, 0, `unexpected faults on USB: ${JSON.stringify(step.faults)}`);
    console.log(`MEASURE [usb-switch-open] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V LED=${step.parts.led1?.led?.currentMa}mA`);
    sim.dispose();
  }

  // 8b. Header power (5 V) with Slide switch open -> closed -> open (100 uF drain <1s) -> closed (reboots setup())
  {
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({
      board: nlBoard,
      layout: nlLayout,
      code: { name: 'nl.ino', text: sketch },
      power: 'header:j1',
      supplyVolts: 5,
      values: { led1: 'red' },
    });
    sim.start();

    // Switch open (0 = Off)
    let step = sim.step(0.05, 500);
    assert.equal(step.powered, false, 'header with open switch must not be powered');
    assert.ok((step.pinVolts['u1.5V'] ?? 99) < 0.5, `5V rail must be <0.5V when switch open, got ${step.pinVolts['u1.5V']}`);
    assert.equal(sim.serial(), '', `no serial log when unpowered, got: ${JSON.stringify(sim.serial())}`);
    assert.equal(step.parts.led1?.led?.currentMa ?? 0, 0, `LED must draw 0 mA when unpowered, got ${step.parts.led1?.led?.currentMa}`);
    assert.equal(step.faults.length, 1, `expected exactly 1 no-power notice (no duplicate erc/limits), got: ${JSON.stringify(step.faults)}`);
    assert.equal(step.faults[0].code, 'no-power');
    assert.equal(step.faults[0].title, 'Arduino Nano has no power');
    assert.ok(step.faults[0].detail.includes('Slide switch'), `detail should name Slide switch: ${step.faults[0].detail}`);
    assert.equal(step.faults[0].burned, false, 'no-power must not be a burn fault');
    assert.ok(step.simTime > 0, 'simTime still advances while unpowered');
    console.log(`MEASURE [header-5v-open] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V LED=${step.parts.led1?.led?.currentMa}mA msg="${step.faults[0].title}: ${step.faults[0].detail}"`);

    // Close switch (1 = On): board boots, LED lights, notice disappears
    sim.setInput('slide', 1);
    step = sim.step(0.05, 500);
    assert.equal(step.powered, true, 'header with closed switch must power Nano');
    assert.ok((step.pinVolts['u1.VIN'] ?? 0) > 4.9, `VIN expected ~5V, got ${step.pinVolts['u1.VIN']}`);
    assert.ok((step.pinVolts['u1.5V'] ?? 0) > 3.5 && (step.pinVolts['u1.5V'] ?? 0) < 4.1, `5V rail on 5V VIN expected ~3.8V, got ${step.pinVolts['u1.5V']}`);
    assert.equal(sim.serial().split('BOOT').length - 1, 1, `BOOT logged once: ${JSON.stringify(sim.serial())}`);
    assert.ok((step.parts.led1?.led?.currentMa ?? 0) > 3, `LED lit when closed: ${step.parts.led1?.led?.currentMa}mA`);
    assert.equal(step.faults.length, 0, `no faults once powered: ${JSON.stringify(step.faults)}`);
    console.log(`MEASURE [header-5v-closed] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V D3=${step.pinVolts['u1.D3']}V LED=${step.parts.led1?.led?.currentMa}mA`);

    // Open switch again: 100 uF cap on VIN drains, goes dark within 1 simulated second, reason shows
    sim.setInput('slide', 0);
    const tOpen = step.simTime;
    for (let i = 0; i < 20; i++) {
      step = sim.step(0.05, 500);
    }
    assert.ok(step.simTime >= tOpen + 0.99, 'simTime advanced 1s after opening switch');
    assert.equal(step.powered, false, 'Nano must go unpowered within 1s after opening switch');
    assert.ok((step.pinVolts['u1.5V'] ?? 99) < 0.5, `5V rail must drain below 0.5V within 1s, got ${step.pinVolts['u1.5V']}`);
    assert.equal(step.parts.led1?.led?.currentMa ?? 0, 0, `LED must go dark (0 mA), got ${step.parts.led1?.led?.currentMa}`);
    assert.equal(step.faults.length, 1);
    assert.ok(step.faults[0].detail.includes('Slide switch'), `reason after open: ${step.faults[0].detail}`);
    console.log(`MEASURE [header-5v-reopened-1s] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V LED=${step.parts.led1?.led?.currentMa}mA msg="${step.faults[0].detail}"`);

    // Close switch again: program starts from setup() again in same log
    sim.setInput('slide', 1);
    step = sim.step(0.05, 500);
    assert.equal(step.powered, true, 'Nano powers back up when switch closes again');
    assert.equal(sim.serial().split('BOOT').length - 1, 2, `BOOT must appear twice after reboot, got: ${JSON.stringify(sim.serial())}`);
    assert.ok((step.parts.led1?.led?.currentMa ?? 0) > 3, 'LED lights again after reboot');
    assert.equal(step.faults.length, 0);
    sim.dispose();
  }

  // 8c. Header at 9 V gives a 5 V rail within 0.1 V
  {
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({
      board: nlBoard,
      layout: nlLayout,
      code: { name: 'nl.ino', text: sketch },
      power: 'header:j1',
      supplyVolts: 9,
      values: { led1: 'red' },
    });
    sim.setInput('slide', 1);
    sim.start();
    const step = sim.step(0.05, 500);
    assert.equal(step.powered, true);
    const v5 = step.pinVolts['u1.5V'] ?? 0;
    const v33 = step.pinVolts['u1.3V3'] ?? 0;
    assert.ok(Math.abs(v5 - 5.0) <= 0.1, `9V header -> 5V rail must be within 0.1V of 5.0V, got ${v5}`);
    assert.ok(Math.abs(v33 - 3.3) <= 0.1, `9V header -> 3V3 rail must be within 0.1V of 3.3V, got ${v33}`);
    console.log(`MEASURE [header-9v-closed] VIN=${step.pinVolts['u1.VIN']}V 5V=${v5}V 3V3=${v33}V LED=${step.parts.led1?.led?.currentMa}mA`);
    sim.dispose();
  }

  // 8d. Header at 3.0 V on VIN (switch closed): too little voltage -> brown-out + voltage cure
  {
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({
      board: nlBoard,
      layout: nlLayout,
      code: { name: 'nl.ino', text: sketch },
      power: 'header:j1',
      supplyVolts: 3,
      values: { led1: 'red' },
    });
    sim.setInput('slide', 1);
    sim.start();
    const step = sim.step(0.05, 500);
    assert.equal(step.powered, false, '3V on Nano VIN must be below brown-out');
    assert.equal(step.faults.length, 1, `expected 1 fault, got: ${JSON.stringify(step.faults)}`);
    assert.ok(
      step.faults[0].detail.includes('3.0 V') && step.faults[0].detail.includes('6 V'),
      `under-voltage detail: ${step.faults[0].detail}`,
    );
    console.log(`MEASURE [header-3v-closed] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V msg="${step.faults[0].detail}"`);
    sim.dispose();
  }

  // 8e. Supply wire to switch removed: must NOT name Slide switch, says "Nothing feeds VIN or 5V."
  {
    const cutLayout: Layout = {
      placed: structuredClone(nlLayout.placed),
      wires: nlLayout.wires.filter(w => w.id !== 'w11'), // disconnect j1.1 from slide.1
    };
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({
      board: nlBoard,
      layout: cutLayout,
      code: { name: 'nl.ino', text: sketch },
      power: 'header:j1',
      supplyVolts: 9,
      values: { led1: 'red' },
    });
    sim.start();
    const step = sim.step(0.05, 500);
    assert.equal(step.powered, false);
    assert.equal(step.faults.length, 1, `expected 1 fault, got: ${JSON.stringify(step.faults)}`);
    assert.equal(step.faults[0].detail, 'Nothing feeds VIN or 5V.');
    assert.ok(!step.faults[0].detail.includes('Slide switch'), 'must not blame switch when supply is disconnected');
    console.log(`MEASURE [header-unwired] VIN=${step.pinVolts['u1.VIN']}V 5V=${step.pinVolts['u1.5V']}V msg="${step.faults[0].detail}"`);
    sim.dispose();
  }
}

// 9. Header wired straight into Nano 5V pin: chosen supply voltage wins & output pins clamp to rail
{
  const directLayout: Layout = {
    placed: structuredClone(nlLayout.placed),
    // Replace w11/w12 (j1.1 -> slide -> VIN) with j1.1 (16T) straight to u1.5V (13Q)
    wires: [
      ...nlLayout.wires.filter(w => w.id !== 'w11' && w.id !== 'w12'),
      { id: 'w_direct_5v', a: '16T', b: '13Q', side: 'back', kind: 'jumper' },
    ],
  };
  const sketch = `
void setup() {
  Serial.begin(9600);
  pinMode(3, OUTPUT);
  digitalWrite(3, HIGH);
  Serial.println("DIRECT_OK");
}
void loop() { delay(10); }
`.trim();
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({
    board: nlBoard,
    layout: directLayout,
    code: { name: 'direct.ino', text: sketch },
    power: 'header:j1',
    supplyVolts: 4.2,
    values: { led1: 'red' },
  });
  sim.start();
  const step = sim.step(0.05, 500);
  assert.equal(step.powered, true, '4.2 V straight on 5V rail powers Nano');
  assert.ok(Math.abs((step.pinVolts['u1.5V'] ?? 0) - 4.2) < 0.05, `5V pin must take chosen 4.2V, got ${step.pinVolts['u1.5V']}`);
  assert.ok((step.pinVolts['u1.D3'] ?? 99) <= 4.25, `output pin D3 must clamp to 4.2V rail, got ${step.pinVolts['u1.D3']}`);
  assert.ok(sim.serial().includes('DIRECT_OK'));
  console.log(`MEASURE [header-direct-5v@4.2V] 5V=${step.pinVolts['u1.5V']}V 3V3=${step.pinVolts['u1.3V3']}V D3=${step.pinVolts['u1.D3']}V LED=${step.parts.led1?.led?.currentMa}mA`);
  sim.dispose();
}

// 10. Two-pin switch, three-pin switch, and DIP switch directions + leg labels
{
  const bat = shelfToPart(getShelf('pw-battery-9v')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '1k' }) as OnboardPart;
  const ledA = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const ledB = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const spdt3 = shelfToPart(getShelf('pw-slide-spdt')) as OnboardPart; // pins: 1, COM, 3
  const dip = shelfToPart(getShelf('kc-sw-dip-spstx04-slide')) as OnboardPart; // pins 1..8

  // 10a. 3-pin SPDT switch: plain-word position labels match 3D nub direction; closed contact pair kept in contacts tooltip
  {
    const frontCases: Array<[number, string, string]> = [
      [0, 'Left', 'Right'],
      [90, 'Up', 'Down'],
      [180, 'Right', 'Left'],
      [270, 'Down', 'Up'],
    ];
    for (const [rot, s0, s1] of frontCases) {
      assert.equal(switchPositionLabel(spdt3, { side: 'front', rot }, 0), s0, `front rot=${rot} state 0`);
      assert.equal(switchPositionLabel(spdt3, { side: 'front', rot }, 1), s1, `front rot=${rot} state 1`);
    }
    const backCases: Array<[number, string, string]> = [
      [0, 'Right', 'Left'],
      [90, 'Up', 'Down'],
      [180, 'Left', 'Right'],
      [270, 'Down', 'Up'],
    ];
    for (const [rot, s0, s1] of backCases) {
      assert.equal(switchPositionLabel(spdt3, { side: 'back', rot }, 0), s0, `back rot=${rot} state 0`);
      assert.equal(switchPositionLabel(spdt3, { side: 'back', rot }, 1), s1, `back rot=${rot} state 1`);
    }
    assert.equal(switchPositionLabel(spdt3, null, 0), 'Position 1');
    assert.equal(switchPositionLabel(spdt3, null, 1), 'Position 2');
    const diagSw: OnboardPart = { ...spdt3, pins: [[0, 0, '1'], [1, 1, 'COM'], [2, 2, '3']] };
    assert.equal(switchPositionLabel(diagSw, { side: 'front', rot: 0 }, 0), 'Position 1');
    assert.equal(switchPositionLabel(diagSw, { side: 'front', rot: 0 }, 1), 'Position 2');

    const board: Board = {
      name: '3-pin switch',
      board: makeBoardGeom(14, 20),
      parts: { bt1: bat, sw: spdt3, r1: res, d1: ledA, d2: ledB },
      nets: {},
    };
    const layout: Layout = {
      placed: {
        bt1: { side: 'front', col: '02', row: 'S', rot: 0 }, // + at 02S, - at 03S
        sw: { side: 'front', col: '06', row: 'S', rot: 0 },  // 1 at 06S, COM at 07S, 3 at 08S
        r1: { side: 'front', col: '06', row: 'P', rot: 0 },  // 1 at 06P, 2 at 10P
        d1: { side: 'front', col: '06', row: 'M', rot: 0 },  // K at 06M, A at 07M
        d2: { side: 'front', col: '06', row: 'J', rot: 0 },  // K at 06J, A at 07J
      },
      wires: [
        { id: 'w1', a: '02S', b: '06P', side: 'back' }, // bt+ -> r1.1
        { id: 'w2', a: '10P', b: '07S', side: 'back' }, // r1.2 -> sw.COM
        { id: 'w3', a: '06S', b: '07M', side: 'back' }, // sw.1 -> d1.A
        { id: 'w4', a: '08S', b: '07J', side: 'back' }, // sw.3 -> d2.A
        { id: 'w5', a: '06M', b: '03S', side: 'back' }, // d1.K -> bt-
        { id: 'w6', a: '06J', b: '03S', side: 'back' }, // d2.K -> bt-
      ],
    };
    const { report } = inspectBoardForSim(board, layout, cat, { values: { d1: 'red', d2: 'green' } });
    const swCtl = report.controls.find(c => c.id === 'sw');
    assert.deepEqual(swCtl?.labels, ['Left', 'Right'], `3-pin switch labels should show direction, got ${JSON.stringify(swCtl?.labels)}`);
    assert.deepEqual(swCtl?.contacts, ['1-COM', 'COM-3'], `3-pin switch contacts tooltip should keep joined pins, got ${JSON.stringify(swCtl?.contacts)}`);

    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({ board, layout, values: { d1: 'red', d2: 'green' } });
    sim.start();
    // Position 0: 1-COM closed -> d1 lit, d2 dark
    let step = sim.step(0.05, 500);
    assert.ok((step.parts.d1?.led?.currentMa ?? 0) > 5, `3-pin pos 0 should light d1, got ${step.parts.d1?.led?.currentMa}`);
    assert.equal(step.parts.d2?.led?.currentMa ?? 0, 0, `3-pin pos 0 should leave d2 dark, got ${step.parts.d2?.led?.currentMa}`);
    // Position 1: COM-3 closed -> d1 dark, d2 lit
    sim.setInput('sw', 1);
    step = sim.step(0.05, 500);
    assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0, `3-pin pos 1 should leave d1 dark, got ${step.parts.d1?.led?.currentMa}`);
    assert.ok((step.parts.d2?.led?.currentMa ?? 0) > 5, `3-pin pos 1 should light d2, got ${step.parts.d2?.led?.currentMa}`);
    console.log(`MEASURE [3pin-spdt] labels=${JSON.stringify(swCtl?.labels)} pos1_d1=${step.parts.d1?.led?.currentMa}mA pos1_d2=${step.parts.d2?.led?.currentMa}mA`);
    sim.dispose();
  }

  // 10b. 2-pin rocker switch + DIP switch way 0: both 0=Off=open, 1=On=closed
  {
    const board: Board = {
      name: '2-pin & DIP',
      board: makeBoardGeom(14, 20),
      parts: {
        bt1: bat,
        rocker: { kind: 'offboard', label: 'Rocker switch', pins: ['1', '2'] },
        dip,
        r1: res,
        d1: ledA,
      },
      nets: {},
    };
    const layout: Layout = {
      placed: {
        bt1: { side: 'front', col: '02', row: 'S', rot: 0 }, // + 02S, - 03S
        dip: { side: 'front', col: '06', row: 'S', rot: 0 }, // way 0: pin 1 at 06S, pin 8 at 09S
        r1: { side: 'front', col: '06', row: 'N', rot: 0 },  // 1 at 06N, 2 at 10N
        d1: { side: 'front', col: '06', row: 'K', rot: 0 },  // K at 06K, A at 07K
      },
      wires: [
        { id: 'w1', a: '02S', b: 'rocker.1', side: 'back' }, // bt+ -> rocker.1
        { id: 'w2', a: 'rocker.2', b: '06S', side: 'back' }, // rocker.2 -> dip.1
        { id: 'w3', a: '09S', b: '06N', side: 'back' },      // dip.8 -> r1.1
        { id: 'w4', a: '10N', b: '07K', side: 'back' },      // r1.2 -> d1.A
        { id: 'w5', a: '06K', b: '03S', side: 'back' },      // d1.K -> bt-
      ],
    };
    const { report } = inspectBoardForSim(board, layout, cat, { values: { d1: 'red' } });
    assert.deepEqual(report.controls.find(c => c.id === 'rocker')?.labels, ['Off', 'On']);

    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({ board, layout, values: { d1: 'red' } });
    sim.start();
    // Both open -> 0 mA
    let step = sim.step(0.05, 500);
    assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0, 'both open -> 0 mA');
    // Close rocker only -> still 0 mA because dip:0 is open
    sim.setInput('rocker', 1);
    step = sim.step(0.05, 500);
    assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0, 'rocker closed, DIP open -> 0 mA');
    // Close dip:0 too -> LED lights!
    sim.setInput('dip:0', 1);
    step = sim.step(0.05, 500);
    assert.ok((step.parts.d1?.led?.currentMa ?? 0) > 5, `both closed -> LED lit, got ${step.parts.d1?.led?.currentMa}`);
    // Open rocker -> 0 mA
    sim.setInput('rocker', 0);
    step = sim.step(0.05, 500);
    assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0, 'rocker open -> 0 mA');
    sim.dispose();
  }
}

// 11. Pico on a 18650 battery (3.7 V into VSYS through a 2-pin slide switch)
{
  const pico = shelfToPart(getShelf('pw-rpi-pico')) as OnboardPart;
  const bat = shelfToPart(getShelf('pw-battery-18650')) as OnboardPart;
  const res = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' }) as OnboardPart;
  const led = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const board: Board = {
    name: 'Pico battery',
    board: makeBoardGeom(18, 24),
    parts: {
      u1: pico,
      bt1: bat,
      sw: { kind: 'offboard', label: 'Power switch', pins: ['1', '2'] },
      r1: res,
      d1: led,
    },
    nets: {},
  };
  // Pico at 02V (rot 0): GP0 at 02V, GND at 02T, VSYS at 08U (col 02+6=08, row V-1=U)
  // Compute exact holes via pinCoords so zero typos
  const { pinCoords } = await import('../core/board.ts');
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '02', row: 'V', rot: 0 },
    bt1: { side: 'front', col: '12', row: 'V', rot: 0 },
    r1: { side: 'front', col: '11', row: 'O', rot: 0 },
    d1: { side: 'front', col: '11', row: 'L', rot: 0 },
  };
  const h = (pid: string, pn: string) => pinCoords(board, pid, placed[pid]).find(p => p.pinName === pn)!.node!;
  const layout: Layout = {
    placed,
    wires: [
      { id: 'w_bat_sw', a: h('bt1', '+'), b: 'sw.1', side: 'back' },
      { id: 'w_sw_vsys', a: 'sw.2', b: h('u1', 'VSYS'), side: 'back' },
      { id: 'w_bat_gnd', a: h('bt1', '-'), b: h('u1', 'GND'), side: 'back' },
      { id: 'w_gp0_r', a: h('u1', 'GP0'), b: h('r1', '1'), side: 'back' },
      { id: 'w_r_led', a: h('r1', '2'), b: h('d1', 'A'), side: 'back' },
      { id: 'w_led_gnd', a: h('d1', 'K'), b: h('u1', 'GND'), side: 'back' },
    ],
  };
  const py = `
from machine import Pin
import time
led = Pin(0, Pin.OUT)
led.value(1)
print("PICO_BAT_OK")
while True:
    time.sleep(0.05)
`.trim();

  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({
    board,
    layout,
    code: { name: 'main.py', text: py },
    power: 'battery:bt1',
    values: { d1: 'green' },
  });
  sim.start();

  // Switch open: Pico unpowered, 3V3 ~ 0V, no serial, LED 0 mA
  let step = sim.step(0.05, 500);
  assert.equal(step.powered, false, 'Pico on battery with open switch must be unpowered');
  assert.ok((step.pinVolts['u1.3V3'] ?? 99) < 0.5, `Pico 3V3 when off: ${step.pinVolts['u1.3V3']}`);
  assert.equal(sim.serial(), '');
  assert.equal(step.parts.d1?.led?.currentMa ?? 0, 0);
  assert.ok(step.faults[0]?.detail.includes('Power switch'), `Pico unpowered reason: ${step.faults[0]?.detail}`);
  console.log(`MEASURE [pico-bat-open] VSYS=${step.pinVolts['u1.VSYS']}V 3V3=${step.pinVolts['u1.3V3']}V msg="${step.faults[0]?.detail}"`);

  // Switch closed: 3.7 V on VSYS -> 3.3 V rail -> Pico runs MicroPython & lights LED!
  sim.setInput('sw', 1);
  step = sim.step(0.08, 1000);
  assert.equal(step.powered, true, 'Pico on 3.7V battery with closed switch must run');
  assert.ok(Math.abs((step.pinVolts['u1.3V3'] ?? 0) - 3.3) < 0.15, `Pico 3V3 rail expected ~3.3V, got ${step.pinVolts['u1.3V3']}`);
  assert.ok(sim.serial().includes('PICO_BAT_OK'), `Pico battery serial: ${sim.serial()}`);
  assert.ok((step.parts.d1?.led?.currentMa ?? 0) > 2, `Pico battery LED mA: ${step.parts.d1?.led?.currentMa}`);
  console.log(`MEASURE [pico-bat-closed] VSYS=${step.pinVolts['u1.VSYS']}V 3V3=${step.pinVolts['u1.3V3']}V LED=${step.parts.d1?.led?.currentMa}mA`);
  sim.dispose();
}

// Starter code on ESP32-S3 SuperMini: real part ids, controller label (no Pico/DevKitC), 0.05 s button poll catches short press
{
  const mcu = shelfToPart(getShelf('real-esp32-s3-supermini-hw747'));
  const oled = shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc'));
  const btn = shelfToPart(getShelf('kc-sw-push-6mm'));
  const led = shelfToPart(getShelf('kc-led-d5-0mm'), { value: 'red' });
  const r = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { value: '330' });
  const board: Board = {
    name: 'Pocket Gadget',
    board: makeBoardGeom(18, 24),
    parts: { mcu, oled, btn_a: btn, led1: led, r1: r },
    nets: {
      GND: ['mcu.GND', 'oled.GND', 'btn_a.2', 'led1.K'],
      '3V3': ['mcu.3V3', 'oled.VCC'],
      SDA: ['mcu.IO8', 'oled.SDA'],
      SCL: ['mcu.IO9', 'oled.SCL'],
      BTN: ['mcu.IO1', 'btn_a.1'],
      LED_DRV: ['mcu.IO3', 'r1.1'],
      LED_A: ['r1.2', 'led1.A'],
    },
  };
  const layout: Layout = {
    placed: {
      mcu: { side: 'front', col: '01', row: 'X', rot: 0, pin1_checked: 'yes' },
      oled: { side: 'front', col: '10', row: 'X', rot: 0, pin1_checked: 'yes' },
      btn_a: { side: 'front', col: '01', row: 'K', rot: 0, pin1_checked: 'yes' },
      r1: { side: 'front', col: '08', row: 'K', rot: 0, pin1_checked: 'yes' },
      led1: { side: 'front', col: '14', row: 'K', rot: 0, pin1_checked: 'yes' },
    },
    wires: [
      { id: 'w1', a: '01W', b: '10X', side: 'back' }, // GND mcu->oled
      { id: 'w2', a: '01W', b: '01I', side: 'back' }, // GND mcu->btn_a.2
      { id: 'w3', a: '01W', b: '15K', side: 'back' }, // GND mcu->led1.K
      { id: 'w4', a: '01V', b: '11X', side: 'back' }, // 3V3 mcu->oled.VCC
      { id: 'w5', a: '07Q', b: '13X', side: 'back' }, // IO8 -> oled.SDA
      { id: 'w6', a: '07P', b: '12X', side: 'back' }, // IO9 -> oled.SCL
      { id: 'w7', a: '07X', b: '01K', side: 'back' }, // IO1 -> btn_a.1
      { id: 'w8', a: '07V', b: '08K', side: 'back' }, // IO3 -> r1.1
      { id: 'w9', a: '12K', b: '14K', side: 'back' }, // r1.2 -> led1.A
    ],
  };
  const starter = generateStarterCode(board, layout, cat);
  assert.ok('text' in starter, `starter error: ${'error' in starter ? starter.error : ''}`);
  assert.ok(starter.text.includes('ESP32-S3 SuperMini (HW-747)'), starter.text);
  assert.ok(!starter.text.includes('Pico') && !starter.text.includes('DevKitC'), starter.text);
  assert.ok(starter.text.includes('btn_a') && starter.text.includes('led1') && starter.text.includes('oled') && starter.text.includes('mcu'));
  assert.ok(!/\b(?:M1|M2|D1|SW1)\b/.test(starter.text), starter.text);
  assert.ok(starter.text.includes('time.sleep(0.05)'), starter.text);
  const sim = new PerfwrightSimEngine(cat, wasm);
  sim.load({ board, layout, code: starter });
  sim.start();
  sim.step(0.12, 2000);
  sim.setInput('btn_a', 1);
  sim.step(0.1, 2000); // short 0.1 s press — would be missed at 0.5 s polling
  sim.setInput('btn_a', 0);
  sim.step(0.05, 2000);
  assert.ok(sim.serial().includes('btn_a is closed'), `short press missed: ${sim.serial()}`);
  sim.dispose();
}

// 13. MAX7219 matrix: unpowered or unwired DIN stays dark (0 lit px) with labelled note; wired lights up
{
  const py = [
    'from machine import Pin, SPI',
    'import max7219, time',
    'spi = SPI(0, baudrate=10_000_000, sck=Pin(2), mosi=Pin(3))',
    'm = max7219.Matrix8x8(spi, Pin(5), 1)',
    'm.brightness(4)',
    'm.fill(1)',
    'm.show()',
    'while True:',
    '    time.sleep_ms(100)',
  ].join('\n');
  const runMat = (skip: 'none' | 'vcc' | 'din') => {
    const u1 = shelfToPart(getShelf('pw-rpi-pico')) as OnboardPart;
    const m1 = shelfToPart(getShelf('pw-max7219-matrix'), { label: 'Matrix 1' }) as OnboardPart;
    const board: Board = {
      name: 'Matrix test',
      board: { ...makeBoardGeom(26, 26), pads: 'both', plated: true },
      parts: { u1, m1 },
      nets: {},
    };
    const placed: Layout['placed'] = {
      u1: { side: 'front', col: '01', row: 'Z', rot: 0, pin1_checked: 'yes' },
      m1: { side: 'front', col: '12', row: 'Z', rot: 0, pin1_checked: 'yes' },
    };
    const pinHole = (id: string, name: string) => {
      const p = (board.parts[id] as OnboardPart).pins.find(x => x[2] === name)!;
      const pl = placed[id];
      const c = board.board.colLabels.indexOf(String(pl.col)) + p[0];
      const r = board.board.rowLabels.indexOf(String(pl.row)) + p[1];
      return board.board.colLabels[c] + board.board.rowLabels[r];
    };
    const pairs: [string, string, string][] = [
      ['vcc', 'VBUS', 'VCC'], ['gnd', 'GND', 'GND'], ['clk', 'GP2', 'CLK'], ['din', 'GP3', 'DIN'], ['cs', 'GP5', 'CS'],
    ];
    const wires: Layout['wires'] = [];
    for (const [k, up, mp] of pairs) {
      if (k === skip) continue;
      wires.push({ id: `w_${k}`, a: pinHole('u1', up), b: pinHole('m1', mp), side: 'back' });
    }
    const sim = new PerfwrightSimEngine(cat, wasm);
    sim.load({ board, layout: { placed, wires }, code: { name: 'main.py', text: py } });
    sim.start();
    let rgba: Uint8ClampedArray | null = null;
    let step = sim.step(0.05, 3000);
    for (let i = 0; i < 6; i++) {
      const d = step.displays.find(x => x.partId === 'm1');
      if (d?.rgba) rgba = d.rgba;
      if (i < 5) step = sim.step(0.08, 3000);
    }
    let lit = 0;
    if (rgba) for (let k = 0; k < rgba.length; k += 4) if (rgba[k] > 40 || rgba[k + 1] > 40 || rgba[k + 2] > 40) lit++;
    sim.dispose();
    return { lit, notes: step.missingNotes };
  };
  const rWired = runMat('none');
  assert.ok(rWired.lit > 0, `wired matrix must have lit pixels, got ${rWired.lit}`);
  const rNoVcc = runMat('vcc');
  assert.equal(rNoVcc.lit, 0, `unpowered matrix must be dark, got ${rNoVcc.lit}`);
  assert.ok(rNoVcc.notes.includes('Matrix 1 has no power.'), `expected power note, got ${JSON.stringify(rNoVcc.notes)}`);
  assert.ok(rNoVcc.notes.every(n => !/\bm1\b|\bU\d+\b/.test(n)), `notes must use label not id: ${JSON.stringify(rNoVcc.notes)}`);
  const rNoDin = runMat('din');
  assert.equal(rNoDin.lit, 0, `DIN-unwired matrix must be dark, got ${rNoDin.lit}`);
  assert.ok(rNoDin.notes.some(n => n.includes('Matrix 1') && n.includes('DIN')), `expected DIN note with label, got ${JSON.stringify(rNoDin.notes)}`);
  assert.ok(rNoDin.notes.every(n => !/\bm1\b|\bU\d+\b/.test(n)), `notes must use label not id: ${JSON.stringify(rNoDin.notes)}`);
  console.log(`PASS 13: MAX7219 matrix wired=${rWired.lit}px, noVcc=0px, noDin=0px`);
}

// 14. 7-segment, matrix and light-bar frame geometry: clean margins, dim unlit segments, connected digits, colon on demand
{
  const f = renderDigitsRgba({ segments: () => [0x00, 0x06, 0x6d, 0x3f] }); // " 150"
  const isLit = (x: number, y: number) => f.rgba[(y * f.width + x) * 4] > 40;
  // Digit 1 (blank) columns have 0 lit pixels
  for (let y = 0; y < f.height; y++) for (let x = 0; x < 24; x++) assert.equal(isLit(x, y), false, `digit 1 lit at (${x},${y})`);
  // Outermost margins have 0 lit pixels
  for (let x = 0; x < f.width; x++) for (const y of [0, 1, 2, 3, f.height - 4, f.height - 3, f.height - 2, f.height - 1]) assert.equal(isLit(x, y), false, `edge lit at (${x},${y})`);
  for (let y = 0; y < f.height; y++) for (const x of [0, 1, 2, 3, f.width - 4, f.width - 3, f.width - 2, f.width - 1]) assert.equal(isLit(x, y), false, `edge lit at (${x},${y})`);
  // Unlit pixels stay <= 12% of lit red (<= 31) and under > 40 threshold
  for (let i = 0; i < f.rgba.length; i += 4) if (f.rgba[i] < 100) assert.ok(f.rgba[i] <= 31, `unlit red too bright: ${f.rgba[i]}`);
  // Colon region is dark when bit 7 is off, lit when driven
  let colonOff = 0, colonOn = 0;
  const fCol = renderDigitsRgba({ segments: () => [0x00, 0x06 | 0x80, 0x6d, 0x3f] });
  for (let y = 0; y < f.height; y++) for (let x = 42; x <= 53; x++) {
    if (isLit(x, y)) colonOff++;
    if (fCol.rgba[(y * f.width + x) * 4] > 40) colonOn++;
  }
  assert.equal(colonOff, 0, 'colon must be off when not driven');
  assert.ok(colonOn >= 8, `colon must light when driven, got ${colonOn} px`);
  // Connected components of lit pixels: exactly 3 (digits "1", "5", "0")
  const seen = new Uint8Array(f.width * f.height);
  let groups = 0;
  for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) {
    if (!isLit(x, y) || seen[y * f.width + x]) continue;
    groups++;
    const q: [number, number][] = [[x, y]];
    seen[y * f.width + x] = 1;
    while (q.length) {
      const [cx, cy] = q.pop()!;
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
        if (nx >= 0 && nx < f.width && ny >= 0 && ny < f.height && !seen[ny * f.width + nx] && isLit(nx, ny)) {
          seen[ny * f.width + nx] = 1; q.push([nx, ny]);
        }
      }
    }
  }
  assert.equal(groups, 3, `expected 3 connected digit groups for " 150", got ${groups}`);
  // Matrix & strip: outermost margin unlit, matrix unlit dots <= 12%
  const dots = renderDotsRgba({ dots: () => Array(8).fill(0xff) });
  for (let x = 0; x < dots.width; x++) { assert.ok(dots.rgba[x * 4] <= 31); assert.ok(dots.rgba[((dots.height - 1) * dots.width + x) * 4] <= 31); }
  const dotsOff = renderDotsRgba({ dots: () => Array(8).fill(0) });
  for (let i = 0; i < dotsOff.rgba.length; i += 4) assert.ok(dotsOff.rgba[i] <= 31, `dots unlit red ${dotsOff.rgba[i]}`);
  const strip = renderStripRgba({ colours: [[255, 0, 0], [0, 0, 0]] });
  for (let x = 0; x < strip.width; x++) { assert.equal(strip.rgba[x * 4 + 3], 0); assert.equal(strip.rgba[((strip.height - 1) * strip.width + x) * 4 + 3], 0); }
  console.log('PASS 14: digits/dots/strip frames clean');
}

console.log('ALL LIVE SIM ENGINE TESTS PASSED');
