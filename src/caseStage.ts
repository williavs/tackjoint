// Case stage controller: panel UI, 3D enclosure meshes aligned with the board, lazy worker queue, and STL/zip export.
import * as THREE from "three";
import { toCreasedNormals } from "three/addons/utils/BufferGeometryUtils.js";
import type { CaseWorkerReq, CaseWorkerRes } from "./caseWorker.ts";
import {
  type CaseLid,
  type CasePlan,
  type CaseSettings,
  type CaseShape,
  type CaseUp,
  type OffboardPlace,
  type OpeningKind,
  type PartCaseOverride,
  casePlan,
  normalizeCaseSettings,
} from "./core/casePlan.ts";
import { DEEP_DISPLAY_MM, type CaseBuildResult, type CaseMesh } from "./core/caseProof.ts";
import type { Board, Layout } from "./core/types.ts";
import { collectBoardGlass, loadPartGlass } from "./partGlass.ts";
import { cssVar, disposeObject, draw, reframeIfUntouched } from "./view.ts";

export type CaseViewMode = "closed" | "open" | "board";

export interface CaseStageFacts {
  active: boolean;
  empty: boolean;
  building: boolean;
  workingShown: boolean;
  viewMode: CaseViewMode;
  size: [number, number, number] | null;
  lid: CaseLid;
  shape: CaseShape;
  up: CaseUp;
  slidesDisabled: boolean;
  cornerHoles: boolean;
  cornerHoleError: string | null;
  valid: boolean;
  collisions: number;
  maxOverlapMm3: number | null;
  blockedOpenings: number;
  unreachableOpenings: number;
  caps: number;
  deepDisplays: number;
  thinWall: boolean;
  downloadDisabled: boolean;
  hasMeshes: boolean;
  selectedPart: string | null;
  buildMs: number | null;
}

export interface CaseStageHost {
  panelEl: HTMLElement;
  panelNextEl: HTMLElement;
  rootGroup: THREE.Group;
  statEl: HTMLElement;
  getBoard: () => Board | null;
  getLayout: () => Layout | null;
  getBoardName: () => string;
  getErrorCount: () => number;
  getXray: () => boolean;
  setOffboardWiringVisible: (visible: boolean) => void;
  onGoToPlace: () => void;
  onSaveSettings: (settings: CaseSettings) => void;
  onSyncBar: () => void;
  onDownloadBlob: (fileName: string, bytes: Uint8Array, mime: string) => void;
}

let host: CaseStageHost | null = null;
let active = false;
let settings: CaseSettings = normalizeCaseSettings();
let viewMode: CaseViewMode = "closed";
let quietOpen = false;
let selectedPartId: string | null = null;
let worker: Worker | null = null;
let seq = 0;
let inFlightSeq = 0;
let pendingBuild = false;
let workingShown = false;
let workingTimer = 0;
let lastBoardSig = "";
let glassPending = false;
let glassLoadSeq = 0;
let lastPlan: CasePlan | null = null;
let lastBuild: CaseBuildResult | null = null;
let workerError: string | null = null;
let framedThisVisit = false;
let caseGroup: THREE.Group | null = null;
let bodyObj: THREE.Mesh | null = null;
let bottomObj: THREE.Mesh | null = null;
let capsObj: THREE.Mesh | null = null;
let offboardPickMeshes: THREE.Object3D[] = [];
let bodyMat: THREE.MeshStandardMaterial | null = null;
let bottomMat: THREE.MeshStandardMaterial | null = null;
let capsMat: THREE.MeshStandardMaterial | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function boardSignature(board: Board, layout: Layout): string {
  return JSON.stringify({
    b: board.board,
    p: board.parts,
    l: layout,
  });
}

function clearWorkingTimer() {
  if (workingTimer) {
    window.clearTimeout(workingTimer);
    workingTimer = 0;
  }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./caseWorker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e: MessageEvent<CaseWorkerRes>) => handleWorkerMessage(e.data);
  worker.onerror = ev => {
    inFlightSeq = 0;
    clearWorkingTimer();
    workingShown = false;
    workerError = ev.message || "The case worker stopped unexpectedly.";
    if (active) renderPanel();
  };
  return worker;
}

function dispatchBuild() {
  if (!host || !active) return;
  const board = host.getBoard(), layout = host.getLayout();
  if (!board || !layout) return;
  const { glass: partGlass, missing } = collectBoardGlass(board, layout, settings);
  const plan = casePlan(board, layout, settings, partGlass);
  lastPlan = plan;
  lastBoardSig = boardSignature(board, layout);

  if (plan.empty) {
    clearCaseMeshes();
    lastBuild = null;
    workerError = null;
    workingShown = false;
    glassPending = false;
    clearWorkingTimer();
    inFlightSeq = 0;
    pendingBuild = false;
    renderPanel();
    host.onSyncBar();
    draw();
    return;
  }

  if (missing.length) {
    // Wait for display look data before building so Download is never offered on a plan built from unloaded data.
    glassPending = true;
    lastBuild = null;
    workerError = null;
    inFlightSeq = 0;
    pendingBuild = false;
    clearWorkingTimer();
    renderPanelFooter(false);
    const myLoad = ++glassLoadSeq;
    workingTimer = window.setTimeout(() => {
      workingTimer = 0;
      if (glassPending && myLoad === glassLoadSeq && active) {
        workingShown = true;
        updateWorkingIndicator();
      }
    }, 300);
    void Promise.all(missing.map(p => loadPartGlass(p).catch(() => null))).then(() => {
      if (!active || !host || myLoad !== glassLoadSeq || host.getBoard() !== board || host.getLayout() !== layout) return;
      glassPending = false;
      dispatchBuild();
      renderPanel();
    });
    return;
  }

  glassPending = false;
  if (inFlightSeq !== 0) {
    pendingBuild = true;
    return;
  }

  const w = ensureWorker();
  const mySeq = ++seq;
  inFlightSeq = mySeq;
  pendingBuild = false;
  workerError = null;

  clearWorkingTimer();
  workingTimer = window.setTimeout(() => {
    workingTimer = 0;
    if (inFlightSeq === mySeq && active) {
      workingShown = true;
      updateWorkingIndicator();
    }
  }, 300);

  w.postMessage({
    kind: "build",
    seq: mySeq,
    board,
    layout,
    settings,
    partGlass,
  } satisfies CaseWorkerReq);
}

function handleWorkerMessage(msg: CaseWorkerRes) {
  if (msg.kind === "build") {
    if (msg.seq !== inFlightSeq) return;
    inFlightSeq = 0;
    clearWorkingTimer();
    workingShown = false;

    if (pendingBuild && active) {
      // A newer setting arrived while this build ran; newest wins, skip mounting stale mesh.
      dispatchBuild();
      return;
    }

    if (!active) return;
    if (msg.error || !msg.result) {
      workerError = msg.error ?? "Could not build the case.";
      renderPanel();
      return;
    }
    workerError = null;
    lastBuild = msg.result;
    lastPlan = msg.result.plan;
    mountCaseMeshes(msg.result);
    renderPanel();
    host?.onSyncBar();
    if (!framedThisVisit) {
      framedThisVisit = true;
      reframeIfUntouched();
    } else {
      draw();
    }
    return;
  }

  if (msg.kind === "zip") {
    if (!host) return;
    if (msg.error || !msg.bytes || !msg.fileName) {
      host.statEl.textContent = msg.error ?? "Could not create the zip file.";
      return;
    }
    host.onDownloadBlob(msg.fileName, msg.bytes, "application/zip");
    host.statEl.textContent = `Saved ${msg.fileName}.`;
    return;
  }

  if (msg.kind === "coupon") {
    if (!host) return;
    if (msg.error || !msg.bytes || !msg.fileName) {
      host.statEl.textContent = msg.error ?? "Could not create the test piece.";
      return;
    }
    host.onDownloadBlob(msg.fileName, msg.bytes, "model/stl");
    host.statEl.textContent = `Saved ${msg.fileName}.`;
  }
}

function meshToGeometry(m: CaseMesh): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(m.pos, 3));
  geo.setIndex(new THREE.BufferAttribute(m.idx, 1));
  return toCreasedNormals(geo, Math.PI / 7);   // flat faces flat, round corners round
}

function clearCaseMeshes() {
  if (caseGroup && host) {
    host.rootGroup.remove(caseGroup);
    disposeObject(caseGroup);
  }
  caseGroup = null;
  bodyObj = null;
  bottomObj = null;
  capsObj = null;
  bodyMat = null;
  bottomMat = null;
  capsMat = null;
  offboardPickMeshes = [];
}

function applyMaterialXray() {
  if (!host) return;
  const xray = host.getXray();
  for (const mat of [bodyMat, bottomMat, capsMat]) {
    if (!mat) continue;
    const clear = xray || (viewMode === "open" && mat !== bottomMat);   // the lifted lid must not hide what is inside
    mat.transparent = clear;
    mat.opacity = clear ? 0.34 : 1;
    mat.depthWrite = !clear;
    mat.needsUpdate = true;
  }
}

function applyViewModeToScene() {
  if (!host) return;
  const showCase = active && viewMode !== "board" && Boolean(caseGroup);
  host.setOffboardWiringVisible(!showCase);
  if (!caseGroup || !lastBuild) return;
  caseGroup.visible = viewMode !== "board";
  const slide = lastBuild.plan.effectiveLid === "slide";
  if (viewMode === "open") {
    if (slide) {
      bodyObj?.position.set(0, 0, 0);
      bottomObj?.position.set(lastBuild.size[0] * 0.65 + 6, 0, 0);
      capsObj?.position.set(0, 0, 0);
    } else {
      const lift = Math.max(24, lastBuild.height + 10);
      bodyObj?.position.set(0, 0, lift);
      bottomObj?.position.set(0, 0, 0);
      capsObj?.position.set(0, 0, lift);
    }
  } else {
    bodyObj?.position.set(0, 0, 0);
    bottomObj?.position.set(0, 0, 0);
    capsObj?.position.set(0, 0, 0);
  }
}

function mountCaseMeshes(res: CaseBuildResult) {
  if (!host) return;
  clearCaseMeshes();

  const grp = new THREE.Group();
  grp.name = "case-enclosure";
  const [bCx, bCy] = res.plan.boardCenter;
  if (res.plan.up === "front") {
    grp.rotation.set(0, 0, 0);
    grp.position.set(bCx, bCy, -res.plan.zBoard);
  } else {
    grp.rotation.set(0, Math.PI, 0);
    grp.position.set(bCx, bCy, res.plan.zBoard);
  }

  bodyMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(cssVar("--case", "#d5dae1")),
    roughness: 0.62,
    metalness: 0.04,
  });
  bottomMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(cssVar("--bottom", "#9aa1ab")),
    roughness: 0.68,
    metalness: 0.05,
  });

  bodyObj = new THREE.Mesh(meshToGeometry(res.body), bodyMat);
  bodyObj.name = "case-body";
  bottomObj = new THREE.Mesh(meshToGeometry(res.bottom), bottomMat);
  bottomObj.name = "case-bottom";
  grp.add(bodyObj, bottomObj);

  if (res.caps) {
    capsMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(cssVar("--accent-deep", "#25847e")),
      roughness: 0.55,
      metalness: 0.05,
    });
    capsObj = new THREE.Mesh(meshToGeometry(res.caps), capsMat);
    capsObj.name = "case-caps";
    grp.add(capsObj);
  }

  // Stand-in off-board part bodies at their planned positions inside the case (clickable to open their row)
  const liftMap = new Map<number, number>(res.lifts);
  const offMat = new THREE.MeshStandardMaterial({ color: 0x3b444d, roughness: 0.72, metalness: 0.12 });
  offboardPickMeshes = [];
  for (const item of res.plan.offboard3D) {
    const sp = res.plan.parts[item.partIndex];
    const liftedZ = sp ? liftMap.get(sp.id) : undefined;
    const cz = liftedZ !== undefined ? liftedZ : item.cz;
    const m = new THREE.Mesh(new THREE.BoxGeometry(item.w, item.l, item.h), offMat);
    m.position.set(item.cx, item.cy, cz);
    m.name = `case-offboard-${item.partId}`;
    m.userData.partId = item.partId;
    grp.add(m);
    offboardPickMeshes.push(m);
  }

  caseGroup = grp;
  host.rootGroup.add(grp);
  applyMaterialXray();
  applyViewModeToScene();
}

function updateSettings(patch: Partial<CaseSettings>, opts?: { skipFullRender?: boolean }) {
  settings = normalizeCaseSettings({ ...settings, ...patch });
  host?.onSaveSettings(settings);
  if (!opts?.skipFullRender) renderPanel();
  dispatchBuild();
}

function updatePartOverride(partId: string, patch: Partial<PartCaseOverride>, opts?: { skipFullRender?: boolean }) {
  const prevParts = settings.parts ? structuredClone(settings.parts) : {};
  const nextOv: PartCaseOverride = { ...(prevParts[partId] ?? {}), ...patch };
  // Clear undefined keys cleanly
  for (const k of Object.keys(nextOv) as (keyof PartCaseOverride)[]) {
    if (nextOv[k] === undefined) delete nextOv[k];
  }
  prevParts[partId] = nextOv;
  updateSettings({ parts: prevParts }, opts);
}

function updateWorkingIndicator() {
  if (!host) return;
  const sizeEl = host.panelEl.querySelector<HTMLElement>(".case-size");
  const workEl = host.panelEl.querySelector<HTMLElement>(".case-working");
  if (workEl) {
    workEl.hidden = !workingShown;
  } else if (sizeEl && workingShown && !lastBuild) {
    sizeEl.textContent = "Working on the case";
  }
}

function renderPanelFooter(empty: boolean) {
  if (!host || !active) return;
  if (empty) {
    host.panelNextEl.hidden = true;
    host.panelNextEl.replaceChildren();
    return;
  }
  host.panelNextEl.hidden = false;
  const dlBtn = el("button", "btn-primary", "Download print files");
  dlBtn.type = "button";
  dlBtn.dataset.action = "case-download";
  dlBtn.disabled = !lastBuild || glassPending || lastBuild.proof.downloadBlocked;
  dlBtn.addEventListener("click", () => {
    if (!host || !lastBuild || glassPending || lastBuild.proof.downloadBlocked) return;
    ensureWorker().postMessage({
      kind: "zip",
      seq: ++seq,
      boardName: host.getBoardName(),
    } satisfies CaseWorkerReq);
  });

  const testBtn = el("button", "btn-line", "Test piece");
  testBtn.type = "button";
  testBtn.dataset.action = "case-coupon";
  testBtn.addEventListener("click", () => {
    if (!host) return;
    ensureWorker().postMessage({
      kind: "coupon",
      seq: ++seq,
      boardName: host.getBoardName(),
      tol: 0,
    } satisfies CaseWorkerReq);
  });

  host.panelNextEl.replaceChildren(dlBtn, testBtn);
}

function makeSeg<T extends string>(
  ariaLabel: string,
  options: { value: T; label: string; disabled?: boolean }[],
  current: T,
  onPick: (v: T) => void,
  extraClass?: string,
): HTMLElement {
  const seg = el("div", extraClass ? `seg ${extraClass}` : "seg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", ariaLabel);
  for (const opt of options) {
    const btn = el("button", undefined, opt.label);
    btn.type = "button";
    btn.dataset.value = opt.value;
    btn.setAttribute("aria-pressed", String(opt.value === current));
    btn.disabled = Boolean(opt.disabled);
    btn.addEventListener("click", () => {
      if (opt.value !== current && !opt.disabled) onPick(opt.value);
    });
    seg.append(btn);
  }
  return seg;
}

function makeNumField(
  labelText: string,
  value: number,
  min: number,
  max: number,
  step: number,
  dataAttr: [string, string],
  onCommit: (val: number) => void,
): HTMLElement {
  const wrap = el("label", "part-sub-field");
  wrap.append(document.createTextNode(labelText));
  const input = el("input", "field") as HTMLInputElement;
  input.type = "number";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.setAttribute(dataAttr[0], dataAttr[1]);
  input.addEventListener("change", () => {
    const n = Number(input.value);
    if (Number.isFinite(n) && n >= min && n <= max) {
      onCommit(n);
    } else {
      input.value = String(value);
    }
  });
  wrap.append(input);
  return wrap;
}

export function renderPanel() {
  if (!host || !active) return;
  const board = host.getBoard(), layout = host.getLayout();
  if (!board || !layout) return;

  const prevScroll = host.panelEl.scrollTop;
  const { glass: partGlass } = collectBoardGlass(board, layout, settings);
  const plan = casePlan(board, layout, settings, partGlass);
  lastPlan = plan;

  if (plan.empty) {
    const nodes: Node[] = [
      el("h2", "panel-title", "A case for it"),
      el("p", "panel-lead", "Place a part first."),
    ];
    const act = el("div", "panel-action");
    const goBtn = el("button", "btn-line", "Go to Place");
    goBtn.type = "button";
    goBtn.dataset.action = "case-go-place";
    goBtn.addEventListener("click", () => host?.onGoToPlace());
    act.append(goBtn);
    nodes.push(act);
    host.panelEl.replaceChildren(...nodes);
    renderPanelFooter(true);
    return;
  }

  if (selectedPartId && !plan.rows.some(r => r.id === selectedPartId)) {
    selectedPartId = null;
  }

  const nodes: Node[] = [];
  nodes.push(el("h2", "panel-title", "A case for it"));

  const sizeText = lastBuild
    ? `${Math.round(lastBuild.size[0])} x ${Math.round(lastBuild.size[1])} x ${Math.round(lastBuild.size[2])} mm`
    : workingShown
      ? "Working on the case"
      : "";
  const sizeLine = el("p", "panel-lead mono case-size", sizeText);
  if (!sizeText) sizeLine.hidden = true;
  nodes.push(sizeLine);

  const workLine = el("p", "panel-lead case-working", "Working on the case");
  workLine.hidden = !workingShown || !lastBuild;
  nodes.push(workLine);

  const errCount = host.getErrorCount();
  if (errCount > 0) {
    nodes.push(
      el(
        "p",
        "case-quiet",
        `The board still has ${errCount} ${errCount === 1 ? "problem" : "problems"}. The case may change.`,
      ),
    );
  }

  if (workerError) {
    nodes.push(el("p", "note is-bad", workerError));
  }
  if (lastBuild && !lastBuild.proof.ok) {
    for (const msg of lastBuild.proof.errors) {
      nodes.push(el("p", "note is-bad", msg));
    }
  }
  if (lastBuild && lastBuild.warnings.length > 0) {
    for (const w of lastBuild.warnings) {
      nodes.push(el("p", "note", w));
    }
  }

  // How it closes
  {
    const sec = el("section", "section");
    const head = el("div", "section-head");
    head.append(el("span", undefined, "How it closes"));
    sec.append(head);
    const opt = el("div", "opt");
    opt.append(
      makeSeg<CaseLid>(
        "How it closes",
        [
          { value: "screws", label: "Screws" },
          { value: "snap", label: "Snaps" },
          { value: "press", label: "Pressed" },
          { value: "slide", label: "Slides", disabled: plan.hasTopOpening },
        ],
        plan.effectiveLid,
        lid => updateSettings({ lid }),
      ),
    );
    if (plan.slidesDisabledReason) {
      opt.append(el("p", "opt-hint", plan.slidesDisabledReason));
    }
    sec.append(opt);
    nodes.push(sec);
  }

  // Shape
  {
    const sec = el("section", "section");
    const head = el("div", "section-head");
    head.append(el("span", undefined, "Shape"));
    sec.append(head);
    const opt = el("div", "opt");
    opt.append(
      makeSeg<CaseShape>(
        "Shape",
        [
          { value: "box", label: "Rounded box" },
          { value: "hug", label: "Hugs the parts" },
        ],
        settings.shape,
        shape => updateSettings({ shape }),
      ),
    );
    sec.append(opt);
    nodes.push(sec);
  }

  // Which side is up
  {
    const sec = el("section", "section");
    const head = el("div", "section-head");
    head.append(el("span", undefined, "Which side is up"));
    sec.append(head);
    const opt = el("div", "opt");
    opt.append(
      makeSeg<CaseUp>(
        "Which side is up",
        [
          { value: "front", label: "Front" },
          { value: "back", label: "Back" },
        ],
        plan.up,
        up => updateSettings({ up }),
      ),
    );
    sec.append(opt);
    nodes.push(sec);
  }

  // Openings
  {
    const sec = el("section", "section");
    const head = el("div", "section-head");
    head.append(el("span", undefined, "Openings"));
    sec.append(head);

    const plainRows = plan.rows.filter(row => row.summary === "none");
    const quiet = el("details", "section case-quiet") as HTMLDetailsElement;
    quiet.open = quietOpen || plainRows.some(row => row.id === selectedPartId);
    quiet.addEventListener("toggle", () => { quietOpen = quiet.open; });
    const quietHead = el("summary", "section-head");
    quietHead.append(el("span", undefined, `${plainRows.length} ${plainRows.length === 1 ? "part" : "parts"} without an opening`));
    quiet.append(quietHead);

    const unreachableMap = new Map((lastBuild?.proof.unreachable ?? []).map(u => [u.partId, u]));
    const cappedSet = new Set(lastBuild?.proof.capped ?? []);
    const deepMap = new Map((lastBuild?.proof.displayDepths ?? []).filter(d => d.depthMm > DEEP_DISPLAY_MM).map(d => [d.partId, d]));
    for (const row of plan.rows) {
      const isOpen = selectedPartId === row.id;
      const wrap = el("div", isOpen ? "part-row is-selected" : "part-row");
      wrap.dataset.partId = row.id;
      const btn = el("button", "row");
      btn.type = "button";
      const sw = el("span", "swatch");
      sw.style.background = row.color;
      btn.append(sw, el("span", "row-label", row.label), el("span", "row-fact", row.summary));
      btn.addEventListener("click", () => {
        selectedPartId = isOpen ? null : row.id;
        renderPanel();
      });
      wrap.append(btn);
      if (cappedSet.has(row.id)) {
        wrap.append(el("p", "note case-row-warn", "Gets a printed cap"));
      }
      const unreach = unreachableMap.get(row.id);
      if (unreach) {
        const d = unreach.depthMm < 10 ? unreach.depthMm.toFixed(1) : String(Math.round(unreach.depthMm));
        wrap.append(el("p", "note is-bad case-row-warn", unreach.reason ?? `${d} mm under the lid, out of reach`));
      }
      const deep = deepMap.get(row.id);
      if (deep) {
        wrap.append(el("p", "note case-row-warn", `Sits ${Math.round(deep.depthMm)} mm under the lid`));
      }

      if (isOpen) {
        const more = el("div", "row-more case-row-more");
        if (row.kind === "offboard") {
          more.append(el("span", "case-sub-label", "Place"));
          more.append(
            makeSeg<OffboardPlace>(
              `${row.label} place`,
              [
                { value: "left", label: "Left" },
                { value: "right", label: "Right" },
                { value: "near", label: "Near" },
                { value: "far", label: "Far" },
                { value: "top", label: "Top" },
                { value: "inside", label: "Inside" },
              ],
              row.place as OffboardPlace,
              place => {
                const nextPatch: Partial<PartCaseOverride> = { place };
                if (place === "inside") nextPatch.opening = "none";
                updatePartOverride(row.id, nextPatch);
              },
              "case-place-grid",
            ),
          );
          more.append(el("span", "case-sub-label", "Opening"));
          more.append(
            makeSeg<OpeningKind>(
              `${row.label} opening`,
              [
                { value: "none", label: "None" },
                { value: "window", label: "Window" },
                { value: "hole", label: "Hole" },
              ],
              row.opening,
              opening => updatePartOverride(row.id, { opening, w: undefined, h: undefined }),
            ),
          );
        } else {
          more.append(
            makeSeg<OpeningKind>(
              `${row.label} opening`,
              [
                { value: "none", label: "None" },
                { value: "window", label: "Window" },
                { value: "hole", label: "Hole" },
                { value: "side", label: "Side" },
              ],
              row.opening,
              opening => updatePartOverride(row.id, { opening, w: undefined, h: undefined }),
            ),
          );
        }

        if (row.opening === "hole") {
          const dims = el("div", "case-dims");
          dims.append(
            makeNumField("Diameter (mm)", row.openingW, 1, 200, 0.5, ["data-dim", "w"], w => {
              updatePartOverride(row.id, { opening: "hole", w });
            }),
          );
          more.append(dims);
        } else if (row.opening === "window" || row.opening === "side") {
          const dims = el("div", "case-dims is-two");
          dims.append(
            makeNumField("Width (mm)", row.openingW, 1, 200, 0.5, ["data-dim", "w"], w => {
              updatePartOverride(row.id, { opening: row.opening, w, h: row.openingH });
            }),
            makeNumField("Height (mm)", row.openingH, 1, 200, 0.5, ["data-dim", "h"], h => {
              updatePartOverride(row.id, { opening: row.opening, w: row.openingW, h });
            }),
          );
          more.append(dims);
        }

        if (row.opening !== "none" && row.openingIsGuess) {
          more.append(el("span", "case-guess", "Opening size is a guess. Measure and type it."));
        }
        if (row.kind === "offboard" && row.sizeIsGuess) {
          more.append(
            el("span", "case-guess", `Part size is a guess (${row.sizeMm.join(" x ")} mm). Measure it.`),
          );
        }
        wrap.append(more);
      }

      (row.summary === "none" ? quiet : sec).append(wrap);
    }
    nodes.push(sec);
    if (plainRows.length) nodes.push(quiet);
  }

  // Wall & Room sliders
  {
    const sec = el("section", "section");

    const wallLabel = el("label", "slide-line");
    const wallVal = el("span", "mono dim", `${settings.wall.toFixed(1)} mm`);
    const wallInput = el("input") as HTMLInputElement;
    wallInput.type = "range";
    wallInput.min = "1.2";
    wallInput.max = "4";
    wallInput.step = "0.2";
    wallInput.value = String(settings.wall);
    wallInput.dataset.slider = "wall";
    wallInput.addEventListener("input", () => {
      const v = Number(wallInput.value);
      wallVal.textContent = `${v.toFixed(1)} mm`;
      updateSettings({ wall: v }, { skipFullRender: true });
    });
    wallLabel.append(el("span", undefined, "Wall"), wallVal, wallInput);

    const roomLabel = el("label", "slide-line");
    const roomVal = el("span", "mono dim", `${settings.room.toFixed(1)} mm`);
    const roomInput = el("input") as HTMLInputElement;
    roomInput.type = "range";
    roomInput.min = "0.2";
    roomInput.max = "1.5";
    roomInput.step = "0.1";
    roomInput.value = String(settings.room);
    roomInput.dataset.slider = "room";
    roomInput.addEventListener("input", () => {
      const v = Number(roomInput.value);
      roomVal.textContent = `${v.toFixed(1)} mm`;
      updateSettings({ room: v }, { skipFullRender: true });
    });
    roomLabel.append(el("span", undefined, "Room around parts"), roomVal, roomInput);

    sec.append(wallLabel, roomLabel);
    nodes.push(sec);
  }

  // Corner holes
  {
    const sec = el("section", "section");
    const opt = el("div", "opt");
    const checkLine = el("label", "check-line");
    const cb = el("input") as HTMLInputElement;
    cb.type = "checkbox";
    cb.checked = settings.cornerHoles;
    cb.dataset.check = "corner-holes";
    cb.addEventListener("change", () => updateSettings({ cornerHoles: cb.checked }));
    checkLine.append(cb, document.createTextNode("My board has corner holes"));
    opt.append(checkLine);

    if (settings.cornerHoles) {
      const box = el("div", "case-holes-box");
      const dims = el("div", "case-dims is-two");
      dims.append(
        makeNumField("Hole size (mm)", settings.holeSize, 0.5, 10, 0.1, ["data-hole", "size"], holeSize => {
          updateSettings({ holeSize });
        }),
        makeNumField("From the edge (mm)", settings.holeInset, 0.5, 20, 0.5, ["data-hole", "inset"], holeInset => {
          updateSettings({ holeInset });
        }),
      );
      box.append(dims, el("span", "case-guess", "Measure these."));
      if (plan.cornerHoleError) {
        box.append(el("p", "case-err", plan.cornerHoleError));
      }
      opt.append(box);
    }

    sec.append(opt);
    nodes.push(sec);
  }

  // Permanent yellow note from design
  nodes.push(el("p", "note", "Not proven on a printer yet. Print the small test piece first and check the fit."));

  host.panelEl.replaceChildren(...nodes);
  host.panelEl.scrollTop = prevScroll;
  renderPanelFooter(false);
}

export function initCaseStage(h: CaseStageHost, initialSettings?: Partial<CaseSettings> | null) {
  host = h;
  settings = normalizeCaseSettings(initialSettings);
}

export function setCaseSettings(raw?: Partial<CaseSettings> | null) {
  settings = normalizeCaseSettings(raw);
}

export function getCaseSettings(): CaseSettings {
  return structuredClone(settings);
}

export function isCaseActive(): boolean {
  return active;
}

export function isCaseEmpty(): boolean {
  const layout = host?.getLayout();
  const board = host?.getBoard();
  if (!board || !layout) return true;
  return !Object.keys(layout.placed).some(id => board.parts[id]?.kind === "onboard");
}

export function getCaseViewMode(): CaseViewMode {
  return viewMode;
}

export function setCaseViewMode(mode: CaseViewMode) {
  if (viewMode === mode) return;
  viewMode = mode;
  applyMaterialXray();
  applyViewModeToScene();
  host?.onSyncBar();
  reframeIfUntouched();
}

export function setCaseXray() {
  applyMaterialXray();
}

export function getCasePickMeshes(): THREE.Object3D[] {
  if (!active || viewMode === "board") return [];
  return offboardPickMeshes;
}

export function handleCaseTapPart(partId: string): boolean {
  if (!active || !lastPlan) return false;
  const row = lastPlan.rows.find(r => r.id === partId);
  if (!row || row.opening === "none") return false;
  selectedPartId = partId;
  renderPanel();
  const rowEl = host?.panelEl.querySelector<HTMLElement>(`.part-row[data-part-id="${CSS.escape(partId)}"]`);
  rowEl?.scrollIntoView({ block: "nearest" });
  return true;
}

export function enterCaseStage() {
  if (!host) return;
  active = true;
  framedThisVisit = false;
  host.panelEl.scrollTop = 0;

  const board = host.getBoard(), layout = host.getLayout();
  const sig = board && layout ? boardSignature(board, layout) : "";
  if (lastBuild && sig === lastBoardSig && !isCaseEmpty()) {
    // Re-mount previously built meshes if board hasn't changed, or rebuild if cleared on leave
    dispatchBuild();
  } else {
    lastBuild = null;
    dispatchBuild();
  }
  renderPanel();
  host.onSyncBar();
}

export function leaveCaseStage() {
  if (!active) return;
  active = false;
  clearWorkingTimer();
  workingShown = false;
  glassPending = false;
  glassLoadSeq++;
  pendingBuild = false;
  clearCaseMeshes();
  host?.setOffboardWiringVisible(true);
  host?.panelEl.replaceChildren();
}

export function onBoardChanged() {
  lastBoardSig = "";
  lastBuild = null;
  if (active) {
    dispatchBuild();
    renderPanel();
  }
}

export function getCaseFacts(): CaseStageFacts {
  const plan = lastPlan;
  return {
    active,
    empty: isCaseEmpty(),
    building: inFlightSeq !== 0 || glassPending,
    workingShown,
    viewMode,
    size: lastBuild ? [...lastBuild.size] : null,
    lid: plan?.effectiveLid ?? settings.lid,
    shape: settings.shape,
    up: plan?.up ?? (settings.up ?? "front"),
    slidesDisabled: Boolean(plan?.hasTopOpening),
    cornerHoles: settings.cornerHoles,
    cornerHoleError: plan?.cornerHoleError ?? null,
    valid: Boolean(lastBuild?.proof.ok),
    collisions: lastBuild?.proof.collisions.length ?? 0,
    maxOverlapMm3: lastBuild ? lastBuild.proof.maxOverlapMm3 : null,
    blockedOpenings: lastBuild?.proof.blockedOpenings.length ?? 0,
    unreachableOpenings: lastBuild?.proof.unreachable.length ?? 0,
    caps: lastBuild?.capsCount ?? 0,
    deepDisplays: (lastBuild?.proof.displayDepths ?? []).filter(d => d.depthMm > DEEP_DISPLAY_MM).length,
    thinWall: Boolean(lastBuild?.proof.thinWall),
    downloadDisabled: !lastBuild || glassPending || lastBuild.proof.downloadBlocked,
    hasMeshes: Boolean(caseGroup && caseGroup.visible),
    selectedPart: selectedPartId,
    buildMs: lastBuild ? lastBuild.ms : null,
  };
}
