// Try it stage controller: lazily loaded only when the user opens the Try it stage.
import './styles/try.css';
import * as THREE from 'three';
import { camera } from './camera.ts';
import { colIndexOf, holeXY, pinCoords, rowIndexOf } from './core/board.ts';
import { checkLayout } from './core/check.ts';
import { DEFAULTS, bodyBoxMm, displayTurn, faceZ, gluedBoxMm, outward, padsLayoutMm, partStandoffMm, partX } from './core/extras.ts';
import { MAX_CODE_BYTES, type ProjectCode } from './core/project.ts';
import type { Board, Layout, OnboardPart, Side } from './core/types.ts';
import {
  type SimBoardReport,
  type SimCodeFile,
  type SimCodeInput,
  type SimControl,
  type SimDisplayFrame,
  type SimFault,
  type SimStepResult,
  voltageColor,
} from './sim/engine.ts';
import {
  CHIP_DISPLAY_NAME,
  type EspChipId,
  inspectSingleEspBinary,
  parseEspImageHeader,
  prepareEspFirmware,
} from './sim/espFirmware.ts';
import {
  MAX_SCAN_ENTRIES,
  appOnlyGuidanceMessage,
  deleteFirmwareFiles,
  findFirmwareBuilds,
  formatFirmwareSize,
  hasFirmwareFiles,
  loadFirmwareFiles,
  moveFirmwareFiles,
  prevFirmwareKey,
  saveFirmwareFiles,
  swapFirmwareFiles,
  shouldSkipScanDir,
} from './sim/firmwareDrop.ts';
import { I2sPlayer, type I2sPlayerStats } from './sim/i2sPlayer.ts';
import type { PartsMeshResult } from './partMesh.ts';
import { getPartScreenGlassMm } from './lookCache.ts';
import type { TryControlReq, TryWorkerReq, TryWorkerRes } from './tryWorker.ts';
import { cssVar, disposeObject, draw, facingSide, getCanvas, onCameraMove } from './view.ts';
import { type KeyChange, defaultKeys, keyCapVisible, keyGlyph, keyName, storedKeys } from './sim/keys.ts';
import type { WiresMeshResult } from './wireMesh.ts';

export interface TryDockState {
  running: boolean;
  paused: boolean;
  stopped: boolean;
  hasMcu: boolean;
}

export interface TryStageFacts {
  active: boolean;
  running: boolean;
  paused: boolean;
  stopped: boolean;
  powered: boolean;
  hasMcu: boolean;
  codeName: string | null;
  codePrevName: string | null;
  simTime: number;
  speed: number;
  startMs: number | null;
  boardChanged: boolean;
  ledBrightness: Record<string, number>;
  burnedParts: string[];
  serial: string;
  pictureHash: Record<string, string>;
  displayRects: Record<string, { x0: number; y0: number; x1: number; y1: number }>;
  switchNubs: Record<string, [number, number, number]>;
  lit3d: Record<string, number>;
  pinVolts: Record<string, number>;
  faultCount: number;
  topFault: { code: string; partId: string | null; title: string } | null;
  missingNotes: string[];
  compileError: { message: string; line?: number } | null;
  buzzerHz: Record<string, number>;
  audio: I2sPlayerStats | null;
}

export interface TryStageHost {
  panelEl: HTMLElement;
  mainEl: HTMLElement;
  rootGroup: THREE.Group;
  getBoard: () => Board | null;
  getLayout: () => Layout | null;
  getPartsMesh: () => PartsMeshResult | null;
  getWiresMesh: () => WiresMeshResult | null;
  getLabelsOn: () => boolean;
  getCode: () => ProjectCode | null;
  getCodePrev: () => ProjectCode | null;
  getStorageKey: () => string;
  onSaveCode: (code: ProjectCode | null, prev?: ProjectCode | null) => void;
  onSetPartValue: (partId: string, value: string) => void;
  onSetPartKeys: (changes: KeyChange[]) => void;
  getKeysOn: () => boolean;
  onHighlightFault: (partIds: string[], pins: string[]) => void;
  onSyncBar: () => void;
  onSyncLabels: () => void;
}

const MAX_SERIAL_LINES = 500;

let host: TryStageHost | null = null;
let worker: Worker | null = null;
let active = false;
let seq = 0;
let inspectSeq = 0;
let starterSeq = 0;
let startSeq = 0;

let report: SimBoardReport | null = null;
let latestStep: SimStepResult | null = null;
let isRunningView = false;
let isPaused = false;
let isStopped = false;
let boardChanged = false;
let showEditor = false;
let startMs: number | null = null;
let speedAvg = 1;
let codeError: { message: string; line?: number } | null = null;
let espLoading: { loaded: number; total: number | null } | null = null;
let firmwareBytesAvailable: boolean | null = null;
let firmwareCheckKey = '';
let pendingEnvChoices: Array<{
  envName: string;
  displayName: string;
  chip: EspChipId | null;
  files: SimCodeFile[];
}> | null = null;
let selectedPower: string | undefined;
let supplyVolts = 5;
let serialLines: string[] = [];
let serialBuf = '';
let lastFaultId = '';
let activeFaultHighlight: { partIds: string[]; pins: string[] } | null = null;
let audioPlayer: I2sPlayer | null = null;
let soundMuted = false;
let heardAudio = false;
let audioUnlocked = false;

// Live control values mirrored on UI
const controlValues = new Map<string, number>();

// 3D overlays
let overlayGroup: THREE.Group | null = null;
let pinLabelsGroup: THREE.Group | null = null;
let voltsLegendEl: HTMLDivElement | null = null;
const ledMeshes = new Map<string, { dome: THREE.Mesh; halo: THREE.Sprite; mat: THREE.MeshBasicMaterial; haloMat: THREE.SpriteMaterial }>();
const burnMeshes = new Map<string, THREE.Mesh>();
const displayMeshes = new Map<string, { holder: THREE.Object3D; mesh: THREE.Mesh; canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture; w: number; h: number; glassKey: string; lit: number }>();
let pendingAutoRun = false;
const servoHorns = new Map<string, THREE.Group>();
const switchNubs = new Map<string, {
  holder: THREE.Object3D;
  mesh: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  leverPivot?: THREE.Group;
  tiltAxis?: THREE.Vector3;
  isToggle: boolean;
  ax: number;
  ay: number;
  span: number;
  cx: number;
  cy: number;
  z: number;
}>();
const buttonBaseZ = new Map<string, number>();
const buttonPressedState = new Map<string, boolean>();
const pictureHashes = new Map<string, string>();
let lastLabelKey = '';

// 3D pointer interaction for buttons/switches
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
const heldPointers = new Map<number, SimControl>();

// Keyboard: control id -> key, key -> control, keys held now, keycaps per control (panel and 3D)
let keyOf = new Map<string, string>();
const ctlOfKey = new Map<string, SimControl>();
const heldKeys = new Map<string, SimControl>();
const keyEls = new Map<string, HTMLElement[]>();
let keyLayer: HTMLDivElement | null = null;
const keyCaps: { el: HTMLElement; partId: string }[] = [];
let armedCtl: string | null = null;
let pointerBound = false;
let pageDragBound = false;
let visBound = false;

// Live running panel DOM refs (for flicker-free 30 Hz updates without re-rendering DOM)
let liveDom: {
  chipLine: HTMLElement;
  chipText: Text;
  timeSpan: HTMLElement;
  changedNotice: HTMLElement;
  powerNotice: HTMLElement;
  powerTitle: HTMLElement;
  powerBody: Text;
  alertBtn: HTMLButtonElement;
  alertTitle: HTMLElement;
  alertBody: Text;
  notesWrap: HTMLElement;
  serialBox: HTMLElement;
  serialForm: HTMLFormElement;
  pinsSummary: HTMLElement;
  pinsList: HTMLElement;
  soundBtn: HTMLButtonElement;
  ctlButtons: Map<string, HTMLButtonElement>;
} | null = null;

function syncSwitchButton(btn: HTMLButtonElement, ctl: SimControl, value: number) {
  const idx = value ? 1 : 0;
  btn.textContent = ctl.labels ? ctl.labels[idx] : value ? 'On' : 'Off';
  if (ctl.contacts) btn.title = `${ctl.contacts[idx]} closed`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function fmtSimTime(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./tryWorker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<TryWorkerRes>) => handleWorkerMessage(e.data);
  worker.onerror = ev => {
    codeError = { message: ev.message || 'The simulator stopped unexpectedly.' };
    isStopped = true;
    isPaused = false;
    renderPanel();
    host?.onSyncBar();
  };
  return worker;
}

function displayMcuName(rep: SimBoardReport | null): string | null {
  const clean = (rep?.mcuLabel ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  return clean || rep?.mcuSpecName || null;
}

function sendWorker(req: TryWorkerReq, transfer?: Transferable[]) {
  if (transfer && transfer.length > 0) ensureWorker().postMessage(req, transfer);
  else ensureWorker().postMessage(req);
}

function refreshFirmwareAvailability() {
  if (!host) return;
  const code = host.getCode();
  if (!code?.firmware) {
    firmwareBytesAvailable = null;
    firmwareCheckKey = '';
    return;
  }
  const key = `${host.getStorageKey()}|${code.name}|${code.firmware.size}`;
  if (firmwareCheckKey === key && firmwareBytesAvailable !== null) return;
  firmwareCheckKey = key;
  void hasFirmwareFiles(host.getStorageKey()).then(has => {
    if (firmwareCheckKey !== key) return;
    if (firmwareBytesAvailable !== has) {
      firmwareBytesAvailable = has;
      if (active && !isRunningView) renderPanel();
    }
  });
}

function appendSerial(chunk: string) {
  if (!chunk) return;
  serialBuf += chunk;
  const parts = serialBuf.split(/\r?\n/);
  serialBuf = parts.pop() ?? '';
  for (const line of parts) serialLines.push(line);
  if (serialLines.length > MAX_SERIAL_LINES) {
    serialLines = serialLines.slice(serialLines.length - MAX_SERIAL_LINES);
  }
}

function fullSerialText(): string {
  return serialBuf ? [...serialLines, serialBuf].join('\n') : serialLines.join('\n');
}

function resetSerial() {
  serialLines = [];
  serialBuf = '';
  if (liveDom) liveDom.serialBox.textContent = '';
}

function clear3DOverlays() {
  if (overlayGroup) {
    overlayGroup.removeFromParent();
    disposeObject(overlayGroup);
    overlayGroup = null;
  }
  if (pinLabelsGroup) {
    pinLabelsGroup.removeFromParent();
    disposeObject(pinLabelsGroup);
    pinLabelsGroup = null;
  }
  releaseHeld();
  keyLayer?.remove();
  keyLayer = null;
  ledMeshes.clear();
  burnMeshes.clear();
  displayMeshes.clear();
  servoHorns.clear();
  switchNubs.clear();
  restoreAllButtonPositions();
  buttonBaseZ.clear();
  buttonPressedState.clear();
  lastLabelKey = '';
  cachedChk = null;
  lastVisualSig = '';
  host?.getWiresMesh()?.setVoltageColors(null);
  if (voltsLegendEl) {
    voltsLegendEl.remove();
    voltsLegendEl = null;
  }
  host?.onSyncLabels();
  draw();
}

function restoreAllButtonPositions() {
  const pm = host?.getPartsMesh();
  if (!pm) return;
  for (const [partId, baseZ] of buttonBaseZ) {
    const grp = pm.partGroups.get(partId);
    if (grp) grp.position.z = baseZ;
  }
}

function partWorldBox(
  board: Board,
  layout: Layout,
  partId: string,
): { cx: number; cy: number; zTop: number; w: number; l: number; h: number; side: Side; offboard?: boolean } | null {
  const part = board.parts[partId];
  if (!part) return null;
  const gb = gluedBoxMm(board, partId);
  if (gb) {   // glued to the board: its body is where the checker says it is
    const zTop = outward(gb.side) > 0 ? Math.max(gb.z0, gb.z1) : Math.min(gb.z0, gb.z1);
    return { cx: gb.cx, cy: gb.cy, zTop, w: Math.max(2, gb.w), l: Math.max(2, gb.l), h: Math.max(1.5, Math.abs(gb.z1 - gb.z0)), side: gb.side, offboard: true };
  }
  if (part.kind === 'offboard') {
    const pads = padsLayoutMm(board, layout, partId);
    if (pads) return { cx: pads.box.cx, cy: pads.box.cy, zTop: pads.z, w: pads.box.w, l: pads.box.l, h: 1.5, side: pads.side, offboard: true };
    const obGrp = host?.getPartsMesh()?.offboardGroups.get(partId);
    if (!obGrp) return null;
    const body = obGrp.children[0] as THREE.Mesh | undefined;
    const params = body?.geometry instanceof THREE.BoxGeometry ? body.geometry.parameters : null;
    const w = params?.width ?? 16;
    const l = params?.height ?? 7.5;
    const h = params?.depth ?? 3.2;
    return {
      cx: obGrp.position.x,
      cy: obGrp.position.y,
      zTop: obGrp.position.z + h / 2,
      w,
      l,
      h,
      side: 'front',
      offboard: true,
    };
  }
  const pl = layout.placed[partId];
  if (!pl) return null;
  const box = bodyBoxMm(board, partId, pl);
  const w = Math.max(2, box.w);
  const l = Math.max(2, box.l);
  const h = Math.max(1.5, Math.abs(box.z1 - box.z0));
  const out = outward(pl.side);
  const zTop = out > 0 ? Math.max(box.z0, box.z1) : Math.min(box.z0, box.z1);
  return { cx: box.cx, cy: box.cy, zTop, w, l, h, side: pl.side };
}

let glowTexCache: THREE.CanvasTexture | null = null;
function getGlowTexture(): THREE.CanvasTexture {
  if (glowTexCache) return glowTexCache;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 31);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.35, 'rgba(255,255,255,0.75)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  glowTexCache = new THREE.CanvasTexture(c);
  glowTexCache.userData.cached = true;
  return glowTexCache;
}

function ensureOverlayGroup(): THREE.Group | null {
  if (!host) return null;
  if (!overlayGroup) {
    overlayGroup = new THREE.Group();
    overlayGroup.name = 'try-overlay';
    host.rootGroup.add(overlayGroup);
  }
  return overlayGroup;
}

function ensureVoltsLegend(maxV: number) {
  if (!host) return;
  if (!voltsLegendEl) {
    voltsLegendEl = el('div', 'volts');
    host.mainEl.append(voltsLegendEl);
  }
  const hi = Math.abs(maxV - Math.round(maxV)) < 0.05 ? `${Math.round(maxV)} V` : `${maxV.toFixed(1)} V`;
  voltsLegendEl.replaceChildren(document.createTextNode('0 V'), el('i'), document.createTextNode(hi));
}

function updateDisplay3D(board: Board, layout: Layout, frame: SimDisplayFrame) {
  const grp = ensureOverlayGroup();
  if (!grp) return;
  pictureHashes.set(frame.partId, frame.hash);
  if (!frame.rgba) return;

  const part = board.parts[frame.partId];
  const pl = layout.placed[frame.partId];
  const glass = part?.kind === 'onboard' && pl ? getPartScreenGlassMm(part) : null;
  const glassKey = glass ? `${glass.rect.join(',')}|${glass.z_mm}` : '';

  let entry = displayMeshes.get(frame.partId);
  if (!entry || entry.w !== frame.width || entry.h !== frame.height || entry.glassKey !== glassKey) {
    if (entry) {
      entry.holder.removeFromParent();
      entry.mesh.geometry.dispose();
      (entry.mesh.material as THREE.Material).dispose();
      entry.tex.dispose();
    }
    const wb = partWorldBox(board, layout, frame.partId);
    if (!wb) return;
    const canvas = document.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d')!;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.LinearFilter;

    const aspect = frame.width / Math.max(1, frame.height);

    let sw: number;
    let sh: number;
    let holder: THREE.Object3D;
    let mesh: THREE.Mesh;

    if (glass && part?.kind === 'onboard' && pl) {
      const [gx0, gy0, gw, gl] = glass.rect;
      const turn = displayTurn(part, gw, gl, frame.kind === 'digits' || frame.kind === 'lcd');   // which way the picture faces on the glass
      const [fitW, fitL] = turn % 180 ? [gl, gw] : [gw, gl];
      sw = fitW;
      sh = sw / aspect;
      if (sh > fitL) {
        sh = fitL;
        sw = sh * aspect;
      }
      const fillGlass = frame.kind === 'digits';
      if (fillGlass) {
        tex.repeat.set(fitW / sw, fitL / sh);
        tex.offset.set((1 - fitW / sw) / 2, (1 - fitL / sh) / 2);
      }
      const geo = new THREE.PlaneGeometry(fillGlass ? fitW : sw, fillGlass ? fitL : sh);
      const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, transparent: frame.kind === 'strip' });
      mesh = new THREE.Mesh(geo, mat);
      mesh.name = `try-screen-${frame.partId}`;
      mesh.position.set(gx0 + gw / 2, -(gy0 + gl / 2), glass.z_mm + 0.14);
      mesh.rotation.z = -turn * (Math.PI / 180);
      mesh.renderOrder = 8;

      const [px, py] = holeXY(board, colIndexOf(board, pl.col), rowIndexOf(board, pl.row));
      const so = partStandoffMm(part);
      const zBase = faceZ(board, pl.side) + outward(pl.side) * so;
      const rotRad = ((((pl.rot ?? 0) % 360) + 360) % 360) * (Math.PI / 180);
      const pivot = new THREE.Group();
      pivot.name = `try-screen-pivot-${frame.partId}`;
      pivot.position.set(px, py, zBase);
      if (pl.side === 'back') pivot.rotation.set(0, Math.PI, 0);
      const rotGroup = new THREE.Group();
      rotGroup.rotation.set(0, 0, -rotRad);
      rotGroup.add(mesh);
      pivot.add(rotGroup);
      holder = pivot;
    } else {
      const turn = displayTurn(part, wb.w, wb.l, frame.kind === 'digits' || frame.kind === 'lcd');
      const padW = (turn ? wb.l : wb.w) * 0.86;
      const padL = (turn ? wb.w : wb.l) * 0.72;
      sw = padW;
      sh = sw / aspect;
      if (sh > padL) {
        sh = padL;
        sw = sh * aspect;
      }
      const geo = new THREE.PlaneGeometry(sw, sh);
      const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, transparent: frame.kind === 'strip' });
      mesh = new THREE.Mesh(geo, mat);
      mesh.name = `try-screen-${frame.partId}`;
      const out = outward(wb.side);
      mesh.position.set(wb.cx, wb.cy, wb.zTop + out * 0.25);
      if (turn) mesh.rotation.z = -Math.PI / 2;
      if (wb.side === 'back') mesh.rotation.y = Math.PI;
      mesh.renderOrder = 8;
      holder = mesh;
    }
    grp.add(holder);
    entry = { holder, mesh, canvas, ctx, tex, w: frame.width, h: frame.height, glassKey, lit: 0 };
    displayMeshes.set(frame.partId, entry);
  }

  let lit = 0;
  for (let i = 0; i < frame.rgba.length; i += 4) {
    if (frame.rgba[i] > 80 || frame.rgba[i + 1] > 80 || frame.rgba[i + 2] > 80) lit++;
  }
  entry.lit = lit;
  const img = entry.ctx.createImageData(frame.width, frame.height);
  img.data.set(frame.rgba);
  entry.ctx.putImageData(img, 0, 0);
  entry.tex.needsUpdate = true;
}

function updateLedsAndBurn3D(board: Board, layout: Layout, step: SimStepResult) {
  const grp = ensureOverlayGroup();
  if (!grp) return;

  for (const [partId, st] of Object.entries(step.parts)) {
    const wb = partWorldBox(board, layout, partId);
    if (!wb) continue;
    const out = outward(wb.side);

    if (st.led) {
      let item = ledMeshes.get(partId);
      if (!item) {
        const radius = Math.max(1.6, Math.min(3.0, Math.min(wb.w, wb.l) * 0.45));
        const geo = new THREE.SphereGeometry(radius, 14, 10);
        const mat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(st.led.color),
          transparent: true,
          opacity: 0,
        });
        const dome = new THREE.Mesh(geo, mat);
        dome.name = `try-led-${partId}`;
        dome.position.set(wb.cx, wb.cy, wb.zTop - out * (radius * 0.25));
        const haloMat = new THREE.SpriteMaterial({
          map: getGlowTexture(),
          color: new THREE.Color(st.led.color),
          transparent: true,
          opacity: 0,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        const halo = new THREE.Sprite(haloMat);
        halo.name = `try-led-halo-${partId}`;
        halo.position.set(wb.cx, wb.cy, wb.zTop + out * 0.8);
        halo.scale.set(radius * 5.2, radius * 5.2, 1);
        halo.renderOrder = 15;
        grp.add(dome, halo);
        item = { dome, halo, mat, haloMat };
        ledMeshes.set(partId, item);
      }
      const b = st.led.brightness;
      const col = new THREE.Color(st.led.color);
      // Mix toward white at high brightness so it feels truly incandescent
      if (b > 0.5) col.lerp(new THREE.Color('#ffffff'), (b - 0.5) * 0.45);
      item.mat.color.copy(col);
      item.mat.opacity = b > 0.01 ? 0.35 + b * 0.65 : 0;
      item.dome.visible = b > 0.01;
      item.haloMat.color.set(st.led.color);
      item.haloMat.opacity = b > 0.01 ? 0.2 + b * 0.7 : 0;
      item.halo.visible = b > 0.01;
    }

    if (st.burned && !burnMeshes.has(partId)) {
      const r = Math.max(2.6, Math.min(wb.w, wb.l) * 0.6);
      const geo = new THREE.RingGeometry(r * 0.35, r, 18);
      const mat = new THREE.MeshBasicMaterial({ color: 0x1a1412, transparent: true, opacity: 0.88, side: THREE.DoubleSide });
      const ring = new THREE.Mesh(geo, mat);
      ring.name = `try-burn-${partId}`;
      ring.position.set(wb.cx, wb.cy, wb.zTop + out * 0.35);
      ring.renderOrder = 16;
      grp.add(ring);
      burnMeshes.set(partId, ring);
    }

    // Servo horn / stepper shaft rotation
    if (st.servoAngle !== undefined && st.servoAngle !== null) {
      let horn = servoHorns.get(partId);
      if (!horn) {
        horn = new THREE.Group();
        horn.name = `try-servo-${partId}`;
        const arm = new THREE.Mesh(
          new THREE.BoxGeometry(Math.max(6, wb.w * 0.75), 1.6, 1.0),
          new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.4 }),
        );
        arm.position.x = Math.max(2.5, wb.w * 0.28);
        horn.add(arm);
        horn.position.set(wb.cx, wb.cy, wb.zTop + out * 0.8);
        grp.add(horn);
        servoHorns.set(partId, horn);
      }
      horn.rotation.z = ((st.servoAngle - 90) * Math.PI) / 180;
    }

    // Switch actuator: tilting 3D chrome bat lever for toggle switches, flush recessed track + slider for slide switches
    if (st.switchPos !== undefined) {
      let nub = switchNubs.get(partId);
      if (!nub) {
        const part = board.parts[partId];
        const isToggle = /\btoggle\b/i.test(`${part?.source ?? ''} ${part?.label ?? ''}`);
        const pickUserData = { pickKind: wb.offboard ? 'offboard' : 'part', partId };
        let ax = 1, ay = 0, span = Math.max(wb.w, wb.l), cx = wb.cx, cy = wb.cy;
        if (wb.offboard) {
          ax = 0; ay = 1; span = Math.max(4.6, wb.l * 0.72); cx = wb.cx - 2.2;
        } else {
          const pl = layout.placed[partId];
          if (pl) {
            const coords = pinCoords(board, partId, pl);
            if (coords.length >= 2) {
              const [x0, y0] = holeXY(board, coords[0].c, coords[0].r);
              const [x1, y1] = holeXY(board, coords[coords.length - 1].c, coords[coords.length - 1].r);
              const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
              if (len > 0.1) { ax = dx / len; ay = dy / len; span = len; }
            }
          }
        }
        if (isToggle) {
          const holder = new THREE.Group();
          holder.name = `try-switch-${partId}`;
          holder.userData = pickUserData;
          const zCollar = wb.offboard ? wb.zTop + out * 0.3 : wb.zTop - out * 1.4;
          const collarGeo = new THREE.CylinderGeometry(1.3, 1.45, 1.1, 6);
          collarGeo.rotateX(Math.PI / 2);
          const collarMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.3, metalness: 0.7 });
          const collar = new THREE.Mesh(collarGeo, collarMat);
          collar.position.set(cx, cy, zCollar);
          collar.userData = pickUserData;
          holder.add(collar);

          const leverPivot = new THREE.Group();
          leverPivot.position.set(cx, cy, zCollar + out * 0.35);
          leverPivot.userData = pickUserData;
          const mat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.22, metalness: 0.78 });
          const batLen = 3.8;
          const shaftGeo = new THREE.CylinderGeometry(out > 0 ? 0.72 : 0.42, out > 0 ? 0.42 : 0.72, batLen, 12);
          shaftGeo.rotateX(Math.PI / 2);
          const shaft = new THREE.Mesh(shaftGeo, mat);
          shaft.position.set(0, 0, out * (batLen / 2));
          shaft.userData = pickUserData;
          const tip = new THREE.Mesh(new THREE.SphereGeometry(0.76, 12, 10), mat);
          tip.name = `try-switch-tip-${partId}`;
          tip.position.set(0, 0, out * batLen);
          tip.userData = pickUserData;
          leverPivot.add(shaft, tip);
          holder.add(leverPivot);
          grp.add(holder);
          const tiltAxis = new THREE.Vector3(-ay * out, ax * out, 0).normalize();
          nub = { holder, mesh: tip, mat, leverPivot, tiltAxis, isToggle: true, ax, ay, span, cx, cy, z: zCollar };
          switchNubs.set(partId, nub);
        } else {
          const holder = new THREE.Group();
          holder.name = `try-switch-${partId}`;
          holder.userData = pickUserData;
          const slotLen = wb.offboard ? span + 1.0 : Math.min(Math.max(wb.w, wb.l) * 0.92, span + 2.2);
          const slotW = wb.offboard ? 2.2 : 2.1;
          const slotH = wb.offboard ? 0.4 : 1.9;
          const slotZ = wb.offboard ? wb.zTop + out * 0.2 : wb.zTop - out * 0.9;
          const track = new THREE.Mesh(
            new THREE.BoxGeometry(slotLen, slotW, slotH),
            new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7, metalness: 0.1 }),
          );
          track.position.set(cx, cy, slotZ);
          track.rotation.z = Math.atan2(ay, ax);
          track.userData = pickUserData;
          holder.add(track);
          const mat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.35, metalness: 0.25 });
          const mesh = new THREE.Mesh(
            wb.offboard ? new THREE.BoxGeometry(2.0, 2.0, 1.6) : new THREE.BoxGeometry(1.7, 1.5, 1.5),
            mat,
          );
          mesh.name = `try-switch-tip-${partId}`;
          mesh.rotation.z = Math.atan2(ay, ax);
          mesh.userData = pickUserData;
          const z = wb.offboard ? wb.zTop + out * 0.9 : wb.zTop + out * 0.35;
          mesh.position.set(cx, cy, z);
          holder.add(mesh);
          grp.add(holder);
          nub = { holder, mesh, mat, isToggle: false, ax, ay, span, cx, cy, z };
          switchNubs.set(partId, nub);
        }
      }
      const on = Boolean(st.switchPos);
      if (nub.isToggle && nub.leverPivot && nub.tiltAxis) {
        nub.leverPivot.setRotationFromAxisAngle(nub.tiltAxis, (on ? 1 : -1) * 0.44);
        nub.mat.color.setHex(on ? 0xf8fafc : 0xcbd5e1);
      } else {
        const shift = (on ? 0.28 : -0.28) * nub.span;
        nub.mesh.position.set(nub.cx + nub.ax * shift, nub.cy + nub.ay * shift, nub.z);
        nub.mat.color.setHex(on ? 0xe2e8f0 : 0x94a3b8);
      }
    }

    // Button visible press depression on its 3D partGroup
    if (st.pressed !== undefined) {
      const pm = host?.getPartsMesh();
      const pGrp = pm?.partGroups.get(partId);
      if (pGrp) {
        if (!buttonBaseZ.has(partId)) buttonBaseZ.set(partId, pGrp.position.z);
        const baseZ = buttonBaseZ.get(partId)!;
        const pressed = Boolean(st.pressed);
        if (buttonPressedState.get(partId) !== pressed) {
          buttonPressedState.set(partId, pressed);
          pGrp.position.z = pressed ? baseZ - out * 0.65 : baseZ;
        }
      }
    }
  }
}

let cachedChk: ReturnType<typeof checkLayout> | null = null;
let lastVisualSig = '';

function updateWireVoltageColors(board: Board, layout: Layout, step: SimStepResult): boolean {
  const wm = host?.getWiresMesh();
  if (!wm) return false;
  if (!cachedChk) cachedChk = checkLayout(board, layout);
  const chk = cachedChk;
  const colors = new Map<string, string>();
  let sig = '';
  for (const w of layout.wires ?? []) {
    let v = step.holeVolts[w.a] ?? step.holeVolts[w.b];
    if (v === undefined) {
      const root = chk.find(w.a);
      const meta = chk.compMeta.get(root);
      if (meta) {
        for (const pr of meta.pins) {
          if (step.pinVolts[pr] !== undefined) {
            v = step.pinVolts[pr];
            break;
          }
        }
      }
    }
    const hex = voltageColor(v ?? 0, step.supplyMaxV);
    colors.set(w.id, hex);
    sig += hex;
  }
  const ledSig = Object.entries(step.parts).map(([k, p]) => `${k}:${p.led?.brightness ?? ''}:${p.pressed ?? ''}:${p.switchPos ?? ''}:${p.burned ?? ''}:${p.servoAngle ?? ''}`).join(',');
  const dispSig = step.displays.map(d => `${d.partId}:${d.version}`).join(',');
  const fullSig = `${sig}|${ledSig}|${dispSig}`;
  if (fullSig === lastVisualSig) return false;
  lastVisualSig = fullSig;
  wm.setVoltageColors(colors);
  return true;
}

function makeVoltPinSprite(text: string): THREE.Sprite {
  const padX = 10, fontSize = 24, h = 38;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  const mono = cssVar('--mono', 'ui-monospace, Menlo, monospace');
  ctx.font = `bold ${fontSize}px ${mono}`;
  canvas.width = Math.max(44, Math.ceil(ctx.measureText(text).width) + padX * 2);
  canvas.height = h;
  ctx.fillStyle = 'rgba(20, 26, 28, 0.9)';
  ctx.fillRect(0, 0, canvas.width, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, canvas.width - 2, h - 2);
  ctx.font = `bold ${fontSize}px ${mono}`;
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, canvas.width / 2, h / 2 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  const worldH = 1.65;
  sprite.scale.set((canvas.width / h) * worldH, worldH, 1);
  sprite.renderOrder = 22;
  return sprite;
}

export function syncVoltagePinLabels() {
  if (!host) return;
  const show = active && isRunningView && host.getLabelsOn() && latestStep !== null;
  if (!show) {
    if (pinLabelsGroup) {
      pinLabelsGroup.removeFromParent();
      disposeObject(pinLabelsGroup);
      pinLabelsGroup = null;
      lastLabelKey = '';
    }
    return;
  }
  const board = host.getBoard();
  const layout = host.getLayout();
  if (!board || !layout || !latestStep) return;

  const face = facingSide();
  const items: { text: string; x: number; y: number; z: number }[] = [];
  for (const [partId, pl] of Object.entries(layout.placed)) {
    const part = board.parts[partId];
    if (!part || part.kind !== 'onboard') continue;
    const coords = pinCoords(board, partId, pl);
    const z = faceZ(board, face) + outward(face) * 2.1;
    for (const pc of coords) {
      if (!pc.inBounds) continue;
      const v = latestStep.pinVolts[pc.pinRef];
      const text = v !== undefined ? `${pc.pinName} ${v.toFixed(1)} V` : pc.pinName;
      const [x, y] = holeXY(board, pc.c, pc.r);
      items.push({ text, x, y, z });
    }
  }

  const key = `${face}|${items.map(i => i.text).join(',')}`;
  if (key === lastLabelKey) return;
  lastLabelKey = key;

  if (pinLabelsGroup) {
    pinLabelsGroup.removeFromParent();
    disposeObject(pinLabelsGroup);
  }
  pinLabelsGroup = new THREE.Group();
  pinLabelsGroup.name = 'try-pin-labels';
  for (const it of items) {
    const s = makeVoltPinSprite(it.text);
    s.position.set(it.x, it.y, it.z);
    pinLabelsGroup.add(s);
  }
  host.rootGroup.add(pinLabelsGroup);
}

function applyStepTo3D(step: SimStepResult) {
  if (!host || !active) return;
  const board = host.getBoard();
  const layout = host.getLayout();
  if (!board || !layout) return;

  ensureVoltsLegend(step.supplyMaxV);
  const changed = updateWireVoltageColors(board, layout, step);
  if (changed) {
    updateLedsAndBurn3D(board, layout, step);
    for (const d of step.displays) updateDisplay3D(board, layout, d);
    syncVoltagePinLabels();
    host.onSyncLabels();
    draw();
  }
}

function applyStepToLivePanel(step: SimStepResult) {
  if (!liveDom) return;
  const mcuName = displayMcuName(report);
  const unpowered = Boolean(report?.hasMcu && !step.powered);
  liveDom.chipLine.classList.toggle('is-paused', isPaused && !isStopped);
  liveDom.chipLine.classList.toggle('is-stopped', isStopped);
  liveDom.chipLine.classList.toggle('is-unpowered', unpowered && !isPaused && !isStopped);
  liveDom.chipText.textContent = isStopped
    ? 'Stopped'
    : isPaused
      ? 'Paused'
      : unpowered
        ? 'No power'
        : mcuName
          ? `Running on ${mcuName}`
          : 'Switched on';

  // Smooth exponential moving average for speed indicator
  if (step.speed > 0 && Number.isFinite(step.speed)) {
    speedAvg = speedAvg * 0.75 + Math.min(2, step.speed) * 0.25;
  }
  const speedSuffix = !isPaused && !isStopped && speedAvg < 0.92 ? ` (${speedAvg.toFixed(1)}x)` : '';
  liveDom.timeSpan.textContent = `${fmtSimTime(step.simTime)}${speedSuffix}`;
  liveDom.changedNotice.hidden = !boardChanged;

  // Unpowered MCU notice (amber .try-notice, not red burn alert; disappears automatically when power returns)
  const isMcuPowerFault = (f: SimFault) => f.code === 'no-power' && f.partId === report?.mcuPartId;
  const pFault = unpowered ? (step.faults.find(isMcuPowerFault) ?? null) : null;
  if (pFault) {
    liveDom.powerNotice.hidden = false;
    liveDom.powerTitle.textContent = pFault.title;
    liveDom.powerBody.textContent = pFault.detail;
  } else {
    liveDom.powerNotice.hidden = true;
  }

  // Worst electrical/code fault, one at a time (excluding the amber MCU no-power notice)
  const top = step.faults.find(f => !isMcuPowerFault(f)) ?? null;
  if (top) {
    liveDom.alertBtn.hidden = false;
    liveDom.alertTitle.textContent = top.title;
    liveDom.alertBody.textContent = top.detail;
    liveDom.alertBtn.dataset.faultId = top.id;
    lastFaultId = top.id;
  } else if (codeError) {
    liveDom.alertBtn.hidden = false;
    liveDom.alertTitle.textContent = 'Stopped';
    liveDom.alertBody.textContent = codeError.message;
    liveDom.alertBtn.dataset.faultId = '';
    lastFaultId = '';
  } else {
    liveDom.alertBtn.hidden = true;
    lastFaultId = '';
  }

  // Quiet missing-wire notes
  const notes = step.missingNotes;
  if (notes.length > 0) {
    const key = notes.join('|');
    if (liveDom.notesWrap.dataset.key !== key) {
      liveDom.notesWrap.dataset.key = key;
      liveDom.notesWrap.replaceChildren(...notes.map(n => el('p', 'try-hint', n)));
    }
    liveDom.notesWrap.hidden = false;
  } else {
    liveDom.notesWrap.hidden = true;
  }

  // Serial output
  const said = fullSerialText();
  if (liveDom.serialBox.textContent !== said) {
    liveDom.serialBox.textContent = said;
    liveDom.serialBox.scrollTop = liveDom.serialBox.scrollHeight;
  }
  liveDom.serialForm.hidden = !step.readsSerial;

  // Pins in use (only rebuild DOM when text changes)
  const pinsSig = step.pins.map(p => `${p.pinName}:${p.volts.toFixed(1)}`).join('|');
  if (liveDom.pinsList.dataset.sig !== pinsSig) {
    liveDom.pinsList.dataset.sig = pinsSig;
    liveDom.pinsSummary.textContent = `${step.pins.length} ${step.pins.length === 1 ? 'pin' : 'pins'} in use`;
    const pinRows: HTMLElement[] = [];
    for (const p of step.pins) {
      const row = el('div', 'try-pin-row');
      row.append(
        el('span', 'try-pin-name', p.pinName),
        el('span', 'try-pin-join', p.joinedTo.length ? p.joinedTo.join(', ') : 'not wired'),
        el('span', 'try-pin-v', `${p.volts.toFixed(1)} V`),
      );
      pinRows.push(row);
    }
    liveDom.pinsList.replaceChildren(...pinRows);
  }

  // Sync pressed state and switch leg labels on Touch These buttons
  for (const ctl of report?.controls ?? []) if (liveDom.ctlButtons.has(ctl.id)) syncCtlUi(ctl, controlValues.get(ctl.id) ? 1 : 0);
  if (isPaused || isStopped) releaseHeld();
  syncKeyLayer();
}

function handleStepAudio(step: SimStepResult) {
  if (step.stopped || isPaused || !active) { audioPlayer?.stop(); return; }
  const bz: Record<string, number> = {};
  for (const [pid, st] of Object.entries(step.parts)) if ((st.buzzerHz ?? 0) > 0) bz[pid] = st.buzzerHz!;
  const hasBuzzer = Object.keys(bz).length > 0, hasI2s = Boolean(step.audio?.heard);
  if ((hasBuzzer || hasI2s) && !heardAudio) { heardAudio = true; if (liveDom) liveDom.soundBtn.hidden = false; }
  if (!audioUnlocked) return;
  if (hasI2s || hasBuzzer) {
    if (!audioPlayer) { audioPlayer = new I2sPlayer(); audioPlayer.setMuted(soundMuted); }
    if (hasI2s && step.audio) audioPlayer.push(step.audio);
  }
  audioPlayer?.syncBuzzers(bz);
}

function handleWorkerMessage(msg: TryWorkerRes) {
  if (msg.kind === 'inspect') {
    if (msg.seq !== inspectSeq) return;
    report = msg.report;
    if (!selectedPower && report.selectedPower) selectedPower = report.selectedPower;
    for (const ctl of report.controls) {
      if (!controlValues.has(ctl.id)) controlValues.set(ctl.id, ctl.value);
    }
    if (pendingAutoRun && active && !isRunningView) { pendingAutoRun = false; startRun(); return; }
    if (active && !isRunningView) renderPanel();
    host?.onSyncBar();
    return;
  }

  if (msg.kind === 'starter') {
    if (msg.seq !== starterSeq) return;
    if (msg.error || !msg.text) {
      codeError = { message: msg.error || 'Could not write a test program for this board.' };
      renderPanel();
      return;
    }
    codeError = null;
    const next: ProjectCode = { name: msg.name || 'test.ino', text: msg.text };
    void replaceCode(next).then(() => { showEditor = true; renderPanel(); });
    return;
  }

  if (msg.kind === 'loading') {
    if (msg.seq !== startSeq) return;
    espLoading = { loaded: msg.loaded, total: msg.total };
    const progEl = host?.panelEl.querySelector<HTMLElement>('[data-role="esp-loading-text"]');
    if (progEl) {
      progEl.textContent = formatEspLoadingText(espLoading);
    } else if (active && !isRunningView) {
      renderPanel();
    }
    return;
  }

  if (msg.kind === 'error') {
    if (msg.seq !== undefined && msg.seq !== startSeq) return;
    espLoading = null;
    codeError = { message: msg.message, line: msg.line };
    if (isRunningView) {
      isStopped = true;
      isPaused = false;
      audioPlayer?.stop();
    } else if (msg.line !== undefined) {
      showEditor = true;
    }
    renderPanel();
    host?.onSyncBar();
    return;
  }

  if (msg.kind === 'started') {
    if (msg.seq !== startSeq) return;
    espLoading = null;
    report = msg.report;
    latestStep = msg.step;
    startMs = msg.startMs;
    speedAvg = 1;
    codeError = null;
    boardChanged = false;
    runBoardSig = boardSig();
    isRunningView = true;
    isPaused = false;
    isStopped = msg.step.stopped;
    resetSerial();
    appendSerial(msg.step.serialChunk);
    pictureHashes.clear();
    clear3DOverlays();
    renderPanel();
    applyStepToLivePanel(msg.step);
    applyStepTo3D(msg.step);
    handleStepAudio(msg.step);
    host?.onSyncBar();
    return;
  }

  if (msg.kind === 'step') {
    if (!isRunningView) return;
    latestStep = msg.step;
    isStopped = msg.step.stopped;
    appendSerial(msg.step.serialChunk);
    applyStepToLivePanel(msg.step);
    applyStepTo3D(msg.step);
    handleStepAudio(msg.step);
    if (msg.step.stopped) host?.onSyncBar();
  }
}

function requestInspect() {
  if (!host) return;
  const board = host.getBoard();
  const layout = host.getLayout();
  if (!board || !layout) return;
  inspectSeq = ++seq;
  sendWorker({
    kind: 'inspect',
    seq: inspectSeq,
    board,
    layout,
    power: selectedPower,
    supplyVolts,
  });
}

function controlRequest(ctl: SimControl, v: number): TryControlReq {
  if (ctl.kind === 'pot') return { kind: 'input', controlId: ctl.id, value: v / 100 };
  if (ctl.kind === 'sensor' && ctl.knob) return { kind: 'sensor', partId: ctl.partId, knob: ctl.knob, value: v };
  return { kind: 'input', controlId: ctl.id, value: v };
}

function formatEspLoadingText(st: { loaded: number; total: number | null }): string {
  if (st.total && st.total > 0) {
    const pct = Math.min(100, Math.round((st.loaded / st.total) * 100));
    return `Getting the ESP32 ready (${pct}%)`;
  }
  if (st.loaded > 0) {
    return `Getting the ESP32 ready (${formatFirmwareSize(st.loaded)})`;
  }
  return 'Getting the ESP32 ready';
}

function startRun() {
  if (!host) return;
  const board = host.getBoard();
  const layout = host.getLayout();
  if (!board || !layout) return;
  const code = host.getCode();

  if (report?.hasMcu) {
    if (!code || (!code.firmware && !code.text.trim())) {
      codeError = { message: 'Add code first, or write a test for this board.' };
      renderPanel();
      return;
    }
  }

  codeError = null;
  pendingEnvChoices = null;
  activeFaultHighlight = null;
  audioPlayer?.stop();
  audioPlayer?.resume();
  heardAudio = false;
  host.onHighlightFault([], []);
  startSeq = ++seq;
  const mySeq = startSeq;
  // Switches and sliders keep their place over a restart; a held button does not.
  const controls: TryControlReq[] = [];
  for (const ctl of report?.controls ?? []) {
    if (ctl.kind === 'button') controlValues.set(ctl.id, 0);
    const v = controlValues.get(ctl.id);
    if (v !== undefined && v !== ctl.value) controls.push(controlRequest(ctl, v));
  }

  if (report?.hasMcu !== false && code?.firmware) {
    const storageKey = host.getStorageKey();
    void loadFirmwareFiles(storageKey).then(files => {
      if (mySeq !== startSeq) return;
      if (!files || files.length === 0) {
        firmwareBytesAvailable = false;
        codeError = {
          message: `Drop ${code.name} again to run it here. Firmware is not saved in the project file.`,
        };
        renderPanel();
        return;
      }
      if (report && !report.mcuIsEsp) {
        codeError = {
          message: `ESP32 firmware (.bin) only runs on ESP32 boards. ${displayMcuName(report) ?? 'This board'} uses ${report.mcuLanguage === 'arduino' ? 'a sketch (.ino) or .hex file' : 'MicroPython (.py)'}.`,
        };
        renderPanel();
        return;
      }
      try {
        prepareEspFirmware({ name: code.name, files }, report?.mcuChip ?? null);
      } catch (err) {
        codeError = { message: err instanceof Error ? err.message : String(err) };
        renderPanel();
        return;
      }
      const codePayload: SimCodeInput = { name: code.name, files };
      const transfer: Transferable[] = files.map(f => f.bytes.buffer);
      sendWorker(
        {
          kind: 'start',
          seq: mySeq,
          controls,
          board,
          layout,
          code: codePayload,
          power: selectedPower,
          supplyVolts,
        },
        transfer,
      );
    });
    return;
  }

  sendWorker({
    kind: 'start',
    seq: mySeq,
    controls,
    board,
    layout,
    code: report?.hasMcu === false ? null : code,
    power: selectedPower,
    supplyVolts,
  });
}

function handleTextCodeFile(file: File) {
  if (file.size > MAX_CODE_BYTES) {
    codeError = { message: `Code is too large (${Math.ceil(file.size / 1024)} KB, limit is 200 KB).` };
    renderPanel();
    return;
  }
  file
    .text()
    .then(text => {
      const bytes = new TextEncoder().encode(text).length;
      if (bytes > MAX_CODE_BYTES) {
        codeError = { message: `Code is too large (${Math.ceil(bytes / 1024)} KB, limit is 200 KB).` };
        renderPanel();
        return;
      }
      codeError = null;
      pendingEnvChoices = null;
      void replaceCode({ name: file.name.slice(0, 120), text }).then(() => startRun());
    })
    .catch(() => {
      codeError = { message: 'Could not read that file.' };
      renderPanel();
    });
}

function detectBuildChip(files: readonly SimCodeFile[]): EspChipId | null {
  if (files.length === 1) return inspectSingleEspBinary(files[0].bytes).chip;
  for (const f of files) {
    const info = inspectSingleEspBinary(f.bytes);
    if (info.chip) return info.chip;
    const hdr = parseEspImageHeader(f.bytes, 0);
    if (hdr?.chip) return hdr.chip;
  }
  return null;
}

export function buildFirmwareProjectCode(displayName: string, files: readonly SimCodeFile[], expectedChip: EspChipId | null = null): ProjectCode {
  const prepared = prepareEspFirmware({ name: displayName, files: [...files] }, expectedChip);
  return {
    name: displayName.slice(0, 120),
    text: '',
    firmware: {
      chip: prepared.chip,
      size: prepared.flashImage.length,
      parts: files.map(f => f.name.slice(0, 120)),
    },
  };
}

export async function storeProjectFirmware(storageKey: string, displayName: string, files: readonly SimCodeFile[]): Promise<ProjectCode> {
  const code = buildFirmwareProjectCode(displayName, files, null);
  await saveFirmwareFiles(storageKey, files);
  return code;
}

async function commitFirmwareFiles(displayName: string, files: SimCodeFile[], envName?: string) {
  if (!host) return;
  if (report?.hasMcu && !report.mcuIsEsp) {
    codeError = {
      message: `ESP32 firmware (.bin) only runs on ESP32 boards. ${displayMcuName(report) ?? 'This board'} uses ${report.mcuLanguage === 'arduino' ? 'a sketch (.ino) or .hex file' : 'MicroPython (.py)'}.`,
    };
    renderPanel();
    return;
  }

  // Single lone app-only .bin: check wrong chip first, else give short two-way guidance
  if (files.length === 1) {
    const info = inspectSingleEspBinary(files[0].bytes);
    if (info.kind === 'app-only' && (!info.chip || !report?.mcuChip || info.chip === report.mcuChip)) {
      codeError = { message: appOnlyGuidanceMessage(envName || undefined) };
      renderPanel();
      return;
    }
  }

  let next: ProjectCode;
  try {
    next = buildFirmwareProjectCode(displayName, files, report?.mcuChip ?? null);
  } catch (err) {
    codeError = { message: err instanceof Error ? err.message : String(err) };
    renderPanel();
    return;
  }

  codeError = null;
  pendingEnvChoices = null;
  showEditor = false;
  await replaceCode(next, files);
  renderPanel();
}

function sameCode(a: ProjectCode | null, b: ProjectCode | null): boolean {
  if (!a || !b) return a === b;
  return a.name === b.name && a.text === b.text && a.firmware?.chip === b.firmware?.chip && a.firmware?.size === b.firmware?.size;
}

async function replaceCode(next: ProjectCode | null, fwFiles?: SimCodeFile[]): Promise<void> {
  if (!host) return;
  const key = host.getStorageKey(), pKey = prevFirmwareKey(key);
  const cur = host.getCode(), prev = host.getCodePrev();
  const keepCur = Boolean(cur && !sameCode(cur, next));
  if (keepCur) { if (cur?.firmware) await moveFirmwareFiles(key, pKey); else await deleteFirmwareFiles(pKey); }
  if (fwFiles) {
    await saveFirmwareFiles(key, fwFiles);
    firmwareBytesAvailable = true;
    firmwareCheckKey = next?.firmware ? `${key}|${next.name}|${next.firmware.size}` : '';
  } else {
    await deleteFirmwareFiles(key);
    firmwareBytesAvailable = null;
    firmwareCheckKey = '';
  }
  host.onSaveCode(next, keepCur ? cur : prev);
}

async function putBackCode(): Promise<void> {
  if (!host) return;
  const prev = host.getCodePrev();
  if (!prev) return;
  const cur = host.getCode(), key = host.getStorageKey();
  if (cur?.firmware || prev.firmware) await swapFirmwareFiles(key, prevFirmwareKey(key));
  codeError = null; pendingEnvChoices = null; showEditor = false;
  firmwareBytesAvailable = null; firmwareCheckKey = '';
  host.onSaveCode(prev, cur);
  refreshFirmwareAvailability();
  renderPanel();
}

async function readNamedBinFiles(
  paths: readonly string[],
  readFile: (path: string) => Promise<File>,
): Promise<SimCodeFile[]> {
  const out: SimCodeFile[] = [];
  for (const p of paths) {
    const f = await readFile(p);
    const buf = new Uint8Array(await f.arrayBuffer());
    const base = p.replace(/^.*[/\\]/, '') || f.name;
    out.push({ name: base, bytes: buf });
  }
  return out;
}

async function ensureReportReady(): Promise<SimBoardReport | null> {
  if (report) return report;
  requestInspect();
  const deadline = performance.now() + 2000;
  while (!report && performance.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  return report;
}

async function handleFirmwarePaths(
  paths: readonly string[],
  readFile: (path: string) => Promise<File>,
) {
  pendingEnvChoices = null;
  await ensureReportReady();
  if (report?.hasMcu && !report.mcuIsEsp) {
    codeError = {
      message: `ESP32 firmware (.bin) only runs on ESP32 boards. ${displayMcuName(report) ?? 'This board'} uses ${report.mcuLanguage === 'arduino' ? 'a sketch (.ino) or .hex file' : 'MicroPython (.py)'}.`,
    };
    renderPanel();
    return;
  }

  const builds = findFirmwareBuilds(paths);
  if (builds.length === 0) {
    codeError = {
      message: 'No ESP32 .bin firmware files found there. Drop a .merged.bin file or a .pio/build/<name> folder.',
    };
    renderPanel();
    return;
  }

  const complete = builds.filter(b => b.kind === 'merged' || b.kind === 'parts' || b.kind === 'single');
  try {
    if (complete.length === 0) {
      const first = builds[0];
      const files = await readNamedBinFiles(first.paths, readFile);
      await commitFirmwareFiles(first.displayName, files, first.envName);
      return;
    }

    if (complete.length === 1) {
      const chosen = complete[0];
      const files = await readNamedBinFiles(chosen.paths, readFile);
      await commitFirmwareFiles(chosen.displayName, files, chosen.envName);
      return;
    }

    // Multiple environments: read each build's .bin files and check chips
    const choices: Array<{
      envName: string;
      displayName: string;
      chip: EspChipId | null;
      files: SimCodeFile[];
    }> = [];
    for (const b of complete) {
      const files = await readNamedBinFiles(b.paths, readFile);
      choices.push({
        envName: b.envName || b.displayName,
        displayName: b.displayName,
        chip: detectBuildChip(files),
        files,
      });
    }

    const boardChip = report?.mcuChip ?? null;
    if (boardChip) {
      const matching = choices.filter(c => c.chip === boardChip);
      if (matching.length === 1) {
        const hit = matching[0];
        await commitFirmwareFiles(hit.displayName, hit.files, hit.envName);
        return;
      }
    }

    codeError = null;
    pendingEnvChoices = choices;
    renderPanel();
  } catch {
    codeError = { message: 'Could not read those firmware files.' };
    renderPanel();
  }
}

function handleSelectedFileList(fileList: FileList | File[]) {
  const arr = Array.from(fileList);
  if (arr.length === 0) return;

  // Single non-.bin file (not inside a folder): standard text sketch / Python / hex
  if (arr.length === 1) {
    const f = arr[0];
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    if (!f.name.toLowerCase().endsWith('.bin') && !rel.includes('/')) {
      handleTextCodeFile(f);
      return;
    }
  }

  const byPath = new Map<string, File>();
  const paths: string[] = [];
  for (const f of arr) {
    const p = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    byPath.set(p, f);
    paths.push(p);
  }
  void handleFirmwarePaths(paths, async p => byPath.get(p)!);
}

interface FsEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (ok: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (entries: FsEntryLike[]) => void, err?: (e: unknown) => void) => void };
}

function readAllDirEntries(reader: NonNullable<FsEntryLike['createReader']> extends () => infer R ? R : never): Promise<FsEntryLike[]> {
  return new Promise(resolve => {
    const all: FsEntryLike[] = [];
    const next = () => {
      reader.readEntries(
        batch => {
          if (!batch || batch.length === 0) resolve(all);
          else {
            all.push(...batch);
            next();
          }
        },
        () => resolve(all),
      );
    };
    next();
  });
}

async function handleDropTransfer(dt: DataTransfer | null) {
  if (!dt) return;
  const items = dt.items;
  const entries: FsEntryLike[] = [];
  let hasDir = false;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i] as DataTransferItem & { webkitGetAsEntry?: () => FsEntryLike | null };
      if (typeof it.webkitGetAsEntry === 'function') {
        const entry = it.webkitGetAsEntry();
        if (entry) {
          entries.push(entry);
          if (entry.isDirectory) hasDir = true;
        }
      }
    }
  }

  if (!hasDir) {
    if (dt.files && dt.files.length > 0) handleSelectedFileList(dt.files);
    return;
  }

  // Walk directories lazily without ever opening non-matching files (prevents reading source/secrets).
  const fileEntries = new Map<string, FsEntryLike>();
  const paths: string[] = [];
  let scanned = 0;

  const walk = async (entry: FsEntryLike, parentSegs: string[]) => {
    if (scanned >= MAX_SCAN_ENTRIES) return;
    scanned++;
    if (entry.isFile) {
      const rel = [...parentSegs, entry.name].join('/');
      paths.push(rel);
      fileEntries.set(rel, entry);
      return;
    }
    if (entry.isDirectory && entry.createReader) {
      const nextSegs = [...parentSegs, entry.name];
      if (shouldSkipScanDir(nextSegs)) return;
      const children = await readAllDirEntries(entry.createReader());
      for (const child of children) {
        if (scanned >= MAX_SCAN_ENTRIES) break;
        await walk(child, nextSegs);
      }
    }
  };

  for (const e of entries) {
    if (scanned >= MAX_SCAN_ENTRIES) break;
    await walk(e, []);
  }

  await handleFirmwarePaths(paths, path =>
    new Promise<File>((resolve, reject) => {
      const ent = fileEntries.get(path);
      if (!ent?.file) reject(new Error('Missing file entry'));
      else ent.file(resolve, reject);
    }),
  );
}

function triggerButtonInput(ctl: SimControl, value: number) {
  controlValues.set(ctl.id, value);
  sendWorker({ kind: 'input', controlId: ctl.id, value });
  syncCtlUi(ctl, value);
}

/** Pressed state on the Touch these button and on both keycaps. */
function syncCtlUi(ctl: SimControl, value: number) {
  const btn = liveDom?.ctlButtons.get(ctl.id);
  if (btn) {
    btn.setAttribute('aria-pressed', String(Boolean(value)));
    if (ctl.kind === 'switch') syncSwitchButton(btn, ctl, value);
  }
  for (const k of keyEls.get(ctl.id) ?? []) k.classList.toggle('is-down', Boolean(value));
}

/** Let go of a button unless another key or finger still holds it. */
function letGo(ctl: SimControl) {
  if (![...heldKeys.values(), ...heldPointers.values()].some(c => c.id === ctl.id)) triggerButtonInput(ctl, 0);
}

function releaseHeld() {
  const held = [...heldKeys.values(), ...heldPointers.values()];
  heldKeys.clear();
  heldPointers.clear();
  for (const ctl of held) triggerButtonInput(ctl, 0);
}

function computeKeys() {
  const parts = host?.getBoard()?.parts ?? {}, ctls = report?.controls ?? [];
  keyOf = defaultKeys(ctls, storedKeys(ctls, parts));
  armedCtl = null;
  ctlOfKey.clear();
  keyEls.clear();
  for (const c of ctls) if (keyOf.has(c.id)) ctlOfKey.set(keyOf.get(c.id)!, c);
}

const addKeyEl = (id: string, k: HTMLElement) => keyEls.set(id, [...(keyEls.get(id) ?? []), k]);

function keyCap(ctl: SimControl, key: string): HTMLButtonElement {
  const b = el('button', 'try-key'), k = el('kbd', undefined, keyGlyph(key));
  b.type = 'button';
  b.dataset.keyCtl = ctl.id;
  b.title = 'Change key';
  b.append(k);
  addKeyEl(ctl.id, k);
  b.addEventListener('click', () => { armedCtl = ctl.id; k.textContent = '…'; b.focus(); });
  b.addEventListener('blur', () => { if (armedCtl === ctl.id) { armedCtl = null; k.textContent = keyGlyph(key); } });
  return b;
}

/** Give a control a key (null: back to the default); a control that had that key takes this one's. */
function setKey(id: string, key: string | null) {
  const ctls = report?.controls ?? [], ctl = ctls.find(c => c.id === id);
  if (!ctl || !host) return;
  releaseHeld();
  const waysOf = (c: SimControl) => c.way === undefined ? undefined : ctls.filter(x => x.partId === c.partId && x.way !== undefined).length;
  const other = key ? ctlOfKey.get(key) : undefined, mine = keyOf.get(id);
  const changes: KeyChange[] = [];
  if (other && other.id !== id && mine) changes.push({ partId: other.partId, way: other.way, ways: waysOf(other), key: mine });
  changes.push({ partId: ctl.partId, way: ctl.way, ways: waysOf(ctl), key });
  host.onSetPartKeys(changes);
}

const typing = () => { const a = document.activeElement; return a instanceof HTMLElement && (a.isContentEditable || a.matches('textarea, select, input:not([type=range]):not([type=checkbox]):not([type=radio])')); };

function onKey(e: KeyboardEvent) {
  const k = keyName(e.key);
  if (e.type === 'keyup') {
    const ctl = k ? heldKeys.get(k) : undefined;
    if (!ctl) return;
    heldKeys.delete(k!);
    letGo(ctl);
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (armedCtl && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const del = e.key === 'Backspace' || e.key === 'Delete';
    if (!k && !del && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    const id = armedCtl;
    armedCtl = null;
    if (e.key === 'Escape') renderPanel();
    else setKey(id, del ? null : k);
    return;
  }
  if (!k || e.ctrlKey || e.metaKey || e.altKey || typing() || !active || !isRunningView || isPaused || isStopped) return;
  const ctl = ctlOfKey.get(k);
  if (!ctl || document.querySelector('dialog[open], details.menu[open], #home')) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat || heldKeys.has(k)) return;
  if (ctl.kind === 'switch') triggerButtonInput(ctl, controlValues.get(ctl.id) ? 0 : 1);
  else { heldKeys.set(k, ctl); triggerButtonInput(ctl, 1); }
}

function buildKeyLayer() {
  keyLayer?.remove();
  keyLayer = null;
  keyCaps.length = 0;
  for (const ctl of report?.controls ?? []) {
    const key = keyOf.get(ctl.id);
    if (!key || ctl.way !== undefined) continue;
    keyLayer ??= el('div', 'try-keys');
    const cap = el('kbd', undefined, keyGlyph(key));
    cap.dataset.keyCtl = ctl.id;
    addKeyEl(ctl.id, cap);
    keyLayer.append(cap);
    keyCaps.push({ el: cap, partId: ctl.partId });
  }
  if (!keyLayer || !host) return;
  keyLayer.hidden = true;
  host.mainEl.append(keyLayer);
  syncKeyLayer();
}

/** 3D keycaps show while the board runs and Show > Keys is on. */
export function syncKeyLayer() {
  if (!keyLayer) return;
  const hide = !active || isPaused || isStopped || !host?.getKeysOn();
  if (keyLayer.hidden === hide) return;
  keyLayer.hidden = hide;
  placeKeyCaps();
}

const capV = new THREE.Vector3(), capBox = new THREE.Box3();
/** Runs on camera moves and canvas resizes only: one rect read for all keycaps, nothing per frame. */
function placeKeyCaps() {
  if (!keyLayer || keyLayer.hidden || !host) return;
  const board = host.getBoard(), layout = host.getLayout(), meshes = host.getPartsMesh()?.bodyMeshes ?? [];
  const r = getCanvas().getBoundingClientRect(), m = host.mainEl.getBoundingClientRect();
  camera.updateMatrixWorld();
  const camSide = facingSide();
  for (const cap of keyCaps) {
    const side: Side | null = layout?.placed[cap.partId]?.side ?? (board ? gluedBoxMm(board, cap.partId)?.side ?? (layout ? padsLayoutMm(board, layout, cap.partId)?.side : null) : null) ?? null;
    if (!keyCapVisible(side, camSide)) { if (!cap.el.hidden) cap.el.hidden = true; continue; }
    capBox.makeEmpty();
    for (const mesh of meshes) if (mesh.userData?.partId === cap.partId) capBox.expandByObject(mesh);
    capBox.getCenter(capV);
    capV.z = (side ?? camSide) === 'back' ? capBox.min.z : capBox.max.z;
    capV.project(camera);
    const x = ((capV.x + 1) / 2) * r.width, y = ((1 - capV.y) / 2) * r.height;
    const show = !capBox.isEmpty() && Math.abs(capV.z) < 1 && x >= 0 && y >= 0 && x <= r.width && y <= r.height;
    if (cap.el.hidden === show) cap.el.hidden = !show;
    if (show) cap.el.style.transform = `translate(${Math.round(x + r.left - m.left)}px, ${Math.round(y + r.top - m.top)}px) translate(-50%, -100%)`;
  }
}

function findInteractivePartAtClientPoint(clientX: number, clientY: number): SimControl | null {
  if (!host || !report || !isRunningView) return null;
  const pm = host.getPartsMesh();
  if (!pm) return null;
  const canvas = getCanvas();
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);

  const pressable = new Map<string, SimControl>();
  for (const ctl of report.controls) {
    if (ctl.kind === 'button' || (ctl.kind === 'switch' && ctl.way === undefined)) {
      pressable.set(ctl.partId, ctl);
    }
  }
  if (pressable.size === 0) return null;

  const targets: THREE.Object3D[] = [];
  for (const m of pm.bodyMeshes) {
    const pid = m.userData?.partId as string | undefined;
    if (pid && pressable.has(pid)) targets.push(m);
  }
  for (const [pid, nub] of switchNubs) {
    if (pressable.has(pid)) targets.push(nub.holder);
  }
  if (targets.length === 0) return null;

  const hits = raycaster.intersectObjects(targets, true);
  for (const h of hits) {
    let cur: THREE.Object3D | null = h.object;
    while (cur) {
      const pid = cur.userData?.partId as string | undefined;
      if (pid && pressable.has(pid)) return pressable.get(pid)!;
      cur = cur.parent;
    }
  }
  return null;
}

function bind3DPointerHandlers() {
  if (pointerBound) return;
  pointerBound = true;
  const canvas = getCanvas();

  const onDown = (e: PointerEvent) => {
    if (!active || !isRunningView || isPaused || isStopped) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const ctl = findInteractivePartAtClientPoint(e.clientX, e.clientY);
    if (!ctl) return;

    // Intercept before OrbitControls / edit.ts so tapping/holding a button presses it instead of orbiting
    e.stopImmediatePropagation();
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events may not allow capture */ }

    if (ctl.kind === 'button') {
      heldPointers.set(e.pointerId, ctl);
      triggerButtonInput(ctl, 1);
    } else if (ctl.kind === 'switch') {
      triggerButtonInput(ctl, controlValues.get(ctl.id) ? 0 : 1);
    }
  };

  const onUp = (e: PointerEvent) => {
    const ctl = heldPointers.get(e.pointerId);
    if (!ctl) return;
    heldPointers.delete(e.pointerId);
    letGo(ctl);
  };

  canvas.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);
}

function bindPageDropAndVisibility() {
  if (!pageDragBound) {
    pageDragBound = true;
    let dragDepth = 0;
    window.addEventListener('dragenter', e => {
      if (!active || !e.dataTransfer?.types?.includes('Files')) return;
      dragDepth++;
      document.body.classList.add('try-drag-over');
    });
    window.addEventListener('dragleave', () => {
      if (!active) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) document.body.classList.remove('try-drag-over');
    });
    window.addEventListener('dragover', e => {
      if (!active || !e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('drop', e => {
      if (!active) return;
      dragDepth = 0;
      document.body.classList.remove('try-drag-over');
      if (!e.dataTransfer || (e.dataTransfer.files.length === 0 && e.dataTransfer.items.length === 0)) return;
      e.preventDefault();
      void handleDropTransfer(e.dataTransfer);
    });
  }

  if (!visBound) {
    visBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && isRunningView && !isPaused && !isStopped) {
        pauseTry();
      }
    });
  }
}

function buildEditorBlock(code: ProjectCode): HTMLElement {
  const wrap = el('div', 'try-code-wrap');
  const editor = el('div', 'try-editor');
  const gutter = el('div', 'try-gutter');
  const ta = document.createElement('textarea');
  ta.className = 'try-textarea';
  ta.spellcheck = false;
  ta.value = code.text;
  ta.setAttribute('aria-label', 'Code editor');

  const syncGutter = () => {
    const count = Math.max(1, ta.value.split('\n').length);
    const errLine = codeError?.line;
    const nodes: HTMLElement[] = [];
    for (let i = 1; i <= count; i++) {
      const ln = el('div', i === errLine ? 'try-gutter-line is-err' : 'try-gutter-line', String(i));
      if (i === errLine) ln.dataset.errLine = String(i);
      nodes.push(ln);
    }
    gutter.replaceChildren(...nodes);
  };
  syncGutter();

  ta.addEventListener('scroll', () => {
    gutter.scrollTop = ta.scrollTop;
  });
  ta.addEventListener('input', () => {
    syncGutter();
  });

  if (codeError?.line) {
    const lineH = 18;
    const targetScroll = Math.max(0, (codeError.line - 3) * lineH);
    requestAnimationFrame(() => {
      ta.scrollTop = targetScroll;
      gutter.scrollTop = targetScroll;
    });
  }

  editor.append(gutter, ta);

  const acts = el('div', 'try-code-acts');
  const runBtn = el('button', 'btn-primary', 'Run');
  runBtn.type = 'button';
  runBtn.dataset.action = 'try-run-code';
  runBtn.addEventListener('click', () => {
    const text = ta.value;
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > MAX_CODE_BYTES) {
      codeError = { message: `Code is too large (${Math.ceil(bytes / 1024)} KB, limit is 200 KB).` };
      renderPanel();
      return;
    }
    host?.onSaveCode({ name: code.name, text });
    startRun();
  });
  const hideBtn = el('button', 'btn-line', 'Hide code');
  hideBtn.type = 'button';
  hideBtn.addEventListener('click', () => {
    const text = ta.value;
    if (new TextEncoder().encode(text).length <= MAX_CODE_BYTES) {
      host?.onSaveCode({ name: code.name, text });
    }
    showEditor = false;
    renderPanel();
  });
  acts.append(runBtn, hideBtn);

  wrap.append(editor, acts);
  return wrap;
}

function renderBeforePanel(panelEl: HTMLElement) {
  liveDom = null;
  const board = host?.getBoard();
  const code = host?.getCode() ?? null;
  const hasMcu = report ? report.hasMcu : true;

  const frag = document.createDocumentFragment();
  frag.append(
    el('h2', 'panel-title', hasMcu ? 'Try it before you solder' : 'Switch it on'),
    el('p', 'panel-lead', hasMcu ? 'Your code runs on the board exactly as you wired it.' : 'Power runs through the board exactly as you wired it.'),
  );

  if (codeError) {
    const alert = el('div', 'try-alert');
    alert.setAttribute('role', 'alert');
    const b = el('b', undefined, codeError.line ? `Line ${codeError.line}` : 'Could not run');
    alert.append(b, document.createTextNode(codeError.message));
    frag.append(alert);
  }

  if (espLoading) {
    const loadingBox = el('div', 'try-loading');
    loadingBox.setAttribute('role', 'status');
    const txt = el('span', undefined, formatEspLoadingText(espLoading));
    txt.dataset.role = 'esp-loading-text';
    loadingBox.append(txt);
    frag.append(loadingBox);
  }

  if (!hasMcu) {
    const wrap = el('div', 'try-switch-on');
    const btn = el('button', 'btn-primary', 'Switch on');
    btn.type = 'button';
    btn.dataset.action = 'try-switch-on';
    btn.addEventListener('click', () => startRun());
    wrap.append(btn);
    frag.append(wrap);
  } else {
    // Hidden file input (allows several files at once)
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.ino,.py,.hex,.bin,.cpp,.c';
    fileInput.multiple = true;
    fileInput.hidden = true;
    fileInput.dataset.role = 'try-file-input';
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) handleSelectedFileList(fileInput.files);
      fileInput.value = '';
    });
    frag.append(fileInput);

    // Desktop-only folder picker (webkitdirectory)
    const isCoarsePointer = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    const folderInput = document.createElement('input');
    const canPickFolder = !isCoarsePointer && 'webkitdirectory' in folderInput;
    if (canPickFolder) {
      folderInput.type = 'file';
      (folderInput as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
      folderInput.multiple = true;
      folderInput.hidden = true;
      folderInput.dataset.role = 'try-folder-input';
      folderInput.addEventListener('change', () => {
        if (folderInput.files && folderInput.files.length > 0) handleSelectedFileList(folderInput.files);
        folderInput.value = '';
      });
      frag.append(folderInput);
    }

    if (pendingEnvChoices && pendingEnvChoices.length > 0) {
      const envBox = el('div', 'try-env-box');
      envBox.append(el('b', undefined, 'Choose a build'));
      const list = el('div', 'try-env-list');
      for (const ch of pendingEnvChoices) {
        const chipName = ch.chip ? (CHIP_DISPLAY_NAME[ch.chip] ?? ch.chip.toUpperCase()) : 'Unknown chip';
        const btn = el('button', 'btn-line try-env-btn');
        btn.type = 'button';
        btn.dataset.env = ch.envName;
        btn.append(el('span', 'try-env-name', ch.envName), el('span', 'dim', chipName));
        btn.addEventListener('click', () => {
          void commitFirmwareFiles(ch.displayName, ch.files, ch.envName);
        });
        list.append(btn);
      }
      envBox.append(list);
      frag.append(envBox);
    }

    if (code) {
      const isFirmware = Boolean(code.firmware);
      const chipLabel = code.firmware
        ? (CHIP_DISPLAY_NAME[code.firmware.chip as EspChipId] ?? code.firmware.chip.toUpperCase())
        : '';
      const loadedLabel = code.firmware
        ? `${code.name}, ${chipLabel}, ${formatFirmwareSize(code.firmware.size)}`
        : code.name;

      const loaded = el('div', 'try-loaded');
      loaded.append(el('span', 'try-loaded-name', loadedLabel));
      const acts = el('div', 'try-loaded-acts');
      const runBtn = el('button', 'btn-primary', 'Run');
      runBtn.type = 'button';
      runBtn.dataset.action = 'try-run';
      runBtn.disabled = Boolean(espLoading);
      runBtn.addEventListener('click', () => startRun());
      acts.append(runBtn);

      if (!isFirmware) {
        const showBtn = el('button', 'btn-line', showEditor ? 'Hide code' : 'Show the code');
        showBtn.type = 'button';
        showBtn.dataset.action = 'try-toggle-code';
        showBtn.addEventListener('click', () => {
          showEditor = !showEditor;
          renderPanel();
        });
        acts.append(showBtn);
      }

      const chooseBtn = el('button', 'btn-line', 'Choose a file');
      chooseBtn.type = 'button';
      chooseBtn.dataset.action = 'try-choose-file';
      chooseBtn.addEventListener('click', () => fileInput.click());
      acts.append(chooseBtn);

      if (canPickFolder) {
        const folderBtn = el('button', 'link', 'Choose a folder');
        folderBtn.type = 'button';
        folderBtn.dataset.action = 'try-choose-folder';
        folderBtn.addEventListener('click', () => folderInput.click());
        acts.append(folderBtn);
      }

      const removeBtn = el('button', 'link', 'Remove');
      removeBtn.type = 'button';
      removeBtn.dataset.action = 'try-remove-code';
      removeBtn.addEventListener('click', () => {
        codeError = null; pendingEnvChoices = null; showEditor = false;
        void replaceCode(null).then(() => renderPanel());
      });
      acts.append(removeBtn);

      loaded.append(acts);
      frag.append(loaded);

      if (isFirmware && firmwareBytesAvailable === false) {
        const miss = el(
          'div',
          'try-notice',
          `Drop ${code.name} again to run it here. Firmware is not saved in the project file.`,
        );
        miss.dataset.role = 'try-firmware-missing';
        frag.append(miss);
      }

      if (!isFirmware && showEditor) {
        frag.append(buildEditorBlock(code));
      }
    } else {
      const drop = el('div', 'drop');
      drop.append(el('b', undefined, 'Drop your code here'), el('span', 'dim', '.ino, .py, .hex or ESP32 .bin'));
      const chooseBtn = el('button', 'btn-line', 'Choose a file');
      chooseBtn.type = 'button';
      chooseBtn.dataset.action = 'try-choose-file';
      chooseBtn.addEventListener('click', () => fileInput.click());
      drop.append(chooseBtn);
      if (canPickFolder) {
        const folderBtn = el('button', 'link try-folder-link', 'Choose a folder');
        folderBtn.type = 'button';
        folderBtn.dataset.action = 'try-choose-folder';
        folderBtn.addEventListener('click', () => folderInput.click());
        drop.append(folderBtn);
      }
      drop.addEventListener('dragover', e => {
        e.preventDefault();
        drop.classList.add('is-over');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
      drop.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        drop.classList.remove('is-over');
        void handleDropTransfer(e.dataTransfer);
      });
      frag.append(drop);

      const alt = el('p', 'drop-alt');
      alt.append(document.createTextNode('No code yet? '));
      const genBtn = el('button', 'link', 'Write a test for this board');
      genBtn.type = 'button';
      genBtn.dataset.action = 'try-write-test';
      genBtn.addEventListener('click', () => {
        if (!host) return;
        const b = host.getBoard();
        const l = host.getLayout();
        if (!b || !l) return;
        codeError = null;
        starterSeq = ++seq;
        sendWorker({ kind: 'starter', seq: starterSeq, board: b, layout: l, power: selectedPower, supplyVolts });
      });
      alt.append(genBtn);
      frag.append(alt);
    }
    const codePrev = host?.getCodePrev() ?? null;
    if (codePrev) {
      const prevRow = el('p', 'drop-alt');
      const putBackBtn = el('button', 'link', `Put back ${codePrev.name}`);
      putBackBtn.type = 'button';
      putBackBtn.dataset.action = 'try-put-back-code';
      putBackBtn.addEventListener('click', () => { void putBackCode(); });
      prevRow.append(putBackBtn);
      frag.append(prevRow);
    }
  }

  // Missing values asked in place
  if (report && report.needsValue.length > 0) {
    const sec = el('section', 'section');
    sec.append(el('div', 'section-head', 'Missing values'));
    for (const item of report.needsValue) {
      const row = el('div', 'try-ask-row');
      const idAttr = `try-val-${item.partId}`;
      const lbl = el('label');
      lbl.htmlFor = idAttr;
      const kindWord = item.kind === 'led' ? 'LED' : item.kind === 'resistor' ? 'Resistor' : item.kind === 'capacitor' ? 'Capacitor' : item.kind === 'potentiometer' ? 'Pot' : 'Part';
      lbl.textContent = item.kind === 'led'
        ? `${kindWord} ${item.partId} has no colour`
        : `${kindWord} ${item.partId} has no value`;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'field';
      input.id = idAttr;
      input.placeholder = item.kind === 'led' ? 'red' : item.kind === 'resistor' ? '330' : item.kind === 'capacitor' ? '100u' : '10k';
      input.value = board?.parts[item.partId]?.value ?? '';
      const commit = () => {
        const v = input.value.trim();
        if (!v) return;
        host?.onSetPartValue(item.partId, v);
        requestInspect();
      };
      input.addEventListener('change', commit);
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      });
      row.append(lbl, input);
      sec.append(row);
    }
    frag.append(sec);
  }

  // Powered by: ONLY shown when there is a choice
  if (report && report.powerOptions.length > 1) {
    const sec = el('section', 'section');
    sec.append(el('div', 'section-head', 'Powered by'));
    const box = el('div', 'try-power');
    const curId = selectedPower ?? report.selectedPower ?? report.powerOptions[0].id;
    for (const opt of report.powerOptions) {
      const row = el('label', 'try-power-row');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'try-power';
      radio.value = opt.id;
      radio.checked = opt.id === curId;
      radio.addEventListener('change', () => {
        selectedPower = opt.id;
        requestInspect();
        renderPanel();
      });
      row.append(radio, document.createTextNode(opt.label));
      if (opt.kind === 'header' && opt.id === curId) {
        const vInput = document.createElement('input');
        vInput.type = 'number';
        vInput.className = 'field';
        vInput.min = '1';
        vInput.max = '24';
        vInput.step = '0.5';
        vInput.value = String(supplyVolts);
        vInput.setAttribute('aria-label', 'Supply voltage');
        vInput.addEventListener('change', () => {
          const n = Number(vInput.value);
          if (Number.isFinite(n) && n >= 1 && n <= 24) {
            supplyVolts = n;
            requestInspect();
          }
        });
        row.append(vInput, document.createTextNode('V'));
      }
      box.append(row);
    }
    sec.append(box);
    frag.append(sec);
  }

  // On this board
  const partsSec = el('section', 'section');
  partsSec.append(el('div', 'section-head', 'On this board'));
  if (report && report.parts.length > 0) {
    for (const p of report.parts) {
      const wrap = el('div', p.role === 'not simulated' ? 'part-row try-part-dim' : 'part-row');
      const row = el('div', 'row');
      const sw = el('span', 'swatch');
      sw.style.background = p.role === 'not simulated' ? 'var(--line-strong)' : p.color;
      row.append(sw, el('span', 'row-label', p.label), el('span', 'row-fact', p.role));
      wrap.append(row);
      if (p.note) wrap.append(el('div', 'try-part-note', p.note));
      partsSec.append(wrap);
    }
  } else if (board) {
    for (const [id, part] of Object.entries(board.parts)) {
      const wrap = el('div', 'part-row');
      const row = el('div', 'row');
      const sw = el('span', 'swatch');
      sw.style.background = part.kind === 'onboard' && part.color ? part.color : '#4b5563';
      row.append(sw, el('span', 'row-label', part.label || id), el('span', 'row-fact', '...'));
      wrap.append(row);
      partsSec.append(wrap);
    }
  }
  frag.append(partsSec);

  panelEl.replaceChildren(frag);
}

function renderRunningPanel(panelEl: HTMLElement) {
  const code = host?.getCode();
  const board = host?.getBoard();
  const title = report?.hasMcu ? (code?.name ?? 'Sketch') : (board?.name ?? 'Board');

  const frag = document.createDocumentFragment();
  frag.append(el('h2', 'panel-title', title));

  const chipLine = el('div', 'chip-line');
  const dot = el('span', 'live-dot');
  const initMcuName = displayMcuName(report);
  const chipText = document.createTextNode(initMcuName ? `Running on ${initMcuName}` : 'Switched on');
  const timeSpan = el('span', 'mono', '0:00');
  timeSpan.style.marginLeft = 'auto';
  chipLine.append(dot, chipText, timeSpan);
  frag.append(chipLine);

  const soundBtn = el('button', 'btn-line', soundMuted ? 'Sound off' : 'Sound on');
  soundBtn.type = 'button';
  soundBtn.dataset.tryAct = 'sound';
  soundBtn.setAttribute('aria-pressed', String(!soundMuted));
  soundBtn.hidden = !heardAudio;
  soundBtn.style.margin = '8px 0 0 20px';
  soundBtn.addEventListener('click', () => {
    soundMuted = !soundMuted;
    audioPlayer?.resume();
    audioPlayer?.setMuted(soundMuted);
    soundBtn.textContent = soundMuted ? 'Sound off' : 'Sound on';
    soundBtn.setAttribute('aria-pressed', String(!soundMuted));
  });
  frag.append(soundBtn);

  const changedNotice = el('div', 'try-notice', 'The board changed. Restart to use it.');
  changedNotice.hidden = !boardChanged;
  frag.append(changedNotice);

  const powerNotice = el('div', 'try-notice');
  powerNotice.dataset.role = 'try-power-notice';
  powerNotice.hidden = true;
  const powerTitle = el('b');
  const powerBody = document.createTextNode('');
  powerNotice.append(powerTitle, powerBody);
  frag.append(powerNotice);

  const alertBtn = el('button', 'try-alert') as HTMLButtonElement;
  alertBtn.type = 'button';
  alertBtn.hidden = true;
  const alertTitle = el('b');
  const alertBody = document.createTextNode('');
  alertBtn.append(alertTitle, alertBody);
  alertBtn.addEventListener('click', () => {
    const f = latestStep?.faults.find(x => x.id === lastFaultId) ?? latestStep?.faults[0];
    if (!f) return;
    activeFaultHighlight = { partIds: f.partIds, pins: f.pins };
    host?.onHighlightFault(f.partIds, f.pins);
  });
  frag.append(alertBtn);

  const notesWrap = el('div');
  notesWrap.hidden = true;
  frag.append(notesWrap);

  // Touch these
  const ctlButtons = new Map<string, HTMLButtonElement>();
  const controls = report?.controls ?? [];
  computeKeys();
  if (controls.length > 0) {
    const sec = el('section', 'section');
    sec.append(el('div', 'section-head', 'Touch these'));
    for (const ctl of controls) {
      const row = el('div', 'ctl');
      const sw = el('span', 'swatch');
      sw.style.background = ctl.color;
      row.append(sw, el('span', 'row-label', ctl.label));
      const key = keyOf.get(ctl.id);
      if (key) row.append(keyCap(ctl, key));

      if (ctl.kind === 'button') {
        const btn = el('button', 'btn-line', 'Press');
        btn.type = 'button';
        btn.dataset.ctl = ctl.id;
        btn.setAttribute('aria-pressed', 'false');
        const down = () => triggerButtonInput(ctl, 1);
        const up = () => letGo(ctl);
        btn.addEventListener('pointerdown', e => {
          e.preventDefault();
          down();
        });
        btn.addEventListener('pointerup', up);
        btn.addEventListener('pointercancel', up);
        btn.addEventListener('pointerleave', () => {
          if (controlValues.get(ctl.id)) up();
        });
        btn.addEventListener('keydown', e => {
          if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
            e.preventDefault();
            down();
          }
        });
        btn.addEventListener('keyup', e => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            up();
          }
        });
        ctlButtons.set(ctl.id, btn);
        row.append(btn);
      } else if (ctl.kind === 'switch') {
        const cur = controlValues.get(ctl.id) ? 1 : 0;
        const btn = el('button', 'btn-line');
        syncSwitchButton(btn, ctl, cur);
        btn.type = 'button';
        btn.dataset.ctl = ctl.id;
        btn.setAttribute('aria-pressed', String(Boolean(cur)));
        btn.addEventListener('click', () => {
          const next = controlValues.get(ctl.id) ? 0 : 1;
          triggerButtonInput(ctl, next);
        });
        ctlButtons.set(ctl.id, btn);
        row.append(btn);
      } else {
        const range = document.createElement('input');
        range.type = 'range';
        range.min = String(ctl.min ?? 0);
        range.max = String(ctl.max ?? 100);
        range.step = String(ctl.step ?? 1);
        const initVal = controlValues.get(ctl.id) ?? ctl.value;
        range.value = String(initVal);
        range.setAttribute('aria-label', ctl.label);
        const out = document.createElement('output');
        const fmtOut = (v: number) => {
          if (ctl.kind === 'pot') {
            const vMax = report?.supplyMaxV ?? 5;
            return `${((v / 100) * vMax).toFixed(1)} V`;
          }
          const unit = ctl.unit ? ` ${ctl.unit}` : '';
          return `${Number.isInteger(v) ? v : v.toFixed(1)}${unit}`;
        };
        out.textContent = fmtOut(initVal);
        range.addEventListener('input', () => {
          const v = Number(range.value);
          controlValues.set(ctl.id, v);
          out.textContent = fmtOut(v);
          sendWorker(controlRequest(ctl, v));
        });
        row.append(range, out);
      }
      sec.append(row);
    }
    frag.append(sec);
  }

  // What it says (serial monitor)
  const serialSec = el('section', 'section');
  const serialHead = el('div', 'section-head');
  serialHead.append(el('span', undefined, 'What it says'));
  const clearBtn = el('button', 'link', 'Clear');
  clearBtn.type = 'button';
  clearBtn.addEventListener('click', () => resetSerial());
  serialHead.append(clearBtn);
  const serialBox = el('div', 'serial', fullSerialText());
  serialBox.setAttribute('aria-live', 'off');
  const serialForm = el('form', 'serial-send') as HTMLFormElement;
  serialForm.hidden = !latestStep?.readsSerial;
  const serialIn = document.createElement('input');
  serialIn.type = 'text';
  serialIn.className = 'field';
  serialIn.placeholder = 'Send text to board';
  serialIn.setAttribute('aria-label', 'Send text to board');
  const serialSendBtn = el('button', 'btn-line', 'Send');
  serialSendBtn.type = 'submit';
  serialForm.addEventListener('submit', e => {
    e.preventDefault();
    const txt = serialIn.value;
    if (!txt) return;
    sendWorker({ kind: 'serial', text: `${txt}\n` });
    serialIn.value = '';
  });
  serialForm.append(serialIn, serialSendBtn);
  if (report?.hasMcu) {
    serialSec.append(serialHead, serialBox, serialForm);
    frag.append(serialSec);
  }

  // Pins in use
  const pinsDet = document.createElement('details');
  pinsDet.className = 'section';
  const pinsSum = document.createElement('summary');
  pinsSum.className = 'section-head';
  const pinsSummary = el('span', undefined, '0 pins in use');
  pinsSum.append(pinsSummary);
  const pinsList = el('div', 'try-pins-list');
  pinsDet.append(pinsSum, pinsList);
  if (report?.hasMcu) {
    frag.append(pinsDet);
  }

  panelEl.replaceChildren(frag);
  liveDom = {
    chipLine,
    chipText,
    timeSpan,
    changedNotice,
    powerNotice,
    powerTitle,
    powerBody,
    alertBtn,
    alertTitle,
    alertBody,
    notesWrap,
    serialBox,
    serialForm,
    pinsSummary,
    pinsList,
    soundBtn,
    ctlButtons,
  };

  buildKeyLayer();
  if (latestStep) applyStepToLivePanel(latestStep);
}

export function renderPanel() {
  if (!host || !active) return;
  if (isRunningView) renderRunningPanel(host.panelEl);
  else renderBeforePanel(host.panelEl);
}

export function initTryStage(h: TryStageHost) {
  host = h;
  bind3DPointerHandlers();
  bindPageDropAndVisibility();
  onCameraMove(placeKeyCaps);
  new ResizeObserver(() => draw(placeKeyCaps)).observe(getCanvas());
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  window.addEventListener('blur', releaseHeld);
  const unlockAudio = () => {
    if (audioUnlocked) return;
    audioUnlocked = true;
    audioPlayer?.resume();
    if (active && isRunningView && !isPaused && !isStopped && latestStep) handleStepAudio(latestStep);
  };
  for (const ev of ['pointerdown', 'keydown', 'click'] as const) window.addEventListener(ev, unlockAudio, true);
}

export function enterTryStage(opts?: { autoRun?: boolean }) {
  active = true;
  if (opts?.autoRun) pendingAutoRun = true;
  if (!isRunningView) {
    refreshFirmwareAvailability();
    requestInspect();
  } else if (latestStep) {
    applyStepTo3D(latestStep);
  }
  renderPanel();
  host?.onSyncBar();
}

export function leaveTryStage() {
  if (!active) return;
  active = false;
  pendingAutoRun = false;
  if (isRunningView && !isPaused && !isStopped) {
    pauseTry();
  }
  audioPlayer?.stop();
  clear3DOverlays();
  if (activeFaultHighlight) {
    activeFaultHighlight = null;
    host?.onHighlightFault([], []);
  }
}

export function pauseTry() {
  if (!isRunningView || isPaused || isStopped) return;
  isPaused = true;
  audioPlayer?.stop();
  sendWorker({ kind: 'pause' });
  if (latestStep && liveDom) applyStepToLivePanel(latestStep);
  host?.onSyncBar();
}

export function togglePauseTry() {
  if (!isRunningView || isStopped) return;
  if (isPaused) {
    isPaused = false;
    audioPlayer?.resume();
    sendWorker({ kind: 'resume' });
  } else {
    isPaused = true;
    audioPlayer?.stop();
    sendWorker({ kind: 'pause' });
  }
  if (latestStep && liveDom) applyStepToLivePanel(latestStep);
  host?.onSyncBar();
}

export function restartTry() {
  if (!isRunningView) return;
  startRun();
}

export function changeCodeTry() {
  isRunningView = false;
  isPaused = false;
  isStopped = false;
  boardChanged = false;
  espLoading = null;
  pendingEnvChoices = null;
  latestStep = null;
  activeFaultHighlight = null;
  audioPlayer?.stop(); audioPlayer = null; heardAudio = false;
  sendWorker({ kind: 'stop' });
  clear3DOverlays();
  host?.onHighlightFault([], []);
  refreshFirmwareAvailability();
  requestInspect();
  renderPanel();
  host?.onSyncBar();
}

// What the running simulation was started from. A redraw that changes none of it is not an edit.
let runBoardSig = '';
const boardSig = () => host ? JSON.stringify([host.getBoard()?.parts, host.getBoard()?.nets, host.getLayout()], (k, v) => (k === 'key' || k === 'keys' ? undefined : v)) : '';

export function onBoardEdited() {
  if (isRunningView && boardSig() === runBoardSig) {
    releaseHeld(); lastVisualSig = ''; buttonBaseZ.clear(); buttonPressedState.clear();
    if (active) { renderPanel(); if (latestStep) applyStepTo3D(latestStep); }
    return;
  }
  if (isRunningView) {
    boardChanged = true;
    if (!isPaused && !isStopped) {
      isPaused = true;
      audioPlayer?.stop();
      sendWorker({ kind: 'pause' });
    }
    if (liveDom) {
      liveDom.changedNotice.hidden = false;
      if (latestStep) applyStepToLivePanel(latestStep);
    }
    host?.onSyncBar();
  } else if (active) {
    requestInspect();
  }
}

export function onBoardLoaded() {
  // Fresh board opened (different project or reset)
  isRunningView = false;
  isPaused = false;
  isStopped = false;
  boardChanged = false;
  showEditor = false;
  codeError = null;
  espLoading = null;
  firmwareBytesAvailable = null;
  firmwareCheckKey = '';
  pendingEnvChoices = null;
  selectedPower = undefined;
  supplyVolts = 5;
  latestStep = null;
  report = null;
  controlValues.clear();
  pictureHashes.clear();
  resetSerial();
  audioPlayer?.stop(); audioPlayer = null; heardAudio = false;
  if (worker) sendWorker({ kind: 'stop' });
  clear3DOverlays();
  if (active) {
    requestInspect();
    renderPanel();
  }
  host?.onSyncBar();
}

export function getTryDockState(): TryDockState | null {
  if (!active || !isRunningView) return null;
  return {
    running: isRunningView,
    paused: isPaused,
    stopped: isStopped,
    hasMcu: report?.hasMcu ?? true,
  };
}

export function isTryRunning(): boolean {
  return active && isRunningView;
}

export function getTryFacts(): TryStageFacts {
  const ledBrightness: Record<string, number> = {};
  const burnedParts: string[] = [];
  if (latestStep) {
    for (const [pid, st] of Object.entries(latestStep.parts)) {
      if (st.led) ledBrightness[pid] = st.led.brightness;
      if (st.burned) burnedParts.push(pid);
    }
  }
  const pictureHash: Record<string, string> = {};
  for (const [pid, h] of pictureHashes) pictureHash[pid] = h;
  const displayRects: Record<string, { x0: number; y0: number; x1: number; y1: number }> = {};
  const lit3d: Record<string, number> = {};
  for (const [pid, item] of displayMeshes) {
    lit3d[pid] = item.lit;
    item.holder.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(item.mesh);
    if (!bb.isEmpty()) {
      displayRects[pid] = {
        x0: +bb.min.x.toFixed(2),
        y0: +bb.min.y.toFixed(2),
        x1: +bb.max.x.toFixed(2),
        y1: +bb.max.y.toFixed(2),
      };
    }
  }

  const switchNubsPos: Record<string, [number, number, number]> = {};
  const wp = new THREE.Vector3();
  for (const [pid, nub] of switchNubs) {
    nub.mesh.updateMatrixWorld(true);
    nub.mesh.getWorldPosition(wp);
    switchNubsPos[pid] = [+wp.x.toFixed(2), +wp.y.toFixed(2), +wp.z.toFixed(2)];
  }

  const top = latestStep?.faults[0] ?? null;
  return {
    active,
    running: isRunningView && !isPaused && !isStopped,
    paused: isRunningView && isPaused,
    stopped: isRunningView && isStopped,
    powered: latestStep?.powered ?? false,
    hasMcu: report?.hasMcu ?? false,
    codeName: host?.getCode()?.name ?? null,
    codePrevName: host?.getCodePrev()?.name ?? null,
    simTime: latestStep?.simTime ?? 0,
    speed: +speedAvg.toFixed(2),
    startMs,
    boardChanged,
    ledBrightness,
    burnedParts: burnedParts.sort(),
    serial: fullSerialText(),
    pictureHash,
    displayRects,
    switchNubs: switchNubsPos,
    lit3d,
    pinVolts: latestStep ? { ...latestStep.pinVolts } : {},
    faultCount: latestStep?.faults.length ?? 0,
    topFault: top ? { code: top.code, partId: top.partId, title: top.title } : null,
    missingNotes: latestStep?.missingNotes ?? report?.missingNotes ?? [],
    compileError: codeError,
    buzzerHz: Object.fromEntries(Object.entries(latestStep?.parts ?? {}).filter(([, s]) => (s.buzzerHz ?? 0) > 0).map(([k, s]) => [k, s.buzzerHz!])),
    audio: audioPlayer ? audioPlayer.stats() : null,
  };
}
