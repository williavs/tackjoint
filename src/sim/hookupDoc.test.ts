import assert from 'node:assert/strict';
import fs from 'node:fs';
import { toBoard } from '../core/project.ts';
import { complete } from '../third_party/perfwright/core/smart.mjs';
import { toSimDoc } from './doc.ts';
import { toHookupDoc } from './hookupDoc.ts';
import { loadCatalogNode } from './nodeLoad.ts';

const cat = loadCatalogNode();
const load = (slug: string) => {
  const p = JSON.parse(fs.readFileSync(new URL(`../../public/examples/${slug}/${slug}.perfboard.json`, import.meta.url), 'utf8'));
  return { board: { ...toBoard(p), nets: {} }, layout: { placed: p.layout.placed, wires: [] } }; // placed, nothing wired yet
};

// message marquee: two four-leg buttons on a Pico
const mm = load('message-marquee'), sim = toSimDoc(mm.board, mm.layout, cat), hk = toHookupDoc(mm.board, mm.layout, cat);
const msg = sim.partIdToRef.msg;
assert.ok(sim.doc.nets.some(n => n.pins.every(p => p.startsWith(msg + '.'))), 'toSimDoc keeps the joined legs as a net');
assert.ok(!hk.doc.nets.some(n => n.pins.every(p => p.startsWith(msg + '.'))), 'the hook-up document drops it');
assert.deepEqual(toSimDoc(mm.board, mm.layout, cat).doc, sim.doc, 'toSimDoc is untouched');
const done = complete(hk.doc, hk.cat, msg).doc;
assert.ok(done.nets.some(n => n.pins.includes(msg + '.1') && n.pins.some(p => p.startsWith(sim.partIdToRef.u1 + '.'))), 'complete() wires the button');

// pocket arcade: an ESP32-S3 SuperMini (18 pins) placed, matched to Perfwright's 44-pin DevKitC-1; off-board parts on leads
const pa = load('pocket-arcade'), ph = toHookupDoc(pa.board, pa.layout, cat);
assert.equal(ph.cat.get('esp32-s3-devkitc-1')!.pins.length, Object.keys(ph.parts.u1.pinMap).length);
assert.equal(ph.cat.get('esp32-s3-devkitc-1')!.g.pins.length, ph.cat.get('esp32-s3-devkitc-1')!.pins.length);
assert.equal(cat.get('esp32-s3-devkitc-1')!.pins.length, 44, 'the shared catalogue is not changed');
const off = ph.doc.parts.filter(p => p.onCase);
assert.ok(off.length > 0);
for (const p of off) assert.equal(Object.keys(p.leads ?? {}).length, ph.cat.get(p.id)!.pins.length, `${p.ref} shows every pin`);
console.log('hookupDoc ok');
