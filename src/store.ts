import { analyze } from './core/access.ts';
import { type Project, type ProjectCode, cloneProjectCode, createProject, exportProject, repairDuplicateNetPins, stripEmbeddedFirmware, toBoard, validateProject, validateProjectCode } from './core/project.ts';
import type { Board, Layout, Side } from './core/types.ts';
import {
  type SavedStepState,
  type StorageConfig,
  WORKSPACE_FORMAT,
  type WorkspaceBundle,
  boardContentSig,
  boardSyncFileName,
  mergeWorkspaceBoards,
  normalizeStorageConfig,
  parseWorkspaceBundle,
  validateEndpointUrl,
} from './core/workspace.ts';
import { deleteFirmwareFiles, loadFirmwareFiles, prevFirmwareKey, saveFirmwareFiles } from './sim/firmwareDrop.ts';

export const STORAGE_PREFIX = 'perfboard3d:';
export const STORAGE_CONFIG_KEY = `${STORAGE_PREFIX}storage-config`;
export const INDEX_KEY = `${STORAGE_PREFIX}projects`;
export const PROJECT_PREFIX = `${STORAGE_PREFIX}project:`;
export const SAMPLE_BOARD_NAME = 'curator-radio';
export const SAMPLE_LABEL = 'Sample radio';
export const SAMPLE_LAYOUT_KEY = `${STORAGE_PREFIX}${SAMPLE_BOARD_NAME}:2`;
export const SAMPLE_STEP_KEY = `${STORAGE_PREFIX}${SAMPLE_BOARD_NAME}:step`;

export const projectKey = (id: string) => `${PROJECT_PREFIX}${id}`;
export const projectStepKey = (id: string) => `${PROJECT_PREFIX}${id}:step`;
export const projectPhotoKey = (id: string, face: Side) => `${PROJECT_PREFIX}${id}:photo:${face}`;
export const sampleLayoutKey = (board: Board) => STORAGE_PREFIX + board.name + (board.rev ? ':' + board.rev : '');
export const sampleStepKey = (board: Board) => `${STORAGE_PREFIX}${board.name}:step`;
export const sampleCaseKey = (board: Board) => `${STORAGE_PREFIX}${board.name}:case`;
export const sampleCodeKey = (board: Board, prev = false) => `${STORAGE_PREFIX}${board.name}:${prev ? 'codePrev' : 'code'}`;
export const samplePhotoKey = (board: Board, face: Side) => `${STORAGE_PREFIX}${board.name}:photo:${face}`;

export type LastOpened =
  | { kind: 'project'; id: string }
  | { kind: 'sample'; name: string };

interface StoreIndex {
  ids: string[];
  last?: LastOpened;
  sampleOpened?: boolean;
  sampleUpdated?: string;
  sampleSummary?: string;
}

export type StoredBoardEntry =
  | { kind: 'project'; id: string; project: Project; summary: string; updated: string }
  | { kind: 'sample'; name: string; label: string; summary: string; updated: string }
  | { kind: 'corrupt'; id: string; raw: string; updated: string };

let autosavePaused = false;
export const isAutosavePaused = () => autosavePaused;
export function pauseAutosave() { autosavePaused = true; }

function safeGet(key: string): string | null {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

function safeSet(key: string, value: string): boolean {
  try { localStorage.setItem(key, value); return true; }
  catch { return false; }
}

function safeRemove(key: string) {
  try { localStorage.removeItem(key); }
  catch { /* ignore */ }
}

function readIndex(): StoreIndex {
  const raw = safeGet(INDEX_KEY);
  if (!raw) return { ids: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<StoreIndex>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ids: [] };
    const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    const out: StoreIndex = { ids: [...new Set(ids)] };
    if (parsed.last && typeof parsed.last === 'object') {
      if (parsed.last.kind === 'project' && typeof parsed.last.id === 'string') out.last = { kind: 'project', id: parsed.last.id };
      else if (parsed.last.kind === 'sample' && typeof parsed.last.name === 'string') out.last = { kind: 'sample', name: parsed.last.name };
    }
    if (parsed.sampleOpened === true) out.sampleOpened = true;
    if (typeof parsed.sampleUpdated === 'string') out.sampleUpdated = parsed.sampleUpdated;
    if (typeof parsed.sampleSummary === 'string') out.sampleSummary = parsed.sampleSummary;
    return out;
  } catch {
    return { ids: [] };
  }
}

function writeIndex(idx: StoreIndex): boolean {
  return safeSet(INDEX_KEY, JSON.stringify(idx));
}

export function generateProjectId(): string {
  const existing = new Set(collectProjectIds(readIndex()));
  for (let attempt = 0; attempt < 20; attempt++) {
    let rand = '';
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      rand = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    } else {
      rand = Math.random().toString(36).slice(2, 12);
    }
    const id = `b_${rand}`;
    if (!existing.has(id)) return id;
  }
  return `b_${Date.now().toString(36)}`;
}

function collectProjectIds(idx: StoreIndex): string[] {
  const ids = new Set<string>(idx.ids);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PROJECT_PREFIX)) continue;
      const rest = k.slice(PROJECT_PREFIX.length);
      if (!rest || rest.includes(':')) continue;
      ids.add(rest);
    }
  } catch { /* ignore */ }
  return [...ids];
}

export function hasLegacySampleData(): boolean {
  return (
    safeGet(SAMPLE_LAYOUT_KEY) !== null ||
    safeGet(SAMPLE_STEP_KEY) !== null ||
    safeGet(`${STORAGE_PREFIX}${SAMPLE_BOARD_NAME}:photo:front`) !== null ||
    safeGet(`${STORAGE_PREFIX}${SAMPLE_BOARD_NAME}:photo:back`) !== null
  );
}

export function isSampleOpened(): boolean {
  return Boolean(readIndex().sampleOpened) || hasLegacySampleData();
}

export function markSampleOpened(summary?: string) {
  const idx = readIndex();
  idx.sampleOpened = true;
  idx.sampleUpdated = new Date().toISOString();
  if (summary !== undefined) idx.sampleSummary = summary;
  writeIndex(idx);
}

export function updateSampleSummary(summary: string) {
  const idx = readIndex();
  idx.sampleOpened = true;
  idx.sampleUpdated = new Date().toISOString();
  idx.sampleSummary = summary;
  writeIndex(idx);
}

export function getLastOpened(): LastOpened | null {
  const idx = readIndex();
  if (idx.last) return idx.last;
  if (hasLegacySampleData()) return { kind: 'sample', name: SAMPLE_BOARD_NAME };
  return null;
}

export function setLastOpened(last: LastOpened | null) {
  const idx = readIndex();
  if (last) idx.last = last;
  else delete idx.last;
  writeIndex(idx);
}

function readSavedBuildStep(stepStorageKey: string, sig: string): number {
  const raw = safeGet(stepStorageKey);
  if (!raw) return -1;
  try {
    const parsed = JSON.parse(raw) as { sig?: unknown; i?: unknown };
    if (parsed && parsed.sig === sig && typeof parsed.i === 'number' && Number.isInteger(parsed.i)) {
      return parsed.i;
    }
  } catch { /* ignore */ }
  return -1;
}

export function summarizeBoardState(board: Board, layout: Layout, stepStorageKey: string): string {
  const allParts = Object.values(board.parts);
  const onboardIds = Object.entries(board.parts).filter(([, p]) => p.kind === 'onboard').map(([id]) => id);
  const wires = layout.wires ?? [];
  if (allParts.length === 0 && wires.length === 0) return 'Empty';

  const placedCount = onboardIds.filter(id => Boolean(layout.placed[id])).length;
  try {
    const a = analyze(board, layout);
    const totalSteps = a.order.steps.length;
    if (totalSteps > 0) {
      const sig = a.order.steps.map(s => s.id).join();
      const savedIdx = readSavedBuildStep(stepStorageKey, sig);
      if (savedIdx >= 0) {
        const shown = Math.min(totalSteps, savedIdx + 1);
        return `Build ${shown}/${totalSteps}`;
      }
    }
    if (onboardIds.length > 0 && placedCount < onboardIds.length) {
      return `Place ${placedCount}/${onboardIds.length}`;
    }
    const totalNets = a.netStatus.length;
    if (totalNets > 0) {
      const okNets = a.netStatus.filter(n => n.state === 'ok').length;
      if (okNets < totalNets) return `Wire ${okNets}/${totalNets}`;
      const errs = a.problems.filter(p => p.level === 'error').length;
      return errs > 0 ? `Check ${errs}` : 'Ready';
    }
    if (wires.length > 0) return `${wires.length} ${wires.length === 1 ? 'wire' : 'wires'}`;
    return onboardIds.length > 0 ? `Place ${placedCount}/${onboardIds.length}` : `${allParts.length} ${allParts.length === 1 ? 'part' : 'parts'}`;
  } catch {
    if (onboardIds.length > 0) return `Place ${placedCount}/${onboardIds.length}`;
    return wires.length > 0 ? `${wires.length} ${wires.length === 1 ? 'wire' : 'wires'}` : 'Empty';
  }
}

export function loadProject(id: string): { ok: true; project: Project; notice?: string } | { ok: false; corrupt: boolean; raw?: string } {
  const raw = safeGet(projectKey(id));
  if (raw === null) return { ok: false, corrupt: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, corrupt: true, raw };
  }
  const err = validateProject(parsed);
  if (err) {
    const repaired = repairDuplicateNetPins(parsed);
    if (repaired) {
      saveProject(repaired.project);
      return { ok: true, project: repaired.project, notice: repaired.notice };
    }
    return { ok: false, corrupt: true, raw };
  }
  return { ok: true, project: parsed as Project };
}

let suppressMirror = false;

export function saveProject(project: Project): boolean {
  if (autosavePaused) return true;
  const toSave: Project = { ...project, updated: project.updated || new Date().toISOString() };
  const cfg = getStorageConfig();
  const text = cfg.prettyJson ? JSON.stringify(toSave, null, 2) : JSON.stringify(toSave);
  const ok = safeSet(projectKey(toSave.id), text);
  if (!ok) return false;
  const idx = readIndex();
  if (!idx.ids.includes(toSave.id)) idx.ids.push(toSave.id);
  writeIndex(idx);
  if (!suppressMirror) scheduleMirrorSave(toSave);
  return true;
}

export function deleteProject(id: string) {
  safeRemove(projectKey(id));
  safeRemove(projectStepKey(id));
  safeRemove(projectPhotoKey(id, 'front'));
  safeRemove(projectPhotoKey(id, 'back'));
  deleteFirmwareFiles(`project:${id}`);
  deleteFirmwareFiles(prevFirmwareKey(`project:${id}`));
  const idx = readIndex();
  idx.ids = idx.ids.filter(x => x !== id);
  if (idx.last?.kind === 'project' && idx.last.id === id) delete idx.last;
  writeIndex(idx);
  if (!suppressMirror) void mirrorDelete(id);
}

export function renameProject(id: string, nextName: string): Project | null {
  const loaded = loadProject(id);
  if (!loaded.ok) return null;
  const trimmed = nextName.trim();
  if (!trimmed) return null;
  const updated: Project = { ...loaded.project, name: trimmed, updated: new Date().toISOString() };
  if (!saveProject(updated)) return null;
  return updated;
}

export function copyProject(source: Project): Project | null {
  const id = generateProjectId();
  const srcTime = Date.parse(source.updated) || 0;
  const copy = createProject({
    id,
    name: `${source.name} copy`.slice(0, 120),
    board: source.board,
    parts: source.parts,
    nets: source.nets,
    layout: source.layout,
    ...(source.case !== undefined ? { case: source.case } : {}),
    ...(source.code !== undefined ? { code: source.code } : {}),
    ...(source.codePrev !== undefined && !source.codePrev.firmware ? { codePrev: source.codePrev } : {}),
    updated: new Date(Math.max(Date.now(), srcTime + 1)).toISOString(),
  });
  if (!saveProject(copy)) return null;
  return copy;
}

export async function exportProjectText(project: Project, fwStorageKey?: string): Promise<string> {
  const fw = project.code?.firmware ? await loadFirmwareFiles(fwStorageKey ?? `project:${project.id}`) : null;
  return JSON.stringify(exportProject(project, fw), null, 2);
}

export async function importProjectObject(parsed: unknown): Promise<{ ok: true; project: Project } | { ok: false; error: string }> {
  const err = validateProject(parsed);
  if (err) return { ok: false, error: err };
  const { project: src, files } = stripEmbeddedFirmware(parsed as Project);
  const fresh = createProject({
    id: generateProjectId(),
    name: src.name,
    board: src.board,
    parts: src.parts,
    nets: src.nets,
    layout: src.layout,
    ...(src.case !== undefined ? { case: src.case } : {}),
    ...(src.code !== undefined ? { code: src.code } : {}),
    ...(src.codePrev !== undefined && !src.codePrev.firmware ? { codePrev: src.codePrev } : {}),
    updated: new Date().toISOString(),
  });
  if (!saveProject(fresh)) return { ok: false, error: 'This board could not be saved. Save it to a file.' };
  if (files) await saveFirmwareFiles(`project:${fresh.id}`, files);
  return { ok: true, project: fresh };
}

export function listStoredBoards(): StoredBoardEntry[] {
  const idx = readIndex();
  const ids = collectProjectIds(idx);
  const out: StoredBoardEntry[] = [];

  for (const id of ids) {
    const raw = safeGet(projectKey(id));
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      out.push({ kind: 'corrupt', id, raw, updated: '' });
      continue;
    }
    let project: Project;
    if (validateProject(parsed) !== null) {
      const repaired = repairDuplicateNetPins(parsed);
      if (!repaired) {
        out.push({ kind: 'corrupt', id, raw, updated: '' });
        continue;
      }
      project = repaired.project;
    } else {
      project = parsed as Project;
    }
    const summary = summarizeBoardState(toBoard(project), project.layout, projectStepKey(id));
    out.push({ kind: 'project', id: project.id, project, summary, updated: project.updated });
  }

  if (isSampleOpened()) {
    out.push({
      kind: 'sample',
      name: SAMPLE_BOARD_NAME,
      label: SAMPLE_LABEL,
      summary: idx.sampleSummary ?? 'Saved',
      updated: idx.sampleUpdated ?? '1970-01-01T00:00:00.000Z',
    });
  }

  out.sort((a, b) => {
    // Corrupt projects go after healthy boards (or sorted by date)
    if (a.kind === 'corrupt' && b.kind !== 'corrupt') return 1;
    if (a.kind !== 'corrupt' && b.kind === 'corrupt') return -1;
    const ta = Date.parse(a.updated) || 0;
    const tb = Date.parse(b.updated) || 0;
    return tb - ta;
  });

  return out;
}

export function watchBoardStorage(storageKey: string, onExternalChange: () => void): () => void {
  const handler = (e: StorageEvent) => {
    if (e.storageArea && e.storageArea !== localStorage) return;
    if (e.key === null || e.key === storageKey) {
      autosavePaused = true;
      onExternalChange();
    }
  };
  window.addEventListener('storage', handler);
  return () => window.removeEventListener('storage', handler);
}

export function loadSampleCode(board: Board, prev = false): ProjectCode | null {
  const raw = safeGet(sampleCodeKey(board, prev));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (validateProjectCode(parsed) === null) return parsed as ProjectCode;
  } catch { /* ignore */ }
  return null;
}

export function saveSampleCode(board: Board, code: ProjectCode | null, prev = false): boolean {
  if (autosavePaused) return true;
  const fwKey = prev ? prevFirmwareKey(`sample:${board.name}`) : `sample:${board.name}`;
  if (!code) {
    safeRemove(sampleCodeKey(board, prev));
    deleteFirmwareFiles(fwKey);
    return true;
  }
  if (validateProjectCode(code) !== null) return false;
  if (!code.firmware) deleteFirmwareFiles(fwKey);
  return safeSet(sampleCodeKey(board, prev), JSON.stringify(cloneProjectCode(code)));
}

export function safeFileName(name: string): string {
  const clean = name.trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').replace(/\s+/g, ' ').trim();
  return clean || 'board';
}

export function getStorageConfig(): StorageConfig {
  const raw = safeGet(STORAGE_CONFIG_KEY);
  if (!raw) return normalizeStorageConfig(null);
  try { return normalizeStorageConfig(JSON.parse(raw)); }
  catch { return normalizeStorageConfig(null); }
}

export function saveStorageConfig(next: StorageConfig): boolean {
  return safeSet(STORAGE_CONFIG_KEY, JSON.stringify(normalizeStorageConfig(next)));
}

export function describeStorageTarget(short = false): string {
  const cfg = getStorageConfig();
  if (cfg.mode === 'folder') {
    const name = cfg.folderName || 'local folder';
    return short ? `Folder: ${name}` : `Saved in browser + folder (${name})`;
  }
  if (cfg.mode === 'endpoint' && cfg.endpointUrl) {
    return short ? 'JSON server' : 'Saved in browser + JSON server';
  }
  return short ? 'Browser' : 'Saved in this browser';
}

export function getStorageStats(): { boardCount: number; totalBytes: number } {
  let totalBytes = 0;
  const ids = collectProjectIds(readIndex());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(STORAGE_PREFIX) || k === STORAGE_CONFIG_KEY) continue;
      const v = localStorage.getItem(k);
      if (v) totalBytes += k.length + v.length;
    }
  } catch { /* ignore */ }
  return { boardCount: ids.filter(id => safeGet(projectKey(id)) !== null).length, totalBytes };
}

export async function exportWorkspaceText(): Promise<string> {
  const cfg = getStorageConfig();
  const entries = listStoredBoards().filter((e): e is Extract<StoredBoardEntry, { kind: 'project' }> => e.kind === 'project');
  const boards: Project[] = [];
  const steps: Record<string, SavedStepState> = {};
  for (const e of entries) {
    const fw = e.project.code?.firmware ? await loadFirmwareFiles(`project:${e.id}`) : null;
    boards.push(exportProject(e.project, fw));
    const stepRaw = safeGet(projectStepKey(e.id));
    if (stepRaw) {
      try {
        const sp = JSON.parse(stepRaw) as { sig?: unknown; i?: unknown };
        if (typeof sp?.sig === 'string' && typeof sp?.i === 'number' && Number.isInteger(sp.i) && sp.i >= 0) {
          steps[e.id] = { sig: sp.sig, i: sp.i };
        }
      } catch { /* ignore */ }
    }
  }
  const bundle: WorkspaceBundle = {
    format: WORKSPACE_FORMAT,
    v: 1,
    exported: new Date().toISOString(),
    boards,
    ...(Object.keys(steps).length > 0 ? { steps } : {}),
  };
  return JSON.stringify(bundle, null, cfg.prettyJson ? 2 : 0);
}

export async function importWorkspaceObject(
  raw: unknown,
  conflictSource?: 'folder' | 'server' | 'backup',
): Promise<{ ok: true; added: number; updated: number; skipped: number; conflicts: number; total: number } | { ok: false; error: string }> {
  const parsed = parseWorkspaceBundle(raw);
  if (!parsed.ok) return parsed;
  const existing = listStoredBoards()
    .filter((e): e is Extract<StoredBoardEntry, { kind: 'project' }> => e.kind === 'project')
    .map(e => e.project);

  const strippedList = parsed.bundle.boards.map(b => stripEmbeddedFirmware(b));
  const incomingClean = strippedList.map(s => s.project);
  const fwById = new Map(strippedList.filter(s => s.files !== null).map(s => [s.project.id, s.files!]));

  const merged = mergeWorkspaceBoards(existing, incomingClean, { conflictSource, makeId: generateProjectId });
  suppressMirror = true;
  try {
    for (const proj of merged.toSave) {
      if (!saveProject(proj)) return { ok: false, error: 'Browser storage is full. Save a JSON backup file first.' };
      const files = fwById.get(proj.id);
      if (files) await saveFirmwareFiles(`project:${proj.id}`, files);
      const step = parsed.bundle.steps?.[proj.id];
      if (step) safeSet(projectStepKey(proj.id), JSON.stringify(step));
    }
  } finally {
    suppressMirror = false;
  }
  return { ok: true, added: merged.added, updated: merged.updated, skipped: merged.skipped, conflicts: merged.conflicts, total: parsed.bundle.boards.length };
}

// IndexedDB persistence for File System Access API directory handle
const FS_DB = 'perfboard3d-fs', FS_STORE = 'handles', FS_KEY = 'syncDir';
type DirHandleLike = FileSystemDirectoryHandle & {
  queryPermission?: (opts: { mode: 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (opts: { mode: 'readwrite' }) => Promise<PermissionState>;
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};
let cachedDirHandle: DirHandleLike | null = null;

function openFsDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(FS_DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(FS_STORE)) req.result.createObjectStore(FS_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function loadDirHandle(): Promise<DirHandleLike | null> {
  if (cachedDirHandle) return cachedDirHandle;
  const db = await openFsDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(FS_STORE, 'readonly');
      const req = tx.objectStore(FS_STORE).get(FS_KEY);
      req.onsuccess = () => { cachedDirHandle = (req.result as DirHandleLike) ?? null; db.close(); resolve(cachedDirHandle); };
      req.onerror = () => { db.close(); resolve(null); };
    } catch { db.close(); resolve(null); }
  });
}

async function storeDirHandle(handle: DirHandleLike | null): Promise<void> {
  cachedDirHandle = handle;
  const db = await openFsDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(FS_STORE, 'readwrite');
      const st = tx.objectStore(FS_STORE);
      if (handle) st.put(handle, FS_KEY); else st.delete(FS_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    } catch { db.close(); resolve(); }
  });
}

export function hasFolderSyncSupport(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export async function getFolderHandleState(): Promise<{ state: 'none' | 'ready' | 'needs-permission'; name: string | null }> {
  const h = await loadDirHandle();
  if (!h) return { state: 'none', name: getStorageConfig().folderName ?? null };
  const perm = h.queryPermission ? await h.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt' as PermissionState) : 'granted';
  return { state: perm === 'granted' ? 'ready' : 'needs-permission', name: h.name };
}

export async function pickSyncFolder(): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  if (!hasFolderSyncSupport()) return { ok: false, error: 'Folder sync needs a Chromium browser.' };
  try {
    const picker = (window as unknown as { showDirectoryPicker: (o: { mode: 'readwrite' }) => Promise<DirHandleLike> }).showDirectoryPicker;
    const handle = await picker({ mode: 'readwrite' });
    await storeDirHandle(handle);
    const cfg = getStorageConfig();
    saveStorageConfig({ ...cfg, mode: 'folder', folderName: handle.name });
    return { ok: true, name: handle.name };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return { ok: false, error: '' };
    return { ok: false, error: 'Could not open that folder.' };
  }
}

export async function reconnectSyncFolder(): Promise<boolean> {
  const h = await loadDirHandle();
  if (!h) return false;
  if (!h.requestPermission) return true;
  const perm = await h.requestPermission({ mode: 'readwrite' }).catch(() => 'denied' as PermissionState);
  return perm === 'granted';
}

export async function disconnectSyncFolder(): Promise<void> {
  await storeDirHandle(null);
  const cfg = getStorageConfig();
  const next = { ...cfg };
  delete next.folderName;
  if (next.mode === 'folder') next.mode = 'browser';
  saveStorageConfig(next);
}

async function writeProjectToFolder(dir: DirHandleLike, project: Project, pretty: boolean): Promise<void> {
  const fw = project.code?.firmware ? await loadFirmwareFiles(`project:${project.id}`) : null;
  const text = JSON.stringify(exportProject(project, fw), null, pretty ? 2 : 0);
  const targetName = boardSyncFileName(project);
  if (dir.entries) {
    const suffix = `--${project.id.replace(/[^a-zA-Z0-9_-]+/g, '')}.perfboard.json`;
    for await (const [name] of dir.entries()) {
      if (name !== targetName && name.endsWith(suffix)) {
        await dir.removeEntry(name).catch(() => {});
      }
    }
  }
  const fh = await dir.getFileHandle(targetName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(text);
  await writable.close();
}

const needsRemoteWrite = (local: Project, remote: Project | undefined): boolean => {
  if (!remote) return true;
  if (boardContentSig(local) !== boardContentSig(remote)) return true;
  const tLoc = Date.parse(local.updated) || 0, tRem = Date.parse(remote.updated) || 0;
  return tLoc > 0 && tRem > 0 && tLoc > tRem;
};

export async function syncWithFolder(dirOverride?: DirHandleLike): Promise<{ ok: true; written: number; added: number; updated: number; conflicts: number } | { ok: false; error: string }> {
  const h = dirOverride ?? await loadDirHandle();
  if (!h) return { ok: false, error: 'Pick a folder first.' };
  const perm = h.queryPermission ? await h.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt' as PermissionState) : 'granted';
  if (perm !== 'granted') {
    const granted = await reconnectSyncFolder();
    if (!granted) return { ok: false, error: 'Permission to write to the folder was not granted.' };
  }
  const incoming: Project[] = [];
  if (h.entries) {
    for await (const [name, entry] of h.entries()) {
      if (entry.kind !== 'file' || !name.endsWith('.json')) continue;
      try {
        const file = await (entry as FileSystemFileHandle).getFile();
        const parsed = JSON.parse(await file.text()) as unknown;
        if (validateProject(parsed) === null) incoming.push(parsed as Project);
      } catch { /* skip unrelated JSON files */ }
    }
  }
  const remoteById = new Map(incoming.map(p => [p.id, stripEmbeddedFirmware(p).project]));
  let added = 0, updated = 0, conflicts = 0, written = 0;
  if (incoming.length > 0) {
    const res = await importWorkspaceObject({ format: WORKSPACE_FORMAT, v: 1, exported: new Date().toISOString(), boards: incoming }, 'folder');
    if (res.ok) { added = res.added; updated = res.updated; conflicts = res.conflicts; }
  }
  const cfg = getStorageConfig();
  const all = listStoredBoards().filter((e): e is Extract<StoredBoardEntry, { kind: 'project' }> => e.kind === 'project');
  for (const e of all) {
    if (!needsRemoteWrite(e.project, remoteById.get(e.id))) continue;
    await writeProjectToFolder(h, e.project, cfg.prettyJson);
    written++;
  }
  return { ok: true, written, added, updated, conflicts };
}

function endpointHeaders(token?: string): Record<string, string> {
  const h: Record<string, string> = { Accept: 'application/json' };
  if (token && token.trim()) h.Authorization = `Bearer ${token.trim()}`;
  return h;
}

export async function testEndpointConnection(rawUrl: string, token?: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const v = validateEndpointUrl(rawUrl);
  if (!v.ok) return v;
  try {
    const res = await fetch(`${v.url}/index.json`, { method: 'GET', headers: endpointHeaders(token) });
    if (res.status === 401 || res.status === 403) return { ok: false, error: `Server rejected access key (HTTP ${res.status}).` };
    if (!res.ok && res.status !== 404) return { ok: false, error: `Server returned HTTP ${res.status}.` };
    return { ok: true, url: v.url };
  } catch {
    return { ok: false, error: 'Could not reach server (check URL and CORS headers).' };
  }
}

export async function syncWithEndpoint(): Promise<{ ok: true; written: number; added: number; updated: number; conflicts: number } | { ok: false; error: string }> {
  const cfg = getStorageConfig();
  const v = validateEndpointUrl(cfg.endpointUrl ?? '');
  if (!v.ok) return v;
  const headers = endpointHeaders(cfg.endpointToken);
  const incoming: Project[] = [];
  let added = 0, updated = 0, conflicts = 0, written = 0, remoteIds: string[] | null = null;

  try {
    const idxRes = await fetch(`${v.url}/index.json`, { headers });
    if (idxRes.status === 401 || idxRes.status === 403) return { ok: false, error: `Server rejected access key (HTTP ${idxRes.status}).` };
    if (idxRes.ok) {
      const idxJson = await idxRes.json() as unknown;
      const wb = parseWorkspaceBundle(idxJson);
      if (wb.ok) {
        incoming.push(...wb.bundle.boards);
        remoteIds = wb.bundle.boards.map(b => b.id);
        const r = await importWorkspaceObject(idxJson, 'server');
        if (r.ok) { added = r.added; updated = r.updated; conflicts = r.conflicts; }
      } else if (idxJson && typeof idxJson === 'object' && Array.isArray((idxJson as { ids?: unknown }).ids)) {
        remoteIds = ((idxJson as { ids: unknown[] }).ids).filter((x): x is string => typeof x === 'string');
        for (const id of remoteIds.slice(0, 500)) {
          const bRes = await fetch(`${v.url}/${encodeURIComponent(id)}.perfboard.json`, { headers });
          if (!bRes.ok) continue;
          const bJson = await bRes.json();
          if (validateProject(bJson) === null) incoming.push(bJson as Project);
        }
        if (incoming.length > 0) {
          const r = await importWorkspaceObject({ format: WORKSPACE_FORMAT, v: 1, exported: new Date().toISOString(), boards: incoming }, 'server');
          if (r.ok) { added = r.added; updated = r.updated; conflicts = r.conflicts; }
        }
      }
    }

    const remoteById = new Map(incoming.map(p => [p.id, stripEmbeddedFirmware(p).project]));
    const all = listStoredBoards().filter((e): e is Extract<StoredBoardEntry, { kind: 'project' }> => e.kind === 'project');
    const putHeaders = { ...headers, 'Content-Type': 'application/json' };
    for (const e of all) {
      if (!needsRemoteWrite(e.project, remoteById.get(e.id))) continue;
      const fw = e.project.code?.firmware ? await loadFirmwareFiles(`project:${e.id}`) : null;
      const body = JSON.stringify(exportProject(e.project, fw), null, cfg.prettyJson ? 2 : 0);
      const putRes = await fetch(`${v.url}/${encodeURIComponent(e.id)}.perfboard.json`, { method: 'PUT', headers: putHeaders, body });
      if (!putRes.ok) return { ok: false, error: `PUT ${e.id} failed (HTTP ${putRes.status}).` };
      written++;
    }
    const localIds = all.map(e => e.id);
    const sameIdx = remoteIds !== null && remoteIds.length === localIds.length && localIds.every(id => remoteIds!.includes(id));
    if (written > 0 || !sameIdx) {
      const indexBody = JSON.stringify({ ids: localIds, updated: new Date().toISOString() }, null, cfg.prettyJson ? 2 : 0);
      const idxPut = await fetch(`${v.url}/index.json`, { method: 'PUT', headers: putHeaders, body: indexBody });
      if (!idxPut.ok) return { ok: false, error: `PUT index.json failed (HTTP ${idxPut.status}).` };
    }
    return { ok: true, written, added, updated, conflicts };
  } catch {
    return { ok: false, error: 'Sync failed (check server URL and CORS).' };
  }
}

let mirrorErrCb: ((msg: string) => void) | null = null;
export function setMirrorErrorHandler(cb: ((msg: string) => void) | null): void { mirrorErrCb = cb; }
const reportMirrorError = (msg: string) => { mirrorErrCb?.(msg); };
const mirrorTimers = new Map<string, number>();

function scheduleMirrorSave(project: Project) {
  if (typeof window === 'undefined') return;
  const cfg = getStorageConfig();
  if (cfg.mode === 'browser') return;
  const prev = mirrorTimers.get(project.id);
  if (prev) clearTimeout(prev);
  mirrorTimers.set(project.id, window.setTimeout(() => {
    mirrorTimers.delete(project.id);
    void mirrorProjectNow(project);
  }, 250));
}

export async function mirrorProjectNow(project: Project, dirOverride?: DirHandleLike) {
  const cfg = getStorageConfig();
  if (cfg.mode === 'folder') {
    const h = dirOverride ?? await loadDirHandle();
    if (!h) { reportMirrorError('Could not save board to the linked folder.'); return; }
    const perm = h.queryPermission ? await h.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt') : 'granted';
    if (perm !== 'granted') { reportMirrorError('Could not save board to the linked folder (permission needed).'); return; }
    try { await writeProjectToFolder(h, project, cfg.prettyJson); }
    catch { reportMirrorError('Could not save board to the linked folder.'); }
  } else if (cfg.mode === 'endpoint' && cfg.endpointUrl) {
    const v = validateEndpointUrl(cfg.endpointUrl);
    if (!v.ok) return;
    const fw = project.code?.firmware ? await loadFirmwareFiles(`project:${project.id}`) : null;
    const body = JSON.stringify(exportProject(project, fw), null, cfg.prettyJson ? 2 : 0);
    const headers = { ...endpointHeaders(cfg.endpointToken), 'Content-Type': 'application/json' };
    try {
      const res = await fetch(`${v.url}/${encodeURIComponent(project.id)}.perfboard.json`, { method: 'PUT', headers, body });
      if (!res.ok) reportMirrorError(`Could not save board on the server (HTTP ${res.status}).`);
    } catch { reportMirrorError('Could not save board on the server.'); }
  }
}

export async function mirrorDelete(id: string, dirOverride?: DirHandleLike) {
  const cfg = getStorageConfig();
  if (cfg.mode === 'folder') {
    const h = dirOverride ?? await loadDirHandle();
    if (!h || !h.entries) { reportMirrorError('Could not delete board from the linked folder.'); return; }
    try {
      const suffix = `--${id.replace(/[^a-zA-Z0-9_-]+/g, '')}.perfboard.json`;
      for await (const [name] of h.entries()) {
        if (name.endsWith(suffix)) await h.removeEntry(name);
      }
    } catch { reportMirrorError('Could not delete board from the linked folder.'); }
  } else if (cfg.mode === 'endpoint' && cfg.endpointUrl) {
    const v = validateEndpointUrl(cfg.endpointUrl);
    if (!v.ok) return;
    try {
      const res = await fetch(`${v.url}/${encodeURIComponent(id)}.perfboard.json`, { method: 'DELETE', headers: endpointHeaders(cfg.endpointToken) });
      if (!res.ok && res.status !== 404) reportMirrorError(`Could not delete board from the server (HTTP ${res.status}).`);
    } catch { reportMirrorError('Could not delete board from the server.'); }
  }
}
