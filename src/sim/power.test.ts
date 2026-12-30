import assert from 'node:assert/strict';
import { BOARD_POWER_TABLE, type BoardPowerSpec, boardPowerOf } from './power.ts';

function resolvePath(spec: BoardPowerSpec, path: string): unknown {
  const m = /^regulators\[(\d+)\]\.([a-zA-Z]+)$/.exec(path);
  if (m) {
    const reg = spec.regulators[Number(m[1])];
    return reg ? (reg as unknown as Record<string, unknown>)[m[2]] : undefined;
  }
  return (spec as unknown as Record<string, unknown>)[path];
}

// 1. Provenance: every row cites an https URL and every estimate names a real field of that row.
for (const [re, spec] of BOARD_POWER_TABLE) {
  assert.match(spec.source, /\bhttps:\/\/\S+/, `${re}: source must contain at least one https URL`);
  assert.equal(new Set(spec.estimates).size, spec.estimates.length, `${re}: duplicate field in estimates`);
  for (const field of spec.estimates) {
    assert.notEqual(resolvePath(spec, field), undefined, `${re}: estimates entry "${field}" is not a real field`);
  }
}

// 2. Routing table (from Stage 0a): every board id in boards.mjs and Perfwright catalog hits its expected row.
const EXPECTED_ROUTES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['^arduino-nano$', ['arduino-nano']],
  ['^arduino-uno$', ['arduino-uno']],
  ['^(?:sparkfun-)?pro-mini$', ['pro-mini', 'sparkfun-pro-mini']],
  ['^atmega328p$', ['atmega328p']],
  ['^attiny85$', ['attiny85']],
  ['^rpi-pico(?:-2)?-w$', ['rpi-pico-w', 'rpi-pico-2-w']],
  ['^rpi-pico', ['rpi-pico', 'rpi-pico-2']],
  ['^esp32-devkit-v1$', ['esp32-devkit-v1']],
  ['^esp32-devkitc$', ['esp32-devkitc']],
  ['^esp32-c5-devkitc-1$', ['esp32-c5-devkitc-1']],
  ['^esp32-p4-function-ev$', ['esp32-p4-function-ev']],
  [
    '^esp32-',
    [
      'esp32-s2-devkitm-1', 'esp32-s3-devkitc-1', 'esp32-s3-devkitm-1', 'esp32-c2-devkitm-1',
      'esp32-c3-devkitm-1', 'esp32-c3-devkitc-02', 'esp32-c6-devkitc-1',
      'esp32-c6-devkitm-1', 'esp32-c61-devkitc-1', 'esp32-h2-devkitm-1',
    ],
  ],
  ['^seeed-xiao-esp32c3$', ['seeed-xiao-esp32c3']],
  ['^seeed-xiao-esp32', ['seeed-xiao-esp32s3', 'seeed-xiao-esp32c6']],
  ['^seeed-xiao-rp2040$', ['seeed-xiao-rp2040']],
  ['^nodemcu-devkit-1\\.0$', ['nodemcu-devkit-1.0']],
  ['^wemos-d1-mini$', ['wemos-d1-mini']],
  [
    '^rpi-(?!pico)',
    [
      'rpi-5', 'rpi-4-b', 'rpi-3-b-plus', 'rpi-3-b', 'rpi-3-a-plus', 'rpi-2-b', 'rpi-1-b-plus',
      'rpi-1-a-plus', 'rpi-1-b', 'rpi-1-a', 'rpi-zero-2-w', 'rpi-zero-w', 'rpi-zero',
      'rpi-500-plus', 'rpi-500', 'rpi-400',
    ],
  ],
];

for (const [expectedSource, ids] of EXPECTED_ROUTES) {
  for (const id of ids) {
    const hit = BOARD_POWER_TABLE.find(([re]) => re.test(id));
    assert.ok(hit, `${id}: expected to match ${expectedSource}`);
    assert.equal(hit[0].source, expectedSource, `${id}: routed to ${hit[0].source}, expected ${expectedSource}`);
    assert.equal(boardPowerOf(id), hit[1], `${id}: boardPowerOf did not return matched row`);
  }
}

// 3. Pin every row's main-rail input cut-off (`minV + drop` to 2 decimals, or `minV` without a main-rail regulator).
const EXPECTED_CUTOFFS: ReadonlyArray<readonly [string, Record<string, number>]> = [
  ['^arduino-nano$', { VIN: 3.9 }],
  ['^arduino-uno$', { VIN: 3.9 }],
  ['^(?:sparkfun-)?pro-mini$', { RAW: 2.93 }],
  ['^atmega328p$', { VCC: 1.8 }],
  ['^attiny85$', { VCC: 2.7 }],
  ['^rpi-pico(?:-2)?-w$', { VSYS: 2.9 }],
  ['^rpi-pico', { VSYS: 2.9 }],
  ['^esp32-devkit-v1$', { VIN: 3.53 }],
  ['^esp32-devkitc$', { '5V': 3.53 }],
  ['^esp32-c5-devkitc-1$', { '5V': 3.01 }],
  ['^esp32-p4-function-ev$', { '5V': 3.1 }],
  ['^esp32-', { '5V': 2.59, VBAT: 2.81 }],
  ['^seeed-xiao-esp32c3$', { '5V': 2.81 }],
  ['^seeed-xiao-esp32', { '5V': 2.81 }],
  ['^seeed-xiao-rp2040$', { '5V': 3.1 }],
  ['^nodemcu-devkit-1\\.0$', { VIN: 3.9 }],
  ['^wemos-d1-mini$', { '5V': 2.92 }],
  ['^rpi-(?!pico)', { '5V': 3.1 }],
];

assert.equal(EXPECTED_CUTOFFS.length, BOARD_POWER_TABLE.length, 'cut-off table must cover every BOARD_POWER_TABLE row');
for (let i = 0; i < BOARD_POWER_TABLE.length; i++) {
  const [re, spec] = BOARD_POWER_TABLE[i];
  const [expectedSource, expectedCutoffs] = EXPECTED_CUTOFFS[i];
  assert.equal(re.source, expectedSource, `row ${i}: expected ${expectedSource}, got ${re.source}`);
  const mainRegs = spec.regulators.filter(r => r.outPin === spec.mainRail);
  const actual = mainRegs.length
    ? Object.fromEntries(mainRegs.map(r => [r.inPin, Number((spec.minV + r.drop).toFixed(2))]))
    : { [spec.mainRail]: Number(spec.minV.toFixed(2)) };
  assert.deepEqual(actual, expectedCutoffs, `${re.source}: cut-off mismatch`);
}

console.log(`power provenance, routing & cut-offs ok (${BOARD_POWER_TABLE.length} rows, ${EXPECTED_ROUTES.reduce((n, [, ids]) => n + ids.length, 0)} boards)`);
