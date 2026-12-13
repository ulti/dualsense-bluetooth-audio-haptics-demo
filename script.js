import { DualSenseClient } from './dualsense-client.js';
import { DualSenseHapticsPolyfill } from './dualsense-haptics-polyfill.js';
import { DualSenseCursor } from './dualsense-cursor.js';
import { WaterfallVisualizer } from './waterfall-visualizer.js';
import { PianoSynth } from './piano-synth.js';
import { OcarinaSynth, OOT_3D_OCARINA_BUTTONS } from './ocarina-synth.js';
import { DualSenseOrientationVisualizer } from './orientation-visualizer.js';
import { PerfHud } from './perf-hud.js';
import {
  OPTIONAL_F0_MODELS,
  isModelCached,
  getCachedModelBuffer,
  downloadAndCacheModel,
  formatBytes,
} from './model-cache.js';

// --- Pitch Tap AudioWorklet Processor ---
const pitchTapWorkletCode = `
  class PitchTapProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.buffer = new Float32Array(512);
      this.pos = 0;
      this.active = true;
      this.port.onmessage = (e) => {
        if (e.data.action === 'stop') {
          this.active = false;
        }
      };
    }
    process(inputs) {
      if (!this.active) return false;
      const input = inputs[0];
      if (input && input[0]) {
        const ch0 = input[0];
        const ch1 = input[1] || ch0;
        for (let i = 0; i < ch0.length; i++) {
          this.buffer[this.pos++] = (ch0[i] + ch1[i]) * 0.5;
          if (this.pos >= 512) {
            this.port.postMessage(this.buffer);
            this.pos = 0;
          }
        }
      }
      return true;
    }
  }
  registerProcessor('pitch-tap-processor', PitchTapProcessor);
`;

const SAMPLE_RATE = 48000;
const log = console.log;

const dualsense = new DualSenseClient();

let audioContext = null;
function ensureAudioContext() {
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
  }
  return audioContext;
}

const haptics = new DualSenseHapticsPolyfill({
  client: dualsense,
  getAudioContext: ensureAudioContext,
});

const pianoSynth = new PianoSynth({
  getAudioContext: ensureAudioContext,
  getOutputNode: () => ensureMasterAudioGraph(),
});

const ocarinaSynth = new OcarinaSynth({
  getAudioContext: ensureAudioContext,
  getOutputNode: () => ensureMasterAudioGraph(),
  onSongTriggered: (songName) => log(`🎵 You played ${songName}!`),
});

const perfHud = new PerfHud();
const simulatedCursor = new DualSenseCursor({ haptics, perfHud });
const registeredPitchContexts = new WeakSet();
let masterInput = null;
let speakerGain = null;
let masterGraphPromise = null;
let isMasterGraphActive = false;
let filterL = null;
let filterR = null;
let analyserNode = null;
let dataArray = null;
let activeAudioNodes = [];
let activeSourceNode = null;
let captureAnalyserNode = null;
let captureTimeData = null;

let isCapturing = false;
let isAudioStreaming = false;
let isLowBattery = false;
let audioStartToken = 0;
let isTogglingCapture = false;

const demoControls = {
  isLightsEnabled: true,
  filterType: 'lowpass',
  filterFrequency: 150,
  filterQ: 1.0,
};

let intervalHistory = new Array(500).fill(null);
let intensityHistory = [];
let lastBeatBlinkMs = 0;
let lastDownbeatBlinkMs = 0;
let lastEnergySample = 0;

// --- DOM Elements ---
const connectBtn = document.getElementById("connect-btn");
const batteryTile = document.getElementById("battery-tile");
const batteryTriCellsGroup = document.getElementById("battery-tri-cells");
const motionTile = document.getElementById("motion-tile");
const audioCard = document.getElementById("audio-card");
const spectralStageFixed = document.getElementById("spectral-stage-fixed");
const spectralScrollSlot = document.getElementById("spectral-scroll-slot");
const soundTile = document.getElementById("sound-tile");
const hapticsTile = document.getElementById("haptics-tile");
const lightsTile = document.getElementById("lights-tile");
const toggleNotificationsBtn = document.getElementById("toggle-notifications-btn");
const toggleAudioBtn = document.getElementById("toggle-audio-btn");
const captureIdleLabel = document.getElementById("capture-idle-label");
const captureMeterWrap = document.getElementById("capture-meter-wrap");
const captureStopOverlay = document.getElementById("capture-stop-overlay");
const captureMeterCanvas = document.getElementById("capture-meter-canvas");
const appContextMenu = document.getElementById("app-context-menu");
const ctxTogglePerfHudBtn = document.getElementById("ctx-toggle-perf-hud-btn");
const ctxPerfHudCheck = document.getElementById("ctx-perf-hud-check");
const volumeSlider = document.getElementById("volume-slider");
const volumeVal = document.getElementById("volume-val");
const audioTargetSpeakerBtn = document.getElementById("audio-target-speaker-btn");
const audioTargetHeadsetBtn = document.getElementById("audio-target-headset-btn");
const toggleSoundBtn = document.getElementById("toggle-sound-btn");
const toggleHapticBtn = document.getElementById("toggle-haptic-btn");
const toggleLightsBtn = document.getElementById("toggle-lights-btn");
const hapticAmpSlider = document.getElementById("haptic-amp-slider");
const hapticAmpVal = document.getElementById("haptic-amp-val");
const filterWidget = document.getElementById("filter-widget");
const filterFrequencyVal = document.getElementById("filter-frequency-val");
const filterResponseCanvas = document.getElementById("filter-response-canvas");

const brandLogoCanvas = document.getElementById("brand-logo-canvas");
const jitterPill = document.getElementById("jitter-pill");
const jitterCanvas = document.getElementById("jitter-canvas");
const jitterStats = document.getElementById("jitter-stats");
const spectralCanvas = document.getElementById('spectral-canvas');
const spectralCtx = spectralCanvas.getContext('2d');
const spectralChartHeader = document.getElementById('connection-card');

// Fixed full-viewport spectrum backdrop behind frosted-glass upper UI:
// Pure CSS pins #spectral-canvas + #piano-axis-canvas to the viewport while scrolling down
// slides the translucent controls off-screen until the header reaches the top and stops.
let syncScrollSpectrumHeight = () => {};
(() => {
  if (!spectralCanvas) return;

  const updateTopClip = () => {
    if (!waterfallVisualizer || !spectralChartHeader) return;
    const headerBottom = spectralChartHeader.getBoundingClientRect().bottom;
    const canvasTop = spectralCanvas.getBoundingClientRect().top;
    waterfallVisualizer.topClipPx = Math.max(0, Math.round(headerBottom - canvasTop));
  };

  const syncBackdropCanvas = () => {
    if (!isMasterGraphActive) {
      const w = spectralCanvas.clientWidth;
      const h = spectralCanvas.clientHeight;
      if (w > 0 && h > 0 && (spectralCanvas.width !== w || spectralCanvas.height !== h)) {
        spectralCanvas.width = w;
        spectralCanvas.height = h;
        if (spectralCtx) {
          spectralCtx.fillStyle = 'rgb(15, 18, 30)';
          spectralCtx.fillRect(0, 0, w, h);
        }
      }
      if (waterfallVisualizer) {
        waterfallVisualizer.renderPianoAxis();
      }
    }
    updateTopClip();
  };

  syncScrollSpectrumHeight = syncBackdropCanvas;
  window.addEventListener('scroll', updateTopClip, { passive: true });
  window.addEventListener('resize', syncBackdropCanvas, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => syncBackdropCanvas());
    ro.observe(spectralCanvas);
    if (spectralChartHeader) ro.observe(spectralChartHeader);
  }
  requestAnimationFrame(syncBackdropCanvas);
})();

const toggleFftCb = document.getElementById("toggle-fft-cb");
const toggleBeatsCb = document.getElementById("toggle-beats-cb");
const beatsBpmVal = document.getElementById("beats-bpm-val");
const beatModeSelect = document.getElementById("beat-mode-select");
const toggleNotesCb = document.getElementById("toggle-notes-cb");
const noteModeSelect = document.getElementById("note-mode-select");
const toggleF0Cb = document.getElementById("toggle-f0-cb");
const f0ModeSelect = document.getElementById("f0-mode-select");

// Optional F0 model download confirmation dialog elements
const modelDownloadDialog = document.getElementById("model-download-dialog");
const modelDialogTitle = document.getElementById("model-dialog-title");
const modelDialogSizeBadge = document.getElementById("model-dialog-size-badge");
const modelDialogDesc = document.getElementById("model-dialog-desc");
const modelDialogLicense = document.getElementById("model-dialog-license");
const modelDialogProgressWrap = document.getElementById("model-dialog-progress-wrap");
const modelDialogProgressBar = document.getElementById("model-dialog-progress-bar");
const modelDialogProgressText = document.getElementById("model-dialog-progress-text");
const modelDialogError = document.getElementById("model-dialog-error");
const modelDialogCancelBtn = document.getElementById("model-dialog-cancel-btn");
const modelDialogConfirmBtn = document.getElementById("model-dialog-confirm-btn");

let activeF0Mode = 'swift-f0';
const loadedOptionalF0InWorker = new Set();
const inMemoryOptionalModelBuffers = new Map(); // fallback if Cache Storage is unavailable

async function refreshF0OptionLabels() {
  if (!f0ModeSelect) return;
  for (const [id, info] of Object.entries(OPTIONAL_F0_MODELS)) {
    const opt = f0ModeSelect.querySelector(`option[value="${id}"]`);
    if (!opt) continue;
    opt.textContent = info.name;
  }
}

function applyF0ModeToRuntime() {
  const enabled = toggleF0Cb ? toggleF0Cb.checked : true;
  if (waterfallVisualizer) {
    waterfallVisualizer.setF0Mode(enabled, activeF0Mode);
  }
  if (swiftF0Worker) {
    swiftF0Worker.postMessage({
      action: 'set-enabled',
      enableSwiftF0: enabled && activeF0Mode === 'swift-f0',
      enableFcpe: enabled && activeF0Mode === 'fcpe',
      enableRmvpe: enabled && activeF0Mode === 'rmvpe',
    });
  }
}

async function ensureOptionalF0LoadedInWorker(mode, preloadedBuffer = null) {
  if (!swiftF0Worker || !OPTIONAL_F0_MODELS[mode]) return true;
  if (loadedOptionalF0InWorker.has(mode)) return true;

  let buf = preloadedBuffer;
  if (!buf && inMemoryOptionalModelBuffers.has(mode)) {
    buf = inMemoryOptionalModelBuffers.get(mode).slice(0);
  }
  if (!buf) {
    buf = await getCachedModelBuffer(mode);
  }
  if (!buf) return false;

  loadedOptionalF0InWorker.add(mode);
  swiftF0Worker.postMessage(
    { action: 'load-f0-model', mode, modelBytes: buf },
    [buf]
  );
  return true;
}

/**
 * Show confirmation warning + streaming progress bar before downloading a large optional model.
 * Resolves to the downloaded ArrayBuffer on success, or null if the user backs out / cancels.
 */
function promptAndDownloadOptionalModel(mode) {
  const info = OPTIONAL_F0_MODELS[mode];
  if (!info || !modelDownloadDialog) return Promise.resolve(null);

  return new Promise((resolve) => {
    let abortController = null;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      modelDialogConfirmBtn.removeEventListener('click', onConfirm);
      modelDialogCancelBtn.removeEventListener('click', onCancel);
      modelDownloadDialog.removeEventListener('click', onBackdropClick);
      window.removeEventListener('keydown', onEscapeKey);
      modelDownloadDialog.hidden = true;
      resolve(result);
    };

    modelDialogTitle.textContent = `Download ${info.name}?`;
    modelDialogSizeBadge.textContent = info.sizeLabel;
    modelDialogDesc.textContent = info.description;
    modelDialogLicense.textContent = info.license;
    modelDialogProgressWrap.hidden = true;
    modelDialogProgressBar.style.width = '0%';
    modelDialogProgressText.textContent = `0.0 MB / ${info.sizeLabel}`;
    modelDialogError.hidden = true;
    modelDialogError.textContent = '';
    modelDialogConfirmBtn.disabled = false;
    modelDialogConfirmBtn.textContent = 'Download & Enable';
    modelDialogCancelBtn.textContent = 'Cancel';

    const onCancel = () => {
      if (abortController) {
        abortController.abort();
      }
      finish(null);
    };

    const onBackdropClick = (e) => {
      if (e.target === modelDownloadDialog) {
        onCancel();
      }
    };

    const onEscapeKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };

    const onConfirm = async () => {
      modelDialogConfirmBtn.disabled = true;
      modelDialogConfirmBtn.textContent = 'Downloading…';
      modelDialogError.hidden = true;
      modelDialogProgressWrap.hidden = false;
      abortController = new AbortController();

      try {
        const buffer = await downloadAndCacheModel(mode, {
          signal: abortController.signal,
          onProgress: ({ loaded, total, percent }) => {
            modelDialogProgressBar.style.width = `${percent.toFixed(1)}%`;
            modelDialogProgressText.textContent = `${formatBytes(loaded)} / ${formatBytes(total)} (${Math.round(percent)}%)`;
          },
        });
        // Keep an in-memory copy only if Cache Storage isn't available
        if (!(await isModelCached(mode))) {
          inMemoryOptionalModelBuffers.set(mode, buffer.slice(0));
        }
        await refreshF0OptionLabels();
        finish(buffer);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          finish(null);
          return;
        }
        modelDialogConfirmBtn.disabled = false;
        modelDialogConfirmBtn.textContent = 'Retry Download';
        modelDialogError.textContent = `Download failed: ${err && err.message ? err.message : String(err)}`;
        modelDialogError.hidden = false;
      }
    };

    modelDialogConfirmBtn.addEventListener('click', onConfirm);
    modelDialogCancelBtn.addEventListener('click', onCancel);
    modelDownloadDialog.addEventListener('click', onBackdropClick);
    window.addEventListener('keydown', onEscapeKey);
    modelDownloadDialog.hidden = false;
    modelDialogConfirmBtn.focus();
  });
}

async function handleF0ModeSelection(nextMode) {
  if (nextMode === 'swift-f0') {
    activeF0Mode = 'swift-f0';
    applyF0ModeToRuntime();
    saveSettings();
    return;
  }
  if (!OPTIONAL_F0_MODELS[nextMode]) return;

  const alreadyAvailable =
    loadedOptionalF0InWorker.has(nextMode) ||
    inMemoryOptionalModelBuffers.has(nextMode) ||
    (await isModelCached(nextMode));

  let downloadedBuf = null;
  if (!alreadyAvailable) {
    downloadedBuf = await promptAndDownloadOptionalModel(nextMode);
    if (!downloadedBuf) {
      if (f0ModeSelect) f0ModeSelect.value = activeF0Mode;
      return;
    }
  }

  activeF0Mode = nextMode;
  if (f0ModeSelect) f0ModeSelect.value = activeF0Mode;
  if (toggleF0Cb && !toggleF0Cb.checked) {
    toggleF0Cb.checked = true;
  }
  if (swiftF0Worker) {
    await ensureOptionalF0LoadedInWorker(activeF0Mode, downloadedBuf);
  }
  applyF0ModeToRuntime();
  saveSettings();
}

if (f0ModeSelect) {
  refreshF0OptionLabels();
  f0ModeSelect.addEventListener('change', (e) => {
    handleF0ModeSelection(e.target.value);
  });
}

// 3D Orientation Visualizer
const orientationCanvas = document.getElementById("orientation-canvas");
const orientationBgCanvas = document.getElementById("orientation-bg-canvas");
const orientationHudCanvas = document.getElementById("orientation-hud-canvas");

const orientationVisualizer = orientationCanvas
  ? new DualSenseOrientationVisualizer({
      canvas: orientationCanvas,
      bgCanvas: orientationBgCanvas,
      hudCanvas: orientationHudCanvas,
      smoothing: 0.65,
      perfHud,
    })
  : null;

function isNoteDetectorActive(mode) {
  if (toggleNotesCb && !toggleNotesCb.checked) return false;
  const selected = noteModeSelect ? noteModeSelect.value : 'jit-mpe';
  return selected === mode;
}

function isF0SwiftActive() {
  return !toggleF0Cb || toggleF0Cb.checked;
}

let basicPitchWorker = null;
let basicPitchWorkerPending = 0;
let harmonicSalienceWorker = null;
let harmonicSalienceWorkerPending = 0;
let swiftF0Worker = null;
let swiftF0WorkerPending = 0;
let jitMpeWorker = null;
let jitMpeWorkerPending = 0;
let beatWorker = null;
let beatWorkerPending = 0;
const MAX_PITCH_WORKER_PENDING = 8;
let waterfallVisualizer = null;
let visualizerLoopId = null;

/** @type {{ el: SVGPolygonElement, order: number }[]} */
const batteryTriCells = [];

function initBatteryTriCells() {
  if (!batteryTriCellsGroup || batteryTriCells.length > 0) return;
  const svgNs = 'http://www.w3.org/2000/svg';
  const rows = 2;
  const cols = 10; // 5 slanted 2x2 diamond pairs = 20 equilateral triangles total
  const rowH = 9.0;
  const halfW = rowH / Math.sqrt(3); // ~5.196
  const triW = halfW * 2;            // ~10.392
  const yStart = 7.0;
  const xBotLeft = 8.0;
  const shrink = 0.87;

  const mixRgb = (a, b, t, shade = 1) => {
    const r = Math.max(0, Math.min(255, Math.round((a[0] + (b[0] - a[0]) * t) * shade)));
    const g = Math.max(0, Math.min(255, Math.round((a[1] + (b[1] - a[1]) * t) * shade)));
    const bl = Math.max(0, Math.min(255, Math.round((a[2] + (b[2] - a[2]) * t) * shade)));
    return `rgb(${r}, ${g}, ${bl})`;
  };

  const totalCells = rows * cols;
  for (let r = 0; r < rows; r++) {
    const yTop = yStart + r * rowH;
    const yBot = yTop + rowH;
    // Row 0 shifts right by +halfW so left & right walls follow the exact 60° right tilt
    const xRowLeft = xBotLeft + (rows - 1 - r) * halfW;

    for (let u = 0; u < cols; u++) {
      const up = u % 2 === 0;
      const pairIdx = Math.floor(u / 2);
      const localU = u % 2;
      const xBase = xRowLeft + pairIdx * triW;
      let pts;
      if (up) {
        pts = [
          [xBase + halfW, yTop],
          [xBase, yBot],
          [xBase + triW, yBot],
        ];
      } else {
        pts = [
          [xBase + halfW, yTop],
          [xBase + triW + halfW, yTop],
          [xBase + triW, yBot],
        ];
      }

      const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
      const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
      const insetPts = pts
        .map(([px, py]) => `${(cx + (px - cx) * shrink).toFixed(2)},${(cy + (py - cy) * shrink).toFixed(2)}`)
        .join(' ');

      // Contiguous alternating snake order (0..19) from left to right with zero gaps:
      // even pairs snake bottom -> top (B0,B1,T0,T1), odd pairs snake top -> bottom (T2,T3,B2,B3)
      const snakeUp = pairIdx % 2 === 0;
      const rowPhase = snakeUp ? (r === 1 ? 0 : 2) : (r === 0 ? 0 : 2);
      const order = pairIdx * 4 + rowPhase + localU;

      const t = order / (totalCells - 1);
      const facetShade = (up ? 1.08 : 0.86) + (r === 0 ? 0.04 : -0.04);
      // Healthy DullShark cyan -> emerald-mint crystal ramp; low battery pink-red -> amber ramp
      const normalColor = mixRgb([56, 189, 248], [52, 211, 153], t, facetShade);
      const lowColor = mixRgb([236, 72, 153], [245, 158, 11], t, facetShade);

      const poly = document.createElementNS(svgNs, 'polygon');
      poly.setAttribute('points', insetPts);
      poly.setAttribute('class', 'battery-tri-cell');
      poly.style.setProperty('--cell-color', normalColor);
      poly.style.setProperty('--cell-low-color', lowColor);
      batteryTriCellsGroup.appendChild(poly);
      batteryTriCells.push({ el: poly, order });
    }
  }
}

let batteryLitCount = 0;
let batteryIsCharging = false;
let batteryChargeStep = 0;
let batteryChargeTimer = null;

function clearBatteryChargePulse() {
  for (const cell of batteryTriCells) {
    cell.el.classList.remove('is-charge-head', 'is-charge-tail');
  }
}

function updateBatteryChargePulseFrame() {
  if (!batteryIsCharging || batteryLitCount <= 0) {
    clearBatteryChargePulse();
    return;
  }
  const head = batteryChargeStep < batteryLitCount ? batteryChargeStep : -1;
  const tail = batteryChargeStep - 1 >= 0 && batteryChargeStep - 1 < batteryLitCount ? batteryChargeStep - 1 : -1;
  for (const cell of batteryTriCells) {
    cell.el.classList.toggle('is-charge-head', cell.order === head);
    cell.el.classList.toggle('is-charge-tail', cell.order === tail);
  }
}

function syncBatteryChargeAnimation() {
  const shouldRun = batteryIsCharging && batteryLitCount > 0 && dualsense.isConnected;
  if (!shouldRun) {
    if (batteryChargeTimer !== null) {
      clearInterval(batteryChargeTimer);
      batteryChargeTimer = null;
    }
    batteryChargeStep = 0;
    clearBatteryChargePulse();
    return;
  }
  updateBatteryChargePulseFrame();
  if (batteryChargeTimer === null) {
    const stepMs = 75;
    batteryChargeTimer = window.setInterval(() => {
      if (!batteryIsCharging || batteryLitCount <= 0 || !dualsense.isConnected) {
        syncBatteryChargeAnimation();
        return;
      }
      const cycleLen = Math.max(batteryLitCount + 4, Math.round(5000 / stepMs)); // ~once every 5 seconds
      batteryChargeStep = (batteryChargeStep + 1) % cycleLen;
      updateBatteryChargePulseFrame();
    }, stepMs);
  }
}

function setBatteryVisualLevel(percent) {
  initBatteryTriCells();
  const clamped = Math.max(0, Math.min(100, percent || 0));
  const total = batteryTriCells.length || 20;
  batteryLitCount = clamped <= 0 ? 0 : Math.min(total, Math.max(1, Math.round((clamped / 100) * total)));
  for (const cell of batteryTriCells) {
    cell.el.classList.toggle('is-lit', cell.order < batteryLitCount);
  }
  syncBatteryChargeAnimation();
}

function resetBatteryTile() {
  batteryIsCharging = false;
  setBatteryVisualLevel(0);
  if (batteryTile) {
    batteryTile.classList.remove('is-charging', 'is-low');
    batteryTile.setAttribute('aria-label', 'Controller battery');
  }
}

function updateUiState() {
  const isConnected = dualsense.isConnected;

  document.body.classList.toggle('is-disconnected', !isConnected);
  if (connectBtn) connectBtn.hidden = isConnected;
  if (jitterPill) jitterPill.hidden = !isConnected;
  if (batteryTile) batteryTile.hidden = !isConnected;
  if (motionTile) motionTile.hidden = !isConnected;
  if (audioCard) audioCard.hidden = !isConnected;
  if (spectralStageFixed) spectralStageFixed.hidden = !isConnected;
  if (spectralScrollSlot) spectralScrollSlot.hidden = !isConnected;

  if (isConnected) {
    if (motionTile) {
      const deviceName = dualsense.hidDevice?.productName || "DualSense Wireless Controller";
      motionTile.title = `Disconnect ${deviceName}`;
      motionTile.setAttribute('aria-label', `Disconnect ${deviceName}`);
    }
    requestAnimationFrame(() => {
      syncScrollSpectrumHeight();
      drawFilterResponse();
      drawJitterChart();
      if (waterfallVisualizer) {
        waterfallVisualizer.renderPianoAxis();
        if (!isMasterGraphActive) {
          waterfallVisualizer.render(audioContext ? audioContext.currentTime : 0, 0);
        }
      }
    });
  } else {
    if (connectBtn) {
      connectBtn.disabled = false;
      connectBtn.className = "btn btn-primary";
    }
    resetBatteryTile();
    if (orientationVisualizer) {
      orientationVisualizer.reset();
    }
    if (window.scrollY > 0) {
      window.scrollTo(0, 0);
    }
  }

  if (orientationVisualizer) {
    orientationVisualizer.setConnected(isConnected);
  }
  syncScrollSpectrumHeight();

  toggleAudioBtn.disabled = !dualsense.isReady;

  const capturingActive = isAudioStreaming || isCapturing;
  toggleAudioBtn.classList.toggle('is-capturing', capturingActive);
  toggleAudioBtn.classList.toggle('btn-success', !capturingActive);
  toggleAudioBtn.setAttribute('aria-label', capturingActive ? 'Stop capturing' : 'Start capture');
  if (captureIdleLabel) captureIdleLabel.hidden = capturingActive;
  if (captureMeterWrap) captureMeterWrap.hidden = !capturingActive;
  if (captureStopOverlay) captureStopOverlay.hidden = !capturingActive;
  if (capturingActive) {
    requestAnimationFrame(() => drawCaptureMeter(performance.now()));
  } else {
    resetCaptureMeter();
  }
}

// --- Demo Audio-Reactive Lighting Policy ---
function computeLightsFromEnergy(energy, lowBattery, isBeatBlink = false, isDownbeatBlink = false, isMuted = false) {
  const intensity = Math.min(1.0, (energy || 0) / 10);
  let coldR = 30, coldG = 0, coldB = 30;
  let hotR = 30, hotG = 255, hotB = 30;
  if (lowBattery) {
    coldR = 30; coldG = 0; coldB = 0;
    hotR = 255; hotG = 0; hotB = 0;
  }

  let rgb = [
    Math.round(Math.sqrt(0.5 * (hotR * hotR * intensity + coldR * coldR * (1 - intensity)))),
    Math.round(Math.sqrt(0.5 * (hotG * hotG * intensity + coldG * coldG * (1 - intensity)))),
    Math.round(Math.sqrt(0.5 * (hotB * hotB * intensity + coldB * coldB * (1 - intensity)))),
  ];

  // Subtle warm-gold accent flash on measure-1 downbeats
  if (isDownbeatBlink && !lowBattery) {
    rgb = [
      Math.min(255, Math.max(rgb[0], 220)),
      Math.min(255, Math.max(rgb[1], 170)),
      Math.min(255, Math.max(rgb[2], 40)),
    ];
  }

  let playerLights = [0, 0, 0, 0, 0];
  if (intensity > 0.9) playerLights = [1, 0, 0, 0, 1];
  else if (intensity > 0.8) playerLights = [1, 1, 0, 1, 1];
  else if (intensity > 0.7) playerLights = [0, 1, 0, 1, 0];
  else if (intensity > 0.6) playerLights = [0, 1, 1, 1, 0];
  else if (intensity > 0.3) playerLights = [0, 0, 1, 0, 0];

  const muteLight = (isMuted ? !isBeatBlink : isBeatBlink) ? 1 : 0;
  return { rgb, playerLights, muteLight };
}

function applyDualSenseLights(energy) {
  const nowMs = performance.now();
  const isBeatBlink = isAudioStreaming && lastBeatBlinkMs > 0 && (nowMs - lastBeatBlinkMs) < 110;
  const isDownbeatBlink = isAudioStreaming && lastDownbeatBlinkMs > 0 && (nowMs - lastDownbeatBlinkMs) < 130;
  const isMuted = !dualsense.controls.isSoundEnabled && !dualsense.controls.isHapticsEnabled;
  const lights = computeLightsFromEnergy(energy, isLowBattery, isBeatBlink, isDownbeatBlink, isMuted);
  dualsense.setLights(lights);
  if (orientationVisualizer) {
    orientationVisualizer.updateLights(lights);
  }
}

function updateSpeakerMonitorGain() {
  if (!speakerGain) return;
  // Fall back to PC speakers for synthesized piano notes only when DualSense is disconnected and capture is off.
  speakerGain.gain.value = (!dualsense.isConnected && !isAudioStreaming) ? 1.0 : 0.0;
}

async function ensureMasterAudioGraph() {
  if (isMasterGraphActive && masterInput && audioContext && audioContext.state !== 'closed') {
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }
    updateSpeakerMonitorGain();
    return masterInput;
  }

  if (masterGraphPromise) {
    return masterGraphPromise;
  }

  masterGraphPromise = (async () => {
    if (intervalHistory.length < 500) {
      intervalHistory = new Array(500).fill(null);
    }
    if (intensityHistory.length < 500) {
      intensityHistory = new Array(500).fill(0);
    }

    ensureAudioContext();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    if (!registeredPitchContexts.has(audioContext)) {
      const blob = new Blob([pitchTapWorkletCode], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(blob);
      try {
        await audioContext.audioWorklet.addModule(workletUrl);
        registeredPitchContexts.add(audioContext);
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
    }

    const { audioInput, hapticInput } = await dualsense.attachAudioContext(audioContext);

    masterInput = audioContext.createGain();
    masterInput.channelCount = 2;
    masterInput.channelCountMode = 'explicit';

    const splitter = audioContext.createChannelSplitter(2);
    masterInput.connect(splitter);

    const audioBusMerger = audioContext.createChannelMerger(2);
    splitter.connect(audioBusMerger, 0, 0);
    splitter.connect(audioBusMerger, 1, 1);
    audioBusMerger.connect(audioInput);

    filterL = audioContext.createBiquadFilter();
    filterL.type = demoControls.filterType;
    filterL.frequency.value = demoControls.filterFrequency;
    filterL.Q.value = demoControls.filterQ;

    filterR = audioContext.createBiquadFilter();
    filterR.type = demoControls.filterType;
    filterR.frequency.value = demoControls.filterFrequency;
    filterR.Q.value = demoControls.filterQ;

    splitter.connect(filterL, 0);
    splitter.connect(filterR, 1);

    const hapticBusMerger = audioContext.createChannelMerger(2);
    filterL.connect(hapticBusMerger, 0, 0);
    filterR.connect(hapticBusMerger, 0, 1);
    hapticBusMerger.connect(hapticInput);

    analyserNode = audioContext.createAnalyser();
    analyserNode.fftSize = 4096 * 4;
    dataArray = new Uint8Array(analyserNode.frequencyBinCount);
    splitter.connect(analyserNode, 0);
    if (waterfallVisualizer) {
      waterfallVisualizer.analyserNode = analyserNode;
      waterfallVisualizer.dataArray = dataArray;
    }

    const dummyOutputGain = audioContext.createGain();
    dummyOutputGain.gain.value = 0;
    dummyOutputGain.connect(audioContext.destination);

    const pitchMonoMix = audioContext.createGain();
    pitchMonoMix.gain.value = 0.5;
    splitter.connect(pitchMonoMix, 0);
    splitter.connect(pitchMonoMix, 1);

    const pitchLowPass = audioContext.createBiquadFilter();
    pitchLowPass.type = 'lowpass';
    pitchLowPass.frequency.value = 10000;
    pitchLowPass.Q.value = 0.707;

    const basicPitchTapNode = new AudioWorkletNode(audioContext, 'pitch-tap-processor');
    pitchMonoMix.connect(pitchLowPass);
    pitchLowPass.connect(basicPitchTapNode);
    basicPitchTapNode.connect(dummyOutputGain);
    basicPitchTapNode.port.onmessage = (e) => {
      if (!isMasterGraphActive) return;
      perfHud.measure('audio.tap', () => {
        const samples = e.data;
        const currentTime = audioContext.currentTime;
        const sendBasic = basicPitchWorker && isNoteDetectorActive('basic-pitch') && basicPitchWorkerPending < MAX_PITCH_WORKER_PENDING;
        const sendSalience = harmonicSalienceWorker && isNoteDetectorActive('harmonic-salience') && harmonicSalienceWorkerPending < MAX_PITCH_WORKER_PENDING;
        const sendSwift = swiftF0Worker && isF0SwiftActive() && swiftF0WorkerPending < MAX_PITCH_WORKER_PENDING;
        const sendJitMpe = jitMpeWorker && isNoteDetectorActive('jit-mpe') && jitMpeWorkerPending < MAX_PITCH_WORKER_PENDING;
        const sendBeat = beatWorker && (!toggleBeatsCb || toggleBeatsCb.checked) && beatWorkerPending < MAX_PITCH_WORKER_PENDING;

        if (sendBasic) {
          const basicSamples = (sendSalience || sendSwift || sendJitMpe || sendBeat) ? samples.slice() : samples;
          basicPitchWorkerPending++;
          basicPitchWorker.postMessage({ action: 'process-audio', samples: basicSamples, currentTime }, [basicSamples.buffer]);
        }
        if (sendSalience) {
          const salienceSamples = (sendSwift || sendJitMpe || sendBeat) ? samples.slice() : samples;
          harmonicSalienceWorkerPending++;
          harmonicSalienceWorker.postMessage({ action: 'process-audio', samples: salienceSamples, currentTime }, [salienceSamples.buffer]);
        }
        if (sendSwift) {
          const swiftSamples = (sendJitMpe || sendBeat) ? samples.slice() : samples;
          swiftF0WorkerPending++;
          swiftF0Worker.postMessage({ action: 'process-audio', samples: swiftSamples, currentTime }, [swiftSamples.buffer]);
        }
        if (sendJitMpe) {
          const jitMpeSamples = sendBeat ? samples.slice() : samples;
          jitMpeWorkerPending++;
          jitMpeWorker.postMessage({ action: 'process-audio', samples: jitMpeSamples, currentTime }, [jitMpeSamples.buffer]);
        }
        if (sendBeat) {
          beatWorkerPending++;
          beatWorker.postMessage({ action: 'process-audio', samples, currentTime }, [samples.buffer]);
        }
      });
    };

    speakerGain = audioContext.createGain();
    updateSpeakerMonitorGain();
    splitter.connect(speakerGain, 0);
    splitter.connect(speakerGain, 1);
    speakerGain.connect(audioContext.destination);

    activeAudioNodes = [
      masterInput,
      splitter,
      filterL,
      filterR,
      audioBusMerger,
      hapticBusMerger,
      analyserNode,
      dummyOutputGain,
      pitchMonoMix,
      pitchLowPass,
      basicPitchTapNode,
      speakerGain,
    ];

    isMasterGraphActive = true;
    log('[Audio & Haptics] Audio routing graph active');
    startVisualizerLoop();
    return masterInput;
  })();

  try {
    return await masterGraphPromise;
  } finally {
    masterGraphPromise = null;
  }
}

function teardownMasterAudioGraph() {
  isMasterGraphActive = false;
  for (const node of activeAudioNodes) {
    if (node instanceof AudioWorkletNode) {
      try { node.port.postMessage({ action: 'stop' }); } catch (e) {}
    }
    try { node.disconnect(); } catch (e) {}
  }
  activeAudioNodes = [];
  masterInput = null;
  speakerGain = null;
  filterL = null;
  filterR = null;
  analyserNode = null;
  dataArray = null;
  if (waterfallVisualizer) {
    waterfallVisualizer.analyserNode = null;
    waterfallVisualizer.dataArray = null;
  }

  basicPitchWorkerPending = 0;
  if (basicPitchWorker) basicPitchWorker.postMessage({ action: 'reset' });
  harmonicSalienceWorkerPending = 0;
  if (harmonicSalienceWorker) harmonicSalienceWorker.postMessage({ action: 'reset' });
  swiftF0WorkerPending = 0;
  if (swiftF0Worker) swiftF0Worker.postMessage({ action: 'reset' });
  jitMpeWorkerPending = 0;
  if (jitMpeWorker) jitMpeWorker.postMessage({ action: 'reset' });
  beatWorkerPending = 0;
  lastBeatBlinkMs = 0;
  lastDownbeatBlinkMs = 0;
  lastEnergySample = 0;
  if (beatWorker) beatWorker.postMessage({ action: 'reset' });
  stopVisualizerLoop();
}

// --- Audio & Haptic Streaming Controls ---
async function startAudioStream() {
  if (isAudioStreaming) return;
  const myToken = ++audioStartToken;

  try {
    if (!dualsense.isConnected) {
      log("Please connect the DualSense controller.");
      await dualsense.connect();
      if (myToken !== audioStartToken || !dualsense.isConnected) return;
    }

    if (!dualsense.isReady) return;

    if (!window.activeMediaStream) {
      log("[Audio Error] No captured audio stream available.");
      return;
    }

    isAudioStreaming = true;
    updateUiState();

    try {
      const bus = await ensureMasterAudioGraph();
      if (myToken !== audioStartToken || !isAudioStreaming) return;

      if (window.activeMediaStream) {
        activeSourceNode = audioContext.createMediaStreamSource(window.activeMediaStream);
        activeSourceNode.connect(bus);
        captureAnalyserNode = audioContext.createAnalyser();
        captureAnalyserNode.fftSize = 1024;
        captureTimeData = new Float32Array(captureAnalyserNode.fftSize);
        activeSourceNode.connect(captureAnalyserNode);
        updateSpeakerMonitorGain();
      } else {
        log("[Audio Error] No audio source available to play.");
        stopAudioStream();
        return;
      }
    } catch (err) {
      log(`Audio graph initialization failed: ${err.message}`);
      stopAudioStream();
    }
  } catch (err) {
    log(`Audio stream startup failed: ${err.message}`);
    stopAudioStream();
  }
}

function stopAudioStream() {
  audioStartToken++;
  if (!isAudioStreaming) return;
  isAudioStreaming = false;

  if (activeSourceNode) {
    try {
      if (typeof activeSourceNode.stop === 'function') activeSourceNode.stop();
      activeSourceNode.disconnect();
    } catch (e) {}
    activeSourceNode = null;
  }
  if (captureAnalyserNode) {
    try { captureAnalyserNode.disconnect(); } catch (e) {}
    captureAnalyserNode = null;
  }
  captureTimeData = null;

  pianoSynth.stopAll();
  ocarinaSynth.stopAll();
  teardownMasterAudioGraph();
  dualsense.stopAudioStream();
  updateUiState();
  log('[Audio & Haptics] Stream stopped');
}

// --- Stylized Right-Tilted Triangular-Pixel "dullshark" Logo Renderer ---
// Defined in 60° italic lattice coordinates (r, u) -> grid column gc = baseCol + u - r.
// With even baseCol, every italic stem ('##') forms a razor-straight 1-triangle-thick stroke
// with zero zig-zagging, matching the exact thickness of single-row horizontal bars.
const BRAND_LOGO_GLYPHS = {
  d: [
    '......##',
    '......##',
    '.#######',
    '##....##',
    '##....##',
    '##....##',
    '########',
  ],
  u: [
    '........',
    '........',
    '##....##',
    '##....##',
    '##....##',
    '##....##',
    '#######.',
  ],
  l: [
    '##',
    '##',
    '##',
    '##',
    '##',
    '##',
    '##',
  ],
  s: [
    '........',
    '........',
    '.#######',
    '##......',
    '#######.',
    '......##',
    '#######.',
  ],
  h: [
    '##......',
    '##......',
    '#######.',
    '##....##',
    '##....##',
    '##....##',
    '##....##',
  ],
  a: [
    '........',
    '........',
    '.#######',
    '......##',
    '.#######',
    '##....##',
    '########',
  ],
  r: [
    '......',
    '......',
    '######',
    '##..##',
    '##....',
    '##....',
    '##....',
  ],
  k: [
    '##........',
    '##........',
    '##....##..',
    '##..###...',
    '######....',
    '##...##...',
    '##.....##.',
  ],
};

function drawBrandLogo() {
  if (!brandLogoCanvas) return;
  const word = 'dullshark';
  const rows = 7;
  const letterGapCols = 2;

  const triW = 9.2;
  const halfW = triW * 0.5;
  const triH = triW * 0.8660254;
  const padX = 12;
  const padY = 6;

  // Build raw triangle coordinates in italic lattice space (even baseCol keeps ▲▼ stems straight)
  const rawTris = [];
  let baseCol = 8; // even
  let minX = Infinity;
  let maxX = -Infinity;

  for (let chIdx = 0; chIdx < word.length; chIdx++) {
    const glyph = BRAND_LOGO_GLYPHS[word[chIdx]];
    const glyphCols = glyph[0].length;
    for (let r = 0; r < rows; r++) {
      const rowStr = glyph[r];
      for (let u = 0; u < glyphCols; u++) {
        if (rowStr[u] !== '#') continue;
        const gc = baseCol + u - r;
        const up = (r + gc) % 2 === 0;
        const x = gc * halfW;
        const y = r * triH;
        if (x < minX) minX = x;
        if (x + triW > maxX) maxX = x + triW;
        rawTris.push({ x, y, up, gc, r });
      }
    }
    baseCol += glyphCols + letterGapCols;
  }

  if (rawTris.length === 0) return;

  const contentW = maxX - minX;
  const cssW = Math.ceil(contentW + padX * 2);
  const cssH = Math.ceil(rows * triH + padY * 2);

  const dpr = window.devicePixelRatio || 1;
  brandLogoCanvas.style.width = `${cssW}px`;
  brandLogoCanvas.style.height = `${cssH}px`;
  const tw = Math.round(cssW * dpr);
  const th = Math.round(cssH * dpr);
  if (brandLogoCanvas.width !== tw || brandLogoCanvas.height !== th) {
    brandLogoCanvas.width = tw;
    brandLogoCanvas.height = th;
  }

  const ctx = brandLogoCanvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const tris = rawTris.map(({ x, y, up, gc, r }) => {
    const sx = padX + (x - minX);
    const sy = padY + y;
    let x0, y0, x1, y1, x2, y2;
    if (up) {
      x0 = sx + halfW; y0 = sy;
      x1 = sx;         y1 = sy + triH;
      x2 = sx + triW;  y2 = sy + triH;
    } else {
      x0 = sx;         y0 = sy;
      x1 = sx + triW;  y1 = sy;
      x2 = sx + halfW; y2 = sy + triH;
    }

    // Subtle centroid inset so every individual triangular pixel reads cleanly
    const cx = (x0 + x1 + x2) / 3;
    const cy = (y0 + y1 + y2) / 3;
    const shrink = 0.91;
    const p0x = cx + (x0 - cx) * shrink;
    const p0y = cy + (y0 - cy) * shrink;
    const p1x = cx + (x1 - cx) * shrink;
    const p1y = cy + (y1 - cy) * shrink;
    const p2x = cx + (x2 - cx) * shrink;
    const p2y = cy + (y2 - cy) * shrink;

    const tx = (cx - padX) / Math.max(1, contentW);
    const ty = r / (rows - 1);
    return { p0x, p0y, p1x, p1y, p2x, p2y, up, tx, ty, gc, r };
  });

  // Color ramp across dullshark: icy cyan -> electric sky -> violet -> hot pink
  const samplePalette = (t) => {
    const stops = [
      [0.00, [224, 242, 254]], // ice white-cyan
      [0.32, [56, 189, 248]],  // electric cyan
      [0.68, [168, 85, 247]],  // vivid violet
      [1.00, [236, 72, 153]],  // hot pink
    ];
    for (let i = 0; i < stops.length - 1; i++) {
      const [t0, c0] = stops[i];
      const [t1, c1] = stops[i + 1];
      if (t <= t1 || i === stops.length - 2) {
        const f = Math.max(0, Math.min(1, (t - t0) / Math.max(1e-6, t1 - t0)));
        return [
          c0[0] + (c1[0] - c0[0]) * f,
          c0[1] + (c1[1] - c0[1]) * f,
          c0[2] + (c1[2] - c0[2]) * f,
        ];
      }
    }
    return [255, 255, 255];
  };

  // Pass 1: soft dark contrast shadow so transparent logo stays crisp over bright waterfall flashes
  ctx.save();
  ctx.shadowColor = 'rgba(6, 9, 18, 0.92)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 2;
  ctx.fillStyle = 'rgba(8, 11, 22, 0.72)';
  for (const t of tris) {
    ctx.beginPath();
    ctx.moveTo(t.p0x, t.p0y);
    ctx.lineTo(t.p1x, t.p1y);
    ctx.lineTo(t.p2x, t.p2y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Pass 2: faceted triangular pixels with top/bottom directional crystal lighting
  for (const t of tris) {
    const [br, bg, bb] = samplePalette(t.tx);
    // Deterministic subtle facet variance + ▲ brighter / ▼ deeper lighting
    const hash = Math.sin(t.gc * 12.9898 + t.r * 78.233) * 43758.5453;
    const micro = (hash - Math.floor(hash) - 0.5) * 0.12;
    const shade = (t.up ? 1.09 : 0.84) + (0.08 * (1 - t.ty)) + micro;
    const rCol = Math.max(0, Math.min(255, Math.round(br * shade)));
    const gCol = Math.max(0, Math.min(255, Math.round(bg * shade)));
    const bCol = Math.max(0, Math.min(255, Math.round(bb * shade)));

    ctx.beginPath();
    ctx.moveTo(t.p0x, t.p0y);
    ctx.lineTo(t.p1x, t.p1y);
    ctx.lineTo(t.p2x, t.p2y);
    ctx.closePath();
    ctx.fillStyle = `rgb(${rCol}, ${gCol}, ${bCol})`;
    ctx.fill();

    if (t.up) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.lineWidth = 0.6;
      ctx.stroke();
    }
  }

  ctx.restore();
}

// --- Canvas Renderers ---
function drawJitterChart() {
  if (!jitterCanvas) return;
  const ctx = jitterCanvas.getContext('2d');
  const width = jitterCanvas.clientWidth;
  const height = jitterCanvas.clientHeight;
  if (width <= 0 || height <= 0) return;

  const dpr = window.devicePixelRatio || 1;
  const tw = Math.round(width * dpr);
  const th = Math.round(height * dpr);
  if (jitterCanvas.width !== tw || jitterCanvas.height !== th) {
    jitterCanvas.width = tw;
    jitterCanvas.height = th;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  ctx.strokeStyle = '#262b44';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, height / 2);
  ctx.lineTo(width, height / 2);
  ctx.stroke();

  const history = intervalHistory;
  if (history.length === 0) {
    if (jitterStats) {
      jitterStats.textContent = '0.0ms';
      jitterStats.style.color = '';
    }
    if (jitterPill) {
      jitterPill.style.color = '';
    }
    ctx.restore();
    return;
  }

  const nominalMs = dualsense.controls.framesPerPacket === 1 ? 10.67 : 21.33;
  let maxVal = -Infinity;
  for (let i = 0; i < history.length; i++) {
    const val = history[i];
    if (typeof val === 'number' && !isNaN(val) && val > maxVal) {
      maxVal = val;
    }
  }
  if (!isFinite(maxVal)) {
    if (jitterStats) {
      jitterStats.textContent = '0.0ms';
      jitterStats.style.color = '';
    }
    ctx.restore();
    return;
  }

  if (jitterStats) {
    jitterStats.textContent = `${maxVal.toFixed(1)}ms`;
  }

  const badness = Math.max(0, Math.min(1, (maxVal - (nominalMs + 4)) / 18));
  const r = Math.round(52 + (239 - 52) * badness);
  const g = Math.round(211 + (68 - 211) * badness);
  const b = Math.round(153 + (68 - 153) * badness);
  const lineColor = `rgb(${r}, ${g}, ${b})`;

  if (jitterStats) {
    jitterStats.style.color = badness > 0.25 ? lineColor : '';
  }
  if (jitterPill) {
    jitterPill.style.color = lineColor;
  }

  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.75;
  ctx.beginPath();

  const maxDataPoints = history.length;
  const stepX = width / Math.max(maxDataPoints - 1, 1);
  const boundsMin = nominalMs - 10;
  const boundsMax = nominalMs + 15;
  const range = boundsMax - boundsMin;
  let inSegment = false;

  for (let i = 0; i < maxDataPoints; i++) {
    const val = history[i];
    if (typeof val !== 'number' || isNaN(val)) {
      inSegment = false;
      continue;
    }
    const x = i * stepX;
    const y = height - ((val - boundsMin) / range) * height;
    if (!inSegment) {
      ctx.moveTo(x, y);
      const nextVal = i + 1 < maxDataPoints ? history[i + 1] : null;
      if (typeof nextVal !== 'number' || isNaN(nextVal)) {
        ctx.lineTo(x + Math.max(1, stepX * 0.5), y);
      }
      inSegment = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

const FILTER_MIN_FREQ = 20;
const FILTER_MAX_FREQ = 500;
const FILTER_DISPLAY_MAX_FREQ = 1000;
const FILTER_DEFAULT_FREQ = 150;
const FILTER_SNAP_RADIUS_PX = 7;
const CUTOFF_HIT_RADIUS_PX = 14;

let cachedFilterCurve = null;
let isCutoffNearby = false;
let isDraggingCutoff = false;

function freqFromClientX(clientX) {
  if (!filterResponseCanvas) return demoControls.filterFrequency;
  const rect = filterResponseCanvas.getBoundingClientRect();
  if (rect.width <= 0) return demoControls.filterFrequency;
  const snapT = Math.log10(FILTER_DEFAULT_FREQ / FILTER_MIN_FREQ) / Math.log10(FILTER_DISPLAY_MAX_FREQ / FILTER_MIN_FREQ);
  const snapX = rect.left + snapT * rect.width;
  if (Math.abs(clientX - snapX) <= FILTER_SNAP_RADIUS_PX) {
    return FILTER_DEFAULT_FREQ;
  }
  const t = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const rawFreq = FILTER_MIN_FREQ * Math.pow(FILTER_DISPLAY_MAX_FREQ / FILTER_MIN_FREQ, t);
  return Math.max(FILTER_MIN_FREQ, Math.min(FILTER_MAX_FREQ, Math.round(rawFreq)));
}

function setFilterFrequency(frequency, { haptic = false } = {}) {
  const clamped = Math.max(FILTER_MIN_FREQ, Math.min(FILTER_MAX_FREQ, Math.round(frequency)));
  if (clamped === demoControls.filterFrequency) return;
  demoControls.filterFrequency = clamped;
  if (filterFrequencyVal) filterFrequencyVal.textContent = `${clamped} Hz`;
  if (filterWidget) {
    filterWidget.setAttribute('aria-valuenow', String(clamped));
    filterWidget.title = `Haptic Low-Pass Filter: ${clamped} Hz`;
  }
  drawFilterResponse();
  if (filterL) filterL.frequency.value = clamped;
  if (filterR) filterR.frequency.value = clamped;
  saveSettings();
  if (haptic) {
    const now = performance.now();
    if (clamped === FILTER_DEFAULT_FREQ) {
      lastSliderTickAt = now;
      haptics.trigger('click', { intensity: 0.9 });
    } else if (now - lastSliderTickAt >= 28) {
      lastSliderTickAt = now;
      haptics.trigger('tick');
    }
  }
}

function drawFilterResponse() {
  if (!filterResponseCanvas) return;
  const ctx = filterResponseCanvas.getContext('2d');
  const width = filterResponseCanvas.clientWidth;
  const height = filterResponseCanvas.clientHeight;
  if (width <= 0 || height <= 0) return;

  const dpr = window.devicePixelRatio || 1;
  const tw = Math.round(width * dpr);
  const th = Math.round(height * dpr);
  if (filterResponseCanvas.width !== tw || filterResponseCanvas.height !== th) {
    filterResponseCanvas.width = tw;
    filterResponseCanvas.height = th;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const fMin = FILTER_MIN_FREQ;
  const fMax = FILTER_DISPLAY_MAX_FREQ;
  const dbMin = -24;
  const dbMax = 12;
  const dbToY = (db) => {
    const clamped = Math.max(dbMin, Math.min(dbMax, db));
    return height - ((clamped - dbMin) / (dbMax - dbMin)) * height;
  };

  const y0 = Math.round(dbToY(0)) + 0.5;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, y0);
  ctx.lineTo(width, y0);
  ctx.stroke();

  const logDenom = Math.log10(fMax / fMin);

  const fc = demoControls.filterFrequency;
  const qDb = demoControls.filterQ;
  if (
    !cachedFilterCurve ||
    cachedFilterCurve.fc !== fc ||
    cachedFilterCurve.qDb !== qDb ||
    cachedFilterCurve.width !== width ||
    cachedFilterCurve.height !== height
  ) {
    const qLin = Math.pow(10, qDb / 20);
    const w0 = (2 * Math.PI * fc) / SAMPLE_RATE;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.max(0.0001, qLin));
    const b0 = (1 - cosW0) * 0.5;
    const b1 = 1 - cosW0;
    const b2 = b0;
    const a0 = 1 + alpha;
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha;

    const evalMag = (f) => {
      const w = (2 * Math.PI * f) / SAMPLE_RATE;
      const c1 = Math.cos(w), s1 = Math.sin(w);
      const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
      const numRe = b0 + b1 * c1 + b2 * c2;
      const numIm = -(b1 * s1 + b2 * s2);
      const denRe = a0 + a1 * c1 + a2 * c2;
      const denIm = -(a1 * s1 + a2 * s2);
      return Math.hypot(numRe, numIm) / Math.max(1e-9, Math.hypot(denRe, denIm));
    };

    const fcX = Math.round((Math.log10(Math.max(fMin, Math.min(fMax, fc)) / fMin) / logDenom) * width) + 0.5;
    const fillPath = new Path2D();
    const strokePath = new Path2D();
    fillPath.moveTo(0, height);

    const steps = Math.max(48, Math.floor(width));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const f = fMin * Math.pow(fMax / fMin, t);
      const mag = evalMag(f);
      const db = 20 * Math.log10(Math.max(1e-5, mag));
      const px = t * width;
      const py = dbToY(db);

      fillPath.lineTo(px, py);
      if (i === 0) strokePath.moveTo(px, py);
      else strokePath.lineTo(px, py);
    }
    fillPath.lineTo(width, height);
    fillPath.closePath();

    cachedFilterCurve = { fc, qDb, width, height, fcX, fillPath, strokePath, evalMag };
  }

  if (filterWidget) {
    filterWidget.dataset.handleX = String(cachedFilterCurve.fcX);
  }

  if (isMasterGraphActive && analyserNode && dataArray && dualsense.controls.isHapticsEnabled) {
    const binHz = SAMPLE_RATE / analyserNode.fftSize;
    const maxBinIdx = dataArray.length - 1;
    const pixelCols = Math.max(1, Math.ceil(width));
    const freqRatio = fMax / fMin;
    const origYs = new Float32Array(pixelCols + 1);
    const splitYs = new Float32Array(pixelCols + 1);
    let hasPink = false;
    let hasGray = false;

    for (let px = 0; px <= pixelCols; px++) {
      const f0 = fMin * Math.pow(freqRatio, Math.max(0, px - 0.5) / width);
      const f1 = fMin * Math.pow(freqRatio, Math.min(width, px + 0.5) / width);
      const b0 = Math.max(1, Math.min(maxBinIdx, Math.floor(f0 / binHz)));
      const b1 = Math.max(b0, Math.min(maxBinIdx, Math.floor(f1 / binHz)));

      let peak = 0;
      for (let b = b0; b <= b1; b++) {
        if (dataArray[b] > peak) peak = dataArray[b];
      }
      const amp = peak / 255;
      if (amp <= 0.01) {
        origYs[px] = height;
        splitYs[px] = height;
        continue;
      }

      const centerHz = Math.sqrt(f0 * f1);
      const mag = cachedFilterCurve.evalMag(centerHz);
      const oy = Math.max(0, height - amp * height);
      const sy = Math.max(0, Math.min(height, height - Math.min(1, amp * mag) * height));
      origYs[px] = oy;
      splitYs[px] = sy;
      if (sy < height - 0.25) hasPink = true;
      if (oy < sy - 0.25) hasGray = true;
    }

    // Single atomic polygon for filtered magenta region (zero vertical seam artifacts at any DPR)
    if (hasPink) {
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let px = 0; px <= pixelCols; px++) {
        ctx.lineTo(Math.min(width, px), splitYs[px]);
      }
      ctx.lineTo(width, height);
      ctx.closePath();
      ctx.fillStyle = 'rgba(244, 114, 182, 0.72)';
      ctx.fill();
    }

    // Single atomic polygon for attenuated gray region strictly above splitY
    if (hasGray) {
      ctx.beginPath();
      ctx.moveTo(0, Math.min(origYs[0], splitYs[0]));
      for (let px = 1; px <= pixelCols; px++) {
        ctx.lineTo(Math.min(width, px), Math.min(origYs[px], splitYs[px]));
      }
      for (let px = pixelCols; px >= 0; px--) {
        ctx.lineTo(Math.min(width, px), splitYs[px]);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.28)';
      ctx.fill();
    }
  }

  ctx.fillStyle = 'rgba(236, 72, 153, 0.14)';
  ctx.fill(cachedFilterCurve.fillPath);

  ctx.strokeStyle = '#ec4899';
  ctx.lineWidth = 1.75;
  ctx.stroke(cachedFilterCurve.strokePath);

  // Subtle 150 Hz default detent notch
  const snapX = Math.round((Math.log10(FILTER_DEFAULT_FREQ / fMin) / logDenom) * width) + 0.5;
  ctx.fillStyle = fc === FILTER_DEFAULT_FREQ ? 'rgba(249, 168, 212, 0.7)' : 'rgba(148, 163, 184, 0.35)';
  ctx.fillRect(snapX - 1, 0, 2, 3);
  ctx.fillRect(snapX - 1, height - 3, 2, 3);

  const cutoffHighlighted = isCutoffNearby || isDraggingCutoff;
  ctx.save();
  if (cutoffHighlighted) {
    ctx.strokeStyle = isDraggingCutoff ? '#f9a8d4' : '#f472b6';
    ctx.lineWidth = 2.5;
    ctx.shadowColor = '#ec4899';
    ctx.shadowBlur = 6;
  } else {
    ctx.strokeStyle = 'rgba(236, 72, 153, 0.35)';
    ctx.lineWidth = 1;
  }
  ctx.beginPath();
  ctx.moveTo(cachedFilterCurve.fcX, 0);
  ctx.lineTo(cachedFilterCurve.fcX, height);
  ctx.stroke();

  if (cutoffHighlighted) {
    ctx.shadowBlur = 0;
    ctx.fillStyle = isDraggingCutoff ? '#fdf2f8' : '#f9a8d4';
    ctx.fillRect(cachedFilterCurve.fcX - 2.5, 0, 5, 3);
    ctx.fillRect(cachedFilterCurve.fcX - 2.5, height - 3, 5, 3);
  }
  ctx.restore();

  ctx.restore();
}

const CAPTURE_METER_SLICES = 28;
const CAPTURE_METER_STEP_MS = 32;
const captureMeterHistory = new Float32Array(CAPTURE_METER_SLICES);
let captureMeterLastShiftMs = 0;
let captureMeterPendingPeak = 0;
let captureMeterLiveLevel = 0;

function resetCaptureMeter() {
  captureMeterHistory.fill(0);
  captureMeterLastShiftMs = 0;
  captureMeterPendingPeak = 0;
  captureMeterLiveLevel = 0;
  if (!captureMeterCanvas) return;
  const ctx = captureMeterCanvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, captureMeterCanvas.width, captureMeterCanvas.height);
  }
}

function recordCaptureInputChunk(samples) {
  if (!samples || samples.length === 0) return;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  const level = rms <= 1e-5 ? 0 : Math.max(0, Math.min(1, (20 * Math.log10(rms) + 52) / 48));
  captureMeterLiveLevel = level;
  if (level > captureMeterPendingPeak) {
    captureMeterPendingPeak = level;
  }
}

function sampleCaptureSlice(pos) {
  const maxIdx = CAPTURE_METER_SLICES - 1;
  const clamped = Math.max(0, Math.min(maxIdx, pos));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(maxIdx, i0 + 1);
  const frac = clamped - i0;
  return captureMeterHistory[i0] * (1 - frac) + captureMeterHistory[i1] * frac;
}

function drawCaptureMeter(nowMs = performance.now()) {
  if (!captureMeterCanvas) return;
  const width = captureMeterCanvas.clientWidth;
  const height = captureMeterCanvas.clientHeight;
  if (width <= 0 || height <= 0) return;

  if (isAudioStreaming && captureAnalyserNode && captureTimeData) {
    captureAnalyserNode.getFloatTimeDomainData(captureTimeData);
    recordCaptureInputChunk(captureTimeData);
  } else {
    captureMeterLiveLevel = 0;
    captureMeterPendingPeak = 0;
  }

  let subShift = 0;
  if (isMasterGraphActive) {
    if (captureMeterLastShiftMs === 0) {
      captureMeterLastShiftMs = nowMs;
    } else {
      const elapsed = nowMs - captureMeterLastShiftMs;
      if (elapsed > CAPTURE_METER_STEP_MS * CAPTURE_METER_SLICES) {
        captureMeterHistory.fill(0);
        captureMeterHistory[0] = captureMeterPendingPeak;
        captureMeterLastShiftMs = nowMs;
        captureMeterPendingPeak = 0;
      } else if (elapsed >= CAPTURE_METER_STEP_MS) {
        const steps = Math.floor(elapsed / CAPTURE_METER_STEP_MS);
        captureMeterLastShiftMs += steps * CAPTURE_METER_STEP_MS;
        for (let s = 0; s < steps; s++) {
          captureMeterHistory.copyWithin(1, 0, CAPTURE_METER_SLICES - 1);
          captureMeterHistory[0] =
            s === steps - 1 ? captureMeterPendingPeak : captureMeterHistory[1] * 0.85;
        }
        captureMeterPendingPeak = 0;
      } else {
        captureMeterHistory[0] = Math.max(
          captureMeterHistory[0] * 0.9,
          captureMeterLiveLevel
        );
      }
      subShift = Math.max(0, Math.min(1, (nowMs - captureMeterLastShiftMs) / CAPTURE_METER_STEP_MS));
    }
  }

  const dpr = window.devicePixelRatio || 1;
  const tw = Math.round(width * dpr);
  const th = Math.round(height * dpr);
  if (captureMeterCanvas.width !== tw || captureMeterCanvas.height !== th) {
    captureMeterCanvas.width = tw;
    captureMeterCanvas.height = th;
  }

  const ctx = captureMeterCanvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const cx = width * 0.5;
  const cy = height * 0.5;
  const minDim = Math.min(width, height);
  const baseR = minDim * 0.27;
  const maxDeltaR = minDim * 0.17;
  const liveEnergy = captureMeterHistory[0];

  // Build smooth closed contour around the red dot; radius modulates top-to-bottom from signal history
  const segments = 72;
  const ptsX = new Float32Array(segments);
  const ptsY = new Float32Array(segments);
  const maxSlice = CAPTURE_METER_SLICES - 2;

  for (let i = 0; i < segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    const sinA = Math.sin(angle);
    const cosA = Math.cos(angle);
    // verticalFrac: 0 at top pole (-PI/2), 1 at bottom pole (+PI/2)
    const verticalFrac = (sinA + 1) * 0.5;
    const samplePos = Math.max(0, verticalFrac * maxSlice - subShift);
    // 3-tap spatial smoothing for an organic, liquid surface wobble
    const v =
      0.25 * sampleCaptureSlice(samplePos - 0.85) +
      0.50 * sampleCaptureSlice(samplePos) +
      0.25 * sampleCaptureSlice(samplePos + 0.85);
    const r = baseR + v * maxDeltaR;
    ptsX[i] = cx + cosA * r;
    ptsY[i] = cy + sinA * r;
  }

  ctx.beginPath();
  const startMidX = 0.5 * (ptsX[segments - 1] + ptsX[0]);
  const startMidY = 0.5 * (ptsY[segments - 1] + ptsY[0]);
  ctx.moveTo(startMidX, startMidY);
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    const midX = 0.5 * (ptsX[i] + ptsX[next]);
    const midY = 0.5 * (ptsY[i] + ptsY[next]);
    ctx.quadraticCurveTo(ptsX[i], ptsY[i], midX, midY);
  }
  ctx.closePath();

  const outerR = baseR + maxDeltaR;
  const grad = ctx.createRadialGradient(
    cx - baseR * 0.28,
    cy - baseR * 0.3,
    baseR * 0.1,
    cx,
    cy,
    outerR
  );
  grad.addColorStop(0, '#ff8585');
  grad.addColorStop(0.35, '#ef4444');
  grad.addColorStop(0.82, '#dc2626');
  grad.addColorStop(1, '#991b1b');

  ctx.save();
  ctx.shadowColor = `rgba(239, 68, 68, ${(0.55 + 0.35 * liveEnergy).toFixed(3)})`;
  ctx.shadowBlur = 14 + liveEnergy * 12;
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = `rgba(254, 202, 202, ${(0.38 + 0.32 * liveEnergy).toFixed(3)})`;
  ctx.lineWidth = 1.25;
  ctx.stroke();

  ctx.restore();
}

function updateBeatsBpmBadge() {
  if (!beatsBpmVal) return;
  const beatsEnabled = toggleBeatsCb ? toggleBeatsCb.checked : true;
  if (!beatsEnabled || !isMasterGraphActive || !waterfallVisualizer) {
    beatsBpmVal.textContent = '';
    beatsBpmVal.className = 'spectrum-tile-badge';
    return;
  }
  const status = waterfallVisualizer.beatStatus;
  if (status === 'model-missing') {
    beatsBpmVal.textContent = 'No model';
    beatsBpmVal.className = 'spectrum-tile-badge is-error';
  } else if (status === 'loading') {
    beatsBpmVal.textContent = 'Loading…';
    beatsBpmVal.className = 'spectrum-tile-badge is-status';
  } else if (status === 'error') {
    beatsBpmVal.textContent = 'Error';
    beatsBpmVal.className = 'spectrum-tile-badge is-error';
  } else if (waterfallVisualizer.currentBpm > 0) {
    beatsBpmVal.textContent = `${Math.round(waterfallVisualizer.currentBpm)} BPM`;
    beatsBpmVal.className = 'spectrum-tile-badge';
  } else {
    beatsBpmVal.textContent = '';
    beatsBpmVal.className = 'spectrum-tile-badge';
  }
}

function startVisualizerLoop() {
  if (visualizerLoopId) cancelAnimationFrame(visualizerLoopId);
  updateBeatsBpmBadge();
  function loop() {
    if (!isMasterGraphActive || !audioContext) {
      visualizerLoopId = null;
      return;
    }
    visualizerLoopId = requestAnimationFrame(loop);
    try {
      perfHud.measure('visualizer.loop', () => {
        const currentEnergy = intensityHistory.length > 0 ? intensityHistory[intensityHistory.length - 1] : 0;
        if (waterfallVisualizer) {
          perfHud.measure('waterfall.render', () => {
            waterfallVisualizer.render(audioContext.currentTime, currentEnergy);
          });
        }
        perfHud.measure('filter.draw', () => {
          drawFilterResponse();
        });
        if (isAudioStreaming || isCapturing) {
          perfHud.measure('capture.meter', () => {
            drawCaptureMeter(performance.now());
          });
        }
      });
    } catch (err) {
      console.error('[Visualizer] Render frame error:', err);
    }
  }
  visualizerLoopId = requestAnimationFrame(loop);
}

function stopVisualizerLoop() {
  if (visualizerLoopId) {
    cancelAnimationFrame(visualizerLoopId);
    visualizerLoopId = null;
  }
  if (waterfallVisualizer) {
    waterfallVisualizer.clear();
    waterfallVisualizer.render(0, 0);
  }
  resetCaptureMeter();
  updateBeatsBpmBadge();
  drawFilterResponse();
}

function initWaterfallAndPitch() {
  const pianoCanvas = document.getElementById('piano-axis-canvas');
  waterfallVisualizer = new WaterfallVisualizer({
    canvas: spectralCanvas,
    ctx: spectralCtx,
    pianoCanvas,
    analyserNode,
    dataArray,
    sampleRate: SAMPLE_RATE,
  });

  if (pianoCanvas) {
    let activePianoMidi = null;
    let isPianoPointerDown = false;
    let pianoUpperLane = false;

    const clampClientPointToPiano = (clientX, clientY) => {
      const rect = pianoCanvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return { x: clientX, y: clientY };
      }
      return {
        x: Math.max(rect.left, Math.min(rect.right - 0.5, clientX)),
        y: Math.max(rect.top, Math.min(rect.bottom - 0.5, clientY)),
      };
    };

    const releaseActivePianoKey = (e) => {
      if (!isPianoPointerDown) return;
      isPianoPointerDown = false;
      simulatedCursor.setLockElement(null);
      if (e && e.isTrusted && e.pointerType === 'mouse' && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        simulatedCursor.moveTo(e.clientX, e.clientY);
      }
      if (e && e.pointerId !== undefined && typeof pianoCanvas.releasePointerCapture === 'function') {
        try {
          if (pianoCanvas.hasPointerCapture(e.pointerId)) {
            pianoCanvas.releasePointerCapture(e.pointerId);
          }
        } catch {}
      }
      if (activePianoMidi !== null) {
        pianoSynth.noteOff(activePianoMidi);
        activePianoMidi = null;
      }
      waterfallVisualizer.setPressedPianoMidi(null);
      if (e && e.pointerType !== 'touch' && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        pianoUpperLane = waterfallVisualizer.isPianoUpperLaneClientY(e.clientY);
        waterfallVisualizer.setHoveredPianoMidi(
          waterfallVisualizer.getPianoMidiAtClientPoint(e.clientX, e.clientY)
        );
      } else {
        waterfallVisualizer.setHoveredPianoMidi(null);
      }
    };

    pianoCanvas.addEventListener('pointermove', (e) => {
      const pt = isPianoPointerDown
        ? clampClientPointToPiano(e.clientX, e.clientY)
        : { x: e.clientX, y: e.clientY };
      pianoUpperLane = waterfallVisualizer.isPianoUpperLaneClientY(pt.y);
      const midi = waterfallVisualizer.getPianoMidiAtClientPoint(pt.x, pt.y);
      waterfallVisualizer.setHoveredPianoMidi(midi);
      if (isPianoPointerDown && midi !== activePianoMidi) {
        if (activePianoMidi !== null) {
          pianoSynth.noteOff(activePianoMidi);
        }
        activePianoMidi = midi;
        waterfallVisualizer.setPressedPianoMidi(midi);
        if (midi !== null) {
          pianoSynth.noteOn(midi);
        }
      }
    });

    pianoCanvas.addEventListener('pointerleave', () => {
      if (!isPianoPointerDown) {
        waterfallVisualizer.setHoveredPianoMidi(null);
      }
    });

    pianoCanvas.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      pianoUpperLane = waterfallVisualizer.isPianoUpperLaneClientY(e.clientY);
      const midi = waterfallVisualizer.getPianoMidiAtClientPoint(e.clientX, e.clientY);
      if (midi === null) return;
      e.preventDefault();
      isPianoPointerDown = true;
      simulatedCursor.setLockElement(pianoCanvas);
      if (e.isTrusted && typeof pianoCanvas.setPointerCapture === 'function') {
        try { pianoCanvas.setPointerCapture(e.pointerId); } catch {}
      }
      activePianoMidi = midi;
      waterfallVisualizer.setHoveredPianoMidi(midi);
      waterfallVisualizer.setPressedPianoMidi(midi);
      pianoSynth.noteOn(midi);
    });

    pianoCanvas.addEventListener('keydown', (e) => {
      const currentMidi = activePianoMidi !== null ? activePianoMidi : waterfallVisualizer.hoveredPianoMidi;
      if (currentMidi === null) return;

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        const nextMidi = waterfallVisualizer.getAdjacentPianoMidi(currentMidi, dir, pianoUpperLane);
        if (nextMidi === null) return;
        e.preventDefault();

        waterfallVisualizer.setHoveredPianoMidi(nextMidi);
        const center = waterfallVisualizer.getPianoKeyClientCenter(nextMidi, pianoUpperLane);
        if (center) {
          simulatedCursor.moveTo(center.x, center.y);
        }

        if (isPianoPointerDown) {
          if (activePianoMidi !== null) {
            pianoSynth.noteOff(activePianoMidi);
          }
          activePianoMidi = nextMidi;
          waterfallVisualizer.setPressedPianoMidi(nextMidi);
          pianoSynth.noteOn(nextMidi);
        }
      } else if (e.key === 'ArrowUp') {
        if (pianoUpperLane) return;
        e.preventDefault();
        pianoUpperLane = true;
        const center = waterfallVisualizer.getPianoKeyClientCenter(currentMidi, true);
        if (center) {
          simulatedCursor.moveTo(center.x, center.y);
        }
      } else if (e.key === 'ArrowDown') {
        if (!pianoUpperLane) return;
        e.preventDefault();
        pianoUpperLane = false;
        const nextMidi = waterfallVisualizer.getPianoLowerLaneMidi(currentMidi);
        waterfallVisualizer.setHoveredPianoMidi(nextMidi);
        const center = waterfallVisualizer.getPianoKeyClientCenter(nextMidi, false);
        if (center) {
          simulatedCursor.moveTo(center.x, center.y);
        }

        if (isPianoPointerDown && nextMidi !== activePianoMidi) {
          if (activePianoMidi !== null) {
            pianoSynth.noteOff(activePianoMidi);
          }
          activePianoMidi = nextMidi;
          waterfallVisualizer.setPressedPianoMidi(nextMidi);
          pianoSynth.noteOn(nextMidi);
        }
      }
    });

    window.addEventListener('pointerup', releaseActivePianoKey);
    window.addEventListener('pointercancel', releaseActivePianoKey);
    window.addEventListener('blur', () => releaseActivePianoKey(null));
  }

  basicPitchWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
  basicPitchWorker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      basicPitchWorkerPending = Math.max(0, basicPitchWorkerPending - 1);
      return;
    }
    if (waterfallVisualizer && e.data.type === 'basic-pitch-frame') {
      perfHud.measure('pitch.basic.frame', () => {
        waterfallVisualizer.handleBasicPitchFrame(e.data.frame);
      });
    }
  };
  basicPitchWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    modelUrl: new URL('./model/model.json', window.location.href).href,
    enableBasicPitch: isNoteDetectorActive('basic-pitch'),
  });

  harmonicSalienceWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
  harmonicSalienceWorker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      harmonicSalienceWorkerPending = Math.max(0, harmonicSalienceWorkerPending - 1);
      return;
    }
    if (waterfallVisualizer && e.data.type === 'harmonic-salience-frame') {
      perfHud.measure('pitch.salience.frame', () => {
        waterfallVisualizer.handleHarmonicSalienceFrame(e.data.frame);
      });
    }
  };
  harmonicSalienceWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    modelUrl: new URL('./model/model.json', window.location.href).href,
    enableBasicPitch: false,
    enableHarmonicSalience: isNoteDetectorActive('harmonic-salience'),
  });

  loadedOptionalF0InWorker.clear();
  swiftF0Worker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
  swiftF0Worker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      swiftF0WorkerPending = Math.max(0, swiftF0WorkerPending - 1);
      return;
    }
    if (waterfallVisualizer && e.data.type === 'swift-f0-frame') {
      perfHud.measure('pitch.swiftf0.frame', () => {
        waterfallVisualizer.handleSwiftF0Frame(e.data.frame);
      });
    } else if (waterfallVisualizer && e.data.type === 'fcpe-frame') {
      perfHud.measure('pitch.fcpe.frame', () => {
        waterfallVisualizer.handleFcpeFrame(e.data.frame);
      });
    } else if (waterfallVisualizer && e.data.type === 'rmvpe-frame') {
      perfHud.measure('pitch.rmvpe.frame', () => {
        waterfallVisualizer.handleRmvpeFrame(e.data.frame);
      });
    } else if (e.data.type === 'f0-model-ready') {
      log(`[PitchDetector] ${e.data.mode.toUpperCase()} ready (${e.data.provider}).`);
    } else if (e.data.type === 'f0-model-error') {
      log(`[PitchDetector] Failed to initialize ${e.data.mode}: ${e.data.error}`);
      loadedOptionalF0InWorker.delete(e.data.mode);
      activeF0Mode = 'swift-f0';
      if (f0ModeSelect) f0ModeSelect.value = 'swift-f0';
      applyF0ModeToRuntime();
    }
  };
  swiftF0Worker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    swiftF0ModelUrl: new URL('./model/swift-f0.onnx', window.location.href).href,
    enableBasicPitch: false,
    enableHarmonicSalience: false,
    enableSwiftF0: isF0SwiftActive() && activeF0Mode === 'swift-f0',
    enableFcpe: isF0SwiftActive() && activeF0Mode === 'fcpe',
    enableRmvpe: isF0SwiftActive() && activeF0Mode === 'rmvpe',
    enableJitMpe: false,
  });
  if (OPTIONAL_F0_MODELS[activeF0Mode]) {
    ensureOptionalF0LoadedInWorker(activeF0Mode);
  }

  jitMpeWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
  jitMpeWorker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      jitMpeWorkerPending = Math.max(0, jitMpeWorkerPending - 1);
      return;
    }
    if (waterfallVisualizer && e.data.type === 'jit-mpe-frame') {
      perfHud.measure('pitch.jitmpe.frame', () => {
        waterfallVisualizer.handleJitMpeFrame(e.data.frame);
      });
    }
  };
  jitMpeWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    jitMpeModelUrl: new URL('./model/jit-mpe.onnx', window.location.href).href,
    enableBasicPitch: false,
    enableHarmonicSalience: false,
    enableSwiftF0: false,
    enableJitMpe: isNoteDetectorActive('jit-mpe'),
  });

  beatWorker = new Worker(new URL('./beat-worker.js', import.meta.url), { type: 'module' });
  beatWorker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      beatWorkerPending = Math.max(0, beatWorkerPending - 1);
      return;
    }
    if (waterfallVisualizer && e.data.type === 'drum-onset') {
      perfHud.measure('beat.onset', () => {
        waterfallVisualizer.handleDrumOnset(e.data.event);
      });
    } else if (waterfallVisualizer && e.data.type === 'beat-tick') {
      const nowMs = performance.now();
      lastBeatBlinkMs = nowMs;
      if (e.data.event?.isDownbeat) {
        lastDownbeatBlinkMs = nowMs;
      }
      if (demoControls.isLightsEnabled) {
        applyDualSenseLights(lastEnergySample);
      }
      perfHud.measure('beat.tick', () => {
        waterfallVisualizer.handleBeatTick(e.data.event);
      });
      updateBeatsBpmBadge();
    } else if (e.data.type === 'beat-status') {
      if (waterfallVisualizer) waterfallVisualizer.handleBeatStatus(e.data.status);
      updateBeatsBpmBadge();
      if (e.data.status?.status === 'model-missing' || e.data.status?.status === 'error') {
        log(`[BeatDetector] ${e.data.status.mode}: ${e.data.status.detail || e.data.status.status}`);
      }
    }
  };
  beatWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    enabled: toggleBeatsCb ? toggleBeatsCb.checked : true,
    mode: beatModeSelect ? beatModeSelect.value : 'live-zero',
    liveZeroModelUrl: new URL('./model/beat_this_live_zero.onnx', window.location.href).href,
  });

  const syncNoteDetectors = () => {
    const enabled = toggleNotesCb ? toggleNotesCb.checked : true;
    const mode = noteModeSelect ? noteModeSelect.value : 'jit-mpe';
    if (waterfallVisualizer) {
      waterfallVisualizer.setNoteMode(enabled, mode);
    }
    if (jitMpeWorker) {
      jitMpeWorker.postMessage({ action: 'set-enabled', enableJitMpe: enabled && mode === 'jit-mpe' });
    }
    if (basicPitchWorker) {
      basicPitchWorker.postMessage({ action: 'set-enabled', enableBasicPitch: enabled && mode === 'basic-pitch' });
    }
    if (harmonicSalienceWorker) {
      harmonicSalienceWorker.postMessage({ action: 'set-enabled', enableHarmonicSalience: enabled && mode === 'harmonic-salience' });
    }
    saveSettings();
  };

  const syncF0Detectors = () => {
    applyF0ModeToRuntime();
    saveSettings();
  };

  if (waterfallVisualizer) {
    waterfallVisualizer.setNoteMode(
      toggleNotesCb ? toggleNotesCb.checked : true,
      noteModeSelect ? noteModeSelect.value : 'jit-mpe'
    );
    waterfallVisualizer.setF0Mode(
      toggleF0Cb ? toggleF0Cb.checked : true,
      activeF0Mode
    );
    if (toggleFftCb) waterfallVisualizer.showFft = toggleFftCb.checked;
    if (toggleBeatsCb) waterfallVisualizer.showBeats = toggleBeatsCb.checked;
    if (beatModeSelect) waterfallVisualizer.beatMode = beatModeSelect.value;
  }

  if (toggleFftCb) {
    toggleFftCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showFft = e.target.checked;
      saveSettings();
    });
  }
  if (toggleBeatsCb) {
    toggleBeatsCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showBeats = e.target.checked;
      if (beatWorker) beatWorker.postMessage({ action: 'set-enabled', enabled: e.target.checked });
      updateBeatsBpmBadge();
      saveSettings();
    });
  }
  if (beatModeSelect) {
    beatModeSelect.addEventListener('change', (e) => {
      const mode = e.target.value;
      if (waterfallVisualizer) {
        waterfallVisualizer.beats = [];
        waterfallVisualizer.currentBpm = 0;
        waterfallVisualizer.beatMode = mode;
        waterfallVisualizer.beatStatus = 'ready';
      }
      if (beatWorker) beatWorker.postMessage({ action: 'set-mode', mode });
      updateBeatsBpmBadge();
      saveSettings();
    });
  }
  if (toggleNotesCb) toggleNotesCb.addEventListener('change', syncNoteDetectors);
  if (noteModeSelect) noteModeSelect.addEventListener('change', syncNoteDetectors);
  if (toggleF0Cb) toggleF0Cb.addEventListener('change', syncF0Detectors);
}

// --- System Audio Capture ---
async function stopCaptureSystemAudio() {
  isCapturing = false;
  if (window.activeMediaStream) {
    try {
      window.activeMediaStream.getTracks().forEach((track) => track.stop());
    } catch (e) {}
    window.activeMediaStream = null;
  }
  if (isAudioStreaming) {
    stopAudioStream();
  }
  updateUiState();
}

async function toggleCaptureSystemAudio() {
  if (isTogglingCapture) return;
  isTogglingCapture = true;

  try {
    if (window.activeMediaStream || isAudioStreaming) {
      haptics.trigger('toggleOff');
      await stopCaptureSystemAudio();
      log("[Audio] System audio capture stopped.");
      return;
    }

    haptics.trigger('click');
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          suppressLocalAudioPlayback: true,
        },
      });

      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) {
        alert("No audio track was shared. Please make sure to check 'Share audio' in the prompt.");
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      window.activeMediaStream = stream;
      isCapturing = true;

      log("[Audio] System audio stream captured successfully.");
      updateUiState();

      await startAudioStream();
      haptics.trigger('toggleOn');

      audioTracks[0].onended = () => {
        log("[Audio] System audio stream stopped by user.");
        stopCaptureSystemAudio();
      };
    } catch (err) {
      log(`[Audio Error] Failed to capture system audio: ${err.message}`);
      await stopCaptureSystemAudio();
    }
  } finally {
    isTogglingCapture = false;
  }
}

// --- Background Connection Notifications ---
const NOTIFY_STORAGE_KEY = 'dualsense-bg-notifications';
let notificationsEnabled = false;
let activeNotification = null;
let lastConnectedProductName = 'DualSense';

function updateNotificationsButton() {
  if (!toggleNotificationsBtn) return;
  const iconEl = document.getElementById('toggle-notifications-icon');
  const labelEl = document.getElementById('toggle-notifications-label');
  const setParts = (icon, label, active) => {
    if (iconEl) iconEl.textContent = icon;
    if (labelEl) labelEl.textContent = label;
    toggleNotificationsBtn.classList.toggle('is-active', active);
    toggleNotificationsBtn.setAttribute('aria-pressed', String(active));
  };

  if (typeof Notification === 'undefined') {
    toggleNotificationsBtn.disabled = true;
    setParts('🔕', 'Connection alerts', false);
    toggleNotificationsBtn.removeAttribute('title');
    return;
  }

  const permission = Notification.permission;
  if (permission === 'denied') {
    notificationsEnabled = false;
    setParts('🔕', 'Connection alerts', false);
    toggleNotificationsBtn.removeAttribute('title');
    return;
  }

  const active = notificationsEnabled && permission === 'granted';
  setParts(active ? '🔔' : '🔕', 'Connection alerts', active);
  toggleNotificationsBtn.removeAttribute('title');
}

function initNotificationsState() {
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      notificationsEnabled = localStorage.getItem(NOTIFY_STORAGE_KEY) === '1';
    } catch (e) {}
  }
  updateNotificationsButton();
}

function closeActiveNotification() {
  if (activeNotification) {
    try { activeNotification.close(); } catch (e) {}
    activeNotification = null;
  }
}

function notifyBackgroundConnection(connected, productName) {
  if (!notificationsEnabled) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;

  const name = productName || lastConnectedProductName || 'DualSense';
  const title = connected ? 'DualSense Connected' : 'DualSense Disconnected';
  const body = connected
    ? (isAudioStreaming ? `${name} reconnected — audio streaming resumed.` : `${name} connected.`)
    : (isAudioStreaming ? `${name} powered off or disconnected — press PS to reconnect.` : `${name} disconnected.`);

  closeActiveNotification();
  try {
    const n = new Notification(title, {
      body,
      tag: 'dualsense-connection',
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    n.onclose = () => {
      if (activeNotification === n) activeNotification = null;
    };
    activeNotification = n;
  } catch (err) {
    log(`[Notifications] Failed to show notification: ${err.message}`);
  }
}

window.addEventListener('focus', closeActiveNotification);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && document.hasFocus()) {
    closeActiveNotification();
  }
});

// --- DualSenseClient Event Wiring ---
dualsense.addEventListener('log', (e) => log(e.detail.message));
dualsense.addEventListener('ready', () => {
  log("Opus encoder worker initialized successfully.");
  updateUiState();
});
dualsense.addEventListener('error', (e) => log("Worker error:", e.detail.message));

dualsense.addEventListener('connect', async (e) => {
  if (e.detail?.productName) {
    lastConnectedProductName = e.detail.productName;
  }
  updateUiState();
  updateSpeakerMonitorGain();
  if (audioContext && audioContext.state === 'suspended') {
    try { await audioContext.resume(); } catch (err) {}
  }
  if (isCapturing && !isAudioStreaming) {
    const hasLiveAudio = Boolean(
      window.activeMediaStream &&
      window.activeMediaStream.getAudioTracks().some((t) => t.readyState === 'live')
    );
    if (hasLiveAudio) {
      await startAudioStream();
    } else {
      await stopCaptureSystemAudio();
    }
  }
  if (isMasterGraphActive && !visualizerLoopId) {
    startVisualizerLoop();
  }
  if (demoControls.isLightsEnabled) {
    applyDualSenseLights(lastEnergySample);
  }
  notifyBackgroundConnection(true, e.detail?.productName);
});

dualsense.addEventListener('disconnect', (e) => {
  const isManual = Boolean(e.detail?.manual);
  pianoSynth.stopAll();
  ocarinaSynth.stopAll();
  simulatedCursor.resetGamepadState();
  if (isManual) {
    stopAudioStream();
  } else {
    notifyBackgroundConnection(false, lastConnectedProductName);
  }
  updateSpeakerMonitorGain();
  updateUiState();
});

dualsense.addEventListener('keydown', (e) => {
  const key = e.detail?.key;
  if (!key) return;
  if (key === 'buttonMute') {
    toggleControllerMute();
    return;
  }
  if (!(key in OOT_3D_OCARINA_BUTTONS)) return;
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
  ocarinaSynth.pressNote(key, OOT_3D_OCARINA_BUTTONS[key]);
});

dualsense.addEventListener('keyup', (e) => {
  const key = e.detail?.key;
  if (!key || !(key in OOT_3D_OCARINA_BUTTONS)) return;
  ocarinaSynth.releaseNote(key);
});

window.addEventListener('blur', () => ocarinaSynth.stopAll());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    ocarinaSynth.stopAll();
  }
});

dualsense.addEventListener('power', (e) => {
  const { percent, charging, full, error, lowBattery } = e.detail;
  isLowBattery = lowBattery;

  const clampedPct = Math.max(0, Math.min(100, Math.round(percent || 0)));
  const displayPct = full ? 100 : clampedPct;
  batteryIsCharging = Boolean(charging);
  const visualLevel = full ? 100 : (clampedPct > 0 ? Math.max(10, clampedPct) : (charging ? 10 : 0));
  setBatteryVisualLevel(visualLevel);
  if (batteryTile) {
    batteryTile.classList.toggle('is-charging', Boolean(charging));
    batteryTile.classList.toggle('is-low', Boolean(lowBattery || error));
    batteryTile.title = `${displayPct}%`;
    const statusText = error
      ? 'power fault'
      : charging
        ? (full ? 'charged on USB power' : 'charging')
        : full
          ? 'full'
          : lowBattery
            ? 'low'
            : 'on battery';
    batteryTile.setAttribute('aria-label', `Controller battery: ${displayPct}%, ${statusText}`);
  }
});

function updateAudioTargetButtons(target) {
  const isHeadset = target === 'headset';
  if (audioTargetSpeakerBtn) {
    audioTargetSpeakerBtn.classList.toggle('is-active', !isHeadset);
    audioTargetSpeakerBtn.setAttribute('aria-checked', String(!isHeadset));
  }
  if (audioTargetHeadsetBtn) {
    audioTargetHeadsetBtn.classList.toggle('is-active', isHeadset);
    audioTargetHeadsetBtn.setAttribute('aria-checked', String(isHeadset));
  }
}

dualsense.addEventListener('headset', (e) => {
  const target = e.detail.plugged ? 'headset' : 'speaker';
  updateAudioTargetButtons(target);
  dualsense.setAudioTarget(target);
});

dualsense.addEventListener('input', (e) => {
  perfHud.measure('dualsense.input', () => {
    const { motion, motionBatch, axes, buttons, touches, plugged, feedback } = e.detail;
    simulatedCursor.updateInput({ axes, buttons, touches });
    if (orientationVisualizer) {
      orientationVisualizer.updateMotion(motion, motionBatch);
      orientationVisualizer.updateInput({ axes, buttons, touches, plugged });
      if (feedback) orientationVisualizer.updateFeedback(feedback);
    }
  });
});

dualsense.addEventListener('metrics', (e) => {
  perfHud.measure('dualsense.metrics', () => {
    const { deltas, energy } = e.detail;
    deltas.forEach((d) => intervalHistory.push(d));
    while (intervalHistory.length > 500) intervalHistory.shift();
    energy.forEach((d) => intensityHistory.push(d));
    while (intensityHistory.length > 500) intensityHistory.shift();
    perfHud.measure('jitter.draw', () => {
      drawJitterChart();
    });

    if (demoControls.isLightsEnabled && energy.length > 0) {
      lastEnergySample = energy[energy.length - 1];
      applyDualSenseLights(lastEnergySample);
    }
  });
});

perfHud.setHooks({
  getAudioContext: () => audioContext,
  getQueueDepths: () => ({
    basic: basicPitchWorkerPending,
    salience: harmonicSalienceWorkerPending,
    swiftF0: swiftF0WorkerPending,
    jitMpe: jitMpeWorkerPending,
    beat: beatWorkerPending,
  }),
});

// --- UI Event Listeners ---
connectBtn.addEventListener("click", async () => {
  if (dualsense.isConnected) return;
  await dualsense.connect();
});

if (motionTile) {
  motionTile.addEventListener("click", async () => {
    if (!dualsense.isConnected) return;
    stopAudioStream();
    await dualsense.disconnect();
    updateUiState();
  });
}

if (toggleNotificationsBtn) {
  toggleNotificationsBtn.addEventListener("click", async () => {
    if (typeof Notification === 'undefined') return;
    if (notificationsEnabled) {
      notificationsEnabled = false;
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '0'); } catch (e) {}
      closeActiveNotification();
      updateNotificationsButton();
      haptics.trigger('toggleOff');
      log('Background notifications disabled.');
      return;
    }

    let permission = Notification.permission;
    if (permission === 'default') {
      try {
        permission = await Notification.requestPermission();
      } catch (err) {
        log(`Notification permission request failed: ${err.message}`);
        return;
      }
    }

    if (permission === 'granted') {
      notificationsEnabled = true;
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '1'); } catch (e) {}
      haptics.trigger('toggleOn');
      log('Background notifications enabled.');
    } else {
      notificationsEnabled = false;
      haptics.trigger('click');
      log('Notification permission not granted.');
    }
    updateNotificationsButton();
  });
}

toggleAudioBtn.addEventListener("click", () => {
  toggleCaptureSystemAudio();
});

// Right-click context menu for Performance HUD (Shift+Right-click keeps native browser menu)
if (appContextMenu && ctxTogglePerfHudBtn) {
  const closeContextMenu = () => {
    appContextMenu.hidden = true;
  };
  const syncContextMenuState = () => {
    ctxTogglePerfHudBtn.setAttribute('aria-checked', String(perfHud.enabled));
    if (ctxPerfHudCheck) {
      ctxPerfHudCheck.textContent = perfHud.enabled ? '✓' : '';
    }
  };
  document.addEventListener('contextmenu', (e) => {
    if (e.shiftKey) return;
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) {
      return;
    }
    e.preventDefault();
    syncContextMenuState();
    appContextMenu.hidden = false;
    const mw = appContextMenu.offsetWidth || 190;
    const mh = appContextMenu.offsetHeight || 46;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 8, e.clientX));
    const top = Math.max(8, Math.min(window.innerHeight - mh - 8, e.clientY));
    appContextMenu.style.left = `${left}px`;
    appContextMenu.style.top = `${top}px`;
  });
  ctxTogglePerfHudBtn.addEventListener('click', () => {
    perfHud.toggle();
    syncContextMenuState();
    saveSettings();
    closeContextMenu();
  });
  const perfHudCloseBtn = perfHud._el?.querySelector('[data-action="close"]');
  if (perfHudCloseBtn) {
    perfHudCloseBtn.addEventListener('click', () => {
      syncContextMenuState();
      saveSettings();
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!appContextMenu.hidden && !appContextMenu.contains(e.target)) {
      closeContextMenu();
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeContextMenu();
  });
  window.addEventListener('scroll', closeContextMenu, { passive: true });
  window.addEventListener('blur', closeContextMenu);
}

let savedMuteState = null;

function setSoundOutputEnabled(enabled) {
  const next = Boolean(enabled);
  dualsense.setSoundEnabled(next, parseInt(volumeSlider.value, 10));
  toggleSoundBtn.setAttribute('aria-pressed', String(next));
  if (soundTile) soundTile.classList.toggle('is-enabled', next);
  saveSettings();
}

function setHapticsOutputEnabled(enabled) {
  const next = Boolean(enabled);
  dualsense.setHapticsEnabled(next);
  toggleHapticBtn.setAttribute('aria-pressed', String(next));
  if (hapticsTile) hapticsTile.classList.toggle('is-enabled', next);
  drawFilterResponse();
  saveSettings();
}

function toggleControllerMute() {
  const soundOn = dualsense.controls.isSoundEnabled;
  const hapticsOn = dualsense.controls.isHapticsEnabled;

  if (soundOn || hapticsOn) {
    savedMuteState = { sound: soundOn, haptics: hapticsOn };
    if (soundOn) setSoundOutputEnabled(false);
    if (hapticsOn) setHapticsOutputEnabled(false);
    haptics.trigger('toggleOff');
    log("Muted (sound & haptics off)");
  } else if (savedMuteState && (savedMuteState.sound || savedMuteState.haptics)) {
    const { sound, haptics: restoreHaptics } = savedMuteState;
    savedMuteState = null;
    if (sound) setSoundOutputEnabled(true);
    if (restoreHaptics) setHapticsOutputEnabled(true);
    haptics.trigger('toggleOn');
    log(`Unmuted (restored: sound ${sound ? 'on' : 'off'}, haptics ${restoreHaptics ? 'on' : 'off'})`);
  } else {
    savedMuteState = null;
    setSoundOutputEnabled(true);
    setHapticsOutputEnabled(true);
    haptics.trigger('toggleOn');
    log("Unmuted (sound & haptics on)");
  }

  if (demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
  }
}

toggleSoundBtn.addEventListener("click", () => {
  const next = !dualsense.controls.isSoundEnabled;
  if (next) savedMuteState = null;
  setSoundOutputEnabled(next);
  if (demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
  }
  log(`Sound ${next ? 'on' : 'off'}`);
});

toggleHapticBtn.addEventListener("click", () => {
  const next = !dualsense.controls.isHapticsEnabled;
  if (next) savedMuteState = null;
  setHapticsOutputEnabled(next);
  if (demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
  }
  log(`Haptics ${next ? 'on' : 'off'}`);
});

toggleLightsBtn.addEventListener("click", () => {
  demoControls.isLightsEnabled = !demoControls.isLightsEnabled;
  dualsense.setLightsEnabled(demoControls.isLightsEnabled);
  if (lightsTile) lightsTile.classList.toggle('is-enabled', demoControls.isLightsEnabled);
  if (!demoControls.isLightsEnabled && orientationVisualizer) {
    orientationVisualizer.updateLights({ rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 });
  }
  toggleLightsBtn.setAttribute('aria-pressed', String(demoControls.isLightsEnabled));
  saveSettings();
  log(`Lights ${demoControls.isLightsEnabled ? 'on' : 'off'}`);
});

function syncRangeSliderFill(input) {
  if (!(input instanceof HTMLInputElement)) return;
  const min = parseFloat(input.min || '0');
  const max = parseFloat(input.max || '100');
  const val = parseFloat(input.value || String(min));
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  input.style.setProperty('--range-pct', `${pct}%`);
}

hapticAmpSlider.addEventListener("input", (e) => {
  syncRangeSliderFill(hapticAmpSlider);
  if (!dualsense.controls.isHapticsEnabled) {
    savedMuteState = null;
    setHapticsOutputEnabled(true);
  }
  hapticAmpVal.textContent = e.target.value;
  dualsense.setHapticGain(parseInt(e.target.value, 10));
  saveSettings();
});

if (filterWidget && filterResponseCanvas) {
  const isNearCutoff = (clientX) => {
    if (!cachedFilterCurve) drawFilterResponse();
    if (!cachedFilterCurve) return false;
    const rect = filterResponseCanvas.getBoundingClientRect();
    const x = clientX - rect.left;
    return Math.abs(x - cachedFilterCurve.fcX) <= CUTOFF_HIT_RADIUS_PX;
  };

  let lastCutoffHintAt = 0;

  filterWidget.addEventListener("pointermove", (e) => {
    if (isDraggingCutoff) return;
    const nearby = isNearCutoff(e.clientX);
    if (nearby !== isCutoffNearby) {
      isCutoffNearby = nearby;
      filterWidget.style.cursor = nearby ? 'ew-resize' : 'pointer';
      if (nearby) {
        const now = performance.now();
        if (now - lastCutoffHintAt >= 45) {
          lastCutoffHintAt = now;
          haptics.trigger('tick', { intensity: 0.7 });
        }
      }
      drawFilterResponse();
    }
  });

  filterWidget.addEventListener("pointerleave", () => {
    if (isDraggingCutoff || !isCutoffNearby) return;
    isCutoffNearby = false;
    filterWidget.style.cursor = '';
    drawFilterResponse();
  });

  filterWidget.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    isDraggingCutoff = true;
    isCutoffNearby = true;
    filterWidget.style.cursor = 'ew-resize';
    filterWidget.focus({ preventScroll: true });
    if (e.isTrusted && typeof filterWidget.setPointerCapture === 'function') {
      try { filterWidget.setPointerCapture(e.pointerId); } catch {}
    }
    setFilterFrequency(freqFromClientX(e.clientX), { haptic: true });
    drawFilterResponse();
  });

  window.addEventListener("pointermove", (e) => {
    if (!isDraggingCutoff) return;
    setFilterFrequency(freqFromClientX(e.clientX), { haptic: true });
  });

  const endCutoffDrag = (e) => {
    if (!isDraggingCutoff) return;
    isDraggingCutoff = false;
    if (typeof filterWidget.releasePointerCapture === 'function' && e.pointerId !== undefined) {
      try {
        if (filterWidget.hasPointerCapture(e.pointerId)) {
          filterWidget.releasePointerCapture(e.pointerId);
        }
      } catch {}
    }
    const rect = filterWidget.getBoundingClientRect();
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    isCutoffNearby = inside ? isNearCutoff(e.clientX) : false;
    filterWidget.style.cursor = isCutoffNearby ? 'ew-resize' : (inside ? 'pointer' : '');
    drawFilterResponse();
  };

  window.addEventListener("pointerup", endCutoffDrag);
  window.addEventListener("pointercancel", endCutoffDrag);
}

if (filterWidget) {
  filterWidget.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 15 : 5;
    const prev = demoControls.filterFrequency;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      let next = prev - step;
      if (prev > FILTER_DEFAULT_FREQ && next < FILTER_DEFAULT_FREQ) next = FILTER_DEFAULT_FREQ;
      setFilterFrequency(next, { haptic: true });
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      let next = prev + step;
      if (prev < FILTER_DEFAULT_FREQ && next > FILTER_DEFAULT_FREQ) next = FILTER_DEFAULT_FREQ;
      setFilterFrequency(next, { haptic: true });
    } else if (e.key === 'Home') {
      e.preventDefault();
      setFilterFrequency(FILTER_MIN_FREQ, { haptic: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      setFilterFrequency(FILTER_MAX_FREQ, { haptic: true });
    }
  });

  window.addEventListener("resize", () => {
    drawFilterResponse();
  });
}

function selectAudioTarget(target) {
  if (dualsense.controls.currentTarget === target) return;
  dualsense.setAudioTarget(target);
  updateAudioTargetButtons(target);
  saveSettings();
  log(`Audio target switched to: ${target.toUpperCase()}`);
}

if (audioTargetSpeakerBtn) {
  audioTargetSpeakerBtn.addEventListener("click", () => selectAudioTarget('speaker'));
}
if (audioTargetHeadsetBtn) {
  audioTargetHeadsetBtn.addEventListener("click", () => selectAudioTarget('headset'));
}

volumeSlider.addEventListener("input", (e) => {
  syncRangeSliderFill(volumeSlider);
  const val = parseInt(e.target.value, 10);
  volumeVal.textContent = String(val);
  if (!dualsense.controls.isSoundEnabled) {
    savedMuteState = null;
    setSoundOutputEnabled(true);
  } else {
    dualsense.setVolume(val);
  }
  saveSettings();
});

// --- Delegated UI Haptic Feedback ---
let lastSliderTickAt = 0;

document.addEventListener('click', (e) => {
  const target = e.target;
  if (!(target instanceof HTMLElement)) return;
  const btn = target.closest('button');
  if (!btn) return;
  if (btn.dataset.haptic === 'custom' || btn.classList.contains('ds-select-menu-item')) return;
  if (btn.hasAttribute('aria-pressed')) {
    haptics.trigger(btn.getAttribute('aria-pressed') === 'true' ? 'toggleOn' : 'toggleOff');
  } else if (btn.getAttribute('role') === 'menuitemcheckbox') {
    haptics.trigger(btn.getAttribute('aria-checked') === 'true' ? 'toggleOn' : 'toggleOff');
  } else if (btn.getAttribute('role') === 'radio') {
    haptics.trigger('select');
  } else {
    haptics.trigger('click');
  }
});

document.addEventListener('pointerdown', (e) => {
  const target = e.target;
  if (target instanceof HTMLSelectElement) {
    haptics.trigger('click');
  }
});

document.addEventListener('change', (e) => {
  const target = e.target;
  if (target instanceof HTMLInputElement && target.type === 'checkbox') {
    haptics.trigger(target.checked ? 'toggleOn' : 'toggleOff');
  } else if (target instanceof HTMLSelectElement) {
    haptics.trigger('select');
  }
});

document.addEventListener('input', (e) => {
  const target = e.target;
  if (target instanceof HTMLInputElement && target.type === 'range') {
    const now = performance.now();
    if (now - lastSliderTickAt >= 28) {
      lastSliderTickAt = now;
      haptics.trigger('tick');
    }
  }
});

const SETTINGS_STORAGE_KEY = 'dullshark.settings.v1';
let isRestoringSettings = false;

function saveSettings() {
  if (isRestoringSettings) return;
  try {
    const payload = {
      isSoundEnabled: Boolean(dualsense.controls.isSoundEnabled),
      volume: Math.max(0, Math.min(100, parseInt(volumeSlider?.value || '50', 10) || 0)),
      audioTarget: dualsense.controls.currentTarget === 'headset' ? 'headset' : 'speaker',
      isHapticsEnabled: Boolean(dualsense.controls.isHapticsEnabled),
      hapticGain: Math.max(0, Math.min(100, parseInt(hapticAmpSlider?.value || '50', 10) || 0)),
      filterFrequency: demoControls.filterFrequency,
      isLightsEnabled: Boolean(demoControls.isLightsEnabled),
      showFft: toggleFftCb ? Boolean(toggleFftCb.checked) : true,
      showBeats: toggleBeatsCb ? Boolean(toggleBeatsCb.checked) : true,
      beatMode: beatModeSelect ? beatModeSelect.value : 'live-zero',
      showNotes: toggleNotesCb ? Boolean(toggleNotesCb.checked) : true,
      noteMode: noteModeSelect ? noteModeSelect.value : 'jit-mpe',
      showF0: toggleF0Cb ? Boolean(toggleF0Cb.checked) : true,
      f0Mode: activeF0Mode,
      perfHudEnabled: Boolean(perfHud.enabled),
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(payload));
  } catch (e) {}
}

async function loadAndApplySettings() {
  let saved = null;
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (e) {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') return;

  const hasSelectOption = (selectEl, val) =>
    Boolean(selectEl && typeof val === 'string' && Array.from(selectEl.options).some((o) => o.value === val));

  isRestoringSettings = true;
  try {
    if (typeof saved.volume === 'number' && Number.isFinite(saved.volume)) {
      const vol = Math.max(0, Math.min(100, Math.round(saved.volume)));
      if (volumeSlider) {
        volumeSlider.value = String(vol);
        syncRangeSliderFill(volumeSlider);
      }
      if (volumeVal) volumeVal.textContent = String(vol);
      dualsense.setVolume(vol);
    }
    if (typeof saved.isSoundEnabled === 'boolean') {
      setSoundOutputEnabled(saved.isSoundEnabled);
    }
    if (saved.audioTarget === 'speaker' || saved.audioTarget === 'headset') {
      dualsense.setAudioTarget(saved.audioTarget);
      updateAudioTargetButtons(saved.audioTarget);
    }
    if (typeof saved.hapticGain === 'number' && Number.isFinite(saved.hapticGain)) {
      const gain = Math.max(0, Math.min(100, Math.round(saved.hapticGain)));
      if (hapticAmpSlider) {
        hapticAmpSlider.value = String(gain);
        syncRangeSliderFill(hapticAmpSlider);
      }
      if (hapticAmpVal) hapticAmpVal.textContent = String(gain);
      dualsense.setHapticGain(gain);
    }
    if (typeof saved.isHapticsEnabled === 'boolean') {
      setHapticsOutputEnabled(saved.isHapticsEnabled);
    }
    if (typeof saved.filterFrequency === 'number' && Number.isFinite(saved.filterFrequency)) {
      setFilterFrequency(saved.filterFrequency, { haptic: false });
    }
    if (typeof saved.isLightsEnabled === 'boolean') {
      demoControls.isLightsEnabled = saved.isLightsEnabled;
      dualsense.setLightsEnabled(saved.isLightsEnabled);
      if (lightsTile) lightsTile.classList.toggle('is-enabled', saved.isLightsEnabled);
      if (toggleLightsBtn) toggleLightsBtn.setAttribute('aria-pressed', String(saved.isLightsEnabled));
    }
    if (typeof saved.showFft === 'boolean' && toggleFftCb) {
      toggleFftCb.checked = saved.showFft;
    }
    if (typeof saved.showBeats === 'boolean' && toggleBeatsCb) {
      toggleBeatsCb.checked = saved.showBeats;
    }
    if (hasSelectOption(beatModeSelect, saved.beatMode)) {
      beatModeSelect.value = saved.beatMode;
    }
    if (typeof saved.showNotes === 'boolean' && toggleNotesCb) {
      toggleNotesCb.checked = saved.showNotes;
    }
    if (hasSelectOption(noteModeSelect, saved.noteMode)) {
      noteModeSelect.value = saved.noteMode;
    }
    if (typeof saved.showF0 === 'boolean' && toggleF0Cb) {
      toggleF0Cb.checked = saved.showF0;
    }
    if (typeof saved.f0Mode === 'string') {
      if (saved.f0Mode === 'swift-f0') {
        activeF0Mode = 'swift-f0';
        if (f0ModeSelect) f0ModeSelect.value = 'swift-f0';
      } else if (OPTIONAL_F0_MODELS[saved.f0Mode] && (await isModelCached(saved.f0Mode))) {
        activeF0Mode = saved.f0Mode;
        if (f0ModeSelect) f0ModeSelect.value = saved.f0Mode;
      }
    }
    if (typeof saved.perfHudEnabled === 'boolean') {
      perfHud.setEnabled(saved.perfHudEnabled);
    }
  } finally {
    isRestoringSettings = false;
  }
}

async function init() {
  drawBrandLogo();
  initBatteryTriCells();
  initNotificationsState();
  await loadAndApplySettings();
  syncRangeSliderFill(volumeSlider);
  syncRangeSliderFill(hapticAmpSlider);
  drawFilterResponse();
  initWaterfallAndPitch();
  await dualsense.init();
  updateUiState();
}

init();
