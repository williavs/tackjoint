// Configurable browser JSON storage dialog: workspace backup/restore, local folder sync, HTTP JSON endpoint, and live project JSON editor.
import { type Project, validateProject } from './core/project.ts';
import { type StorageSyncMode, validateEndpointUrl } from './core/workspace.ts';
import { download } from './edit.ts';
import {
  disconnectSyncFolder,
  exportProjectText,
  exportWorkspaceText,
  getFolderHandleState,
  getStorageConfig,
  getStorageStats,
  hasFolderSyncSupport,
  importWorkspaceObject,
  pickSyncFolder,
  reconnectSyncFolder,
  saveStorageConfig,
  syncWithEndpoint,
  syncWithFolder,
  testEndpointConnection,
} from './store.ts';

export interface StorageDialogOptions {
  dialogEl: HTMLDialogElement;
  getCurrentProject: () => Project | null;
  isLocked: () => boolean;
  onApplyProjectJson: (next: Project) => boolean;
  onWorkspaceChanged: () => void;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function makeCloseIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M6 6l12 12M18 6 6 18');
  svg.append(p);
  return svg;
}

export function openStorageDialog(opts: StorageDialogOptions) {
  const { dialogEl } = opts;
  if (dialogEl.open) dialogEl.close();

  const wasInert = dialogEl.inert;
  dialogEl.inert = false;
  const onClose = () => {
    dialogEl.inert = wasInert;
    dialogEl.removeEventListener('close', onClose);
  };
  dialogEl.addEventListener('close', onClose);

  let cfg = getStorageConfig();

  const head = Object.assign(document.createElement('div'), { className: 'help-head' });
  const title = Object.assign(document.createElement('h2'), { className: 'help-title', textContent: 'Storage & JSON' });
  const closeBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-icon', title: 'Close (Esc)' });
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.append(makeCloseIcon());
  closeBtn.addEventListener('click', () => dialogEl.close());
  head.append(title, closeBtn);

  const body = Object.assign(document.createElement('div'), { className: 'help-body storage-body' });

  const statusEl = Object.assign(document.createElement('div'), { className: 'storage-status', hidden: true });
  statusEl.setAttribute('role', 'status');
  const setStatus = (msg: string | null, bad = false) => {
    statusEl.textContent = msg ?? '';
    statusEl.hidden = !msg;
    statusEl.classList.toggle('is-bad', bad);
  };

  // 1. Browser workspace summary + backup/restore
  const summaryLine = Object.assign(document.createElement('div'), { className: 'part-label' });
  summaryLine.dataset.role = 'storage-summary';
  const refreshSummary = () => {
    const { boardCount, totalBytes } = getStorageStats();
    summaryLine.textContent = `${boardCount} ${boardCount === 1 ? 'board' : 'boards'} · ${fmtBytes(totalBytes)} in this browser`;
  };
  refreshSummary();

  const backupInput = Object.assign(document.createElement('input'), {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
  });
  backupInput.dataset.action = 'restore-workspace-file';

  const backupRow = Object.assign(document.createElement('div'), { className: 'storage-actions' });
  const exportAllBtn = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'btn-line',
    textContent: 'Save all boards (.json)',
  });
  exportAllBtn.dataset.action = 'export-workspace';
  exportAllBtn.addEventListener('click', () => {
    setStatus(null);
    void exportWorkspaceText().then(txt => {
      const stamp = new Date().toISOString().slice(0, 10);
      download(`tackjoint-boards-${stamp}.json`, txt, 'application/json');
      setStatus('Saved workspace backup file.');
    }).catch(() => setStatus('Could not export boards.', true));
  });

  const importAllBtn = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'btn-line',
    textContent: 'Restore backup (.json)',
  });
  importAllBtn.dataset.action = 'import-workspace';
  importAllBtn.addEventListener('click', () => backupInput.click());

  backupInput.addEventListener('change', () => {
    const file = backupInput.files?.[0];
    backupInput.value = '';
    if (!file) return;
    file.text().then(async txt => {
      let parsed: unknown;
      try { parsed = JSON.parse(txt); }
      catch { setStatus('That file is not valid JSON.', true); return; }
      const res = await importWorkspaceObject(parsed);
      if (!res.ok) { setStatus(res.error, true); return; }
      refreshSummary();
      opts.onWorkspaceChanged();
      setStatus(`Restored backup: ${res.added} added, ${res.updated} updated, ${res.skipped} unchanged${res.conflicts ? `, ${res.conflicts} conflicts` : ''}.`);
    }).catch(() => setStatus('Could not read backup file.', true));
  });
  backupRow.append(exportAllBtn, importAllBtn, backupInput);

  const prettyLbl = Object.assign(document.createElement('label'), { className: 'check-line' });
  const prettyCb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: cfg.prettyJson });
  prettyCb.dataset.action = 'pretty-json';
  prettyCb.addEventListener('change', () => {
    cfg = { ...cfg, prettyJson: prettyCb.checked };
    saveStorageConfig(cfg);
    opts.onWorkspaceChanged();
  });
  prettyLbl.append(prettyCb, document.createTextNode('Readable files (larger)'));

  // 2. Sync target selector
  const targetField = Object.assign(document.createElement('div'), { className: 'part-field' });
  const targetLbl = Object.assign(document.createElement('div'), { className: 'part-label', textContent: 'Where changes save' });
  const modeSeg = Object.assign(document.createElement('div'), { className: 'seg part-seg' });
  modeSeg.setAttribute('role', 'radiogroup');
  modeSeg.setAttribute('aria-label', 'Where changes save');

  const modeBtns = new Map<StorageSyncMode, HTMLButtonElement>();
  const targetDetail = Object.assign(document.createElement('div'), { className: 'storage-target-box' });

  const renderTargetDetail = () => {
    for (const [m, b] of modeBtns) b.setAttribute('aria-checked', String(m === cfg.mode));
    targetDetail.replaceChildren();
    if (cfg.mode === 'browser') {
      const note = Object.assign(document.createElement('p'), {
        className: 'dim storage-note',
        textContent: 'Boards stay in this browser. Save a JSON backup above to move them to another device.',
      });
      targetDetail.append(note);
      return;
    }

    if (cfg.mode === 'folder') {
      if (!hasFolderSyncSupport()) {
        targetDetail.append(Object.assign(document.createElement('p'), {
          className: 'dim storage-note',
          textContent: 'Folder saving needs Chrome or Edge. Here, use Save all boards.',
        }));
        return;
      }
      const folderInfo = Object.assign(document.createElement('div'), { className: 'part-label', textContent: 'Checking folder...' });
      const row = Object.assign(document.createElement('div'), { className: 'storage-actions' });
      const pickBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Choose folder' });
      pickBtn.dataset.action = 'pick-folder';
      const syncBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-primary', textContent: 'Sync folder', hidden: true });
      syncBtn.dataset.action = 'sync-folder';
      const disBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Disconnect', hidden: true });

      const refreshFolderUi = () => {
        void getFolderHandleState().then(st => {
          if (st.state === 'ready') {
            folderInfo.textContent = `Folder: ${st.name} (each board saves as <name>--<id>.perfboard.json)`;
            syncBtn.textContent = 'Sync folder';
            syncBtn.hidden = false;
            disBtn.hidden = false;
          } else if (st.state === 'needs-permission') {
            folderInfo.textContent = `Folder: ${st.name} (needs permission after browser restart)`;
            syncBtn.textContent = 'Reconnect & sync';
            syncBtn.hidden = false;
            disBtn.hidden = false;
          } else {
            folderInfo.textContent = 'Pick a folder. Each board is saved there as a file.';
            syncBtn.hidden = true;
            disBtn.hidden = true;
          }
        });
      };

      pickBtn.addEventListener('click', () => {
        setStatus(null);
        void pickSyncFolder().then(async r => {
          if (!r.ok) { if (r.error) setStatus(r.error, true); return; }
          cfg = getStorageConfig();
          const s = await syncWithFolder();
          refreshSummary();
          refreshFolderUi();
          opts.onWorkspaceChanged();
          setStatus(s.ok ? `Connected ${r.name}: ${s.written} written, ${s.added} imported.` : s.error, !s.ok);
        });
      });

      syncBtn.addEventListener('click', () => {
        setStatus(null);
        syncBtn.disabled = true;
        void reconnectSyncFolder().then(() => syncWithFolder()).then(s => {
          refreshSummary();
          refreshFolderUi();
          opts.onWorkspaceChanged();
          setStatus(s.ok ? `Synced folder: ${s.written} written, ${s.added} added, ${s.updated} updated${s.conflicts ? `, ${s.conflicts} conflicts` : ''}.` : s.error, !s.ok);
        }).finally(() => { syncBtn.disabled = false; });
      });

      disBtn.addEventListener('click', () => {
        void disconnectSyncFolder().then(() => {
          cfg = getStorageConfig();
          renderTargetDetail();
          opts.onWorkspaceChanged();
          setStatus('Disconnected folder.');
        });
      });

      row.append(pickBtn, syncBtn, disBtn);
      targetDetail.append(folderInfo, Object.assign(document.createElement('p'), { className: 'dim storage-note', textContent: 'Deleting a board here also deletes its file there.' }), row);
      refreshFolderUi();
      return;
    }

    // cfg.mode === 'endpoint'
    const urlInp = Object.assign(document.createElement('input'), {
      type: 'url',
      className: 'field mono',
      placeholder: 'https://example.com/boards or http://localhost:8787/boards',
      value: cfg.endpointUrl ?? '',
    });
    urlInp.dataset.role = 'endpoint-url';
    urlInp.setAttribute('aria-label', 'JSON server URL');

    const tokInp = Object.assign(document.createElement('input'), {
      type: 'password',
      className: 'field mono',
      placeholder: 'Access key (optional, stays in this browser)',
      value: cfg.endpointToken ?? '',
      autocomplete: 'off',
    });
    tokInp.dataset.role = 'endpoint-token';
    tokInp.setAttribute('aria-label', 'Access key');

    const row = Object.assign(document.createElement('div'), { className: 'storage-actions' });
    const saveTestBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Save & test' });
    saveTestBtn.dataset.action = 'save-endpoint';
    const syncEndBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-primary', textContent: 'Sync server' });
    syncEndBtn.dataset.action = 'sync-endpoint';

    const persistEndpointInputs = (): boolean => {
      const v = validateEndpointUrl(urlInp.value);
      if (!v.ok) { setStatus(v.error, true); return false; }
      cfg = {
        ...cfg,
        mode: 'endpoint',
        endpointUrl: v.url,
        ...(tokInp.value.trim() ? { endpointToken: tokInp.value.trim() } : {}),
      };
      if (!tokInp.value.trim()) delete cfg.endpointToken;
      saveStorageConfig(cfg);
      urlInp.value = v.url;
      opts.onWorkspaceChanged();
      return true;
    };

    saveTestBtn.addEventListener('click', () => {
      setStatus(null);
      if (!persistEndpointInputs()) return;
      saveTestBtn.disabled = true;
      void testEndpointConnection(cfg.endpointUrl!, cfg.endpointToken).then(r => {
        setStatus(r.ok ? `Connected to ${r.url}.` : r.error, !r.ok);
      }).finally(() => { saveTestBtn.disabled = false; });
    });

    syncEndBtn.addEventListener('click', () => {
      setStatus(null);
      if (!persistEndpointInputs()) return;
      syncEndBtn.disabled = true;
      void syncWithEndpoint().then(r => {
        refreshSummary();
        opts.onWorkspaceChanged();
        setStatus(r.ok ? `Synced server: ${r.written} written, ${r.added} added, ${r.updated} updated${r.conflicts ? `, ${r.conflicts} conflicts` : ''}.` : r.error, !r.ok);
      }).finally(() => { syncEndBtn.disabled = false; });
    });

    row.append(saveTestBtn, syncEndBtn);
    targetDetail.append(urlInp, tokInp, Object.assign(document.createElement('p'), { className: 'dim storage-note', textContent: 'Deleting a board here also deletes its file there.' }), row);
  };

  for (const [mode, label] of [
    ['browser', 'Browser only'],
    ['folder', 'Local folder'],
    ['endpoint', 'JSON server'],
  ] as [StorageSyncMode, string][]) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
    b.setAttribute('role', 'radio');
    b.dataset.storageMode = mode;
    b.setAttribute('aria-checked', String(cfg.mode === mode));
    b.addEventListener('click', () => {
      setStatus(null);
      cfg = { ...cfg, mode };
      saveStorageConfig(cfg);
      renderTargetDetail();
      opts.onWorkspaceChanged();
    });
    modeBtns.set(mode, b);
    modeSeg.append(b);
  }

  renderTargetDetail();
  targetField.append(targetLbl, modeSeg, targetDetail);
  body.append(statusEl, summaryLine, backupRow, prettyLbl, targetField);

  // 3. Live JSON inspector / editor when a project is open
  const curProj = opts.getCurrentProject();
  if (curProj) {
    const jsonSec = Object.assign(document.createElement('div'), { className: 'part-field storage-json-sec' });
    const jsonLbl = Object.assign(document.createElement('div'), {
      className: 'part-label',
      textContent: `Current board JSON (${curProj.name})`,
    });
    const area = Object.assign(document.createElement('textarea'), {
      className: 'field mono storage-json',
      spellcheck: false,
      rows: 10,
      value: JSON.stringify(curProj, null, 2),
      readOnly: opts.isLocked(),
    });
    area.dataset.role = 'board-json';
    area.setAttribute('aria-label', 'Current board JSON');
    void exportProjectText(curProj).then(fullTxt => {
      if (area.isConnected && area.value === JSON.stringify(curProj, null, 2)) area.value = fullTxt;
    });

    const actRow = Object.assign(document.createElement('div'), { className: 'storage-actions' });
    const copyBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn-line', textContent: 'Copy JSON' });
    copyBtn.dataset.action = 'copy-board-json';
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText(area.value).then(
        () => setStatus('Copied JSON to clipboard.'),
        () => setStatus('Could not copy to clipboard.', true),
      );
    });

    const fmtBtn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'btn-line',
      textContent: 'Format',
      disabled: opts.isLocked(),
    });
    fmtBtn.dataset.action = 'format-board-json';
    fmtBtn.addEventListener('click', () => {
      try {
        area.value = JSON.stringify(JSON.parse(area.value), null, 2);
        setStatus(null);
      } catch {
        setStatus('JSON has a syntax error.', true);
      }
    });

    const applyBtn = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'btn-primary',
      textContent: 'Apply JSON',
      disabled: opts.isLocked(),
    });
    applyBtn.dataset.action = 'apply-board-json';
    applyBtn.addEventListener('click', () => {
      let parsed: unknown;
      try { parsed = JSON.parse(area.value); }
      catch { setStatus('JSON has a syntax error.', true); return; }
      const err = validateProject(parsed);
      if (err) { setStatus(`Invalid project JSON: ${err}`, true); return; }
      const ok = opts.onApplyProjectJson(parsed as Project);
      if (!ok) { setStatus('Could not apply those JSON changes.', true); return; }
      refreshSummary();
      setStatus('Applied JSON changes (Ctrl+Z undoes).');
    });

    actRow.append(copyBtn, fmtBtn, applyBtn);
    jsonSec.append(jsonLbl, area, actRow);
    body.append(jsonSec);
  }

  dialogEl.replaceChildren(head, body);
  dialogEl.showModal();
  dialogEl.scrollTop = 0;
  closeBtn.focus({ preventScroll: true });
}
