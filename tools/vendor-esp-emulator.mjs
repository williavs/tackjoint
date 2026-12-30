#!/usr/bin/env node
// Verify (or copy) vendored Espressif esp-emulator v1.6.0 WASM files under src/third_party/esp_emulator/.
// Modes:
//   --check [--src <esp-emu-www-dir>]
//   --copy  [--src <esp-emu-www-dir>]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const DEST = path.join(REPO_ROOT, 'src', 'third_party', 'esp_emulator');
const DEFAULT_SRC = path.join(
  os.homedir(),
  'experiments/perfboard-studio-sandbox/spike-emulate/wasm/esp-emu-1.6.0-wasm/www',
);

const MANIFEST = [
  {
    local: 'esp_emu.js',
    upstream: 'pkg/esp_emu.js',
    sha256: 'dc5a37b2d5f5027619569488dc2e38ffd68e0f20a80fd2ffce4c3cec1f1f6f2f',
  },
  {
    local: 'esp_emu_bg.wasm',
    upstream: 'pkg/esp_emu_bg.wasm',
    sha256: 'a254c096b60098d23ca346f16eb87f1896b5b33eb557957eb4c6d0187e47d4d5',
  },
  {
    local: 'esp_cosim_pb.js',
    upstream: 'vendor/esp_cosim_pb.js',
    sha256: '6fab7ee16cb1c3e6d4333fcf127f632a4f3a32f8423e73c3d94a61933e595d24',
  },
  {
    local: 'LICENSE',
    upstream: 'pkg/LICENSE',
    sha256: '2479c504896f5ab5ec061a0faf44ddb18411694ec69bb6294c01cc0d619db3ed',
  },
];

function sha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseArgs(argv) {
  const out = { mode: null, src: DEFAULT_SRC };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '--copy') out.mode = a.slice(2);
    else if (a === '--src') out.src = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.mode) throw new Error('Specify --check or --copy');
  return out;
}

function runCopy(opts) {
  fs.mkdirSync(DEST, { recursive: true });
  for (const item of MANIFEST) {
    const src = path.join(opts.src, item.upstream);
    const dst = path.join(DEST, item.local);
    if (!fs.existsSync(src)) throw new Error(`Missing upstream file: ${src}`);
    fs.copyFileSync(src, dst);
    const got = sha256(dst);
    if (got !== item.sha256) {
      throw new Error(`Hash mismatch after copy for ${item.local}: expected ${item.sha256}, got ${got}`);
    }
  }
  console.log(`vendor-esp-emulator copy ok: v1.6.0 files=${MANIFEST.length}`);
}

function runCheck(opts) {
  const problems = [];
  const hasUpstream = fs.existsSync(opts.src);

  for (const item of MANIFEST) {
    const dst = path.join(DEST, item.local);
    if (!fs.existsSync(dst)) {
      problems.push(`missing: ${item.local}`);
      continue;
    }
    const hDst = sha256(dst);
    if (hDst !== item.sha256) {
      problems.push(`hash mismatch: ${item.local} (expected=${item.sha256.slice(0, 12)} local=${hDst.slice(0, 12)})`);
    }
    if (hasUpstream) {
      const src = path.join(opts.src, item.upstream);
      if (fs.existsSync(src)) {
        const hSrc = sha256(src);
        if (hSrc !== hDst) {
          problems.push(`upstream mismatch: ${item.local} (upstream=${hSrc.slice(0, 12)} local=${hDst.slice(0, 12)})`);
        }
      }
    }
  }

  if (problems.length > 0) {
    console.error(`vendor-esp-emulator check FAILED (${problems.length} issue(s)):`);
    for (const p of problems) console.error('  -', p);
    process.exit(1);
  }
  console.log(
    `vendor-esp-emulator check ok: v1.6.0 verified=${MANIFEST.length} files (all SHA-256 identical${hasUpstream ? ', matched upstream' : ''})`,
  );
}

const opts = parseArgs(process.argv.slice(2));
if (opts.mode === 'copy') runCopy(opts);
else runCheck(opts);
