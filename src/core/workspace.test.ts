import assert from 'node:assert/strict';
import { createProject, makeBoardGeom } from './project.ts';
import {
  DEFAULT_STORAGE_CONFIG,
  WORKSPACE_FORMAT,
  boardSyncFileName,
  mergeWorkspaceBoards,
  normalizeStorageConfig,
  parseWorkspaceBundle,
  validateEndpointUrl,
} from './workspace.ts';
import {
  listStoredBoards,
  mirrorDelete,
  mirrorProjectNow,
  saveProject,
  saveStorageConfig,
  setMirrorErrorHandler,
  syncWithEndpoint,
  syncWithFolder,
} from '../store.ts';

// 0. Default prettyJson is false so browser storage is not inflated
assert.equal(DEFAULT_STORAGE_CONFIG.prettyJson, false);
assert.equal(normalizeStorageConfig(null).prettyJson, false);
assert.equal(normalizeStorageConfig({}).prettyJson, false);

// 1. Endpoint URL validation: HTTPS public ok, HTTP localhost/private network ok, HTTP public & embedded creds rejected
assert.deepEqual(validateEndpointUrl('https://store.example.com/boards/'), { ok: true, url: 'https://store.example.com/boards' });
assert.deepEqual(validateEndpointUrl('http://localhost:8787/api'), { ok: true, url: 'http://localhost:8787/api' });
assert.deepEqual(validateEndpointUrl('http://100.64.1.2:4010/json/'), { ok: true, url: 'http://100.64.1.2:4010/json' });
assert.deepEqual(validateEndpointUrl('http://nas:4010/pb'), { ok: true, url: 'http://nas:4010/pb' });
const pubRes = validateEndpointUrl('http://public.example.com/pb');
assert.equal(pubRes.ok, false);
if (!pubRes.ok) {
  assert.match(pubRes.error, /private network/i);
}
assert.equal(validateEndpointUrl('https://user:pass@store.example.com/pb').ok, false);
assert.equal(validateEndpointUrl('javascript:alert(1)').ok, false);

// 2. Sync file names are deterministic and safe
const pA = createProject({ id: 'b_abc123', name: 'Synth Workstation / Rev 2!', board: makeBoardGeom(14, 20), updated: '2026-12-29T01:00:00.000Z' });
assert.equal(boardSyncFileName(pA), 'synth-workstation-rev-2--b_abc123.perfboard.json');

// 3. Workspace bundle validation and timestamp-aware merge
const pB = createProject({ id: 'b_def456', name: 'Weather Clock', board: makeBoardGeom(18, 24), updated: '2026-12-29T02:00:00.000Z' });
const parsed = parseWorkspaceBundle({
  format: WORKSPACE_FORMAT,
  v: 1,
  exported: '2026-12-29T03:00:00.000Z',
  boards: [pA, pB],
  steps: { b_abc123: { sig: 'u1,w1', i: 2 } },
});
assert.equal(parsed.ok, true);
if (parsed.ok) {
  assert.equal(parsed.bundle.boards.length, 2);
  assert.deepEqual(parsed.bundle.steps, { b_abc123: { sig: 'u1,w1', i: 2 } });
}

assert.equal(parseWorkspaceBundle({ format: 'wrong', v: 1, boards: [] }).ok, false);
assert.equal(parseWorkspaceBundle({ format: WORKSPACE_FORMAT, v: 1, boards: [{ bad: true }] }).ok, false);

// Merge keeps newer local boards, updates older local boards, and adds new IDs
const pANewer = { ...pA, name: 'Synth v3', updated: '2026-12-29T04:00:00.000Z' };
const pBOlder = { ...pB, name: 'Old Clock', updated: '2026-12-29T01:00:00.000Z' };
const pCNew = createProject({ id: 'b_new789', name: 'Arcade', board: makeBoardGeom(26, 31), updated: '2026-12-29T03:30:00.000Z' });

const m = mergeWorkspaceBoards([pA, pB], [pANewer, pBOlder, pCNew]);
assert.equal(m.added, 1);
assert.equal(m.updated, 1);
assert.equal(m.skipped, 1);
assert.equal(m.conflicts, 0);
assert.deepEqual(m.toSave.map(x => x.id), ['b_abc123', 'b_new789']);
assert.equal(m.toSave[0].name, 'Synth v3');

// Equal or missing timestamps: identical content -> nothing saved; differing content -> conflict keeps BOTH
const mEqSame = mergeWorkspaceBoards([pA], [{ ...pA }], { conflictSource: 'folder' });
assert.equal(mEqSame.conflicts, 0);
assert.equal(mEqSame.toSave.length, 0);

const mMissingSame = mergeWorkspaceBoards([{ ...pA, updated: '' }], [{ ...pA, updated: '' }], { conflictSource: 'server' });
assert.equal(mMissingSame.conflicts, 0);
assert.equal(mMissingSame.toSave.length, 0);

const mEqDiff = mergeWorkspaceBoards([pA], [{ ...pA, name: 'Remote Edit' }], { conflictSource: 'server' });
assert.equal(mEqDiff.conflicts, 1);
assert.equal(mEqDiff.toSave.length, 1);
assert.notEqual(mEqDiff.toSave[0].id, pA.id);
assert.equal(mEqDiff.toSave[0].name, 'Remote Edit (from server)');

const mMissingDiff = mergeWorkspaceBoards([{ ...pA, updated: '' }], [{ ...pA, name: 'Folder Edit', updated: '' }], { conflictSource: 'folder' });
assert.equal(mMissingDiff.conflicts, 1);
assert.equal(mMissingDiff.toSave[0].name, 'Folder Edit (from folder)');

// Config normalization strips bad modes
assert.deepEqual(normalizeStorageConfig({ mode: 'bogus', prettyJson: false }), { v: 1, mode: 'browser', prettyJson: false });

// 4. syncWithEndpoint & syncWithFolder non-destructive import, equal-timestamp skip, conflict copies, and mirror errors
const lsMap = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  get length() { return lsMap.size; },
  key: (i: number) => [...lsMap.keys()][i] ?? null,
  getItem: (k: string) => lsMap.get(k) ?? null,
  setItem: (k: string, v: string) => { lsMap.set(k, v); },
  removeItem: (k: string) => { lsMap.delete(k); },
  clear: () => { lsMap.clear(); },
};

const mkFakeDir = (initial: Record<string, string>, opts?: { failWrite?: boolean; failDelete?: boolean }) => {
  const files = new Map<string, string>(Object.entries(initial));
  const writes: string[] = [];
  const deletes: string[] = [];
  const dir = {
    name: 'mock-dir',
    queryPermission: async () => 'granted' as PermissionState,
    async *entries() {
      for (const [name, content] of files.entries()) {
        yield [name, { kind: 'file', getFile: async () => ({ text: async () => content }) }] as unknown as [string, FileSystemHandle];
      }
    },
    getFileHandle: async (name: string) => ({
      createWritable: async () => ({
        write: async (txt: string) => {
          if (opts?.failWrite) throw new Error('disk full');
          writes.push(name);
          files.set(name, txt);
        },
        close: async () => {},
      }),
    }),
    removeEntry: async (name: string) => {
      if (opts?.failDelete) throw new Error('permission denied');
      deletes.push(name);
      files.delete(name);
    },
  };
  return { dir: dir as unknown as FileSystemDirectoryHandle, files, writes, deletes };
};

// 4a. syncWithFolder: keeps folder-only board, skips equal-timestamp identical, keeps both on conflict
{
  lsMap.clear();
  const locOnly = createProject({ id: 'b_loc', name: 'Local', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const sharedSame = createProject({ id: 'b_same', name: 'Same', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const sharedConfLoc = createProject({ id: 'b_conf', name: 'Mine', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const sharedConfRem = createProject({ id: 'b_conf', name: 'Theirs', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const dirOnly = createProject({ id: 'b_dironly', name: 'FromDisk', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });

  saveProject(locOnly); saveProject(sharedSame); saveProject(sharedConfLoc);
  const { dir, files, writes, deletes } = mkFakeDir({
    [boardSyncFileName(sharedSame)]: JSON.stringify(sharedSame),
    [boardSyncFileName(sharedConfRem)]: JSON.stringify(sharedConfRem),
    [boardSyncFileName(dirOnly)]: JSON.stringify(dirOnly),
  });
  const res = await syncWithFolder(dir);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.added, 1);
    assert.equal(res.conflicts, 1);
    assert.ok(!writes.some(n => n.includes('b_same')), 'identical equal-timestamp board must not be overwritten in folder');
    assert.ok(!writes.some(n => n.includes('b_dironly')), 'folder-only board must not be needlessly overwritten');
    assert.equal(deletes.filter(n => n.includes('b_dironly')).length, 0, 'folder-only board must never be deleted');
  }
  const stored = listStoredBoards().filter(e => e.kind === 'project').map(e => e.project);
  assert.ok(stored.some(p => p.id === 'b_dironly'), 'folder-only board must be imported locally');
  assert.ok(stored.some(p => p.id === 'b_conf' && p.name === 'Mine'), 'local board kept on conflict');
  assert.ok(stored.some(p => p.id !== 'b_conf' && p.name === 'Theirs (from folder)'), 'incoming conflict imported as "(from folder)" copy');
  assert.ok([...files.keys()].some(n => n.includes('b_dironly')), 'folder-only file still present in folder');
}

// 4b. syncWithEndpoint: never deletes server-only board, index includes it, skips identical equal-timestamp, conflict copy named "(from server)"
{
  lsMap.clear();
  const locOnly = createProject({ id: 'b_loc2', name: 'Loc2', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const sharedSame = createProject({ id: 'b_same2', name: 'Same2', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const confLoc = createProject({ id: 'b_conf2', name: 'LocalVer', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const confRem = createProject({ id: 'b_conf2', name: 'ServerVer', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });
  const srvOnly = createProject({ id: 'b_srvonly', name: 'OnlyServer', board: makeBoardGeom(10, 10), updated: '2026-12-29T01:00:00.000Z' });

  saveStorageConfig({ v: 1, mode: 'endpoint', prettyJson: false, endpointUrl: 'http://localhost:8787/boards' });
  saveProject(locOnly); saveProject(sharedSame); saveProject(confLoc);

  const remote = new Map<string, string>([
    ['index.json', JSON.stringify({ ids: ['b_same2', 'b_conf2', 'b_srvonly'] })],
    ['b_same2.perfboard.json', JSON.stringify(sharedSame)],
    ['b_conf2.perfboard.json', JSON.stringify(confRem)],
    ['b_srvonly.perfboard.json', JSON.stringify(srvOnly)],
  ]);
  const puts: string[] = [], dels: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const key = url.slice(url.lastIndexOf('/') + 1);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const val = remote.get(key);
      return new Response(val ?? 'not found', { status: val ? 200 : 404 });
    }
    if (method === 'PUT') {
      puts.push(key);
      remote.set(key, String(init?.body ?? ''));
      return new Response('ok', { status: 200 });
    }
    if (method === 'DELETE') {
      dels.push(key);
      remote.delete(key);
      return new Response('ok', { status: 200 });
    }
    return new Response('bad', { status: 405 });
  }) as typeof fetch;

  try {
    const res = await syncWithEndpoint();
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.added, 1);
      assert.equal(res.conflicts, 1);
    }
    assert.equal(dels.length, 0, 'syncWithEndpoint must never DELETE server-only boards');
    assert.ok(!puts.includes('b_same2.perfboard.json'), 'identical equal-timestamp board must not be overwritten on server');
    assert.ok(!puts.includes('b_srvonly.perfboard.json'), 'server-only board must not be needlessly overwritten');
    const writtenIdx = JSON.parse(remote.get('index.json')!) as { ids: string[] };
    assert.ok(writtenIdx.ids.includes('b_srvonly'), 'written index.json must include server-only board');
    assert.ok(writtenIdx.ids.includes('b_loc2'), 'written index.json must include local-only board');
    const stored = listStoredBoards().filter(e => e.kind === 'project').map(e => e.project);
    assert.ok(stored.some(p => p.id === 'b_srvonly'), 'server-only board imported locally');
    assert.ok(stored.some(p => p.id === 'b_conf2' && p.name === 'LocalVer'), 'local kept on server conflict');
    assert.ok(stored.some(p => p.id !== 'b_conf2' && p.name === 'ServerVer (from server)'), 'server conflict kept as "(from server)" copy');

    // Second sync immediately after: 0 writes, 0 conflicts, 0 index PUTs
    puts.length = 0;
    const res2 = await syncWithEndpoint();
    assert.equal(res2.ok, true);
    if (res2.ok) { assert.equal(res2.written, 0); assert.equal(res2.conflicts, 0); }
    assert.equal(puts.length, 0, 'second sync with identical boards must not overwrite anything');
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 4c. Failed mirror save & delete report errors through setMirrorErrorHandler (never silent)
{
  const errs: string[] = [];
  setMirrorErrorHandler(msg => errs.push(msg));
  const origFetch = globalThis.fetch;
  try {
    // Endpoint failures (HTTP 500)
    saveStorageConfig({ v: 1, mode: 'endpoint', prettyJson: false, endpointUrl: 'http://localhost:8787/boards' });
    globalThis.fetch = (async () => new Response('err', { status: 500 })) as typeof fetch;
    await mirrorProjectNow(pA);
    assert.ok(errs.some(e => /Could not save board on the server/i.test(e)), `expected save error, got ${JSON.stringify(errs)}`);
    errs.length = 0;
    await mirrorDelete(pA.id);
    assert.ok(errs.some(e => /Could not delete board from the server/i.test(e)), `expected delete error, got ${JSON.stringify(errs)}`);

    // Folder failures (throwing handle)
    saveStorageConfig({ v: 1, mode: 'folder', prettyJson: false, folderName: 'mock-dir' });
    errs.length = 0;
    const badSave = mkFakeDir({}, { failWrite: true });
    await mirrorProjectNow(pA, badSave.dir);
    assert.ok(errs.some(e => /Could not save board to the linked folder/i.test(e)), `expected folder save error, got ${JSON.stringify(errs)}`);
    errs.length = 0;
    const badDel = mkFakeDir({ [boardSyncFileName(pA)]: JSON.stringify(pA) }, { failDelete: true });
    await mirrorDelete(pA.id, badDel.dir);
    assert.ok(errs.some(e => /Could not delete board from the linked folder/i.test(e)), `expected folder delete error, got ${JSON.stringify(errs)}`);
  } finally {
    globalThis.fetch = origFetch;
    setMirrorErrorHandler(null);
  }
}

console.log('workspace.test.ts ok');
