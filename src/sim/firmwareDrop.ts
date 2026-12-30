// Pure ESP32 firmware folder/file discovery + plain IndexedDB storage (no external library).
import type { SimCodeFile } from './engine.ts';

export const MAX_SCAN_DEPTH = 5;
export const MAX_SCAN_ENTRIES = 2000;

const SKIP_DIRS = new Set(['node_modules', '.git', 'src', 'libdeps']);

export type FirmwareNameRole = 'merged' | 'bootloader' | 'partitions' | 'boot_app0' | 'app' | 'generic';

export interface FirmwareBuildCandidate {
  /** Normalized folder path (empty string for top-level dropped files). */
  dir: string;
  /** Environment or board folder name (empty string for top-level dropped files). */
  envName: string;
  /** Whether this folder has a merged image, a complete 3-file set, an app-only file, or incomplete files. */
  kind: 'merged' | 'parts' | 'app-only' | 'incomplete' | 'single';
  /** Original paths to read (only the needed .bin files; merged image preferred over loose parts). */
  paths: string[];
  /** Display name for the build (e.g. merged file name or firmware.bin). */
  displayName: string;
}

/** Classify a .bin filename as espFirmware.ts expects; returns null for any other filename. */
export function classifyFirmwareName(baseName: string): Exclude<FirmwareNameRole, 'generic'> | null {
  const base = baseName.trim().toLowerCase().replace(/^.*[/\\]/, '');
  if (!base.endsWith('.bin')) return null;
  if (base.endsWith('.merged.bin') || base.endsWith('.factory.bin') || base.includes('merged')) return 'merged';
  if (base === 'bootloader.bin' || base.endsWith('.bootloader.bin')) return 'bootloader';
  if (base === 'partitions.bin' || base.endsWith('.partitions.bin')) return 'partitions';
  if (base === 'boot_app0.bin' || base === 'otadata.bin') return 'boot_app0';
  if (base === 'firmware.bin' || base.endsWith('.ino.bin') || base.endsWith('.app.bin')) return 'app';
  return null;
}

/** Whether a directory should be skipped during folder traversal (never opened or entered). */
export function shouldSkipScanDir(dirSegments: readonly string[]): boolean {
  if (dirSegments.length === 0) return false;
  if (dirSegments.length >= MAX_SCAN_DEPTH) return true;
  for (let i = 0; i < dirSegments.length; i++) {
    const low = dirSegments[i].toLowerCase();
    if (SKIP_DIRS.has(low)) return true;
    if (low === '.pio' && i + 1 < dirSegments.length && dirSegments[i + 1].toLowerCase() !== 'build') {
      return true;
    }
  }
  return false;
}

interface MatchedBinPath {
  path: string;
  base: string;
  dir: string;
  envName: string;
  role: FirmwareNameRole;
}

function matchBuildBinPath(rawPath: string): MatchedBinPath | null {
  const norm = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  if (!norm) return null;
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0 || segs.length > MAX_SCAN_DEPTH) return null;

  const base = segs[segs.length - 1];
  if (!base.toLowerCase().endsWith('.bin')) return null;

  const dirs = segs.slice(0, -1);
  if (shouldSkipScanDir(dirs)) return null;

  // Top-level dropped .bin file(s): allow both named files and custom-named merged .bin files
  if (dirs.length === 0) {
    const role: FirmwareNameRole = classifyFirmwareName(base) ?? 'generic';
    return { path: rawPath, base, dir: '', envName: '', role };
  }

  // Inside a folder: ONLY match *.bin files named as espFirmware.ts expects
  const role = classifyFirmwareName(base);
  if (!role) return null;

  const dLow = dirs.map(d => d.toLowerCase());
  let envName: string | null = null;

  // <env>/<file>.bin (dropped build environment folder directly)
  if (dirs.length === 1) {
    envName = dirs[0];
  }
  // build/<board>/<file>.bin (dropped Arduino build/ or .pio/build/ folder)
  else if (dirs.length === 2 && dLow[0] === 'build') {
    envName = dirs[1];
  }
  // <project>/build/<board>/<file>.bin (dropped Arduino project folder)
  else if (dirs.length === 3 && dLow[1] === 'build') {
    envName = dirs[2];
  }
  // .pio/build/<env>/<file>.bin (dropped .pio folder)
  else if (dirs.length === 3 && dLow[0] === '.pio' && dLow[1] === 'build') {
    envName = dirs[2];
  }
  // <project>/.pio/build/<env>/<file>.bin (dropped whole PlatformIO project folder)
  else if (dirs.length === 4 && dLow[1] === '.pio' && dLow[2] === 'build') {
    envName = dirs[3];
  }

  if (!envName) return null;
  return { path: rawPath, base, dir: dirs.join('/'), envName, role };
}

/**
 * Pure search over a list of relative file paths to locate ESP32 firmware builds.
 * Looks only for expected *.bin names in top-level, <env>/, .pio/build/<env>/, or build/<board>/.
 * Skips node_modules, .git, .pio/libdeps, src, and enforces depth and entry limits.
 */
export function findFirmwareBuilds(
  paths: readonly string[],
  opts: { maxEntries?: number } = {},
): FirmwareBuildCandidate[] {
  const maxEntries = opts.maxEntries ?? MAX_SCAN_ENTRIES;
  const groups = new Map<string, { envName: string; items: MatchedBinPath[] }>();

  // Only firmware files count towards the limit: a picked project can list thousands of library files first.
  let found = 0;
  for (const path of paths) {
    const matched = matchBuildBinPath(path);
    if (!matched) continue;
    if (++found > maxEntries) break;
    let g = groups.get(matched.dir);
    if (!g) {
      g = { envName: matched.envName, items: [] };
      groups.set(matched.dir, g);
    }
    g.items.push(matched);
  }

  const out: FirmwareBuildCandidate[] = [];
  for (const [dir, g] of groups) {
    const merged = g.items.find(x => x.role === 'merged');
    if (merged) {
      out.push({
        dir,
        envName: g.envName,
        kind: 'merged',
        paths: [merged.path],
        displayName: merged.base,
      });
      continue;
    }

    const boot = g.items.find(x => x.role === 'bootloader');
    const parts = g.items.find(x => x.role === 'partitions');
    const app = g.items.find(x => x.role === 'app');
    const ota = g.items.find(x => x.role === 'boot_app0');

    if (boot && parts && app) {
      const selected = [boot.path, parts.path, ...(ota ? [ota.path] : []), app.path];
      out.push({
        dir,
        envName: g.envName,
        kind: 'parts',
        paths: selected,
        displayName: g.envName || app.base,
      });
      continue;
    }

    if (g.items.length === 1 && g.items[0].role === 'generic') {
      out.push({
        dir,
        envName: g.envName,
        kind: 'single',
        paths: [g.items[0].path],
        displayName: g.items[0].base,
      });
      continue;
    }

    if (app && !boot && !parts && g.items.length === 1) {
      out.push({
        dir,
        envName: g.envName,
        kind: 'app-only',
        paths: [app.path],
        displayName: app.base,
      });
      continue;
    }

    out.push({
      dir,
      envName: g.envName,
      kind: 'incomplete',
      paths: g.items.map(x => x.path),
      displayName: app?.base ?? g.items[0].base,
    });
  }

  const rank = (k: FirmwareBuildCandidate['kind']) =>
    k === 'merged' ? 0 : k === 'parts' ? 1 : k === 'single' ? 2 : k === 'app-only' ? 3 : 4;
  out.sort((a, b) => rank(a.kind) - rank(b.kind) || a.envName.localeCompare(b.envName));
  return out;
}

export function formatFirmwareSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function appOnlyGuidanceMessage(envName?: string): string {
  const folder = envName ? `.pio/build/${envName}` : '.pio/build/<name>';
  return `This file needs its two helpers. Drop the whole folder ${folder}, or choose bootloader.bin, partitions.bin and firmware.bin together. In Arduino IDE, use Sketch > Export Compiled Binary, then drop the .merged.bin file.`;
}

// =========================================================================
// Plain IndexedDB storage for firmware bytes (never localStorage or project JSON)
// Silent in-memory fallback when IndexedDB is unavailable (e.g. private window).
// =========================================================================

const DB_NAME = 'perfboard3d-firmware';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';

const memStore = new Map<string, SimCodeFile[]>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openFirmwareDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function cloneFiles(files: readonly SimCodeFile[]): SimCodeFile[] {
  return files.map(f => ({ name: f.name, bytes: f.bytes.slice() }));
}

export async function saveFirmwareFiles(
  key: string,
  files: readonly SimCodeFile[],
): Promise<{ persisted: boolean }> {
  const copy = cloneFiles(files);
  memStore.set(key, copy);
  const db = await openFirmwareDb();
  if (!db) return { persisted: false };
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const record = {
        key,
        files: copy.map(f => ({ name: f.name, bytes: f.bytes.slice().buffer })),
      };
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve({ persisted: true });
      tx.onerror = () => resolve({ persisted: false });
      tx.onabort = () => resolve({ persisted: false });
    } catch {
      resolve({ persisted: false });
    }
  });
}

/**
 * Load firmware files for a project/sample key.
 * Returns fresh transferable buffers so the caller can transfer them to the worker safely.
 */
export async function loadFirmwareFiles(key: string): Promise<SimCodeFile[] | null> {
  const db = await openFirmwareDb();
  if (db) {
    const fromDb = await new Promise<SimCodeFile[] | null>(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => {
          const rec = req.result as { files?: Array<{ name: string; bytes: ArrayBuffer | Uint8Array }> } | undefined;
          if (!rec || !Array.isArray(rec.files) || rec.files.length === 0) {
            resolve(null);
            return;
          }
          const out: SimCodeFile[] = [];
          for (const f of rec.files) {
            if (!f || typeof f.name !== 'string') continue;
            const buf = f.bytes instanceof Uint8Array ? f.bytes.slice() : new Uint8Array(f.bytes);
            out.push({ name: f.name, bytes: buf });
          }
          resolve(out.length > 0 ? out : null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (fromDb) {
      memStore.set(key, cloneFiles(fromDb));
      return fromDb;
    }
  }
  const mem = memStore.get(key);
  return mem ? cloneFiles(mem) : null;
}

export async function hasFirmwareFiles(key: string): Promise<boolean> {
  if (memStore.has(key)) return true;
  const db = await openFirmwareDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getKey(key);
      req.onsuccess = () => resolve(req.result !== undefined);
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export const prevFirmwareKey = (key: string) => `${key}:prev`;

export function deleteFirmwareFiles(key: string): Promise<void> {
  memStore.delete(key);
  return openFirmwareDb().then(db => new Promise<void>(resolve => {
    if (!db) { resolve(); return; }
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    } catch { resolve(); }
  }));
}

export async function moveFirmwareFiles(fromKey: string, toKey: string): Promise<void> {
  const files = await loadFirmwareFiles(fromKey);
  if (files) await saveFirmwareFiles(toKey, files); else await deleteFirmwareFiles(toKey);
  await deleteFirmwareFiles(fromKey);
}

export async function swapFirmwareFiles(aKey: string, bKey: string): Promise<void> {
  const [a, b] = await Promise.all([loadFirmwareFiles(aKey), loadFirmwareFiles(bKey)]);
  if (b) await saveFirmwareFiles(aKey, b); else await deleteFirmwareFiles(aKey);
  if (a) await saveFirmwareFiles(bKey, a); else await deleteFirmwareFiles(bKey);
}
