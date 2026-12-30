import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeBoardGeom, toBoard } from '../core/project.ts';
import { type ShelfEntry, shelfToPart } from '../core/shelf.ts';
import { inspectBoardForSim } from './inspect.ts';
import { applyKeyChanges, defaultKeys, keyCapVisible, keyGlyph, keyName, storedKeys, type KeyControl } from './keys.ts';
import { loadCatalogNode } from './nodeLoad.ts';

const cat = loadCatalogNode();
const table = (slug: string) => {
  const p = JSON.parse(fs.readFileSync(new URL(`../../public/examples/${slug}/${slug}.perfboard.json`, import.meta.url), 'utf8'));
  const ctls = inspectBoardForSim(toBoard(p), p.layout, cat).report.controls;
  const keys = defaultKeys(ctls);
  return ctls.filter(c => keys.has(c.id)).map(c => `${c.label}=${keyGlyph(keys.get(c.id)!)}`);
};

assert.deepEqual(table('pocket-arcade'), ['Up=↑', 'Down=↓', 'Left=←', 'Right=→', 'A=A', 'B=B']);
assert.deepEqual(table('weather-clock'), ['Back=B', 'Next=N']);
assert.deepEqual(table('message-marquee'), ['Next message=N', 'Mode=M']);
assert.deepEqual(table('step-sequencer'), ['Play/Stop=P', 'Track=T', ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => `Step ${n}=${n}`)]);
assert.deepEqual(table('launch-console'), ['Fuel=F', 'Power=P', 'Guidance=G', 'Arm=A', 'Launch=L', 'Abort=B']);
assert.deepEqual(table('synth-workstation'), ['Arp=A', 'Hold=H', 'Patch=P', 'C - 1=1', 'D - 2=2', 'E - 3=3', 'F - 4=4', 'G - 5=5', 'A - 6=6', 'B - 7=7', "C' - 8=8"]);
assert.deepEqual(table('reaction-timer'), ['Start=S', 'Stop=T']);

const c = (id: string, label: string, kind = 'button'): KeyControl => ({ id, partId: id, label, kind });
// pots and sensors get none; ids ending in a lone letter or digit; every key used once
const many = [c('pot', 'Pot', 'pot'), c('t', 'Temp', 'sensor'), c('btnA', 'Fire'), c('s3', 'Kick'), c('x', 'Go'), c('y', 'Go'), c('z', 'Go')];
const k = defaultKeys(many);
assert.deepEqual([...k], [['btnA', 'a'], ['s3', '3'], ['x', 'x'], ['y', 'y'], ['z', 'z']]);
const forty = Array.from({ length: 40 }, (_, i) => c(`b${i}x`, 'Same'));
const all = [...defaultKeys(forty).values()];
assert.equal(new Set(all).size, all.length);
assert.equal(all.length, 36);
// stored keys win; unknown or duplicate ones fall back to the rule
assert.deepEqual([...defaultKeys([c('up', 'Up'), c('a', 'A')], { up: 'j', a: 'ArrowUp' })], [['up', 'j'], ['a', 'ArrowUp']]);
assert.deepEqual([...defaultKeys([c('up', 'Up'), c('a', 'A')], { up: 'F1', a: 'a' })], [['a', 'a'], ['up', 'ArrowUp']]);
assert.deepEqual([...defaultKeys([c('p', 'Play'), c('q', 'Quit')], { p: 'q', q: 'q' })], [['p', 'q'], ['q', 'u']]);
assert.equal(keyName('A'), 'a');
assert.equal(keyName(' '), ' ');
assert.equal(keyName('Shift'), null);
assert.equal(keyGlyph(' '), 'Space');

// 1. Canvas keycap visibility: only shown when the part's face matches the camera's side (free off-board parts always show)
assert.equal(keyCapVisible('front', 'front'), true);
assert.equal(keyCapVisible('front', 'back'), false);
assert.equal(keyCapVisible('back', 'back'), true);
assert.equal(keyCapVisible('back', 'front'), false);
assert.equal(keyCapVisible(null, 'front'), true);
assert.equal(keyCapVisible(null, 'back'), true);
assert.equal(keyCapVisible(undefined, 'back'), true);

// 2. DIP switch defaults, collisions, stored "keys" (shorter/longer/invalid), and old projects without "keys"
const dipCtls = (partId: string, label: string, ways: number): KeyControl[] =>
  Array.from({ length: ways }, (_, i) => ({ id: `${partId}:${i}`, partId, label: `${label} ${i + 1}`, kind: 'switch', way: i }));
const vals = (m: Map<string, string>, ctls: readonly KeyControl[]) => ctls.map(x => m.get(x.id));

const dip4 = dipCtls('dip', 'DIP', 4);
assert.deepEqual(vals(defaultKeys(dip4), dip4), ['1', '2', '3', '4']);
const dip10 = dipCtls('dip', 'DIP', 10);
assert.deepEqual(vals(defaultKeys(dip10), dip10), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
const dip12 = dipCtls('dip', 'DIP', 12);
assert.deepEqual(vals(defaultKeys(dip12), dip12), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'q', 'w']);

// Collisions: DIP ways yield to non-DIP controls even when listed first, and take the next free keys
const steps = [1, 2, 3, 4].map(n => c(`s${n}`, `Step ${n}`));
const dipFirst = [...dip4, ...steps];
const kCol = defaultKeys(dipFirst);
assert.deepEqual(vals(kCol, steps), ['1', '2', '3', '4']);
assert.deepEqual(vals(kCol, dip4), ['5', '6', '7', '8']);

const oneHit = [c('s1', 'Step 1'), c('a', 'A'), ...dip4];
assert.deepEqual(vals(defaultKeys(oneHit), oneHit), ['1', 'a', '2', '3', '4', '5']);

const twoDips = [...dip4, ...dipCtls('dip2', 'DIP2', 2)];
assert.deepEqual(vals(defaultKeys(twoDips), twoDips), ['1', '2', '3', '4', '5', '6']);

// Old saved project (no "keys" on DIP, single "key" on button)
const oldParts = { btn: { key: 'j' }, dip: {} };
const mixed = [c('btn', 'Go'), ...dip4];
assert.deepEqual(vals(defaultKeys(mixed, storedKeys(mixed, oldParts)), mixed), ['j', '1', '2', '3', '4']);

// Stored "keys" with nulls, shorter list, longer list, and bad/duplicate entries
assert.deepEqual(
  vals(defaultKeys(dip4, storedKeys(dip4, { dip: { keys: [null, 'j', null, 'k'] } })), dip4),
  ['1', 'j', '3', 'k'],
);
assert.deepEqual(
  vals(defaultKeys(dip4, storedKeys(dip4, { dip: { keys: ['x', 'y'] } })), dip4),
  ['x', 'y', '3', '4'],
);
const withE = [...dip4, c('e', 'E')];
assert.deepEqual(
  vals(defaultKeys(withE, storedKeys(withE, { dip: { keys: ['a', 'b', 'c', 'd', 'e', 'f'] }, e: {} })), withE),
  ['a', 'b', 'c', 'd', 'e'],
);
assert.deepEqual(
  vals(defaultKeys(dip4, storedKeys(dip4, { dip: { keys: ['F1', 'a', 'a', 99] } })), dip4),
  ['1', 'a', '3', '4'],
);

// Real shelf DIP switch through inspectBoardForSim
const shelfParts: ShelfEntry[] = JSON.parse(fs.readFileSync(new URL('../../public/shelf.json', import.meta.url), 'utf8')).parts;
const shelfDip = shelfToPart(shelfParts.find(p => p.id === 'kc-sw-dip-spstx04-slide')!);
const dipBoard = { name: 'DIP test', board: makeBoardGeom(14, 20, [40, 60]), parts: { sw: shelfDip }, nets: {} };
const dipRep = inspectBoardForSim(dipBoard, { placed: { sw: { side: 'front', col: '04', row: 'D', rot: 0 } }, wires: [] }, cat).report;
assert.equal(dipRep.controls.length, 4);
assert.deepEqual(vals(defaultKeys(dipRep.controls), dipRep.controls), ['1', '2', '3', '4']);

// 3. Pure undoable key edits (applyKeyChanges leaves prior snapshot intact, handles swaps in one step)
const snap0: Record<string, { label: string; key?: string; keys?: (string | null)[]; [k: string]: unknown }> = {
  btn: { label: 'A' },
  dip: { label: 'DIP' },
};
const snap1 = applyKeyChanges(snap0, [{ partId: 'btn', key: 'j' }]);
assert.equal(snap1.btn.key, 'j');
assert.equal(snap0.btn.key, undefined, 'prior snapshot unchanged for undo');

const snap2 = applyKeyChanges(snap0, [{ partId: 'dip', way: 1, ways: 4, key: 'j' }]);
assert.deepEqual(snap2.dip.keys, [null, 'j', null, null]);
assert.equal(snap0.dip.keys, undefined, 'prior DIP snapshot unchanged for undo');

// Swap between a button and a DIP way in a single edit
const snapSwap = applyKeyChanges(snap0, [
  { partId: 'btn', key: '1' },
  { partId: 'dip', way: 0, ways: 4, key: 'g' },
]);
assert.equal(snapSwap.btn.key, '1');
assert.deepEqual(snapSwap.dip.keys, ['g', null, null, null]);
assert.deepEqual(vals(defaultKeys(mixed, storedKeys(mixed, snapSwap)), mixed), ['1', 'g', '2', '3', '4']);
// Undoing back to snap0 restores both keys
assert.deepEqual(vals(defaultKeys(mixed, storedKeys(mixed, snap0)), mixed), ['g', '1', '2', '3', '4']);

// Swap two ways on the same DIP switch in one edit, then clear back to default
const snapDipSwap = applyKeyChanges(snap0, [
  { partId: 'dip', way: 0, ways: 4, key: '2' },
  { partId: 'dip', way: 1, ways: 4, key: '1' },
]);
assert.deepEqual(snapDipSwap.dip.keys, ['2', '1', null, null]);
const snapCleared = applyKeyChanges(snap2, [{ partId: 'dip', way: 1, ways: 4, key: null }]);
assert.equal('keys' in snapCleared.dip, false);

// Editing a shorter or longer stored "keys" list normalizes to the part's way count
const snapShort = applyKeyChanges({ dip: { keys: ['z'] } }, [{ partId: 'dip', way: 2, ways: 4, key: 'k' }]);
assert.deepEqual(snapShort.dip.keys, ['z', null, 'k', null]);
const snapLong = applyKeyChanges({ dip: { keys: ['a', 'b', 'c', 'd', 'e', 'f'] } }, [{ partId: 'dip', way: 2, ways: 4, key: 'k' }]);
assert.deepEqual(snapLong.dip.keys, ['a', 'b', 'k', 'd']);

console.log('keys ok');
