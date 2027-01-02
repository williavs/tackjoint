#!/usr/bin/env node
// Vendor Perfwright core, catalog, sim Rust sources, wasm, and legal notices.
// Modes:
//   --copy   --clone <dir> [--commit <sha>] [--wasm <path>] [--new-only]
//   --check  --clone <dir> [--commit <sha>] [--wasm <path>]
//   --test   --clone <dir> [--timeout <sec>] [--filter <substr>]
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpDir as makeTmp } from './tmp.ts';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const DEST = path.join(REPO_ROOT, 'src', 'third_party', 'perfwright');
const DEFAULT_CLONE = path.join(
  os.homedir(),
  'experiments/perfboard-studio-sandbox/spike-reuse/clones/perfwright-app',
);
const DEFAULT_WASM = path.join(
  os.homedir(),
  'experiments/perfboard-studio-sandbox/perfsim-build/perfsim.wasm',
);
const DEFAULT_COMMIT = '677d2c10fd369651ceafe4df4188b35abbe24e62';

function sha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseArgs(argv) {
  const out = {
    mode: null,
    clone: DEFAULT_CLONE,
    commit: DEFAULT_COMMIT,
    wasm: DEFAULT_WASM,
    timeout: 50,
    filter: null,
    newOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--copy' || a === '--check' || a === '--test') out.mode = a.slice(2);
    else if (a === '--clone') out.clone = path.resolve(argv[++i]);
    else if (a === '--commit') out.commit = argv[++i];
    else if (a === '--wasm') out.wasm = path.resolve(argv[++i]);
    else if (a === '--timeout') out.timeout = Number(argv[++i]);
    else if (a === '--filter') out.filter = argv[++i];
    else if (a === '--new-only') out.newOnly = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.mode) {
    throw new Error('Specify one of --copy, --check, or --test');
  }
  return out;
}

function verifyCommit(cloneDir, expected) {
  const head = execFileSync('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!head.startsWith(expected)) {
    throw new Error(`Clone HEAD ${head} does not match expected commit ${expected}`);
  }
  return head;
}

function collectManifest(cloneDir, wasmPath) {
  const entries = []; // { src, rel }

  // 1. All src/core/*.mjs
  const coreDir = path.join(cloneDir, 'src', 'core');
  for (const name of fs.readdirSync(coreDir).sort()) {
    if (!name.endsWith('.mjs')) continue;
    entries.push({ src: path.join(coreDir, name), rel: path.join('core', name) });
  }

  // 2. All src/catalog/*.json
  const catDir = path.join(cloneDir, 'src', 'catalog');
  for (const name of fs.readdirSync(catDir).sort()) {
    if (!name.endsWith('.json')) continue;
    entries.push({ src: path.join(catDir, name), rel: path.join('catalog', name) });
  }

  // 3. sim/ Rust source and Cargo files (exclude target/)
  const simDir = path.join(cloneDir, 'sim');
  for (const name of ['Cargo.toml', 'Cargo.lock']) {
    const p = path.join(simDir, name);
    if (fs.existsSync(p)) entries.push({ src: p, rel: path.join('sim', name) });
  }
  for (const sub of ['src', 'tests']) {
    const subDir = path.join(simDir, sub);
    if (!fs.existsSync(subDir)) continue;
    for (const name of fs.readdirSync(subDir).sort()) {
      const p = path.join(subDir, name);
      if (fs.statSync(p).isFile()) {
        entries.push({ src: p, rel: path.join('sim', sub, name) });
      }
    }
  }

  // 4. Legal notices
  for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    const p = path.join(cloneDir, name);
    if (fs.existsSync(p)) entries.push({ src: p, rel: name });
  }

  // 5. Compiled wasm (optional during check if wasmPath doesn't exist, required when present)
  if (wasmPath && fs.existsSync(wasmPath)) {
    entries.push({ src: wasmPath, rel: 'perfsim.wasm' });
  }

  return entries;
}

function listFiles(dir, base = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = base ? path.join(base, name) : name;
    if (fs.statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

function runCopy(opts) {
  const head = verifyCommit(opts.clone, opts.commit);
  const manifest = collectManifest(opts.clone, opts.wasm);
  let copied = 0;
  let skipped = 0;
  for (const item of manifest) {
    const dst = path.join(DEST, item.rel);
    if (opts.newOnly && fs.existsSync(dst)) {
      skipped++;
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(item.src, dst);
    if (sha256(item.src) !== sha256(dst)) {
      throw new Error(`Hash mismatch right after copy: ${item.rel}`);
    }
    copied++;
  }
  console.log(`vendor-perfwright copy ok: commit=${head.slice(0, 7)} files=${copied} skipped=${skipped}`);
}

function runCheck(opts) {
  const head = verifyCommit(opts.clone, opts.commit);
  const manifest = collectManifest(opts.clone, opts.wasm);
  const expectedSet = new Set(manifest.map(m => m.rel));
  const problems = [];

  for (const item of manifest) {
    const dst = path.join(DEST, item.rel);
    if (!fs.existsSync(dst)) {
      problems.push(`missing: ${item.rel}`);
      continue;
    }
    const hSrc = sha256(item.src);
    const hDst = sha256(dst);
    if (hSrc !== hDst) {
      problems.push(`hash mismatch: ${item.rel} (upstream=${hSrc.slice(0, 12)} local=${hDst.slice(0, 12)})`);
    }
  }

  // Check for unexpected extra files inside core/, catalog/, sim/
  for (const sub of ['core', 'catalog', 'sim']) {
    for (const rel of listFiles(path.join(DEST, sub), sub)) {
      if (!expectedSet.has(rel)) {
        problems.push(`extra file in ${sub}/: ${rel}`);
      }
    }
  }

  if (problems.length > 0) {
    console.error(`vendor-perfwright check FAILED (${problems.length} issue(s)):`);
    for (const p of problems) console.error('  -', p);
    process.exit(1);
  }
  console.log(`vendor-perfwright check ok: commit=${head.slice(0, 7)} verified=${manifest.length} files (all SHA-256 identical)`);
}

function copyDir(src, dst, filterFn = null) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (filterFn && !filterFn(s, entry)) continue;
    if (entry.isDirectory()) copyDir(s, d, filterFn);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function runTests(opts) {
  const head = verifyCommit(opts.clone, opts.commit);
  const tmp = makeTmp('pw-vendor-test-');

  // Assemble mirror in tmp using OUR vendored core/, catalog/, sim/, and perfsim.wasm
  copyDir(path.join(DEST, 'core'), path.join(tmp, 'src', 'core'));
  copyDir(path.join(DEST, 'catalog'), path.join(tmp, 'src', 'catalog'));
  copyDir(path.join(DEST, 'sim'), path.join(tmp, 'sim'));
  const wasmDst = path.join(tmp, 'sim', 'target', 'wasm32-unknown-unknown', 'release', 'perfsim.wasm');
  fs.mkdirSync(path.dirname(wasmDst), { recursive: true });
  fs.copyFileSync(path.join(DEST, 'perfsim.wasm'), wasmDst);

  // Copy catalog.txt if upstream has it (some catalog tests may read it)
  const catTxt = path.join(opts.clone, 'src', 'catalog', 'catalog.txt');
  if (fs.existsSync(catTxt)) fs.copyFileSync(catTxt, path.join(tmp, 'src', 'catalog', 'catalog.txt'));

  // Copy test harness & non-core files from clone so all tests resolve against tmp/src/core
  for (const sub of ['test', 'src/node', 'src/ui', 'src-tauri', 'scripts', 'bin', 'examples', 'firmware', 'docs', 'skills', 'assets']) {
    const s = path.join(opts.clone, sub);
    if (fs.existsSync(s)) copyDir(s, path.join(tmp, sub));
  }
  for (const file of ['package.json', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md']) {
    const s = path.join(opts.clone, file);
    if (fs.existsSync(s)) fs.copyFileSync(s, path.join(tmp, file));
  }

  // Symlink node_modules: prefer repo's node_modules if avr8js is installed, else clone's
  const repoAvr = path.join(REPO_ROOT, 'node_modules', 'avr8js');
  const nmSrc = fs.existsSync(repoAvr)
    ? path.join(REPO_ROOT, 'node_modules')
    : path.join(opts.clone, 'node_modules');
  fs.symlinkSync(nmSrc, path.join(tmp, 'node_modules'));

  let testFiles = fs
    .readdirSync(path.join(tmp, 'test'))
    .filter(f => f.endsWith('.test.mjs'))
    .sort();
  if (opts.filter) {
    testFiles = testFiles.filter(f => f.includes(opts.filter));
  }

  let filesPass = 0;
  let filesFail = 0;
  let filesTimeout = 0;
  let testsPass = 0;
  let testsFail = 0;
  const failures = [];
  const timeouts = [];
  const t0 = Date.now();

  for (const f of testFiles) {
    const res = spawnSync(process.execPath, ['--test', path.join('test', f)], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: opts.timeout * 1000,
    });
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const passedLine = out.match(/(\d+)\s+tests?\s+passed/);
    const failedLine = out.match(/(\d+)\s+tests?\s+failed/);
    const passM = passedLine || out.match(/(?:ℹ|#)\s*pass\s+(\d+)/);
    const failM = failedLine || out.match(/(?:ℹ|#)\s*fail\s+(\d+)/);
    if (passM) testsPass += Number(passM[1]);
    if (failM) testsFail += Number(failM[1]);

    if (res.error && res.error.code === 'ETIMEDOUT') {
      filesTimeout++;
      timeouts.push(f);
    } else if (res.status === 0) {
      filesPass++;
    } else {
      filesFail++;
      const tail = out.trim().split('\n').slice(-6).join(' | ');
      failures.push(`${f}: ${tail}`);
    }
  }

  const elapsedS = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `vendor-perfwright test: commit=${head.slice(0, 7)} files=${filesPass}/${testFiles.length} pass, ${filesFail} fail, ${filesTimeout} timeout (${opts.timeout}s) | cases=${testsPass} pass, ${testsFail} fail | ${elapsedS}s | tmp=${tmp}`,
  );
  if (timeouts.length) console.log(`  timeouts: ${timeouts.join(', ')}`);
  if (failures.length) {
    for (const msg of failures) console.error(`  FAIL: ${msg}`);
    process.exit(1);
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.mode === 'copy') runCopy(opts);
else if (opts.mode === 'check') runCheck(opts);
else if (opts.mode === 'test') runTests(opts);
