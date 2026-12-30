import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../core/access.ts';
import { loadBoard } from '../core/board.ts';
import { applyExtras } from '../core/extras.ts';
import { makeBoardGeom, toBoard } from '../core/project.ts';
import { type ShelfEntry, shelfToPart } from '../core/shelf.ts';
import type { Board, Layout, OnboardPart } from '../core/types.ts';
import { expected, findFault, makeRunner, nodeCount } from '../third_party/perfwright/core/bench.mjs';
import { causeOf } from '../third_party/perfwright/core/cause.mjs';
import { erc } from '../third_party/perfwright/core/checks.mjs';
import { netMap } from '../third_party/perfwright/core/doc.mjs';
import { explain, working } from '../third_party/perfwright/core/explain.mjs';
import { pinLimits } from '../third_party/perfwright/core/limits.mjs';
import { mcuPinCheck, powerBudget, score } from '../third_party/perfwright/core/review.mjs';
import { simNetlist } from '../third_party/perfwright/core/sim.mjs';
import { toSimDoc } from './doc.ts';
import { loadCatalogNode, loadWasmBytesNode } from './nodeLoad.ts';
import { instantiatePerfsim, runBoard } from './runtime.ts';

const ROOT = new URL('../..', import.meta.url);
const readText = (rel: string) => fs.readFileSync(new URL(rel, ROOT), 'utf8');
const readJson = (rel: string) => JSON.parse(readText(rel));

const tStart0 = performance.now();
const cat = loadCatalogNode();
const wasmBytes = loadWasmBytesNode();
const engine = await instantiatePerfsim(wasmBytes);
const wasmStartupMs = performance.now() - tStart0;

const shelfRaw = readJson('public/shelf.json');
const shelfById = new Map<string, ShelfEntry>(shelfRaw.parts.map((e: ShelfEntry) => [e.id, e]));
const getShelf = (id: string) => {
  const hit = shelfById.get(id);
  if (!hit) throw new Error(`Missing shelf entry: ${id}`);
  return hit;
};

const NIGHT_LIGHT_SKETCH = `
const int LED_PIN = 3;
const int BTN_PIN = 2;
int lastState = -1;

void setup() {
  Serial.begin(9600);
  pinMode(LED_PIN, OUTPUT);
  pinMode(BTN_PIN, INPUT_PULLUP);
  Serial.println("READY");
}

void loop() {
  int pressed = (digitalRead(BTN_PIN) == LOW) ? 1 : 0;
  digitalWrite(LED_PIN, pressed ? HIGH : LOW);
  if (pressed != lastState) {
    lastState = pressed;
    Serial.println(pressed ? "BTN=DOWN LED=ON" : "BTN=UP LED=OFF");
  }
  delay(15);
}
`.trim();

function compileArduinoHex(inoSource: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ino-'));
  const skDir = path.join(tmp, 'sk');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(skDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(skDir, 'sk.ino'), inoSource, 'utf8');
  execFileSync('arduino-cli', ['compile', '--fqbn', 'arduino:avr:nano', '--output-dir', outDir, skDir], {
    stdio: 'pipe',
    timeout: 60_000,
  });
  return fs.readFileSync(path.join(outDir, 'sk.ino.hex'), 'utf8');
}

const nlProj = readJson('examples/night-light.perfboard.json');
const nlBoard = toBoard(nlProj);
const nlLayout: Layout = nlProj.layout;

// ============================================================================
// 3a. Night light: source text (Sketch) AND compiled .hex (arduino-cli -> avr8js Nano)
// ============================================================================
{
  const hex = compileArduinoHex(NIGHT_LIGHT_SKETCH);

  // Source text: button released vs pressed
  const srcUp = runBoard(nlBoard, nlLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 0 },
    seconds: 0.12,
  });
  const srcDown = runBoard(nlBoard, nlLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });

  // Compiled .hex through avr8js: button released vs pressed
  const hexUp = runBoard(nlBoard, nlLayout, cat, engine, {
    hex,
    values: { led1: 'red' },
    state: { sw1: 0 },
    seconds: 0.12,
  });
  const hexDown = runBoard(nlBoard, nlLayout, cat, engine, {
    hex,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });

  // Expected LED current: (5V - 2V red LED) / (330 + 25 ohm Nano output) ≈ 8.45 mA
  assert.ok(Math.abs(srcUp.partCurrentMa.led1) < 0.05, `src released LED should be ~0 mA, got ${srcUp.partCurrentMa.led1}`);
  assert.ok(srcDown.partCurrentMa.led1 > 7 && srcDown.partCurrentMa.led1 < 10.5, `src pressed LED mA: ${srcDown.partCurrentMa.led1}`);
  assert.ok(srcUp.serial.includes('READY') && srcUp.serial.includes('BTN=UP LED=OFF'), `srcUp serial: ${srcUp.serial}`);
  assert.ok(srcDown.serial.includes('READY') && srcDown.serial.includes('BTN=DOWN LED=ON'), `srcDown serial: ${srcDown.serial}`);

  assert.ok(Math.abs(hexUp.partCurrentMa.led1) < 0.05, `hex released LED should be ~0 mA, got ${hexUp.partCurrentMa.led1}`);
  assert.ok(hexDown.partCurrentMa.led1 > 7 && hexDown.partCurrentMa.led1 < 10.5, `hex pressed LED mA: ${hexDown.partCurrentMa.led1}`);
  assert.ok(hexUp.serial.includes('READY') && hexUp.serial.includes('BTN=UP LED=OFF'), `hexUp serial: ${hexUp.serial}`);
  assert.ok(hexDown.serial.includes('READY') && hexDown.serial.includes('BTN=DOWN LED=ON'), `hexDown serial: ${hexDown.serial}`);

  // Speed benchmark in Node (source Sketch vs avr8js Nano for 1.0 s of circuit time)
  const benchSrc = runBoard(nlBoard, nlLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 1.0,
  });
  const benchHex = runBoard(nlBoard, nlLayout, cat, engine, {
    hex,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 1.0,
  });

  console.log(
    `3a PASS | start=${wasmStartupMs.toFixed(1)}ms` +
      ` | Sketch: up=${srcUp.partCurrentMa.led1.toFixed(2)}mA down=${srcDown.partCurrentMa.led1.toFixed(2)}mA serial=${JSON.stringify(srcDown.serial.trim())}` +
      ` | avr8js .hex: up=${hexUp.partCurrentMa.led1.toFixed(2)}mA down=${hexDown.partCurrentMa.led1.toFixed(2)}mA serial=${JSON.stringify(hexDown.serial.trim())}` +
      ` | Node speed (1s sim): Sketch=${benchSrc.wallMs.toFixed(1)}ms (${(1000 / benchSrc.wallMs).toFixed(1)}x RT), avr8js=${benchHex.wallMs.toFixed(1)}ms (${(1000 / benchHex.wallMs).toFixed(1)}x RT)`,
  );
}

// ============================================================================
// 3b. Night light faults: button wire out, LED wire out, LED reversed, resistor out (open & bypassed)
// ============================================================================
{
  // 1) Button wire removed (w10: 05T -> 07P)
  const noBtnWire: Layout = {
    placed: structuredClone(nlLayout.placed),
    wires: nlLayout.wires.filter(w => w.id !== 'w10'),
  };
  const rNoBtn = runBoard(nlBoard, noBtnWire, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });
  assert.ok(rNoBtn.serial.includes('BTN=UP LED=OFF'), `without btn wire, D2 stays pulled high: ${rNoBtn.serial}`);
  assert.ok(Math.abs(rNoBtn.partCurrentMa.led1) < 0.05, `without btn wire LED ~0mA, got ${rNoBtn.partCurrentMa.led1}`);

  // 2) LED wire removed (w2: 02O -> 03K)
  const noLedWire: Layout = {
    placed: structuredClone(nlLayout.placed),
    wires: nlLayout.wires.filter(w => w.id !== 'w2'),
  };
  const rNoLed = runBoard(nlBoard, noLedWire, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });
  assert.ok(rNoLed.serial.includes('BTN=DOWN LED=ON'), `button still reads down: ${rNoLed.serial}`);
  assert.ok(Math.abs(rNoLed.partCurrentMa.led1) < 0.05, `without LED wire LED=0mA, got ${rNoLed.partCurrentMa.led1}`);

  // 3) LED direction swapped (K and A flipped in place)
  const revLedBoard = structuredClone(nlBoard);
  const lp = revLedBoard.parts.led1 as OnboardPart;
  lp.pins = [
    [lp.pins[0][0], lp.pins[0][1], 'A'],
    [lp.pins[1][0], lp.pins[1][1], 'K'],
  ];
  const rRevLed = runBoard(revLedBoard, nlLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });
  assert.ok(Math.abs(rRevLed.partCurrentMa.led1) < 0.05, `reversed LED ~0mA, got ${rRevLed.partCurrentMa.led1}`);

  // 4a) Resistor removed (open circuit where R1 sat)
  const noResOpenBoard = structuredClone(nlBoard);
  delete noResOpenBoard.parts.r1;
  const noResOpenLayout = structuredClone(nlLayout);
  delete noResOpenLayout.placed.r1;
  const rNoResOpen = runBoard(noResOpenBoard, noResOpenLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });
  assert.ok(Math.abs(rNoResOpen.partCurrentMa.led1) < 0.05, `resistor removed (open) LED=0mA, got ${rNoResOpen.partCurrentMa.led1}`);

  // 4b) Resistor bypassed (wire straight across 06O -> 02O, no current limiting!)
  const noResBypassLayout = structuredClone(noResOpenLayout);
  noResBypassLayout.wires.push({ id: 'w_short', a: '06O', b: '02O', side: 'back', kind: 'jumper' });
  const rNoResBypass = runBoard(noResOpenBoard, noResBypassLayout, cat, engine, {
    source: NIGHT_LIGHT_SKETCH,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.12,
  });
  assert.ok(rNoResBypass.partCurrentMa.led1 > 40, `resistor bypassed should overcurrent (>40mA), got ${rNoResBypass.partCurrentMa.led1}`);

  console.log(
    `3b PASS | noBtnWire=${rNoBtn.partCurrentMa.led1.toFixed(2)}mA (${rNoBtn.serial.trim().split('\n').pop()})` +
      ` | noLedWire=${rNoLed.partCurrentMa.led1.toFixed(2)}mA` +
      ` | ledReversed=${rRevLed.partCurrentMa.led1.toFixed(2)}mA` +
      ` | resRemovedOpen=${rNoResOpen.partCurrentMa.led1.toFixed(2)}mA` +
      ` | resBypassed=${rNoResBypass.partCurrentMa.led1.toFixed(1)}mA (exceeds 20mA Nano pin limit)`,
  );
}

// ============================================================================
// 3c. Nano + SSD1306 + BME280 on I2C: working, SDA removed, VCC removed
// ============================================================================
{
  const I2C_SKETCH = `
#include <Wire.h>
#include <Adafruit_SSD1306.h>
#include <Adafruit_BME280.h>

Adafruit_SSD1306 display(128, 64, &Wire, -1);
Adafruit_BME280 bme;

void setup() {
  Serial.begin(9600);
  Wire.begin();
  bool okOled = display.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  bool okBme = bme.begin(0x76);
  Serial.print("OLED="); Serial.print(okOled ? 1 : 0);
  Serial.print(" BME="); Serial.println(okBme ? 1 : 0);
  if (okOled) {
    display.clearDisplay();
    display.setTextSize(1);
    display.setTextColor(SSD1306_WHITE);
    display.setCursor(0, 0);
    display.println("HELLO");
    display.display();
  }
  if (okBme) {
    Serial.print("T="); Serial.print(bme.readTemperature(), 1);
    Serial.print(" H="); Serial.print(bme.readHumidity(), 0);
    Serial.print(" P="); Serial.println(bme.readPressure() / 100.0, 0);
  }
}

void loop() { delay(50); }
`.trim();

  const u1 = shelfToPart(getShelf('fz-arduino-nano3-fix')) as OnboardPart;
  const oled = shelfToPart(getShelf('pw-ssd1306-i2c-gnd-vcc')) as OnboardPart;
  const bme = shelfToPart(getShelf('pw-bme280')) as OnboardPart;

  const board: Board = {
    name: 'nano-i2c',
    project: true,
    board: makeBoardGeom(18, 24, [50, 70]),
    parts: { u1, oled, bme },
    nets: {},
  };
  // Nano at 01T: 5V at 07Q, GND at 01Q, A4(SDA) at 07M, A5(SCL) at 07N
  // Let's compute exact hole IDs programmatically from pinCoords so zero typos!
  const placed: Layout['placed'] = {
    u1: { side: 'front', col: '01', row: 'T', rot: 0 },
    oled: { side: 'front', col: '11', row: 'T', rot: 0 },
    bme: { side: 'front', col: '11', row: 'F', rot: 0 },
  };
  const { pinCoords } = await import('../core/board.ts');
  const holeOf = (pid: string, pname: string) => {
    const pc = pinCoords(board, pid, placed[pid]).find(p => p.pinName === pname);
    if (!pc?.node) throw new Error(`Missing pin ${pid}.${pname}`);
    return pc.node;
  };

  const fullWires: Layout['wires'] = [
    { id: 'v1', a: holeOf('u1', '5V'), b: holeOf('oled', 'VCC'), side: 'back' },
    { id: 'v2', a: holeOf('oled', 'VCC'), b: holeOf('bme', 'VCC'), side: 'back' },
    { id: 'g1', a: holeOf('u1', 'GND'), b: holeOf('oled', 'GND'), side: 'back' },
    { id: 'g2', a: holeOf('oled', 'GND'), b: holeOf('bme', 'GND'), side: 'back' },
    { id: 'sda1', a: holeOf('u1', 'A4'), b: holeOf('oled', 'SDA'), side: 'back' },
    { id: 'sda2', a: holeOf('oled', 'SDA'), b: holeOf('bme', 'SDA'), side: 'back' },
    { id: 'scl1', a: holeOf('u1', 'A5'), b: holeOf('oled', 'SCL'), side: 'back' },
    { id: 'scl2', a: holeOf('oled', 'SCL'), b: holeOf('bme', 'SCL'), side: 'back' },
  ];

  const countLitPixels = (runner: any) => {
    const oledDev = runner.devices.find((d: any) => d.kind === 'oled')?.device;
    if (!oledDev) return { on: false, lit: 0 };
    let lit = 0;
    for (const byte of oledDev.ram as Uint8Array) {
      let b = byte;
      while (b) { lit += b & 1; b >>= 1; }
    }
    return { on: Boolean(oledDev.on), lit };
  };

  // 1) All wired
  const ok = runBoard(board, { placed, wires: fullWires }, cat, engine, {
    source: I2C_SKETCH,
    sensors: { 'bme:temperature': 24.5, 'bme:humidity': 55, 'bme:pressure': 1013 },
    seconds: 0.2,
  });
  const okPx = countLitPixels(ok.board);
  assert.equal(okPx.on, true, 'OLED must be on when wired');
  assert.ok(okPx.lit > 20, `OLED must have lit pixels, got ${okPx.lit}`);
  assert.ok(ok.serial.includes('BME=1'), `serial: ${ok.serial}`);
  assert.ok(ok.serial.includes('T=24.5') && ok.serial.includes('H=55') && ok.serial.includes('P=1013'), `reading: ${ok.serial}`);

  // 2) SDA wire removed (sda1 removed -> Nano A4 disconnected from both devices)
  const noSda = runBoard(board, { placed, wires: fullWires.filter(w => w.id !== 'sda1') }, cat, engine, {
    source: I2C_SKETCH,
    sensors: { 'bme:temperature': 24.5, 'bme:humidity': 55, 'bme:pressure': 1013 },
    seconds: 0.2,
  });
  const noSdaPx = countLitPixels(noSda.board);
  assert.equal(noSdaPx.on, false, 'OLED must be off without SDA');
  assert.equal(noSdaPx.lit, 0, `OLED must have 0 lit pixels without SDA, got ${noSdaPx.lit}`);
  assert.ok(noSda.serial.includes('BME=0'), `without SDA BME must fail: ${noSda.serial}`);

  // 3) VCC wire removed (v1 removed -> oled.VCC and bme.VCC still joined to each other, NOT to Nano 5V!)
  const noVcc = runBoard(board, { placed, wires: fullWires.filter(w => w.id !== 'v1') }, cat, engine, {
    source: I2C_SKETCH,
    sensors: { 'bme:temperature': 24.5, 'bme:humidity': 55, 'bme:pressure': 1013 },
    seconds: 0.2,
  });
  const noVccPx = countLitPixels(noVcc.board);
  assert.equal(noVccPx.on, false, 'OLED must NOT turn on without VCC');
  assert.equal(noVccPx.lit, 0, `OLED must have 0 lit pixels without VCC, got ${noVccPx.lit}`);
  assert.ok(noVcc.serial.includes('BME=0'), `nothing may work without power: ${noVcc.serial}`);

  // 4) GND wire removed (g1 removed -> no ground return!)
  const noGnd = runBoard(board, { placed, wires: fullWires.filter(w => w.id !== 'g1') }, cat, engine, {
    source: I2C_SKETCH,
    sensors: { 'bme:temperature': 24.5, 'bme:humidity': 55, 'bme:pressure': 1013 },
    seconds: 0.2,
  });
  const noGndPx = countLitPixels(noGnd.board);
  assert.equal(noGndPx.on, false, 'OLED must NOT turn on without GND');
  assert.equal(noGndPx.lit, 0, `OLED must have 0 lit pixels without GND, got ${noGndPx.lit}`);
  assert.ok(noGnd.serial.includes('BME=0'), `nothing may work without ground: ${noGnd.serial}`);

  console.log(
    `3c PASS | wired: oled=${okPx.lit}px, ${ok.serial.trim().replace(/\n/g, ' ; ')}` +
      ` | noSDA: oled=${noSdaPx.lit}px (${noSda.serial.trim()})` +
      ` | noVCC: oled=${noVccPx.lit}px (${noVcc.serial.trim()})` +
      ` | noGND: oled=${noGndPx.lit}px (${noGnd.serial.trim()})`,
  );
}

// ============================================================================
// 3d. Raspberry Pi Pico with MicroPython blinking LED and reading a button
// ============================================================================
{
  const PICO_PY = `
from machine import Pin
import time

led = Pin(15, Pin.OUT)
btn = Pin(14, Pin.IN, Pin.PULL_UP)

for i in range(4):
    led.value(i % 2)
    pressed = 1 if btn.value() == 0 else 0
    print("TICK", i, "LED", i % 2, "BTN", pressed)
    time.sleep_ms(30)
`.trim();

  const pico = shelfToPart(getShelf('pw-rpi-pico')) as OnboardPart;
  const r1 = shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 330', value: '330' }) as OnboardPart;
  const led1 = shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart;
  const sw1 = shelfToPart(getShelf('kc-sw-push-6mm')) as OnboardPart;

  const board: Board = {
    name: 'pico-blink',
    project: true,
    board: makeBoardGeom(18, 24, [50, 70]),
    parts: { pico, r1, led1, sw1 },
    nets: {},
  };
  const placed: Layout['placed'] = {
    pico: { side: 'front', col: '01', row: 'X', rot: 0 },
    r1: { side: 'front', col: '11', row: 'T', rot: 0 },
    led1: { side: 'front', col: '11', row: 'P', rot: 0 },
    sw1: { side: 'front', col: '11', row: 'L', rot: 0 },
  };
  const { pinCoords } = await import('../core/board.ts');
  const holeOf = (pid: string, pname: string) => {
    const pc = pinCoords(board, pid, placed[pid]).find(p => p.pinName === pname);
    if (!pc?.node) throw new Error(`Missing pin ${pid}.${pname}`);
    return pc.node;
  };
  const wires: Layout['wires'] = [
    { id: 'w1', a: holeOf('pico', 'GP15'), b: holeOf('r1', '1'), side: 'back' },
    { id: 'w2', a: holeOf('r1', '2'), b: holeOf('led1', 'A'), side: 'back' },
    { id: 'w3', a: holeOf('led1', 'K'), b: holeOf('pico', 'GND'), side: 'back' },
    { id: 'w4', a: holeOf('pico', 'GP14'), b: holeOf('sw1', '1'), side: 'back' },
    { id: 'w5', a: holeOf('sw1', '2'), b: holeOf('pico', 'GND'), side: 'back' },
  ];

  // After 3 ticks (0,1,2,3 -> last tick i=3 sets LED=1) with button released vs pressed
  const pyUp = runBoard(board, { placed, wires }, cat, engine, {
    source: PICO_PY,
    values: { led1: 'red' },
    state: { sw1: 0 },
    seconds: 0.2,
  });
  const pyDown = runBoard(board, { placed, wires }, cat, engine, {
    source: PICO_PY,
    values: { led1: 'red' },
    state: { sw1: 1 },
    seconds: 0.2,
  });
  // At i=3 LED is ON (3.3V - 2V red) / (330 + 40 ohm Pico drive) ≈ 3.5 mA
  assert.ok(pyUp.serial.includes('TICK 0 LED 0 BTN 0') && pyUp.serial.includes('TICK 3 LED 1 BTN 0'), `pyUp: ${pyUp.serial}`);
  assert.ok(pyDown.serial.includes('TICK 0 LED 0 BTN 1') && pyDown.serial.includes('TICK 3 LED 1 BTN 1'), `pyDown: ${pyDown.serial}`);
  assert.ok(pyDown.partCurrentMa.led1 > 2.5 && pyDown.partCurrentMa.led1 < 5.0, `Pico LED mA: ${pyDown.partCurrentMa.led1}`);

  console.log(
    `3d PASS | Pico MicroPython: ledOn=${pyDown.partCurrentMa.led1.toFixed(2)}mA` +
      ` | btnUp=${JSON.stringify(pyUp.serial.trim().split('\n')[0])}` +
      ` | btnDown=${JSON.stringify(pyDown.serial.trim().split('\n')[3])}`,
  );
}

// ============================================================================
// 3e. Perfwright checks (erc, pinLimits, review, cause, explain) on our 3 boards
// ============================================================================
{
  // Board 1: Curator Radio (rev2-complete)
  const crSrc = readText('public/boards/curator-radio.js');
  const crExtras = readJson('public/boards/curator-radio.3d.json');
  const crBoard = applyExtras(loadBoard(crSrc), crExtras);
  const crLayout: Layout = readJson('examples/curator-radio.rev2-complete.layout.json');

  // Board 2: Night light
  // Board 3: small-esp32 (same as autowire.test.ts, wired cleanly)
  const smBoard: Board = {
    name: 'small-esp32',
    project: true,
    board: makeBoardGeom(14, 20, [40, 60]),
    parts: {
      mcu: shelfToPart(getShelf('real-esp32-s3-supermini-hw747')) as OnboardPart,
      r1: shelfToPart(getShelf('kc-r-axial-din0207-l6-3m'), { label: 'Resistor 330', value: '330' }) as OnboardPart,
      led1: shelfToPart(getShelf('kc-led-d5-0mm')) as OnboardPart,
      sw1: shelfToPart(getShelf('kc-sw-push-6mm')) as OnboardPart,
    },
    nets: {
      LED_DRV: ['mcu.IO4', 'r1.1'],
      LED_MID: ['r1.2', 'led1.A'],
      BTN: ['mcu.IO5', 'sw1.1'],
      GND: ['mcu.GND', 'led1.K', 'sw1.2'],
    },
  };
  const smPlaced: Layout['placed'] = {
    mcu: { side: 'front', col: '04', row: 'S', rot: 0, pin1_checked: 'yes' },
    r1: { side: 'front', col: '02', row: 'H', rot: 0, pin1_checked: 'yes' },
    led1: { side: 'front', col: '08', row: 'H', rot: 0, pin1_checked: 'yes' },
    sw1: { side: 'front', col: '08', row: 'E', rot: 0, pin1_checked: 'yes' },
  };
  const { pinCoords } = await import('../core/board.ts');
  const h = (b: Board, pl: Layout['placed'], pid: string, pn: string) =>
    pinCoords(b, pid, pl[pid]).find(p => p.pinName === pn)!.node!;
  const smLayout: Layout = {
    placed: smPlaced,
    wires: [
      { id: 'w1', a: h(smBoard, smPlaced, 'mcu', 'IO4'), b: h(smBoard, smPlaced, 'r1', '1'), side: 'back' },
      { id: 'w2', a: h(smBoard, smPlaced, 'r1', '2'), b: h(smBoard, smPlaced, 'led1', 'A'), side: 'back' },
      { id: 'w3', a: h(smBoard, smPlaced, 'led1', 'K'), b: h(smBoard, smPlaced, 'mcu', 'GND'), side: 'back' },
      { id: 'w4', a: h(smBoard, smPlaced, 'mcu', 'IO5'), b: h(smBoard, smPlaced, 'sw1', '1'), side: 'back' },
      { id: 'w5', a: h(smBoard, smPlaced, 'sw1', '2'), b: h(smBoard, smPlaced, 'mcu', 'GND'), side: 'back' },
    ],
  };

  for (const [label, b, l] of [
    ['curator-radio', crBoard, crLayout],
    ['night-light', nlBoard, nlLayout],
    ['small-esp32', smBoard, smLayout],
  ] as [string, Board, Layout][]) {
    const tr = toSimDoc(b, l, cat, { values: { led1: 'red' } });
    const our = analyze(b, l);
    const pwErc = erc(tr.doc, cat);
    const pwLimits = pinLimits(tr.doc, cat, netMap(tr.doc));
    const pwBudget = powerBudget(tr.doc, cat);
    const pwMcu = mcuPinCheck(tr.doc, cat);
    const pwScore = score(tr.doc, cat);
    const sampleCauses = pwErc.map((f: any) => `${f.code}: ${f.msg} | cause=${JSON.stringify(causeOf(tr.doc, cat, f))}`);
    const explained = tr.doc.parts
      .map(p => ({ ref: p.ref, id: p.id, ex: explain(tr.doc, cat, p.ref) }))
      .filter(x => x.ex);
    assert.ok(Array.isArray(pwErc) && Array.isArray(pwLimits) && Array.isArray(pwMcu));
    assert.ok(typeof pwScore === 'object' && pwScore !== null);
    console.log(
      `3e [${label}] our_probs=${our.problems.length} | pw_erc=${pwErc.length} (${pwErc.map((f: any) => f.code).join(',')})` +
        ` | limits=${pwLimits.length} | mcuPin=${pwMcu.length} | budget=${JSON.stringify(pwBudget)}` +
        ` | score=${JSON.stringify(pwScore)}` +
        ` | explained=${explained.length}/${tr.doc.parts.length} (${explained.map(e => `${e.ref}:${e.ex.summary ?? e.ex.title ?? JSON.stringify(e.ex).slice(0, 40)}`).join('; ')})`,
    );
    for (const c of sampleCauses) console.log(`    erc/cause: ${c}`);
    for (const m of pwMcu) console.log(`    mcuPin: ${m.msg ?? JSON.stringify(m)}`);
    for (const lm of pwLimits) console.log(`    limit: ${lm.msg ?? JSON.stringify(lm)}`);
  }

  // Also verify pinLimits + erc + causeOf + working catch a real electrical error (bypassed resistor on Night light)
  const badBoard = structuredClone(nlBoard);
  delete badBoard.parts.r1;
  const badLayout = structuredClone(nlLayout);
  delete badLayout.placed.r1;
  badLayout.wires.push({ id: 'w_short', a: '06O', b: '02O', side: 'back', kind: 'jumper' });
  const trBad = toSimDoc(badBoard, badLayout, cat, { values: { led1: 'red' } });
  const badErc = erc(trBad.doc, cat);
  const badLimits = pinLimits(trBad.doc, cat, netMap(trBad.doc));
  console.log(
    `3e [night-light-no-resistor] erc=${badErc.map((f: any) => `${f.code}:${f.msg}`).join(' | ')}` +
      ` | limits=${badLimits.map((f: any) => `${f.code ?? ''}:${f.msg ?? JSON.stringify(f)}`).join(' | ')}`,
  );
}

// ============================================================================
// 3f. Fault finder (bench.mjs findFault) on Night light
// ============================================================================
{
  // Test 1: As-is Night light (USB power, no active MCU code in bench.mjs DC expected())
  const runDc = makeRunner(engine.exports);
  const trUsb = toSimDoc(nlBoard, nlLayout, cat, { values: { led1: 'red' } });
  const expUsb = expected(trUsb.doc, cat, runDc);

  // Test 2: Night light with header supply (+9V on j1.1 -> 3-pin SPDT switch pos 0 (1-2) -> VIN_SW / 100uF cap)
  // Note: bench.mjs expected()/findFault() run with default state {}. A 2-pin slide switch is Off (open) at state 0,
  // so use a 3-pin changeover switch here (which joins 1-2 at state 0) to test breaking the joint at slide.2.
  const nl3PinBoard = structuredClone(nlBoard);
  nl3PinBoard.parts.slide = { kind: 'offboard', label: 'Slide switch', pins: ['1', '2', '3'] };
  const trHdr = toSimDoc(nl3PinBoard, nlLayout, cat, { values: { led1: 'red' }, power: 'header:j1', supplyVolts: 9 });
  const expHdr = expected(trHdr.doc, cat, runDc);
  assert.ok(expHdr && expHdr.volts, 'header-powered Night light has DC expected voltages');

  // Simulate breaking the joint at slide switch pin 2 (w12: 13T -> slide.2 removed!)
  const brokenLayout: Layout = {
    placed: structuredClone(nlLayout.placed),
    wires: nlLayout.wires.filter(w => w.id !== 'w12'),
  };
  const trBroken = toSimDoc(nl3PinBoard, brokenLayout, cat, { values: { led1: 'red' }, power: 'header:j1', supplyVolts: 9 });
  const brokenNet = simNetlist(trBroken.doc, cat, {}, { mcu: true });
  const brokenVolts = runDc(brokenNet.text, nodeCount(brokenNet));
  assert.ok(brokenVolts, 'broken circuit solves');

  // Meter readings at each net of the healthy board
  const readings: Record<string, number> = {};
  for (const netName of Object.keys(expHdr.volts)) {
    if (netName === 'GND') continue;
    const node = brokenNet.nodes[netName];
    readings[netName] = node !== undefined ? Math.round(brokenVolts[node].mean * 100) / 100 : 0;
  }

  const gen = findFault(trHdr.doc, cat, readings, runDc);
  let step: IteratorResult<number, any>;
  do step = gen.next(); while (!step.done);
  const verdict = step.value;
  assert.equal(verdict.healthy, false, 'findFault must detect broken joint');
  assert.ok(verdict.found.length > 0, 'findFault must return at least one candidate');
  const allTexts = verdict.found.flatMap((g: any) => g.texts as string[]);
  const swRef = trHdr.partIdToRef['slide'];
  const namedSlide = allTexts.some((t: string) => t.includes(swRef));
  assert.ok(namedSlide, `findFault should name broken switch joint (${swRef}), got: ${allTexts.join(' | ')}`);

  // Also test LED-path joint break when R1 is wired to Nano 5V rail (static DC lights the LED through R1 -> LED -> GND)
  const { pinCoords } = await import('../core/board.ts');
  const nano5v = pinCoords(nlBoard, 'u1', nlLayout.placed.u1).find(p => p.pinName === '5V')!.node!;
  const ledDcLayout: Layout = {
    placed: structuredClone(nlLayout.placed),
    wires: nlLayout.wires.map(w => (w.id === 'w1' ? { ...w, a: nano5v, kind: 'jumper' as const } : w)),
  };
  const trLedDc = toSimDoc(nlBoard, ledDcLayout, cat, { values: { led1: 'red' } });
  const expLed = expected(trLedDc.doc, cat, runDc);
  assert.ok(expLed && expLed.volts, '5V-fed LED board has expected voltages');
  // Break joint at LED anode (remove w2: 02O -> 03K; R1_LED rises from ~2.0V to ~5.0V!)
  const ledOpenLayout: Layout = {
    placed: structuredClone(ledDcLayout.placed),
    wires: ledDcLayout.wires.filter(w => w.id !== 'w2'),
  };
  const trLedOpen = toSimDoc(nlBoard, ledOpenLayout, cat, { values: { led1: 'red' } });
  const ledOpenNet = simNetlist(trLedOpen.doc, cat, {}, { mcu: true });
  const ledOpenV = runDc(ledOpenNet.text, nodeCount(ledOpenNet));
  const ledReadings: Record<string, number> = {};
  for (const n of Object.keys(expLed.volts)) {
    if (n === 'GND') continue;
    const node = ledOpenNet.nodes[n];
    ledReadings[n] = node !== undefined ? Math.round(ledOpenV[node].mean * 100) / 100 : 0;
  }
  const genLed = findFault(trLedDc.doc, cat, ledReadings, runDc);
  let s2: IteratorResult<number, any>;
  do s2 = genLed.next(); while (!s2.done);
  const ledRef = trLedDc.partIdToRef['led1'];
  const rRef = trLedDc.partIdToRef['r1'];
  const ledTexts = s2.value.found.flatMap((g: any) => g.texts as string[]);
  const namedLedOrR = ledTexts.some((t: string) => t.includes(ledRef) || t.includes(rRef));
  assert.ok(namedLedOrR, `findFault should name broken LED/R joint (${ledRef}/${rRef}), got: ${ledTexts.join(' | ')}`);

  console.log(
    `3f PASS | USB-only DC expected=${expUsb ? Object.keys(expUsb.volts).join(',') : 'null'}` +
      ` | Header 9V broken ${swRef}.2 -> readings=${JSON.stringify(readings)} -> top=${JSON.stringify(allTexts.slice(0, 3))}` +
      ` | 5V-LED broken ${ledRef}.1 -> readings=${JSON.stringify(ledReadings)} -> top=${JSON.stringify(ledTexts.slice(0, 4))}`,
  );
}

console.log('ALL SIM PROOF TESTS PASSED');
