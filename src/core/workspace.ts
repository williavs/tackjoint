// Pure workspace bundle validation, merge rules, and storage target validation.
import { type Project, createProject, repairDuplicateNetPins, validateProject } from './project.ts';

export const WORKSPACE_FORMAT = 'perfboard-workspace' as const;
export const MAX_WORKSPACE_BOARDS = 500;

export interface SavedStepState {
  sig: string;
  i: number;
}

export interface WorkspaceBundle {
  format: typeof WORKSPACE_FORMAT;
  v: 1;
  exported: string;
  boards: Project[];
  steps?: Record<string, SavedStepState>;
}

export type StorageSyncMode = 'browser' | 'folder' | 'endpoint';

export interface StorageConfig {
  v: 1;
  mode: StorageSyncMode;
  prettyJson: boolean;
  folderName?: string;
  endpointUrl?: string;
  endpointToken?: string;
}

export const DEFAULT_STORAGE_CONFIG: StorageConfig = {
  v: 1,
  mode: 'browser',
  prettyJson: false,
};

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normalizeStorageConfig(raw: unknown): StorageConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_STORAGE_CONFIG };
  const r = raw as Record<string, unknown>;
  const mode: StorageSyncMode = r.mode === 'folder' || r.mode === 'endpoint' ? r.mode : 'browser';
  const prettyJson = typeof r.prettyJson === 'boolean' ? r.prettyJson : false;
  const out: StorageConfig = { v: 1, mode, prettyJson };
  if (typeof r.folderName === 'string' && r.folderName.trim()) out.folderName = r.folderName.trim().slice(0, 120);
  if (typeof r.endpointUrl === 'string' && r.endpointUrl.trim()) out.endpointUrl = r.endpointUrl.trim().slice(0, 512);
  if (typeof r.endpointToken === 'string' && r.endpointToken.trim()) out.endpointToken = r.endpointToken.trim().slice(0, 512);
  return out;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.local') || !h.includes('.')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT range (RFC 6598)
  return false;
}

/** Validate a user-configured JSON storage endpoint URL (HTTPS required for public hosts; HTTP allowed on local or private networks). */
export function validateEndpointUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'Enter a server URL.' };
  let u: URL;
  try { u = new URL(trimmed); }
  catch { return { ok: false, error: 'Enter a full http:// or https:// URL.' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { ok: false, error: 'URL must start with https:// or http://.' };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'Do not put a username or password in the URL; use the access key field instead.' };
  }
  if (u.protocol === 'http:' && !isPrivateOrLocalHost(u.hostname)) {
    return { ok: false, error: 'Public servers must use https:// (plain http:// is only allowed on localhost or a private network).' };
  }
  const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  return { ok: true, url: clean };
}

/** Deterministic, filesystem-safe filename for a project in a synced folder: `<slug>--<id>.perfboard.json`. */
export function boardSyncFileName(project: Pick<Project, 'id' | 'name'>): string {
  const slug = project.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'board';
  const safeId = project.id.replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 40) || 'board';
  return `${slug}--${safeId}.perfboard.json`;
}

/** Parse and validate a workspace JSON bundle, repairing duplicate net pins if needed. */
export function parseWorkspaceBundle(raw: unknown): { ok: true; bundle: WorkspaceBundle } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Not a workspace JSON object.' };
  const r = raw as Record<string, unknown>;
  if (r.format !== WORKSPACE_FORMAT) return { ok: false, error: 'Not a Tackjoint workspace backup.' };
  if (r.v !== 1) return { ok: false, error: 'Unsupported workspace backup version.' };
  if (!Array.isArray(r.boards)) return { ok: false, error: 'Workspace backup is missing its boards list.' };
  if (r.boards.length > MAX_WORKSPACE_BOARDS) {
    return { ok: false, error: `Workspace backup has too many boards (limit is ${MAX_WORKSPACE_BOARDS}).` };
  }

  const boards: Project[] = [];
  for (let i = 0; i < r.boards.length; i++) {
    const item = r.boards[i];
    const err = validateProject(item);
    if (err === null) {
      boards.push(item as Project);
      continue;
    }
    const repaired = repairDuplicateNetPins(item);
    if (repaired) {
      boards.push(repaired.project);
      continue;
    }
    return { ok: false, error: `Board ${i + 1} in backup is invalid: ${err}` };
  }

  const steps: Record<string, SavedStepState> = {};
  if (r.steps !== undefined) {
    if (!r.steps || typeof r.steps !== 'object' || Array.isArray(r.steps)) {
      return { ok: false, error: 'Workspace steps map must be an object.' };
    }
    for (const [k, v] of Object.entries(r.steps as Record<string, unknown>)) {
      if (!k || PROTO_KEYS.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const sv = v as Record<string, unknown>;
      if (typeof sv.sig === 'string' && typeof sv.i === 'number' && Number.isInteger(sv.i) && sv.i >= 0) {
        steps[k] = { sig: sv.sig.slice(0, 20000), i: sv.i };
      }
    }
  }

  return {
    ok: true,
    bundle: {
      format: WORKSPACE_FORMAT,
      v: 1,
      exported: typeof r.exported === 'string' ? r.exported : new Date().toISOString(),
      boards,
      ...(Object.keys(steps).length > 0 ? { steps } : {}),
    },
  };
}

/** Content signature excluding id and updated timestamp, used to detect real differences on tie/missing timestamps. */
export const boardContentSig = (p: Project): string =>
  JSON.stringify([p.name, p.board, p.parts, p.nets, p.layout, p.case ?? null, p.code ?? null]);

/** Merge incoming projects into existing projects by ID (keeping newer `updated` timestamps; keeping both on equal/missing-timestamp conflicts). */
export function mergeWorkspaceBoards(
  existing: readonly Project[],
  incoming: readonly Project[],
  opts?: { conflictSource?: 'folder' | 'server' | 'backup'; makeId?: () => string },
): { toSave: Project[]; added: number; updated: number; skipped: number; conflicts: number } {
  const byId = new Map<string, Project>(existing.map(p => [p.id, p]));
  const toSave: Project[] = [];
  let added = 0, updated = 0, skipped = 0, conflicts = 0;

  for (const raw of incoming) {
    const inc = createProject({
      id: raw.id,
      name: raw.name,
      board: raw.board,
      parts: raw.parts,
      nets: raw.nets,
      layout: raw.layout,
      ...(raw.case !== undefined ? { case: raw.case } : {}),
      ...(raw.code !== undefined ? { code: raw.code } : {}),
      ...(raw.codePrev !== undefined && !raw.codePrev.firmware ? { codePrev: raw.codePrev } : {}),
      updated: raw.updated,
    });
    const cur = byId.get(inc.id);
    if (!cur) { byId.set(inc.id, inc); toSave.push(inc); added++; continue; }
    const tInc = Date.parse(raw.updated) || 0, tCur = Date.parse(cur.updated) || 0;
    const same = boardContentSig(cur) === boardContentSig(inc);
    if (tInc > 0 && tCur > 0 && tInc !== tCur) {
      if (tInc > tCur && !same) { byId.set(inc.id, inc); toSave.push(inc); updated++; }
      else skipped++;
    } else if (same) {
      skipped++;
    } else {
      const suffix = ` (from ${opts?.conflictSource ?? 'backup'})`;
      let copyId = opts?.makeId?.() ?? '';
      if (!copyId || byId.has(copyId)) { let n = 1; while (byId.has(`${inc.id}_c${n}`)) n++; copyId = `${inc.id}_c${n}`; }
      const copy: Project = { ...inc, id: copyId, name: `${inc.name.slice(0, 120 - suffix.length)}${suffix}` };
      byId.set(copy.id, copy); toSave.push(copy); conflicts++;
    }
  }

  return { toSave, added, updated, skipped, conflicts };
}
