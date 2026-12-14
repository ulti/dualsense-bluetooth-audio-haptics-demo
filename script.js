import { DualSenseClient } from './dualsense-client.js';
import { DualSenseHapticsPolyfill } from './dualsense-haptics-polyfill.js';
import { DualSenseCursor } from './dualsense-cursor.js';
import { WaterfallVisualizer } from './waterfall-visualizer.js';
import { PianoSynth } from './piano-synth.js';
import { OcarinaSynth, OOT_3D_OCARINA_BUTTONS } from './ocarina-synth.js';
import { DrumSynth } from './drum-synth.js';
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
  onSongTriggered: (songName) => {
    log(`🎵 You played ${songName}!`);
    if (songName === "Zelda's Lullaby" && orientationVisualizer) {
      orientationVisualizer.setTriforceEasterEggEnabled(true);
    }
  },
});

const OCARINA_BUTTON_LABELS = {
  buttonL1: 'L1',
  buttonR1: 'R1',
  buttonCircle: 'Circle',
  buttonSquare: 'Square',
  buttonTriangle: 'Triangle',
};
const ocarinaButtonMap = { ...OOT_3D_OCARINA_BUTTONS };
let isCreateHeld = false;
let activePianoMidi = null;

function midiToNoteName(midi) {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const m = Math.round(midi);
  const name = names[((m % 12) + 12) % 12];
  const octave = Math.floor(m / 12) - 1;
  return `${name}${octave}`;
}

const drumSynth = new DrumSynth({
  getAudioContext: ensureAudioContext,
  getOutputNode: () => ensureMasterAudioGraph(),
});

const drumTriggerState = {
  left: { armed: true, prevVal: 0, prevMs: 0, peakRate: 0, peakSinceFire: 0, valleyVal: 0, lastFireMs: 0, wasFalling: false },
  right: { armed: true, prevVal: 0, prevMs: 0, peakRate: 0, peakSinceFire: 0, valleyVal: 0, lastFireMs: 0, wasFalling: false },
};

const SNARE_ROLL_RELEASE_AT = 16;
const SNARE_ROLL_PARTWAY_MIN = 20;
const SNARE_ROLL_PARTWAY_MAX = 195;
const SNARE_STRIKE_AT = 42;
const SNARE_GENTLE_RATE_MAX = 0.6; // trigger units/ms
const SNARE_ROLL_GENTLE_HOLD_MS = 120;
const SNARE_ROLL_AFTER_HIT_HOLD_MS = 185;

const snareRollState = {
  active: false,
  partwaySinceMs: 0,
  hitFiredThisPress: false,
  wentFullDepth: false,
  lastStrokeMs: 0,
  hand: 0,
  timerId: null,
  currentVal: 0,
};

function stopSnareRoll() {
  snareRollState.active = false;
  if (snareRollState.timerId !== null) {
    clearInterval(snareRollState.timerId);
    snareRollState.timerId = null;
  }
}

function fireSnareRollStroke(nowMs) {
  const u = Math.max(0, Math.min(1, (snareRollState.currentVal - SNARE_ROLL_RELEASE_AT) / (255 - SNARE_ROLL_RELEASE_AT)));
  const hand = snareRollState.hand++;
  const handAccent = hand % 2 === 0 ? 1.0 : 0.88;
  const baseVel = 0.30 + 0.54 * Math.pow(u, 0.85);
  snareRollState.lastStrokeMs = nowMs;
  drumSynth.triggerSnare(baseVel * handAccent, { isRoll: true, hand });
}

function tickSnareRoll(nowMs = performance.now()) {
  if (
    !snareRollState.active ||
    !dualsense.isConnected ||
    !isPageActiveForAudio() ||
    snareRollState.currentVal <= SNARE_ROLL_RELEASE_AT
  ) {
    stopSnareRoll();
    return;
  }
  const u = Math.max(0, Math.min(1, (snareRollState.currentVal - SNARE_ROLL_RELEASE_AT) / (255 - SNARE_ROLL_RELEASE_AT)));
  // Exponential speed ramp: ~4.5 Hz at light hold -> ~26 Hz at full press
  const rateHz = 4.5 * Math.pow(26 / 4.5, u);
  const intervalMs = 1000 / rateHz;
  if (nowMs - snareRollState.lastStrokeMs >= intervalMs) {
    fireSnareRollStroke(nowMs);
  }
}

function startSnareRoll(nowMs) {
  if (snareRollState.active) return;
  snareRollState.active = true;
  snareRollState.hand = 0;
  fireSnareRollStroke(nowMs);
  if (snareRollState.timerId === null) {
    snareRollState.timerId = window.setInterval(() => tickSnareRoll(), 10);
  }
}

function resetDrumTriggerState() {
  stopSnareRoll();
  snareRollState.partwaySinceMs = 0;
  snareRollState.hitFiredThisPress = false;
  snareRollState.wentFullDepth = false;
  snareRollState.lastStrokeMs = 0;
  snareRollState.currentVal = 0;
  for (const side of [drumTriggerState.left, drumTriggerState.right]) {
    side.armed = true;
    side.prevVal = 0;
    side.prevMs = 0;
    side.peakRate = 0;
    side.peakSinceFire = 0;
    side.valleyVal = 0;
    side.lastFireMs = 0;
    side.wasFalling = false;
  }
}

let isWindowBlurred = !document.hasFocus();

function isPageActiveForAudio() {
  return document.visibilityState === 'visible' && document.hasFocus() && !isWindowBlurred;
}

function updateRightSnareTrigger(val, nowMs, focused) {
  const state = drumTriggerState.right;
  const dt = state.prevMs > 0 ? Math.max(1, nowMs - state.prevMs) : 8;
  if (val < state.prevVal) {
    state.wasFalling = true;
  } else if (val > state.prevVal) {
    if (state.wasFalling || (val > 6 && state.prevVal <= 6)) {
      state.peakRate = 0;
      state.wasFalling = false;
    }
    const rate = (val - state.prevVal) / dt;
    if (rate > state.peakRate) state.peakRate = rate;
  }

  snareRollState.currentVal = val;

  if (!focused) {
    if (snareRollState.active) stopSnareRoll();
    state.prevVal = val;
    state.prevMs = nowMs;
    return;
  }

  if (val <= SNARE_ROLL_RELEASE_AT) {
    if (snareRollState.active) stopSnareRoll();
    state.armed = true;
    state.peakRate = 0;
    snareRollState.partwaySinceMs = 0;
    snareRollState.wentFullDepth = false;
    snareRollState.hitFiredThisPress = false;
  } else if (snareRollState.active) {
    tickSnareRoll(nowMs);
  } else {
    if (val >= SNARE_ROLL_PARTWAY_MAX) {
      snareRollState.wentFullDepth = true;
      snareRollState.partwaySinceMs = 0;
    }

    const refractoryOk = nowMs - state.lastFireMs >= 40;
    const fireSingleSnare = () => {
      state.armed = false;
      state.lastFireMs = nowMs;
      state.peakSinceFire = val;
      state.valleyVal = val;
      snareRollState.hitFiredThisPress = true;
      const normRate = state.peakRate > 0
        ? Math.max(0, Math.min(1, (state.peakRate - 0.35) / 4.2))
        : 0.78;
      const velocity = 0.42 + 0.58 * Math.sqrt(normRate);
      drumSynth.triggerSnare(velocity);
      state.peakRate = 0;
    };

    if (state.armed) {
      const isBrisk = state.peakRate >= SNARE_GENTLE_RATE_MAX;
      if (refractoryOk && ((val >= SNARE_STRIKE_AT && isBrisk) || val >= SNARE_ROLL_PARTWAY_MAX)) {
        fireSingleSnare();
      }
    } else {
      if (val > state.peakSinceFire) {
        state.peakSinceFire = val;
        state.valleyVal = val;
      } else if (val < state.valleyVal) {
        state.valleyVal = val;
      }

      // Lenient wiggle / partial-release re-strikes without releasing all the way to rest
      if (
        refractoryOk &&
        state.peakSinceFire - state.valleyVal >= 20 &&
        val - state.valleyVal >= 15
      ) {
        // Explicit manual wiggle strokes stay manual instead of transitioning into auto-roll
        snareRollState.wentFullDepth = true;
        snareRollState.partwaySinceMs = 0;
        fireSingleSnare();
      }
    }

    if (!snareRollState.wentFullDepth && val >= SNARE_ROLL_PARTWAY_MIN && val < SNARE_ROLL_PARTWAY_MAX) {
      if (snareRollState.partwaySinceMs === 0) {
        snareRollState.partwaySinceMs = nowMs;
      }
      const holdReqMs = snareRollState.hitFiredThisPress
        ? SNARE_ROLL_AFTER_HIT_HOLD_MS
        : SNARE_ROLL_GENTLE_HOLD_MS;
      if (nowMs - snareRollState.partwaySinceMs >= holdReqMs) {
        state.armed = false;
        startSnareRoll(nowMs);
      }
    }
  }

  state.prevVal = val;
  state.prevMs = nowMs;
}

function updateDrumTriggers(axes) {
  const focused = isPageActiveForAudio();
  const nowMs = performance.now();

  // Left trigger (L2): Kick drum with partial-release double-kick support
  {
    const state = drumTriggerState.left;
    const val = axes ? (axes.triggerLeft || 0) : 0;
    const triggerAt = 36;
    const rearmAt = 22;
    const reboundDrop = 22;
    const reboundRise = 16;
    const minRefractoryMs = 45;

    const dt = state.prevMs > 0 ? Math.max(1, nowMs - state.prevMs) : 8;
    if (val < state.prevVal) {
      state.wasFalling = true;
    } else if (val > state.prevVal) {
      if (state.wasFalling || (val > 6 && state.prevVal <= 6)) {
        state.peakRate = 0;
        state.wasFalling = false;
      }
      const rate = (val - state.prevVal) / dt; // trigger units per ms
      if (rate > state.peakRate) state.peakRate = rate;
    }

    const refractoryOk = nowMs - state.lastFireMs >= minRefractoryMs;

    let shouldFire = false;
    if (state.armed) {
      if (val >= triggerAt && refractoryOk) {
        shouldFire = true;
      }
    } else {
      if (val > state.peakSinceFire) {
        state.peakSinceFire = val;
        state.valleyVal = val;
      } else if (val < state.valleyVal) {
        state.valleyVal = val;
      }

      if (val <= rearmAt) {
        state.armed = true;
        state.peakRate = 0;
      } else if (
        reboundDrop > 0 &&
        refractoryOk &&
        state.peakSinceFire - state.valleyVal >= reboundDrop &&
        val - state.valleyVal >= reboundRise
      ) {
        shouldFire = true;
      }
    }

    if (shouldFire) {
      state.armed = false;
      state.lastFireMs = nowMs;
      state.peakSinceFire = val;
      state.valleyVal = val;
      if (focused) {
        const normRate = state.peakRate > 0
          ? Math.max(0, Math.min(1, (state.peakRate - 0.35) / 4.2))
          : 0.78;
        const velocity = 0.42 + 0.58 * Math.sqrt(normRate);
        drumSynth.triggerKick(velocity);
      }
      state.peakRate = 0;
    }

    state.prevVal = val;
    state.prevMs = nowMs;
  }

  // Right trigger (R2): Snare strike + gentle partway-hold variable-speed drumroll
  updateRightSnareTrigger(axes ? (axes.triggerRight || 0) : 0, nowMs, focused);
}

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

const VALID_FFT_SIZES = new Set([1024, 2048, 4096, 8192, 16384, 32768]);

const demoControls = {
  isLightsEnabled: true,
  filterType: 'lowpass',
  filterFrequency: 150,
  filterQ: 1.0,
  fftSize: 16384,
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
const captureOverlayText = document.getElementById("capture-overlay-text");
const captureMeterWrap = document.getElementById("capture-meter-wrap");
const captureStopOverlay = document.getElementById("capture-stop-overlay");
const captureMeterCanvas = document.getElementById("capture-meter-canvas");
const appContextMenu = document.getElementById("app-context-menu");
const ctxTogglePerfHudBtn = document.getElementById("ctx-toggle-perf-hud-btn");
const ctxPerfHudCheck = document.getElementById("ctx-perf-hud-check");
const volumeSlider = document.getElementById("volume-slider");
const volumeSliderCanvas = document.getElementById("volume-slider-canvas");
const volumeVal = document.getElementById("volume-val");
const audioTargetRadio = document.getElementById("audio-target-radio");
const audioTargetCanvas = document.getElementById("audio-target-canvas");
const audioTargetSpeakerBtn = document.getElementById("audio-target-speaker-btn");
const audioTargetHeadsetBtn = document.getElementById("audio-target-headset-btn");
const toggleSoundBtn = document.getElementById("toggle-sound-btn");
const toggleHapticBtn = document.getElementById("toggle-haptic-btn");
const toggleLightsBtn = document.getElementById("toggle-lights-btn");
const lightsLaneCanvas = document.getElementById("lights-lane-canvas");
const hapticAmpSlider = document.getElementById("haptic-amp-slider");
const hapticAmpSliderCanvas = document.getElementById("haptic-amp-slider-canvas");
const hapticAmpVal = document.getElementById("haptic-amp-val");
const filterWidget = document.getElementById("filter-widget");
const filterFrequencyVal = document.getElementById("filter-frequency-val");
const filterResponseCanvas = document.getElementById("filter-response-canvas");

const brandLogoCanvas = document.getElementById("brand-logo-canvas");
const jitterPill = document.getElementById("jitter-pill");
const jitterCanvas = document.getElementById("jitter-canvas");
const jitterStats = document.getElementById("jitter-stats");
const spectralCanvas = document.getElementById('spectral-canvas');
const spectralCtx = spectralCanvas ? spectralCanvas.getContext('2d') : null;
const spectralChartHeader = document.getElementById('connection-card');

// Fixed full-viewport spectrum backdrop behind frosted-glass upper UI:
// Pure CSS pins #spectral-canvas + #piano-axis-canvas to the viewport while scrolling down
// slides the translucent controls off-screen until the header reaches the top and stops.
let syncScrollSpectrumHeight = () => {};
(() => {
  if (!spectralCanvas) return;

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
  };

  syncScrollSpectrumHeight = syncBackdropCanvas;
  window.addEventListener('resize', syncBackdropCanvas, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => syncBackdropCanvas());
    ro.observe(spectralCanvas);
  }
  requestAnimationFrame(syncBackdropCanvas);
})();

const toggleFftCb = document.getElementById("toggle-fft-cb");
const fftSizeSelect = document.getElementById("fft-size-select");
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

const loadingOptionalF0InWorker = new Set();

async function ensureOptionalF0LoadedInWorker(mode, preloadedBuffer = null) {
  if (!swiftF0Worker || !OPTIONAL_F0_MODELS[mode]) return true;
  if (loadedOptionalF0InWorker.has(mode) || loadingOptionalF0InWorker.has(mode)) return true;

  loadingOptionalF0InWorker.add(mode);
  try {
    let buf = preloadedBuffer;
    if (!buf && inMemoryOptionalModelBuffers.has(mode)) {
      buf = inMemoryOptionalModelBuffers.get(mode).slice(0);
    }
    if (!buf) {
      buf = await getCachedModelBuffer(mode);
    }
    if (!buf) {
      loadingOptionalF0InWorker.delete(mode);
      return false;
    }

    loadedOptionalF0InWorker.add(mode);
    loadingOptionalF0InWorker.delete(mode);
    swiftF0Worker.postMessage(
      { action: 'load-f0-model', mode, modelBytes: buf },
      [buf]
    );
    return true;
  } catch (err) {
    loadingOptionalF0InWorker.delete(mode);
    throw err;
  }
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

let f0SelectionGen = 0;

async function handleF0ModeSelection(nextMode) {
  const gen = ++f0SelectionGen;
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
  if (gen !== f0SelectionGen) return;

  let downloadedBuf = null;
  if (!alreadyAvailable) {
    downloadedBuf = await promptAndDownloadOptionalModel(nextMode);
    if (gen !== f0SelectionGen) return;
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
    if (gen !== f0SelectionGen) return;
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
  // Exact uniform Euclidean inset (~3.80px perpendicular) from all 4 walls of the 60°-tilted battery shell
  const euclidInset = (125 - 59 * Math.sqrt(3)) / 6; // ~3.8015px
  const rowH = 12.5 - euclidInset;                   // ~8.6985px
  const halfW = rowH / Math.sqrt(3);                 // ~5.0221px
  const triW = halfW * 2;                            // ~10.0442px
  const yStart = 3.5 + euclidInset;                  // ~7.3015px
  const xBotLeft = 2.1 + (euclidInset * 3) / Math.sqrt(3); // wall slant + perpendicular inset = ~8.6844px
  // Consistent ~0.88px Euclidean gap between adjacent tessellated triangles across the UI
  const shrink = 1 - (1.5 * 0.88) / rowH;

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

      // 5 slanted 4-triangle chunks (pairIdx 0..4), each alternating ▲ ▼ ▲ ▼ along the 60° slant.
      // Even chunks climb bottom-left -> top-right (0..3); odd chunks reverse top-right -> bottom-left (3..0).
      const chunkSize = rows * 2;
      const posInChunk = (rows - 1 - r) * 2 + (u % 2);
      const snakeUp = pairIdx % 2 === 0;
      const order = pairIdx * chunkSize + (snakeUp ? posInChunk : (chunkSize - 1 - posInChunk));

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
  if (!isConnected) {
    resetLightsLaneHistory();
  }
  syncLightsLaneLoop();
  syncScrollSpectrumHeight();

  toggleAudioBtn.disabled = !dualsense.isReady;

  const capturingActive = isAudioStreaming || isCapturing;
  toggleAudioBtn.classList.toggle('is-capturing', capturingActive);
  toggleAudioBtn.setAttribute('aria-label', capturingActive ? 'Stop capturing' : 'Start Capture');
  if (captureOverlayText) {
    captureOverlayText.textContent = capturingActive ? 'Stop capturing' : 'Start Capture';
  }
  if (captureMeterWrap) captureMeterWrap.hidden = false;
  if (captureStopOverlay) captureStopOverlay.hidden = false;
  if (capturingActive) {
    resetCapturePlayTouchState();
    syncCapturePlayLoop();
    requestAnimationFrame(() => drawCaptureMeter(performance.now()));
  } else {
    resetCaptureMeter();
    requestAnimationFrame(() => drawCapturePlayButton(performance.now()));
    syncCapturePlayLoop();
  }
}

// --- Demo Audio-Reactive Lighting Policy (Non-Backtracking DullShark Cycle, Zero Rainbow / Zero White) ---
// One-way loop staying strictly within the DullShark synthwave palette without backtracking:
//   Forward arc:  Electric Cyan -> Electric Blue -> Vivid Violet -> Hot Pink
//   Return arc:   Hot Pink -> Neon Ruby -> Deep Abyssal Ocean -> Electric Aqua-Teal -> Electric Cyan
const DULLSHARK_LED_STOPS = [
  [0.00, [0, 215, 255]],   // Electric cyan (beat 1 / downbeat)
  [0.14, [0, 96, 255]],    // Electric cobalt blue
  [0.28, [160, 0, 255]],   // Vivid violet
  [0.44, [255, 0, 132]],   // Hot DullShark pink
  [0.60, [232, 0, 44]],    // Neon ruby crimson
  [0.74, [32, 18, 128]],   // Deep abyssal ocean trough (bridges crimson -> aqua without violet/white/rainbow)
  [0.87, [0, 224, 188]],   // Electric aqua-teal
  [1.00, [0, 215, 255]],   // Seamless wrap back to electric cyan
];

const measurePhaseState = {
  beatsPerMeasure: 4,
  beatInMeasure: 0,
  beatsSinceDownbeat: 0,
  lastBeatMs: 0,
  beatPeriodMs: 500,
};

function recordMeasureBeat(nowMs, event) {
  if (event && typeof event.bpm === 'number' && event.bpm > 30 && event.bpm < 260) {
    measurePhaseState.beatPeriodMs = 60000 / event.bpm;
  } else if (measurePhaseState.lastBeatMs > 0) {
    const dt = nowMs - measurePhaseState.lastBeatMs;
    if (dt >= 220 && dt <= 1600) {
      measurePhaseState.beatPeriodMs = measurePhaseState.beatPeriodMs * 0.65 + dt * 0.35;
    }
  }
  measurePhaseState.lastBeatMs = nowMs;
  if (event && event.isDownbeat) {
    if (measurePhaseState.beatsSinceDownbeat >= 2 && measurePhaseState.beatsSinceDownbeat <= 8) {
      measurePhaseState.beatsPerMeasure = measurePhaseState.beatsSinceDownbeat;
    }
    measurePhaseState.beatInMeasure = 0;
    measurePhaseState.beatsSinceDownbeat = 1;
  } else {
    measurePhaseState.beatInMeasure =
      (measurePhaseState.beatInMeasure + 1) % Math.max(1, measurePhaseState.beatsPerMeasure);
    measurePhaseState.beatsSinceDownbeat += 1;
  }
}

function getMeasurePhase(nowMs) {
  const period = Math.max(200, measurePhaseState.beatPeriodMs);
  if (measurePhaseState.lastBeatMs > 0 && nowMs - measurePhaseState.lastBeatMs < period * 4.5) {
    const subBeat = Math.max(0, Math.min(1, (nowMs - measurePhaseState.lastBeatMs) / period));
    const beats = Math.max(1, measurePhaseState.beatsPerMeasure);
    return ((measurePhaseState.beatInMeasure + subBeat) / beats) % 1;
  }
  // Gentle fallback drift when no beat lock is active yet
  return (nowMs * 0.00025) % 1;
}

function sampleDullSharkLedCycle(phase) {
  const t = ((phase % 1) + 1) % 1;
  for (let i = 0; i < DULLSHARK_LED_STOPS.length - 1; i++) {
    const [t0, c0] = DULLSHARK_LED_STOPS[i];
    const [t1, c1] = DULLSHARK_LED_STOPS[i + 1];
    if (t <= t1 || i === DULLSHARK_LED_STOPS.length - 2) {
      const f = Math.max(0, Math.min(1, (t - t0) / Math.max(1e-6, t1 - t0)));
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  return [0, 215, 255];
}

function computeLightsFromEnergy(
  energy,
  lowBattery,
  isBeatBlink = false,
  isDownbeatBlink = false,
  isMuted = false,
  measurePhase = 0
) {
  const intensity = Math.max(0, Math.min(1.0, (energy || 0) / 10));
  let rgb;
  if (lowBattery) {
    rgb = [
      Math.round(45 + 210 * intensity),
      Math.round(6 * intensity),
      Math.round(18 * intensity),
    ];
  } else if (intensity <= 0.015) {
    rgb = [0, 0, 0];
  } else {
    const [hR, hG, hB] = sampleDullSharkLedCycle(measurePhase);
    // Keep 100% saturated DullShark hues (zero white washout); scale LED intensity cleanly with audio energy
    let bright = 0.14 + 0.86 * Math.pow(intensity, 0.72);
    if (isDownbeatBlink) {
      bright = Math.max(bright, 0.96);
    }
    rgb = [
      Math.max(0, Math.min(255, Math.round(hR * bright))),
      Math.max(0, Math.min(255, Math.round(hG * bright))),
      Math.max(0, Math.min(255, Math.round(hB * bright))),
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

const LIGHTS_LANE_SPEED_MULT = 3;
const LIGHTS_LANE_MAX_HISTORY = 48;
const lightsLaneState = {
  current: { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 },
  pending: { r: 0, g: 0, b: 0, rgbMag: 0, p: [0, 0, 0, 0, 0], mute: 0, hasSample: false },
  history: [],
  scrollPhase: 0,
  rowOffset: 0,
  lastFrameMs: 0,
  standaloneRafId: null,
  clearedWhileIdle: false,
};

function isLightsSampleLit(s) {
  if (!s) return false;
  if (s.r > 2 || s.g > 2 || s.b > 2 || s.mute) return true;
  const p = s.p;
  return Boolean(p && (p[0] || p[1] || p[2] || p[3] || p[4]));
}

function hasLightsLaneActivity() {
  const active = demoControls.isLightsEnabled && dualsense.isConnected;
  if (active) {
    const cur = lightsLaneState.current;
    if (
      cur.rgb[0] > 2 || cur.rgb[1] > 2 || cur.rgb[2] > 2 ||
      cur.muteLight ||
      cur.playerLights[0] || cur.playerLights[1] || cur.playerLights[2] || cur.playerLights[3] || cur.playerLights[4]
    ) {
      return true;
    }
  }
  if (lightsLaneState.pending.hasSample && isLightsSampleLit(lightsLaneState.pending)) {
    return true;
  }
  for (let i = 0; i < lightsLaneState.history.length; i++) {
    if (isLightsSampleLit(lightsLaneState.history[i])) return true;
  }
  return false;
}

/**
 * Resize a 2D canvas to match its DPR backing store, clear the entire device-pixel
 * buffer at identity transform (avoiding 1px fractional-DPR edge strips), and apply DPR scaling.
 */
function prepareCanvas2D(canvas, cssW = canvas ? canvas.clientWidth : 0, cssH = canvas ? canvas.clientHeight : 0) {
  if (!(canvas instanceof HTMLCanvasElement)) return null;
  if (cssW <= 0 || cssH <= 0) return null;
  const dpr = window.devicePixelRatio || 1;
  const tw = Math.round(cssW * dpr);
  const th = Math.round(cssH * dpr);
  if (canvas.width !== tw || canvas.height !== th) {
    canvas.width = tw;
    canvas.height = th;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, tw, th);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width: cssW, height: cssH, dpr, tw, th };
}

function recordLightsLaneSample(lights) {
  if (!lights) return;
  const rgb = Array.isArray(lights.rgb) ? lights.rgb : [0, 0, 0];
  const r = rgb[0] || 0;
  const g = rgb[1] || 0;
  const b = rgb[2] || 0;
  const rgbMag = r + g + b;
  const pl = Array.isArray(lights.playerLights) ? lights.playerLights : [0, 0, 0, 0, 0];
  const mute = lights.muteLight ? 1 : 0;
  lightsLaneState.current = {
    rgb: [r, g, b],
    playerLights: [pl[0] ? 1 : 0, pl[1] ? 1 : 0, pl[2] ? 1 : 0, pl[3] ? 1 : 0, pl[4] ? 1 : 0],
    muteLight: mute,
  };
  // Latch any on/off LED that was ever lit during the current row interval, and peak-hold brightest RGB hue
  const pend = lightsLaneState.pending;
  if (!pend.hasSample) {
    pend.r = r;
    pend.g = g;
    pend.b = b;
    pend.rgbMag = rgbMag;
    for (let i = 0; i < 5; i++) pend.p[i] = pl[i] ? 1 : 0;
    pend.mute = mute;
    pend.hasSample = true;
  } else {
    if (rgbMag >= pend.rgbMag) {
      pend.r = r;
      pend.g = g;
      pend.b = b;
      pend.rgbMag = rgbMag;
    }
    for (let i = 0; i < 5; i++) {
      if (pl[i]) pend.p[i] = 1;
    }
    if (mute) pend.mute = 1;
  }
  if (hasLightsLaneActivity()) {
    lightsLaneState.clearedWhileIdle = false;
    syncLightsLaneLoop();
  }
}

function resetLightsLaneHistory() {
  lightsLaneState.current = { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
  lightsLaneState.pending = { r: 0, g: 0, b: 0, rgbMag: 0, p: [0, 0, 0, 0, 0], mute: 0, hasSample: false };
  lightsLaneState.history = [];
  lightsLaneState.scrollPhase = 0;
  lightsLaneState.lastFrameMs = 0;
  lightsLaneState.clearedWhileIdle = false;
}

function drawLightsLaneDisplay(nowMs = performance.now()) {
  const prep = prepareCanvas2D(lightsLaneCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  // Compute exact 60° equilateral triangle geometry for 7 symmetric Bemani zigzag lanes:
  // [Lightbar][P1][P2][Mute(under)+P3(over)][P4][P5][Lightbar]
  const padX = 5;
  const usableW = Math.max(40, width - padX * 2);
  const gap = Math.max(3.2, Math.min(5.2, width * 0.024));
  const maxHalfW = (usableW - gap * 6) / 17;
  const halfW = Math.max(3.5, Math.min(7.4, maxHalfW));
  const rowH = halfW * Math.sqrt(3);
  const totalW = 17 * halfW + 6 * gap;
  const startX = (width - totalW) * 0.5;

  // Advance scrolling at 3x spectrum speed for higher temporal resolution without shrinking triangles
  const basePxPerSec = waterfallVisualizer ? waterfallVisualizer.pixelsPerSecond : (220 / 3.5);
  const pxPerSec = basePxPerSec * LIGHTS_LANE_SPEED_MULT;
  const dtSec = lightsLaneState.lastFrameMs > 0
    ? Math.max(0, Math.min(0.1, (nowMs - lightsLaneState.lastFrameMs) / 1000))
    : 0;
  lightsLaneState.lastFrameMs = nowMs;

  lightsLaneState.scrollPhase += (dtSec * pxPerSec) / rowH;
  const active = demoControls.isLightsEnabled && dualsense.isConnected;

  let steps = 0;
  while (lightsLaneState.scrollPhase >= 1 && steps < 8) {
    lightsLaneState.scrollPhase -= 1;
    lightsLaneState.rowOffset += 1;
    const pend = lightsLaneState.pending;
    const cur = lightsLaneState.current;
    const snap = active || pend.hasSample
      ? {
          r: pend.hasSample ? pend.r : cur.rgb[0],
          g: pend.hasSample ? pend.g : cur.rgb[1],
          b: pend.hasSample ? pend.b : cur.rgb[2],
          p: pend.hasSample ? [...pend.p] : [...cur.playerLights],
          mute: pend.hasSample ? pend.mute : cur.muteLight,
        }
      : { r: 0, g: 0, b: 0, p: [0, 0, 0, 0, 0], mute: 0 };

    lightsLaneState.history.unshift(snap);
    if (lightsLaneState.history.length > LIGHTS_LANE_MAX_HISTORY) {
      lightsLaneState.history.length = LIGHTS_LANE_MAX_HISTORY;
    }
    // Seed next interval with live state (latches held-on LEDs; clears transient spikes that already ended)
    pend.r = active ? cur.rgb[0] : 0;
    pend.g = active ? cur.rgb[1] : 0;
    pend.b = active ? cur.rgb[2] : 0;
    pend.rgbMag = pend.r + pend.g + pend.b;
    for (let i = 0; i < 5; i++) pend.p[i] = active ? cur.playerLights[i] : 0;
    pend.mute = active ? cur.muteLight : 0;
    pend.hasSample = active;
    steps++;
  }
  if (lightsLaneState.scrollPhase >= 1) {
    lightsLaneState.scrollPhase %= 1;
  }

  // Consistent ~0.88px Euclidean gap between adjacent tessellated triangles
  const shrink = Math.max(0.84, Math.min(0.92, 1 - (1.5 * 0.88) / rowH));
  const scrollPx = lightsLaneState.scrollPhase * rowH;
  const visibleRows = Math.ceil(height / rowH) + 2;

  const stepX = 2 * halfW + gap;
  const lane0X = startX;
  const lane1X = startX + stepX;
  const lane2X = startX + stepX * 2;
  const lane3MuteX = startX + stepX * 3;
  const lane3P3X = lane3MuteX + halfW;
  const lane4X = lane3MuteX + 4 * halfW + gap;
  const lane5X = lane4X + stepX;
  const lane6X = lane5X + stepX;
  const playerLaneXs = [lane1X, lane2X, lane3P3X, lane4X, lane5X];

  const drawZigzagStrip = (x0, yTop, yBot, numTris, slantRight, fillUp, fillDown, stroke) => {
    for (let k = 0; k < numTris; k++) {
      const pointsUp = slantRight ? (k & 1) === 0 : (k & 1) === 1;
      let ax, ay, bx, by, cx, cy;
      if (pointsUp) {
        ax = x0 + (k + 1) * halfW; ay = yTop;
        bx = x0 + k * halfW; by = yBot;
        cx = x0 + (k + 2) * halfW; cy = yBot;
      } else {
        ax = x0 + k * halfW; ay = yTop;
        bx = x0 + (k + 2) * halfW; by = yTop;
        cx = x0 + (k + 1) * halfW; cy = yBot;
      }
      drawInsetEquilateralTri(ctx, ax, ay, bx, by, cx, cy, shrink, pointsUp ? fillUp : fillDown, stroke, 0.35);
    }
  };

  let drewAnyLit = false;
  for (let r = 0; r < visibleRows; r++) {
    const yBot = height + rowH - scrollPx - r * rowH;
    const yTop = yBot - rowH;
    if (yBot < -rowH || yTop > height + rowH) continue;

    const rowId = lightsLaneState.rowOffset - r;
    const slantRight = (rowId & 1) === 0;
    const sample = r === 0
      ? (active
          ? {
              r: lightsLaneState.pending.hasSample ? lightsLaneState.pending.r : lightsLaneState.current.rgb[0],
              g: lightsLaneState.pending.hasSample ? lightsLaneState.pending.g : lightsLaneState.current.rgb[1],
              b: lightsLaneState.pending.hasSample ? lightsLaneState.pending.b : lightsLaneState.current.rgb[2],
              p: lightsLaneState.pending.hasSample ? lightsLaneState.pending.p : lightsLaneState.current.playerLights,
              mute: lightsLaneState.pending.hasSample ? lightsLaneState.pending.mute : lightsLaneState.current.muteLight,
            }
          : null)
      : lightsLaneState.history[r - 1] || null;
    if (!sample) continue;

    // 1. Lightbar lanes (Lane 0 left & Lane 6 right — symmetric mirror), drawn only when lit
    const hasRgb = sample.r > 2 || sample.g > 2 || sample.b > 2;
    if (hasRgb) {
      drewAnyLit = true;
      const lr = Math.min(255, Math.round(sample.r * 1.15));
      const lg = Math.min(255, Math.round(sample.g * 1.15));
      const lb = Math.min(255, Math.round(sample.b * 1.15));
      const lbUp = `rgba(${Math.min(255, Math.round(lr * 1.08))}, ${Math.min(255, Math.round(lg * 1.08))}, ${Math.min(255, Math.round(lb * 1.08))}, 0.94)`;
      const lbDown = `rgba(${Math.round(lr * 0.82)}, ${Math.round(lg * 0.82)}, ${Math.round(lb * 0.82)}, 0.92)`;
      drawZigzagStrip(lane0X, yTop, yBot, 2, slantRight, lbUp, lbDown, null);
      drawZigzagStrip(lane6X, yTop, yBot, 2, slantRight, lbUp, lbDown, null);
    }

    // 2. Center Lane borders: Mute LED drawn strictly as left & right 60° zigzag strips flanking Player LED 3
    if (sample.mute) {
      drewAnyLit = true;
      const muteFill = slantRight ? 'rgba(255, 168, 38, 0.96)' : 'rgba(224, 118, 0, 0.94)';
      const borderW = halfW * 0.88;
      const borderGap = halfW * 0.12;
      const drawMuteBorderStrip = (xTopLeft, xBotLeft) => {
        const cx = (xTopLeft + xTopLeft + borderW + xBotLeft + xBotLeft + borderW) * 0.25;
        const cy = (yTop + yBot) * 0.5;
        const pts = [
          [xTopLeft, yTop],
          [xTopLeft + borderW, yTop],
          [xBotLeft + borderW, yBot],
          [xBotLeft, yBot],
        ];
        ctx.beginPath();
        ctx.moveTo(cx + (pts[0][0] - cx) * shrink, cy + (pts[0][1] - cy) * shrink);
        for (let i = 1; i < 4; i++) {
          ctx.lineTo(cx + (pts[i][0] - cx) * shrink, cy + (pts[i][1] - cy) * shrink);
        }
        ctx.closePath();
        ctx.fillStyle = muteFill;
        ctx.fill();
      };

      const p3TopLeft = slantRight ? lane3P3X + halfW : lane3P3X;
      const p3BotLeft = slantRight ? lane3P3X : lane3P3X + halfW;
      // Left border strip immediately left of Player 3
      drawMuteBorderStrip(p3TopLeft - borderGap - borderW, p3BotLeft - borderGap - borderW);
      // Right border strip immediately right of Player 3
      drawMuteBorderStrip(p3TopLeft + 2 * halfW + borderGap, p3BotLeft + 2 * halfW + borderGap);
    }

    // 3. Player LED lanes 1, 2, 3 (drawn OVER Mute LED), 4, 5 — drawn only when lit
    for (let i = 0; i < 5; i++) {
      if (!sample.p[i]) continue;
      drewAnyLit = true;
      drawZigzagStrip(
        playerLaneXs[i],
        yTop,
        yBot,
        2,
        slantRight,
        'rgba(244, 250, 255, 0.98)',
        'rgba(196, 224, 252, 0.95)',
        null
      );
    }
  }

  ctx.restore();
  if (!drewAnyLit && !hasLightsLaneActivity()) {
    lightsLaneState.clearedWhileIdle = true;
    lightsLaneState.lastFrameMs = 0;
  } else {
    lightsLaneState.clearedWhileIdle = false;
  }
}

function syncLightsLaneLoop() {
  const shouldRunStandalone =
    dualsense.isConnected &&
    !visualizerLoopId &&
    (hasLightsLaneActivity() || !lightsLaneState.clearedWhileIdle);
  if (shouldRunStandalone && lightsLaneState.standaloneRafId === null) {
    const tick = (now) => {
      lightsLaneState.standaloneRafId = null;
      if (!dualsense.isConnected || visualizerLoopId) return;
      drawLightsLaneDisplay(now);
      if (hasLightsLaneActivity()) {
        lightsLaneState.standaloneRafId = requestAnimationFrame(tick);
      } else {
        lightsLaneState.lastFrameMs = 0;
      }
    };
    lightsLaneState.standaloneRafId = requestAnimationFrame(tick);
  } else if (!shouldRunStandalone && lightsLaneState.standaloneRafId !== null) {
    cancelAnimationFrame(lightsLaneState.standaloneRafId);
    lightsLaneState.standaloneRafId = null;
    lightsLaneState.lastFrameMs = 0;
  }
}

function applyDualSenseLights(energy) {
  const nowMs = performance.now();
  const isBeatBlink = isAudioStreaming && lastBeatBlinkMs > 0 && (nowMs - lastBeatBlinkMs) < 110;
  const isDownbeatBlink = isAudioStreaming && lastDownbeatBlinkMs > 0 && (nowMs - lastDownbeatBlinkMs) < 130;
  const isMuted = !dualsense.controls.isSoundEnabled && !dualsense.controls.isHapticsEnabled;
  const measurePhase = getMeasurePhase(nowMs);
  const lights = computeLightsFromEnergy(energy, isLowBattery, isBeatBlink, isDownbeatBlink, isMuted, measurePhase);
  dualsense.setLights(lights);
  recordLightsLaneSample(lights);
  if (orientationVisualizer) {
    orientationVisualizer.updateLights(lights);
  }
}

let masterGraphToken = 0;

function updateSpeakerMonitorGain() {
  if (!speakerGain) return;
  // Fall back to PC speakers for synthesized piano/ocarina/drum notes only when DualSense is disconnected and capture is off.
  const target = (!dualsense.isConnected && !isAudioStreaming) ? 1.0 : 0.0;
  if (audioContext && audioContext.state === 'running') {
    speakerGain.gain.setTargetAtTime(target, audioContext.currentTime, 0.008);
  } else {
    speakerGain.gain.value = target;
  }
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

  const myGraphToken = masterGraphToken;
  const setupPromise = (async () => {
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
    if (myGraphToken !== masterGraphToken || !audioContext || audioContext.state === 'closed') {
      return null;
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
    if (myGraphToken !== masterGraphToken || !audioContext || audioContext.state === 'closed') {
      return null;
    }

    const { audioInput, hapticInput } = await dualsense.attachAudioContext(audioContext);
    if (myGraphToken !== masterGraphToken || !audioContext || audioContext.state === 'closed') {
      return null;
    }

    const localNodes = [];
    const trackNode = (n) => {
      localNodes.push(n);
      return n;
    };

    try {
      const localMasterInput = trackNode(audioContext.createGain());
      localMasterInput.channelCount = 2;
      localMasterInput.channelCountMode = 'explicit';

      const splitter = trackNode(audioContext.createChannelSplitter(2));
      localMasterInput.connect(splitter);

      const audioBusMerger = trackNode(audioContext.createChannelMerger(2));
      splitter.connect(audioBusMerger, 0, 0);
      splitter.connect(audioBusMerger, 1, 1);
      audioBusMerger.connect(audioInput);

      const localFilterL = trackNode(audioContext.createBiquadFilter());
      localFilterL.type = demoControls.filterType;
      localFilterL.frequency.value = demoControls.filterFrequency;
      localFilterL.Q.value = demoControls.filterQ;

      const localFilterR = trackNode(audioContext.createBiquadFilter());
      localFilterR.type = demoControls.filterType;
      localFilterR.frequency.value = demoControls.filterFrequency;
      localFilterR.Q.value = demoControls.filterQ;

      splitter.connect(localFilterL, 0);
      splitter.connect(localFilterR, 1);

      const hapticBusMerger = trackNode(audioContext.createChannelMerger(2));
      localFilterL.connect(hapticBusMerger, 0, 0);
      localFilterR.connect(hapticBusMerger, 0, 1);
      hapticBusMerger.connect(hapticInput);

      const localAnalyser = trackNode(audioContext.createAnalyser());
      localAnalyser.fftSize = demoControls.fftSize;
      const localDataArray = new Uint8Array(localAnalyser.frequencyBinCount);
      splitter.connect(localAnalyser, 0);

      const dummyOutputGain = trackNode(audioContext.createGain());
      dummyOutputGain.gain.value = 0;
      dummyOutputGain.connect(audioContext.destination);

      const pitchMonoMix = trackNode(audioContext.createGain());
      pitchMonoMix.gain.value = 0.5;
      splitter.connect(pitchMonoMix, 0);
      splitter.connect(pitchMonoMix, 1);

      const pitchLowPass = trackNode(audioContext.createBiquadFilter());
      pitchLowPass.type = 'lowpass';
      pitchLowPass.frequency.value = 10000;
      pitchLowPass.Q.value = 0.707;

      const basicPitchTapNode = trackNode(new AudioWorkletNode(audioContext, 'pitch-tap-processor'));
      pitchMonoMix.connect(pitchLowPass);
      pitchLowPass.connect(basicPitchTapNode);
      basicPitchTapNode.connect(dummyOutputGain);
      basicPitchTapNode.port.onmessage = (e) => {
        if (!isMasterGraphActive || myGraphToken !== masterGraphToken) return;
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

      // Stereo PC speaker monitor bus (avoids summing L+R to mono at +6 dB)
      const localSpeakerGain = trackNode(audioContext.createGain());
      localSpeakerGain.gain.value = (!dualsense.isConnected && !isAudioStreaming) ? 1.0 : 0.0;
      audioBusMerger.connect(localSpeakerGain);
      localSpeakerGain.connect(audioContext.destination);

      masterInput = localMasterInput;
      filterL = localFilterL;
      filterR = localFilterR;
      analyserNode = localAnalyser;
      dataArray = localDataArray;
      speakerGain = localSpeakerGain;
      activeAudioNodes = localNodes;
      if (waterfallVisualizer) {
        waterfallVisualizer.analyserNode = analyserNode;
        waterfallVisualizer.dataArray = dataArray;
      }

      isMasterGraphActive = true;
      log('[Audio & Haptics] Audio routing graph active');
      startVisualizerLoop();
      return masterInput;
    } catch (err) {
      for (const node of localNodes) {
        if (node instanceof AudioWorkletNode) {
          try { node.port.postMessage({ action: 'stop' }); } catch {}
          try { node.port.onmessage = null; node.port.close(); } catch {}
        }
        try { node.disconnect(); } catch {}
      }
      throw err;
    }
  })();

  masterGraphPromise = setupPromise;
  try {
    return await setupPromise;
  } finally {
    if (masterGraphPromise === setupPromise) {
      masterGraphPromise = null;
    }
  }
}

function teardownMasterAudioGraph() {
  masterGraphToken++;
  masterGraphPromise = null;
  isMasterGraphActive = false;
  for (const node of activeAudioNodes) {
    if (node instanceof AudioWorkletNode) {
      try { node.port.postMessage({ action: 'stop' }); } catch (e) {}
      try {
        node.port.onmessage = null;
        node.port.close();
      } catch (e) {}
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
  measurePhaseState.lastBeatMs = 0;
  measurePhaseState.beatInMeasure = 0;
  measurePhaseState.beatsSinceDownbeat = 0;
  if (beatWorker) beatWorker.postMessage({ action: 'reset' });
  stopVisualizerLoop();
}

// --- Audio & Haptic Streaming Controls ---
async function startAudioStream() {
  if (isAudioStreaming) return true;
  const myToken = ++audioStartToken;

  try {
    if (!dualsense.isConnected) {
      log("Please connect the DualSense controller.");
      await dualsense.connect();
      if (myToken !== audioStartToken || !dualsense.isConnected) return false;
    }

    if (!dualsense.isReady) return false;

    if (!window.activeMediaStream) {
      log("[Audio Error] No captured audio stream available.");
      return false;
    }

    isAudioStreaming = true;
    updateUiState();

    try {
      const bus = await ensureMasterAudioGraph();
      if (!bus || myToken !== audioStartToken || !isAudioStreaming) {
        if (isAudioStreaming) stopAudioStream();
        return false;
      }

      if (window.activeMediaStream) {
        activeSourceNode = audioContext.createMediaStreamSource(window.activeMediaStream);
        activeSourceNode.connect(bus);
        captureAnalyserNode = audioContext.createAnalyser();
        captureAnalyserNode.fftSize = 1024;
        captureTimeData = new Float32Array(captureAnalyserNode.fftSize);
        activeSourceNode.connect(captureAnalyserNode);
        updateSpeakerMonitorGain();
        return true;
      } else {
        log("[Audio Error] No audio source available to play.");
        stopAudioStream();
        return false;
      }
    } catch (err) {
      log(`Audio graph initialization failed: ${err.message}`);
      stopAudioStream();
      return false;
    }
  } catch (err) {
    log(`Audio stream startup failed: ${err.message}`);
    stopAudioStream();
    return false;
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
  drumSynth.stopAll();
  resetDrumTriggerState();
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

let brandLogoLayout = null;
let brandLogoShadowCanvas = null;
let brandLogoShadowDpr = 0;
let brandLogoCoastRafId = null;

const BRAND_LOGO_SPEED_SCALE = 0.01; // ~100x slower glacial beat-synced drift across the title
const BRAND_LOGO_STOP_EPS = 5e-6;

const brandLogoScrollState = {
  scrollPhase: 0,
  targetRate: 0,      // cycles/sec (beat-synced)
  smoothedRate: 0,    // heavily smoothed cycles/sec
  lastBeatMs: 0,
  lastFrameMs: 0,
  hasBeatLock: false,
};

function notifyBrandLogoBeat(nowMs) {
  const periodSec = Math.max(0.22, Math.min(2.0, measurePhaseState.beatPeriodMs / 1000));
  const beats = Math.max(2, Math.min(8, measurePhaseState.beatsPerMeasure || 4));
  const instRate = (1 / (periodSec * beats)) * BRAND_LOGO_SPEED_SCALE;
  if (!brandLogoScrollState.hasBeatLock) {
    brandLogoScrollState.targetRate = instRate;
    brandLogoScrollState.hasBeatLock = true;
  } else {
    // Heavy tempo EMA so sudden beat/tempo jumps never cause jarring speed shifts
    brandLogoScrollState.targetRate = brandLogoScrollState.targetRate * 0.86 + instRate * 0.14;
  }
  brandLogoScrollState.lastBeatMs = nowMs;
  if (brandLogoScrollState.lastFrameMs === 0) {
    brandLogoScrollState.lastFrameMs = nowMs;
  }
  syncBrandLogoCoastLoop();
}

function stepBrandLogoScroll(nowMs) {
  const s = brandLogoScrollState;
  const dt = s.lastFrameMs > 0 ? Math.max(0, Math.min(0.05, (nowMs - s.lastFrameMs) / 1000)) : 0;
  s.lastFrameMs = nowMs;

  if (s.hasBeatLock) {
    const staleMs = Math.max(3000, measurePhaseState.beatPeriodMs * 5);
    if (nowMs - s.lastBeatMs > staleMs) {
      s.targetRate = 0;
      s.hasBeatLock = false;
    }
  }

  if (dt > 0) {
    // Heavy flywheel smoothing (tau = 1.6s) for calm, non-distracting acceleration & tempo changes
    const alpha = 1 - Math.exp(-dt / 1.6);
    s.smoothedRate += (s.targetRate - s.smoothedRate) * alpha;
    if (!s.hasBeatLock && s.targetRate === 0 && Math.abs(s.smoothedRate) < BRAND_LOGO_STOP_EPS) {
      s.smoothedRate = 0;
      return false;
    }
    s.scrollPhase = (s.scrollPhase + s.smoothedRate * dt) % 1;
  }

  return s.hasBeatLock || s.smoothedRate > BRAND_LOGO_STOP_EPS;
}

function syncBrandLogoCoastLoop() {
  const needsLoop = brandLogoScrollState.hasBeatLock || brandLogoScrollState.smoothedRate > BRAND_LOGO_STOP_EPS;
  if (!needsLoop || visualizerLoopId) {
    if (brandLogoCoastRafId) {
      cancelAnimationFrame(brandLogoCoastRafId);
      brandLogoCoastRafId = null;
    }
    return;
  }
  if (brandLogoCoastRafId) return;
  const tick = (nowMs) => {
    brandLogoCoastRafId = null;
    if (visualizerLoopId) return;
    const active = stepBrandLogoScroll(nowMs);
    drawBrandLogo();
    if (active) {
      brandLogoCoastRafId = requestAnimationFrame(tick);
    } else {
      brandLogoScrollState.lastFrameMs = 0;
    }
  };
  brandLogoCoastRafId = requestAnimationFrame(tick);
}

function ensureBrandLogoLayout() {
  if (brandLogoLayout) return brandLogoLayout;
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

  if (rawTris.length === 0) return null;

  const contentW = maxX - minX;
  const cssW = Math.ceil(contentW + padX * 2);
  const cssH = Math.ceil(rows * triH + padY * 2);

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

    // Distinct centroid inset (~0.7px gap) matching the unified tessellated triangle style
    const cx = (x0 + x1 + x2) / 3;
    const cy = (y0 + y1 + y2) / 3;
    const shrink = 0.87;
    const p0x = cx + (x0 - cx) * shrink;
    const p0y = cy + (y0 - cy) * shrink;
    const p1x = cx + (x1 - cx) * shrink;
    const p1y = cy + (y1 - cy) * shrink;
    const p2x = cx + (x2 - cx) * shrink;
    const p2y = cy + (y2 - cy) * shrink;

    const tx = (cx - padX) / Math.max(1, contentW);
    const ty = r / (rows - 1);
    const hash = Math.sin(gc * 12.9898 + r * 78.233) * 43758.5453;
    const micro = (hash - Math.floor(hash) - 0.5) * 0.12;
    const shade = (up ? 1.09 : 0.84) + (0.08 * (1 - ty)) + micro;
    return { p0x, p0y, p1x, p1y, p2x, p2y, up, tx, shade };
  });

  const upStrokePath = typeof Path2D !== 'undefined' ? new Path2D() : null;
  if (upStrokePath) {
    for (const t of tris) {
      if (!t.up) continue;
      upStrokePath.moveTo(t.p0x, t.p0y);
      upStrokePath.lineTo(t.p1x, t.p1y);
      upStrokePath.lineTo(t.p2x, t.p2y);
      upStrokePath.closePath();
    }
  }

  brandLogoLayout = { tris, cssW, cssH, upStrokePath };
  return brandLogoLayout;
}

let brandLogoStyledW = 0;
let brandLogoStyledH = 0;

function drawBrandLogo() {
  if (!brandLogoCanvas) return;
  const layout = ensureBrandLogoLayout();
  if (!layout) return;
  const { tris, cssW, cssH, upStrokePath } = layout;

  if (brandLogoStyledW !== cssW || brandLogoStyledH !== cssH) {
    brandLogoCanvas.style.width = `${cssW}px`;
    brandLogoCanvas.style.height = `${cssH}px`;
    brandLogoStyledW = cssW;
    brandLogoStyledH = cssH;
  }

  const prep = prepareCanvas2D(brandLogoCanvas, cssW, cssH);
  if (!prep) return;
  const { ctx, dpr, tw, th } = prep;

  // Cache Pass 1 dark contrast shadow on an offscreen canvas so animated frames avoid shadowBlur overhead
  if (!brandLogoShadowCanvas || brandLogoShadowCanvas.width !== tw || brandLogoShadowCanvas.height !== th || brandLogoShadowDpr !== dpr) {
    brandLogoShadowCanvas = document.createElement('canvas');
    brandLogoShadowCanvas.width = tw;
    brandLogoShadowCanvas.height = th;
    brandLogoShadowDpr = dpr;
    const sctx = brandLogoShadowCanvas.getContext('2d');
    if (sctx) {
      sctx.save();
      sctx.scale(dpr, dpr);
      sctx.shadowColor = 'rgba(6, 9, 18, 0.92)';
      sctx.shadowBlur = 10;
      sctx.shadowOffsetY = 2;
      sctx.fillStyle = 'rgba(8, 11, 22, 0.72)';
      for (const t of tris) {
        sctx.beginPath();
        sctx.moveTo(t.p0x, t.p0y);
        sctx.lineTo(t.p1x, t.p1y);
        sctx.lineTo(t.p2x, t.p2y);
        sctx.closePath();
        sctx.fill();
      }
      sctx.restore();
    }
  }

  // Pass 1: cached dark contrast shadow so transparent logo stays crisp over bright waterfall flashes
  if (brandLogoShadowCanvas) {
    ctx.drawImage(brandLogoShadowCanvas, 0, 0, cssW, cssH);
  }

  // Pass 2: faceted triangular pixels scrolling through the non-backtracking DullShark color loop
  const scrollPhase = brandLogoScrollState.scrollPhase;
  for (const t of tris) {
    const [br, bg, bb] = sampleDullSharkLedCycle(t.tx * 0.44 - scrollPhase);
    // Keep the deep abyssal return trough crisply readable on the dark background
    const maxCh = Math.max(br, bg, bb, 1);
    const floorBoost = maxCh < 165 ? 165 / maxCh : 1;
    const lift = t.up ? 14 : 0;
    const rCol = Math.max(0, Math.min(255, Math.round(br * floorBoost * t.shade + lift)));
    const gCol = Math.max(0, Math.min(255, Math.round(bg * floorBoost * t.shade + lift)));
    const bCol = Math.max(0, Math.min(255, Math.round(bb * floorBoost * t.shade + lift)));

    ctx.beginPath();
    ctx.moveTo(t.p0x, t.p0y);
    ctx.lineTo(t.p1x, t.p1y);
    ctx.lineTo(t.p2x, t.p2y);
    ctx.closePath();
    ctx.fillStyle = `rgb(${rCol}, ${gCol}, ${bCol})`;
    ctx.fill();
  }

  if (upStrokePath) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 0.4;
    ctx.stroke(upStrokePath);
  }

  ctx.restore();
}

// --- Canvas Renderers ---
function drawJitterChart() {
  const prep = prepareCanvas2D(jitterCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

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
    if (jitterPill) {
      jitterPill.style.color = '';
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
const FILTER_MAX_FREQ = 1000;
const FILTER_DISPLAY_MAX_FREQ = 1000;
const FILTER_DEFAULT_FREQ = 150;
const FILTER_SNAP_RADIUS_PX = 7;
const CUTOFF_HIT_RADIUS_PX = 14;
const FILTER_HANDLE_PAD_PX = 11.6; // matches 4px Euclidean inset of the 32px hex pill caps (4*2/sqrt3 + 12/sqrt3)

let cachedFilterCurve = null;
let isCutoffNearby = false;
let isDraggingCutoff = false;

function freqFromClientX(clientX) {
  if (!filterResponseCanvas) return demoControls.filterFrequency;
  const rect = filterResponseCanvas.getBoundingClientRect();
  if (rect.width <= 0) return demoControls.filterFrequency;
  const pad = Math.min(FILTER_HANDLE_PAD_PX, rect.width * 0.12);
  const usableW = Math.max(1, rect.width - pad * 2);
  const snapT = Math.log10(FILTER_DEFAULT_FREQ / FILTER_MIN_FREQ) / Math.log10(FILTER_DISPLAY_MAX_FREQ / FILTER_MIN_FREQ);
  const snapX = rect.left + pad + snapT * usableW;
  if (Math.abs(clientX - snapX) <= FILTER_SNAP_RADIUS_PX) {
    return FILTER_DEFAULT_FREQ;
  }
  const t = Math.max(0, Math.min(1, (clientX - rect.left - pad) / usableW));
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
  if (filterL && filterR) {
    if (audioContext && audioContext.state === 'running') {
      const t = audioContext.currentTime;
      filterL.frequency.setTargetAtTime(clamped, t, 0.015);
      filterR.frequency.setTargetAtTime(clamped, t, 0.015);
    } else {
      filterL.frequency.value = clamped;
      filterR.frequency.value = clamped;
    }
  }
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
  const prep = prepareCanvas2D(filterResponseCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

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
  const fftSize = analyserNode ? analyserNode.fftSize : demoControls.fftSize;
  const maxBinIdx = dataArray ? dataArray.length - 1 : Math.max(1, (fftSize >> 1) - 1);
  if (
    !cachedFilterCurve ||
    cachedFilterCurve.fc !== fc ||
    cachedFilterCurve.qDb !== qDb ||
    cachedFilterCurve.width !== width ||
    cachedFilterCurve.height !== height ||
    cachedFilterCurve.fftSize !== fftSize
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

    const pad = Math.min(FILTER_HANDLE_PAD_PX, width * 0.12);
    const usableW = Math.max(1, width - pad * 2);
    const fcX = Math.round(pad + (Math.log10(Math.max(fMin, Math.min(fMax, fc)) / fMin) / logDenom) * usableW) + 0.5;
    const snapX = Math.round(pad + (Math.log10(FILTER_DEFAULT_FREQ / fMin) / logDenom) * usableW) + 0.5;
    const fillPath = new Path2D();
    const strokePath = new Path2D();
    fillPath.moveTo(0, height);

    const steps = Math.max(48, Math.floor(width));
    for (let i = 0; i <= steps; i++) {
      const px = (i / steps) * width;
      const t = (px - pad) / usableW;
      const f = Math.max(1, fMin * Math.pow(fMax / fMin, t));
      const mag = evalMag(f);
      const db = 20 * Math.log10(Math.max(1e-5, mag));
      const py = dbToY(db);

      fillPath.lineTo(px, py);
      if (i === 0) strokePath.moveTo(px, py);
      else strokePath.lineTo(px, py);
    }
    fillPath.lineTo(width, height);
    fillPath.closePath();

    // Precompute per-column bin bounds & filter magnitude LUT + reusable scratch Y arrays
    const pixelCols = Math.max(1, Math.ceil(width));
    const binHz = SAMPLE_RATE / fftSize;
    const freqRatio = fMax / fMin;
    const colB0 = new Int32Array(pixelCols + 1);
    const colB1 = new Int32Array(pixelCols + 1);
    const colMag = new Float32Array(pixelCols + 1);
    for (let px = 0; px <= pixelCols; px++) {
      const f0 = Math.max(1, fMin * Math.pow(freqRatio, (Math.max(0, px - 0.5) - pad) / usableW));
      const f1 = Math.max(f0, fMin * Math.pow(freqRatio, (Math.min(width, px + 0.5) - pad) / usableW));
      const binStart = Math.max(1, Math.min(maxBinIdx, Math.floor(f0 / binHz)));
      const binEnd = Math.max(binStart, Math.min(maxBinIdx, Math.floor(f1 / binHz)));
      colB0[px] = binStart;
      colB1[px] = binEnd;
      colMag[px] = evalMag(Math.sqrt(f0 * f1));
    }

    cachedFilterCurve = {
      fc,
      qDb,
      width,
      height,
      fftSize,
      pad,
      usableW,
      fcX,
      snapX,
      fillPath,
      strokePath,
      evalMag,
      pixelCols,
      colB0,
      colB1,
      colMag,
      origYs: new Float32Array(pixelCols + 1),
      splitYs: new Float32Array(pixelCols + 1),
    };
    if (filterWidget) {
      filterWidget.dataset.handleX = String(fcX);
    }
  }

  if (isMasterGraphActive && analyserNode && dataArray && dualsense.controls.isHapticsEnabled) {
    const { pixelCols, colB0, colB1, colMag, origYs, splitYs } = cachedFilterCurve;
    let hasPink = false;
    let hasGray = false;

    for (let px = 0; px <= pixelCols; px++) {
      const b0 = colB0[px];
      const b1 = colB1[px];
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

      const oy = Math.max(0, height - amp * height);
      const sy = Math.max(0, Math.min(height, height - Math.min(1, amp * colMag[px]) * height));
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
  const snapX = cachedFilterCurve.snapX;
  ctx.fillStyle = fc === FILTER_DEFAULT_FREQ ? 'rgba(249, 168, 212, 0.7)' : 'rgba(148, 163, 184, 0.35)';
  ctx.fillRect(snapX - 1, 0, 2, 3);
  ctx.fillRect(snapX - 1, height - 3, 2, 3);

  const cutoffHighlighted = isCutoffNearby || isDraggingCutoff;
  ctx.save();
  if (cutoffHighlighted) {
    ctx.strokeStyle = isDraggingCutoff ? '#f9a8d4' : '#f472b6';
    ctx.lineWidth = 2;
    ctx.shadowColor = '#ec4899';
    ctx.shadowBlur = 6;
  } else {
    ctx.strokeStyle = 'rgba(236, 72, 153, 0.38)';
    ctx.lineWidth = 1;
  }
  ctx.beginPath();
  ctx.moveTo(cachedFilterCurve.fcX, 0);
  ctx.lineTo(cachedFilterCurve.fcX, height);
  ctx.stroke();

  // Stacked equilateral-triangle diamond handle (▲ over ▼) matching the 120° end caps
  const hx = cachedFilterCurve.fcX;
  const hy = height * 0.5;
  const halfH = cutoffHighlighted ? 12.0 : 11.4;
  const halfW = halfH / Math.sqrt(3);

  ctx.shadowBlur = cutoffHighlighted ? 8 : 0;
  // Upper triangle (▲)
  ctx.beginPath();
  ctx.moveTo(hx, hy - halfH);
  ctx.lineTo(hx + halfW, hy);
  ctx.lineTo(hx - halfW, hy);
  ctx.closePath();
  ctx.fillStyle = isDraggingCutoff
    ? '#fdf2f8'
    : cutoffHighlighted
      ? '#f9a8d4'
      : 'rgba(244, 114, 182, 0.85)';
  ctx.fill();

  // Lower triangle (▼)
  ctx.beginPath();
  ctx.moveTo(hx - halfW, hy);
  ctx.lineTo(hx + halfW, hy);
  ctx.lineTo(hx, hy + halfH);
  ctx.closePath();
  ctx.fillStyle = isDraggingCutoff
    ? '#f472b6'
    : cutoffHighlighted
      ? '#ec4899'
      : 'rgba(190, 24, 93, 0.88)';
  ctx.fill();

  // Subtle horizontal seam between the two stacked triangles
  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.55)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.moveTo(hx - halfW + 0.8, hy);
  ctx.lineTo(hx + halfW - 0.8, hy);
  ctx.stroke();

  // Crisp outer diamond outline
  ctx.beginPath();
  ctx.moveTo(hx, hy - halfH);
  ctx.lineTo(hx + halfW, hy);
  ctx.lineTo(hx, hy + halfH);
  ctx.lineTo(hx - halfW, hy);
  ctx.closePath();
  ctx.strokeStyle = cutoffHighlighted ? '#f8fafc' : 'rgba(248, 250, 252, 0.72)';
  ctx.lineWidth = cutoffHighlighted ? 1.4 : 1.05;
  ctx.stroke();

  ctx.restore();

  ctx.restore();
}

const CAPTURE_METER_SLICES = 28;
const CAPTURE_METER_STEP_MS = 32;
const captureMeterHistory = new Float32Array(CAPTURE_METER_SLICES);
let captureMeterLastShiftMs = 0;
let captureMeterPendingPeak = 0;
let captureMeterLiveLevel = 0;

// Precomputed unit icosphere (subdivision 2 = 320 equilateral/near-equilateral triangular facets)
// for the 3D DullShark red recording dot.
const CAPTURE_SPHERE = (() => {
  const phi = (1 + Math.sqrt(5)) * 0.5;
  const rawVerts = [
    [-1, phi, 0], [1, phi, 0], [-1, -phi, 0], [1, -phi, 0],
    [0, -1, phi], [0, 1, phi], [0, -1, -phi], [0, 1, -phi],
    [phi, 0, -1], [phi, 0, 1], [-phi, 0, -1], [-phi, 0, 1],
  ];
  const verts = rawVerts.map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return [x / len, y / len, z / len];
  });
  let faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  for (let sub = 0; sub < 2; sub++) {
    const midCache = new Map();
    const getMid = (a, b) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const cached = midCache.get(key);
      if (cached !== undefined) return cached;
      const va = verts[a];
      const vb = verts[b];
      const mx = va[0] + vb[0];
      const my = va[1] + vb[1];
      const mz = va[2] + vb[2];
      const len = Math.hypot(mx, my, mz) || 1;
      const idx = verts.length;
      verts.push([mx / len, my / len, mz / len]);
      midCache.set(key, idx);
      return idx;
    };
    const nextFaces = [];
    for (const [a, b, c] of faces) {
      const ab = getMid(a, b);
      const bc = getMid(b, c);
      const ca = getMid(c, a);
      nextFaces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nextFaces;
  }

  // Ensure outward winding and assign deterministic DullShark-red crystalline facet variation
  const faceData = faces.map(([i0, i1, i2], idx) => {
    const v0 = verts[i0];
    const v1 = verts[i1];
    const v2 = verts[i2];
    const e1x = v1[0] - v0[0], e1y = v1[1] - v0[1], e1z = v1[2] - v0[2];
    const e2x = v2[0] - v0[0], e2y = v2[1] - v0[1], e2z = v2[2] - v0[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const cx = (v0[0] + v1[0] + v2[0]) / 3;
    const cy = (v0[1] + v1[1] + v2[1]) / 3;
    const cz = (v0[2] + v1[2] + v2[2]) / 3;
    const outward = nx * cx + ny * cy + nz * cz >= 0;
    const a = i0;
    const b = outward ? i1 : i2;
    const c = outward ? i2 : i1;
    // Deterministic pseudo-random facet jitter & shade variance (echoing DullShark logo facets)
    const hash = Math.sin(idx * 12.9898 + cx * 78.233 + cy * 37.719 + cz * 53.17) * 43758.5453;
    const jitter = (hash - Math.floor(hash)) * 2 - 1; // [-1, 1]
    const gradBias = Math.max(0, Math.min(1, 0.5 + cx * 0.28 + cy * 0.22 + jitter * 0.24));
    const shadeMul = 0.90 + (jitter * 0.5 + 0.5) * 0.18;
    return { a, b, c, gradBias, shadeMul };
  });

  const vCount = verts.length;
  const fCount = faceData.length;
  return {
    verts,
    faces: faceData,
    wx: new Float32Array(vCount),
    wy: new Float32Array(vCount),
    wz: new Float32Array(vCount),
    px: new Float32Array(vCount),
    py: new Float32Array(vCount),
    vAmp: new Float32Array(vCount),
    drawList: Array.from({ length: fCount }, () => ({
      faceIdx: 0,
      zAvg: 0,
      r: 0,
      g: 0,
      b: 0,
    })),
  };
})();

// 3D equilateral-triangle faceted Play button prism (▶) matching CAPTURE_SPHERE's triangle scale
const CAPTURE_PLAY_MESH = (() => {
  const N = 6; // 6 subdivisions per edge -> 36 exact equilateral triangles per face (~0.34 unit edge)
  const R = 1.18;
  const sideLen = R * Math.sqrt(3);
  const edgeLen = sideLen / N;
  const halfThick = edgeLen * Math.sqrt(3) * 0.5; // 2 equilateral rows thick along Z (~0.295 each)
  const bevelScale = 1.045;

  // Right-pointing equilateral triangle centered at centroid (0, 0) in (+X right, +Y up)
  const A = [R, 0];
  const B = [-R * 0.5, R * Math.sqrt(3) * 0.5];
  const C = [-R * 0.5, -R * Math.sqrt(3) * 0.5];

  /** @type {number[][]} */
  const verts = [];
  /** @type {number[][]} */
  const rawFaces = [];
  const addVert = (x, y, z) => {
    verts.push([x, y, z]);
    return verts.length - 1;
  };

  // Build front (+halfThick) and back (-halfThick) exact equilateral grids
  const buildCap = (zVal) => {
    const idxMap = new Map();
    const key = (i, j) => `${i},${j}`;
    for (let i = 0; i <= N; i++) {
      for (let j = 0; j <= N - i; j++) {
        const u = i / N;
        const v = j / N;
        const w = 1 - u - v;
        const x = w * A[0] + u * B[0] + v * C[0];
        const y = w * A[1] + u * B[1] + v * C[1];
        // Subtle barycentric crystalline dome: 0 along all 3 perimeter edges, peak at centroid
        const dome = 0.095 * 27 * u * v * w;
        idxMap.set(key(i, j), addVert(x, y, zVal + Math.sign(zVal) * dome));
      }
    }
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N - i; j++) {
        const v00 = idxMap.get(key(i, j));
        const v10 = idxMap.get(key(i + 1, j));
        const v01 = idxMap.get(key(i, j + 1));
        rawFaces.push([v00, v10, v01]);
        if (i + j + 1 < N) {
          const v11 = idxMap.get(key(i + 1, j + 1));
          rawFaces.push([v10, v11, v01]);
        }
      }
    }
    // Extract the 3 ordered perimeter chains: A->B (j=0, i=0..N), B->C (i=N-k, j=k), C->A (i=0, j=N..0)
    const ab = [];
    const bc = [];
    const ca = [];
    for (let k = 0; k <= N; k++) {
      ab.push(idxMap.get(key(k, 0)));
      bc.push(idxMap.get(key(N - k, k)));
      ca.push(idxMap.get(key(0, N - k)));
    }
    return [ab, bc, ca];
  };

  const frontEdges = buildCap(halfThick);
  const backEdges = buildCap(-halfThick);

  // Build beveled side walls with staggered equilateral triangles along each of the 3 prism edges
  const corners = [A, B, C];
  const midCornerIdx = corners.map(([x, y]) => addVert(x * bevelScale, y * bevelScale, 0));
  for (let eIdx = 0; eIdx < 3; eIdx++) {
    const p0 = corners[eIdx];
    const p1 = corners[(eIdx + 1) % 3];
    const fChain = frontEdges[eIdx];
    const bChain = backEdges[eIdx];
    const mChain = [midCornerIdx[eIdx]];
    for (let k = 0; k < N; k++) {
      const t = (k + 0.5) / N;
      const mx = (p0[0] + (p1[0] - p0[0]) * t) * bevelScale;
      const my = (p0[1] + (p1[1] - p0[1]) * t) * bevelScale;
      mChain.push(addVert(mx, my, 0));
    }
    mChain.push(midCornerIdx[(eIdx + 1) % 3]);

    const stitchBand = (outerChain) => {
      rawFaces.push([outerChain[0], mChain[0], mChain[1]]);
      for (let k = 0; k < N; k++) {
        rawFaces.push([outerChain[k], mChain[k + 1], outerChain[k + 1]]);
        if (k < N - 1) {
          rawFaces.push([outerChain[k + 1], mChain[k + 1], mChain[k + 2]]);
        }
      }
      rawFaces.push([outerChain[N], mChain[N], mChain[N + 1]]);
    };
    stitchBand(fChain);
    stitchBand(bChain);
  }

  // Enforce outward winding relative to origin (convex prism) and assign crystalline facet shading
  const faceData = rawFaces.map(([i0, i1, i2], idx) => {
    const v0 = verts[i0];
    const v1 = verts[i1];
    const v2 = verts[i2];
    const e1x = v1[0] - v0[0], e1y = v1[1] - v0[1], e1z = v1[2] - v0[2];
    const e2x = v2[0] - v0[0], e2y = v2[1] - v0[1], e2z = v2[2] - v0[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const cx = (v0[0] + v1[0] + v2[0]) / 3;
    const cy = (v0[1] + v1[1] + v2[1]) / 3;
    const cz = (v0[2] + v1[2] + v2[2]) / 3;
    const outward = nx * cx + ny * cy + nz * cz >= 0;
    const a = i0;
    const b = outward ? i1 : i2;
    const c = outward ? i2 : i1;
    const hash = Math.sin(idx * 12.9898 + cx * 78.233 + cy * 37.719 + cz * 53.17) * 43758.5453;
    const jitter = (hash - Math.floor(hash)) * 2 - 1;
    const gradBias = Math.max(0, Math.min(1, 0.5 + cx * 0.28 + cy * 0.22 + jitter * 0.22));
    const shadeMul = 0.90 + (jitter * 0.5 + 0.5) * 0.18;
    return { a, b, c, gradBias, shadeMul };
  });

  const vCount = verts.length;
  const fCount = faceData.length;
  return {
    verts,
    faces: faceData,
    wx: new Float32Array(vCount),
    wy: new Float32Array(vCount),
    wz: new Float32Array(vCount),
    px: new Float32Array(vCount),
    py: new Float32Array(vCount),
    drawList: Array.from({ length: fCount }, () => ({
      faceIdx: 0,
      zAvg: 0,
      r: 0,
      g: 0,
      b: 0,
    })),
  };
})();

function buildFacetPaletteLut(stops) {
  return Array.from({ length: 256 }, (_, idx) => {
    const t = idx / 255;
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
    return stops[stops.length - 1][1];
  });
}

// Play-button emerald crystalline ramp: deep forest emerald -> rich emerald -> bright mint-green -> luminous highlight
const GREEN_FACET_LUT = buildFacetPaletteLut([
  [0.00, [10, 114, 80]],
  [0.36, [16, 185, 129]],
  [0.72, [46, 226, 158]],
  [1.00, [128, 248, 198]],
]);

// Recording-dot red crystalline ramp: deep crimson -> pure rec red -> hot coral-rose -> bright ruby highlight
const RED_FACET_LUT = buildFacetPaletteLut([
  [0.00, [158, 18, 36]],
  [0.36, [225, 36, 48]],
  [0.72, [248, 62, 86]],
  [1.00, [255, 118, 134]],
]);

function sampleGreenFacetPalette(t) {
  const idx = Math.max(0, Math.min(255, Math.round(t * 255)));
  return GREEN_FACET_LUT[idx];
}

function rasterizeFacetedDrawList(ctx, faces, px, py, drawList, drawCount, seamMulR, seamMulG, seamMulB) {
  // Painter's algorithm back-to-front sort (in-place insertion sort)
  for (let i = 1; i < drawCount; i++) {
    const cur = drawList[i];
    const curZ = cur.zAvg;
    let j = i - 1;
    while (j >= 0 && drawList[j].zAvg > curZ) {
      drawList[j + 1] = drawList[j];
      j--;
    }
    drawList[j + 1] = cur;
  }

  ctx.lineJoin = 'round';
  ctx.lineWidth = 0.65;
  for (let i = 0; i < drawCount; i++) {
    const item = drawList[i];
    const { a, b, c } = faces[item.faceIdx];
    ctx.beginPath();
    ctx.moveTo(px[a], py[a]);
    ctx.lineTo(px[b], py[b]);
    ctx.lineTo(px[c], py[c]);
    ctx.closePath();
    ctx.fillStyle = `rgb(${item.r},${item.g},${item.b})`;
    ctx.fill();
    ctx.strokeStyle = `rgba(${Math.round(item.r * seamMulR)},${Math.round(item.g * seamMulG)},${Math.round(item.b * seamMulB)},0.75)`;
    ctx.stroke();
  }
}

// 1-axis (horizontal X-axis locked) physics for the 3D Play button so it always points right (▶)
// and settles smoothly back into a flat billboarded pose (multiples of PI) at rest.
const capturePlayPhysics = {
  thetaX: 0,
  omegaX: 0,
  gyroBiasX: 0,
  lastFrameMs: 0,
  lastFeedMs: 0,
  lastStickMs: 0,
  lastMotionMs: -1e9,
  isTouchGrabbing: false,
  touchCount: 0,
  primaryTouchId: -1,
  prevTouchY: 0,
  lastTouchSampleMs: 0,
  lastTouchMoveMs: 0,
  touchVelX: 0,
  rafId: null,
};

function resetCapturePlayTouchState() {
  capturePlayPhysics.isTouchGrabbing = false;
  capturePlayPhysics.touchCount = 0;
  capturePlayPhysics.primaryTouchId = -1;
  capturePlayPhysics.lastTouchSampleMs = 0;
  capturePlayPhysics.lastTouchMoveMs = 0;
  capturePlayPhysics.touchVelX = 0;
}

function isCapturePlayAnimating() {
  if (isAudioStreaming || isCapturing) return false;
  if (capturePlayPhysics.isTouchGrabbing) return true;
  if (Math.abs(capturePlayPhysics.omegaX) > 0.004) return true;
  const nearestPi = Math.round(capturePlayPhysics.thetaX / Math.PI) * Math.PI;
  return Math.abs(nearestPi - capturePlayPhysics.thetaX) > 0.002;
}

function syncCapturePlayLoop() {
  if (isAudioStreaming || isCapturing || visualizerLoopId || !isCapturePlayAnimating()) {
    if (capturePlayPhysics.rafId !== null) {
      cancelAnimationFrame(capturePlayPhysics.rafId);
      capturePlayPhysics.rafId = null;
    }
    return;
  }
  if (capturePlayPhysics.rafId !== null) return;
  const tick = (nowMs) => {
    capturePlayPhysics.rafId = null;
    if (isAudioStreaming || isCapturing || visualizerLoopId) return;
    drawCapturePlayButton(nowMs);
    if (isCapturePlayAnimating()) {
      capturePlayPhysics.rafId = requestAnimationFrame(tick);
    } else {
      capturePlayPhysics.lastFrameMs = 0;
    }
  };
  capturePlayPhysics.rafId = requestAnimationFrame(tick);
}

function feedCapturePlayTouches(touches) {
  if (isAudioStreaming || isCapturing) {
    resetCapturePlayTouchState();
    return;
  }
  const active = Array.isArray(touches) ? touches.filter((t) => t && t.active) : [];
  const nowMs = performance.now();

  if (active.length === 0) {
    if (capturePlayPhysics.isTouchGrabbing) {
      capturePlayPhysics.isTouchGrabbing = false;
      capturePlayPhysics.touchCount = 0;
      capturePlayPhysics.primaryTouchId = -1;
      const pauseSec = Math.max(0, (nowMs - capturePlayPhysics.lastTouchMoveMs) / 1000);
      const releaseDecay = pauseSec > 0.045 ? Math.exp(-(pauseSec - 0.045) * 14) : 1;
      capturePlayPhysics.omegaX = Math.max(
        -CAPTURE_BALL_MAX_OMEGA,
        Math.min(CAPTURE_BALL_MAX_OMEGA, capturePlayPhysics.touchVelX * releaseDecay)
      );
      capturePlayPhysics.lastMotionMs = nowMs;
      capturePlayPhysics.touchVelX = 0;
      syncCapturePlayLoop();
    }
    return;
  }

  const curY = active.length >= 2 ? (active[0].y + active[1].y) * 0.5 : active[0].y;
  const primaryId = active[0].id;

  if (!capturePlayPhysics.isTouchGrabbing) {
    capturePlayPhysics.isTouchGrabbing = true;
    capturePlayPhysics.touchCount = active.length;
    capturePlayPhysics.primaryTouchId = primaryId;
    capturePlayPhysics.prevTouchY = curY;
    capturePlayPhysics.lastTouchSampleMs = nowMs;
    capturePlayPhysics.lastTouchMoveMs = nowMs;
    capturePlayPhysics.omegaX = 0;
    capturePlayPhysics.touchVelX = 0;
    capturePlayPhysics.lastMotionMs = nowMs;
    syncCapturePlayLoop();
    return;
  }

  const dt = capturePlayPhysics.lastTouchSampleMs > 0
    ? Math.max(0.004, Math.min(0.05, (nowMs - capturePlayPhysics.lastTouchSampleMs) / 1000))
    : 0.016;
  capturePlayPhysics.lastTouchSampleMs = nowMs;
  capturePlayPhysics.lastMotionMs = nowMs;

  if (active.length !== capturePlayPhysics.touchCount || (active.length === 1 && primaryId !== capturePlayPhysics.primaryTouchId)) {
    capturePlayPhysics.touchCount = active.length;
    capturePlayPhysics.primaryTouchId = primaryId;
    capturePlayPhysics.prevTouchY = curY;
    return;
  }

  const dy = curY - capturePlayPhysics.prevTouchY;
  capturePlayPhysics.prevTouchY = curY;
  const dAngleX = dy * CAPTURE_BALL_TRACKBALL_RAD_PER_PX;

  if (Math.abs(dy) > 0.5) {
    capturePlayPhysics.thetaX += dAngleX;
    capturePlayPhysics.touchVelX += (dAngleX / dt - capturePlayPhysics.touchVelX) * 0.55;
    capturePlayPhysics.touchVelX = Math.max(
      -CAPTURE_BALL_MAX_OMEGA,
      Math.min(CAPTURE_BALL_MAX_OMEGA, capturePlayPhysics.touchVelX)
    );
    capturePlayPhysics.lastTouchMoveMs = nowMs;
    syncCapturePlayLoop();
  } else if (nowMs - capturePlayPhysics.lastTouchMoveMs > 40) {
    capturePlayPhysics.touchVelX *= Math.exp(-16 * dt);
  }
}

function feedCapturePlaySticks(axes) {
  if (isAudioStreaming || isCapturing) {
    capturePlayPhysics.lastStickMs = 0;
    return;
  }
  if (!axes || capturePlayPhysics.isTouchGrabbing) {
    capturePlayPhysics.lastStickMs = performance.now();
    return;
  }
  const nowMs = performance.now();
  const dt = capturePlayPhysics.lastStickMs > 0
    ? Math.max(0.001, Math.min(0.05, (nowMs - capturePlayPhysics.lastStickMs) / 1000))
    : 0.016;
  capturePlayPhysics.lastStickMs = nowMs;

  const left = readStickDeflection(axes.leftStickX, axes.leftStickY);
  const right = readStickDeflection(axes.rightStickX, axes.rightStickY);
  const sy = Math.max(-1, Math.min(1, left.y + right.y));
  if (Math.abs(sy) <= 1e-4) return;

  const targetWx = sy * CAPTURE_BALL_STICK_MAX_SPIN;
  const blend = 1 - Math.exp(-6.5 * dt);
  capturePlayPhysics.omegaX += (targetWx - capturePlayPhysics.omegaX) * blend;
  capturePlayPhysics.omegaX = Math.max(
    -CAPTURE_BALL_MAX_OMEGA,
    Math.min(CAPTURE_BALL_MAX_OMEGA, capturePlayPhysics.omegaX)
  );
  capturePlayPhysics.lastMotionMs = nowMs;
  syncCapturePlayLoop();
}

function feedCapturePlayMotion(motion, motionBatch) {
  if (isAudioStreaming || isCapturing) {
    capturePlayPhysics.lastFeedMs = 0;
    return;
  }
  if (capturePlayPhysics.isTouchGrabbing) {
    capturePlayPhysics.lastFeedMs = performance.now();
    return;
  }
  const samples = Array.isArray(motionBatch) && motionBatch.length > 0 ? motionBatch : (motion ? [motion] : null);
  if (!samples || samples.length === 0) return;

  let gx = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    const g = samples[i]?.gyro?.rad;
    if (!g) continue;
    gx += g.x;
    count++;
  }
  if (count === 0) return;
  gx /= count;

  if (Math.abs(gx) < 0.14) {
    capturePlayPhysics.gyroBiasX += (gx - capturePlayPhysics.gyroBiasX) * 0.025;
  }
  gx -= capturePlayPhysics.gyroBiasX;

  const nowMs = performance.now();
  const dt = capturePlayPhysics.lastFeedMs > 0
    ? Math.max(0.001, Math.min(0.05, (nowMs - capturePlayPhysics.lastFeedMs) / 1000))
    : 0.016;
  capturePlayPhysics.lastFeedMs = nowMs;

  const absGx = Math.abs(gx);
  if (absGx <= CAPTURE_BALL_GYRO_DEADBAND) return;

  const excess = (absGx - CAPTURE_BALL_GYRO_DEADBAND) / absGx;
  capturePlayPhysics.omegaX += gx * excess * CAPTURE_BALL_IMPULSE_GAIN * dt;
  capturePlayPhysics.omegaX = Math.max(
    -CAPTURE_BALL_MAX_OMEGA,
    Math.min(CAPTURE_BALL_MAX_OMEGA, capturePlayPhysics.omegaX)
  );
  capturePlayPhysics.lastMotionMs = nowMs;
  syncCapturePlayLoop();
}

function stepCapturePlayPhysics(nowMs) {
  const dt = capturePlayPhysics.lastFrameMs > 0
    ? Math.max(0, Math.min(0.05, (nowMs - capturePlayPhysics.lastFrameMs) / 1000))
    : 0;
  capturePlayPhysics.lastFrameMs = nowMs;
  if (dt <= 0 || capturePlayPhysics.isTouchGrabbing) return;

  const quietSec = (nowMs - capturePlayPhysics.lastMotionMs) / 1000;
  const quietFactor = quietSec > 0.25 ? Math.min(1, (quietSec - 0.25) / 0.6) : 0;
  const slowFactor = 1 / (1 + Math.abs(capturePlayPhysics.omegaX) * 0.5);

  const nearestPi = Math.round(capturePlayPhysics.thetaX / Math.PI) * Math.PI;
  const err = nearestPi - capturePlayPhysics.thetaX;

  if (quietFactor > 0) {
    // Critically-damped magnetic spring pulls the Play button smoothly into its flat billboarded pose
    capturePlayPhysics.omegaX += err * (14.0 * quietFactor * slowFactor) * dt;
  }

  const dampRate = CAPTURE_BALL_FRICTION + 5.8 * quietFactor * slowFactor;
  capturePlayPhysics.omegaX *= Math.exp(-dampRate * dt);
  capturePlayPhysics.thetaX += capturePlayPhysics.omegaX * dt;

  const finalNearest = Math.round(capturePlayPhysics.thetaX / Math.PI) * Math.PI;
  if (quietFactor >= 1 && Math.abs(finalNearest - capturePlayPhysics.thetaX) < 0.002 && Math.abs(capturePlayPhysics.omegaX) < 0.004) {
    capturePlayPhysics.thetaX = finalNearest;
    capturePlayPhysics.omegaX = 0;
  }
}

function drawCapturePlayButton(nowMs = performance.now()) {
  if (!captureMeterCanvas || isAudioStreaming || isCapturing) return;
  const prep = prepareCanvas2D(captureMeterCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  const cx = width * 0.5;
  const cy = height * 0.5;
  const minDim = Math.min(width, height);
  const baseR = minDim * 0.305;
  const camDist = minDim * 2.55;

  stepCapturePlayPhysics(nowMs);
  const spinGlow = Math.min(1, Math.abs(capturePlayPhysics.omegaX) / 8);

  // Soft emerald ambient glow behind the 3D crystalline Play button
  const haloR = baseR * (1.6 + spinGlow * 0.28);
  const halo = ctx.createRadialGradient(cx, cy, baseR * 0.2, cx, cy, haloR);
  halo.addColorStop(0, `rgba(16, 185, 129, ${(0.34 + spinGlow * 0.16).toFixed(3)})`);
  halo.addColorStop(0.55, `rgba(5, 150, 105, ${(0.14 + spinGlow * 0.08).toFixed(3)})`);
  halo.addColorStop(1, 'rgba(5, 150, 105, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
  ctx.fill();

  const cosX = Math.cos(capturePlayPhysics.thetaX);
  const sinX = Math.sin(capturePlayPhysics.thetaX);
  const { verts, faces, wx, wy, wz, px, py, drawList } = CAPTURE_PLAY_MESH;

  for (let i = 0; i < verts.length; i++) {
    const [vx, vy, vz] = verts[i];
    // Locked horizontal X-axis rotation only: right tip stays pointing forward (▶)
    const xw = vx * baseR;
    const yw = (vy * cosX - vz * sinX) * baseR;
    const zw = (vy * sinX + vz * cosX) * baseR;
    wx[i] = xw;
    wy[i] = yw;
    wz[i] = zw;

    const persp = camDist / Math.max(1, camDist - zw);
    px[i] = cx + xw * persp;
    py[i] = cy - yw * persp;
  }

  // Normalized key light (top-left front in Y-up space) matching the recording ball
  const lx = -0.44, ly = 0.56, lz = 0.70;
  const hx = lx, hy = ly, hz = lz + 1.0;
  const hLen = Math.hypot(hx, hy, hz) || 1;
  const nhx = hx / hLen, nhy = hy / hLen, nhz = hz / hLen;

  let drawCount = 0;
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    const { a, b, c } = face;
    const ax = wx[a], ay = wy[a], az = wz[a];
    const bx = wx[b], by = wy[b], bz = wz[b];
    const cx3 = wx[c], cy3 = wy[c], cz3 = wz[c];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx3 - ax, e2y = cy3 - ay, e2z = cz3 - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen <= 1e-5) continue;
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;

    const fcx = (ax + bx + cx3) / 3;
    const fcy = (ay + by + cy3) / 3;
    const fcz = (az + bz + cz3) / 3;
    const viewDot = nx * -fcx + ny * -fcy + nz * (camDist - fcz);
    if (viewDot <= -1.5) continue;

    const [baseRCol, baseGCol, baseBCol] = sampleGreenFacetPalette(face.gradBias * 0.85 + 0.08);
    const diff = Math.max(0, nx * lx + ny * ly + nz * lz);
    const spec = Math.pow(Math.max(0, nx * nhx + ny * nhy + nz * nhz), 16) * (0.42 + spinGlow * 0.25);
    const rim = Math.pow(1 - Math.max(0, nz), 2.2) * 0.26;
    const lit = (0.36 + 0.74 * diff) * face.shadeMul + rim * 0.38;

    const item = drawList[drawCount++];
    item.faceIdx = f;
    item.zAvg = fcz;
    item.r = Math.min(255, Math.round(baseRCol * lit + 200 * spec * 0.55 + 90 * rim * 0.22));
    item.g = Math.min(255, Math.round(baseGCol * lit + 255 * spec * 0.65 + 255 * rim * 0.24));
    item.b = Math.min(255, Math.round(baseBCol * lit + 220 * spec * 0.58 + 185 * rim * 0.22));
  }

  rasterizeFacetedDrawList(ctx, faces, px, py, drawList, drawCount, 0.54, 0.58, 0.54);

  ctx.restore();
}

function sampleRedFacetPalette(t) {
  const idx = Math.max(0, Math.min(255, Math.round(t * 255)));
  return RED_FACET_LUT[idx];
}

const CAPTURE_BALL_IDLE_SPIN_Y = 0.55; // rad/s calm vertical-axis spin when controller is still
const CAPTURE_BALL_FRICTION = 0.85;    // exponential angular drag (1/s)
const CAPTURE_BALL_GYRO_DEADBAND = 0.18; // rad/s (~10 deg/s) to ignore desk rest & haptic buzz
const CAPTURE_BALL_IMPULSE_GAIN = 2.6; // angular momentum coupling from controller rotation
const CAPTURE_BALL_MAX_OMEGA = 18.0;   // rad/s soft speed cap
const CAPTURE_BALL_TRACKBALL_RAD_PER_PX = (Math.PI * 1.65) / 1080; // ~1.5 revs across full pad width
const CAPTURE_BALL_STICK_DEADZONE = 0.16;
const CAPTURE_BALL_STICK_MAX_SPIN = 8.5; // rad/s at full stick deflection

// 3D orientation quaternion & angular velocity in right-handed screen space (+X right, +Y up, +Z front)
const captureBallPhysics = {
  quat: { w: Math.cos(-0.13), x: Math.sin(-0.13), y: 0, z: 0 },
  omega: { x: 0, y: CAPTURE_BALL_IDLE_SPIN_Y, z: 0 },
  gyroBias: { x: 0, y: 0, z: 0 },
  lastFrameMs: 0,
  lastFeedMs: 0,
  lastStickMs: 0,
  lastMotionMs: -1e9,
  // DualSense touchpad trackball interaction state
  isTouchGrabbing: false,
  touchCount: 0,
  primaryTouchId: -1,
  prevTouchX: 0,
  prevTouchY: 0,
  prevTwoAngle: 0,
  lastTouchSampleMs: 0,
  lastTouchMoveMs: 0,
  touchVel: { x: 0, y: 0, z: 0 },
};

function rotateCaptureBallByVec(rx, ry, rz) {
  const angle = Math.hypot(rx, ry, rz);
  if (angle <= 1e-6) return;
  const halfAngle = 0.5 * angle;
  const s = Math.sin(halfAngle) / angle;
  const dqw = Math.cos(halfAngle);
  const dqx = rx * s;
  const dqy = ry * s;
  const dqz = rz * s;

  const q = captureBallPhysics.quat;
  const nw = dqw * q.w - dqx * q.x - dqy * q.y - dqz * q.z;
  const nx = dqw * q.x + dqx * q.w + dqy * q.z - dqz * q.y;
  const ny = dqw * q.y - dqx * q.z + dqy * q.w + dqz * q.x;
  const nz = dqw * q.z + dqx * q.y - dqy * q.x + dqz * q.w;
  const invLen = 1 / (Math.hypot(nw, nx, ny, nz) || 1);
  q.w = nw * invLen;
  q.x = nx * invLen;
  q.y = ny * invLen;
  q.z = nz * invLen;
}

function clampCaptureBallOmega(vec) {
  const speed = Math.hypot(vec.x, vec.y, vec.z);
  if (speed > CAPTURE_BALL_MAX_OMEGA) {
    const s = CAPTURE_BALL_MAX_OMEGA / speed;
    vec.x *= s;
    vec.y *= s;
    vec.z *= s;
  }
}

function resetCaptureBallTouchState() {
  captureBallPhysics.isTouchGrabbing = false;
  captureBallPhysics.touchCount = 0;
  captureBallPhysics.primaryTouchId = -1;
  captureBallPhysics.lastTouchSampleMs = 0;
  captureBallPhysics.lastTouchMoveMs = 0;
  captureBallPhysics.touchVel.x = 0;
  captureBallPhysics.touchVel.y = 0;
  captureBallPhysics.touchVel.z = 0;
}

function feedCaptureBallTouches(touches) {
  if (!isAudioStreaming && !isCapturing) {
    resetCaptureBallTouchState();
    return;
  }
  const active = Array.isArray(touches) ? touches.filter((t) => t && t.active) : [];
  const nowMs = performance.now();

  if (active.length === 0) {
    if (captureBallPhysics.isTouchGrabbing) {
      captureBallPhysics.isTouchGrabbing = false;
      captureBallPhysics.touchCount = 0;
      captureBallPhysics.primaryTouchId = -1;
      // Release with gesture angular momentum (unless finger paused still before lifting)
      const pauseSec = Math.max(0, (nowMs - captureBallPhysics.lastTouchMoveMs) / 1000);
      const releaseDecay = pauseSec > 0.045 ? Math.exp(-(pauseSec - 0.045) * 14) : 1;
      captureBallPhysics.omega.x = captureBallPhysics.touchVel.x * releaseDecay;
      captureBallPhysics.omega.y = captureBallPhysics.touchVel.y * releaseDecay;
      captureBallPhysics.omega.z = captureBallPhysics.touchVel.z * releaseDecay;
      clampCaptureBallOmega(captureBallPhysics.omega);
      captureBallPhysics.lastMotionMs = nowMs;
      captureBallPhysics.touchVel.x = 0;
      captureBallPhysics.touchVel.y = 0;
      captureBallPhysics.touchVel.z = 0;
    }
    return;
  }

  let curX;
  let curY;
  let curTwoAngle = 0;
  if (active.length >= 2) {
    curX = (active[0].x + active[1].x) * 0.5;
    curY = (active[0].y + active[1].y) * 0.5;
    curTwoAngle = Math.atan2(active[1].y - active[0].y, active[1].x - active[0].x);
  } else {
    curX = active[0].x;
    curY = active[0].y;
  }
  const primaryId = active[0].id;

  if (!captureBallPhysics.isTouchGrabbing) {
    // Grabbing the trackball arrests its free spin under the user's finger
    captureBallPhysics.isTouchGrabbing = true;
    captureBallPhysics.touchCount = active.length;
    captureBallPhysics.primaryTouchId = primaryId;
    captureBallPhysics.prevTouchX = curX;
    captureBallPhysics.prevTouchY = curY;
    captureBallPhysics.prevTwoAngle = curTwoAngle;
    captureBallPhysics.lastTouchSampleMs = nowMs;
    captureBallPhysics.lastTouchMoveMs = nowMs;
    captureBallPhysics.omega.x = 0;
    captureBallPhysics.omega.y = 0;
    captureBallPhysics.omega.z = 0;
    captureBallPhysics.touchVel.x = 0;
    captureBallPhysics.touchVel.y = 0;
    captureBallPhysics.touchVel.z = 0;
    captureBallPhysics.lastMotionMs = nowMs;
    return;
  }

  const dt = captureBallPhysics.lastTouchSampleMs > 0
    ? Math.max(0.004, Math.min(0.05, (nowMs - captureBallPhysics.lastTouchSampleMs) / 1000))
    : 0.016;
  captureBallPhysics.lastTouchSampleMs = nowMs;
  captureBallPhysics.lastMotionMs = nowMs;

  // If finger count or tracked finger ID changed, re-anchor cleanly without a teleport jump
  if (active.length !== captureBallPhysics.touchCount || (active.length === 1 && primaryId !== captureBallPhysics.primaryTouchId)) {
    captureBallPhysics.touchCount = active.length;
    captureBallPhysics.primaryTouchId = primaryId;
    captureBallPhysics.prevTouchX = curX;
    captureBallPhysics.prevTouchY = curY;
    captureBallPhysics.prevTwoAngle = curTwoAngle;
    return;
  }

  const dx = curX - captureBallPhysics.prevTouchX;
  const dy = curY - captureBallPhysics.prevTouchY;
  let dAngleZ = 0;
  if (active.length >= 2) {
    let diff = curTwoAngle - captureBallPhysics.prevTwoAngle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    dAngleZ = -diff; // CW on pad (+diff) -> -Z rotation in right-handed (+X right, +Y up, +Z front)
  }

  captureBallPhysics.prevTouchX = curX;
  captureBallPhysics.prevTouchY = curY;
  captureBallPhysics.prevTwoAngle = curTwoAngle;

  // Right-handed trackball mapping: swipe right (+dx) rolls front right (+Y rot);
  // swipe down (+dy) rolls front down (+X rot); swipe up (-dy) rolls front up (-X rot).
  const dAngleX = dy * CAPTURE_BALL_TRACKBALL_RAD_PER_PX;
  const dAngleY = dx * CAPTURE_BALL_TRACKBALL_RAD_PER_PX;

  const moved = Math.hypot(dx, dy) > 0.5 || Math.abs(dAngleZ) > 0.002;
  if (moved) {
    rotateCaptureBallByVec(dAngleX, dAngleY, dAngleZ);
    const alpha = 0.55;
    captureBallPhysics.touchVel.x += (dAngleX / dt - captureBallPhysics.touchVel.x) * alpha;
    captureBallPhysics.touchVel.y += (dAngleY / dt - captureBallPhysics.touchVel.y) * alpha;
    captureBallPhysics.touchVel.z += (dAngleZ / dt - captureBallPhysics.touchVel.z) * alpha;
    clampCaptureBallOmega(captureBallPhysics.touchVel);
    captureBallPhysics.lastTouchMoveMs = nowMs;
  } else if (nowMs - captureBallPhysics.lastTouchMoveMs > 40) {
    // Holding finger still on the trackball bleeds off fling velocity smoothly
    const stopDecay = Math.exp(-16 * dt);
    captureBallPhysics.touchVel.x *= stopDecay;
    captureBallPhysics.touchVel.y *= stopDecay;
    captureBallPhysics.touchVel.z *= stopDecay;
  }
}

function readStickDeflection(rawX, rawY) {
  const nx = ((typeof rawX === 'number' ? rawX : 128) - 128) / 128;
  const ny = ((typeof rawY === 'number' ? rawY : 128) - 128) / 128;
  const mag = Math.hypot(nx, ny);
  if (mag <= CAPTURE_BALL_STICK_DEADZONE) return { x: 0, y: 0 };
  const norm = Math.min(1, (mag - CAPTURE_BALL_STICK_DEADZONE) / (1 - CAPTURE_BALL_STICK_DEADZONE));
  const curved = Math.pow(norm, 1.35);
  return { x: (nx / mag) * curved, y: (ny / mag) * curved };
}

function feedCaptureBallSticks(axes) {
  if (!isAudioStreaming && !isCapturing) {
    captureBallPhysics.lastStickMs = 0;
    return;
  }
  if (!axes || captureBallPhysics.isTouchGrabbing) {
    captureBallPhysics.lastStickMs = performance.now();
    return;
  }
  const nowMs = performance.now();
  const dt = captureBallPhysics.lastStickMs > 0
    ? Math.max(0.001, Math.min(0.05, (nowMs - captureBallPhysics.lastStickMs) / 1000))
    : 0.016;
  captureBallPhysics.lastStickMs = nowMs;

  const left = readStickDeflection(axes.leftStickX, axes.leftStickY);
  const right = readStickDeflection(axes.rightStickX, axes.rightStickY);
  let sx = left.x + right.x;
  let sy = left.y + right.y;
  const mag = Math.hypot(sx, sy);
  if (mag <= 1e-4) return;
  if (mag > 1) {
    sx /= mag;
    sy /= mag;
  }

  // Stick right (+sx) rolls front right (+Y rot); stick down (+sy) rolls front down (+X rot)
  const targetWx = sy * CAPTURE_BALL_STICK_MAX_SPIN;
  const targetWy = sx * CAPTURE_BALL_STICK_MAX_SPIN;
  const blend = 1 - Math.exp(-6.5 * dt);
  const omega = captureBallPhysics.omega;
  omega.x += (targetWx - omega.x) * blend;
  omega.y += (targetWy - omega.y) * blend;
  clampCaptureBallOmega(omega);
  captureBallPhysics.lastMotionMs = nowMs;
}

function feedCaptureBallMotion(motion, motionBatch) {
  if (!isAudioStreaming && !isCapturing) {
    captureBallPhysics.lastFeedMs = 0;
    return;
  }
  if (captureBallPhysics.isTouchGrabbing) {
    captureBallPhysics.lastFeedMs = performance.now();
    return;
  }
  const samples = Array.isArray(motionBatch) && motionBatch.length > 0 ? motionBatch : (motion ? [motion] : null);
  if (!samples || samples.length === 0) return;

  let gx = 0;
  let gy = 0;
  let gz = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    const g = samples[i]?.gyro?.rad;
    if (!g) continue;
    gx += g.x;
    gy += g.y;
    gz += g.z;
    count++;
  }
  if (count === 0) return;
  gx /= count;
  gy /= count;
  gz /= count;

  const rawMag = Math.hypot(gx, gy, gz);
  if (rawMag < 0.14) {
    // Slowly track residual stationary gyro bias while controller rests
    const biasAlpha = 0.025;
    captureBallPhysics.gyroBias.x += (gx - captureBallPhysics.gyroBias.x) * biasAlpha;
    captureBallPhysics.gyroBias.y += (gy - captureBallPhysics.gyroBias.y) * biasAlpha;
    captureBallPhysics.gyroBias.z += (gz - captureBallPhysics.gyroBias.z) * biasAlpha;
  }

  gx -= captureBallPhysics.gyroBias.x;
  gy -= captureBallPhysics.gyroBias.y;
  gz -= captureBallPhysics.gyroBias.z;

  const nowMs = performance.now();
  const dt = captureBallPhysics.lastFeedMs > 0
    ? Math.max(0.001, Math.min(0.05, (nowMs - captureBallPhysics.lastFeedMs) / 1000))
    : 0.016;
  captureBallPhysics.lastFeedMs = nowMs;

  const mag = Math.hypot(gx, gy, gz);
  if (mag <= CAPTURE_BALL_GYRO_DEADBAND) return;

  const excess = (mag - CAPTURE_BALL_GYRO_DEADBAND) / mag;
  const k = excess * CAPTURE_BALL_IMPULSE_GAIN * dt;
  const omega = captureBallPhysics.omega;
  omega.x += gx * k;
  omega.y += gy * k;
  omega.z += gz * k;

  clampCaptureBallOmega(omega);
  captureBallPhysics.lastMotionMs = nowMs;
}

function stepCaptureBallPhysics(nowMs) {
  const dt = captureBallPhysics.lastFrameMs > 0
    ? Math.max(0, Math.min(0.05, (nowMs - captureBallPhysics.lastFrameMs) / 1000))
    : 0;
  captureBallPhysics.lastFrameMs = nowMs;
  if (dt <= 0 || captureBallPhysics.isTouchGrabbing) return;

  const omega = captureBallPhysics.omega;
  // Friction-like viscous angular drag slowing all axes over time
  const damp = Math.exp(-CAPTURE_BALL_FRICTION * dt);
  omega.x *= damp;
  omega.y *= damp;
  omega.z *= damp;

  // When controller isn't actively rotating, smoothly resume gentle vertical-axis spin as tumble slows
  const quietSec = (nowMs - captureBallPhysics.lastMotionMs) / 1000;
  if (quietSec > 0.35) {
    const quietFactor = Math.min(1, (quietSec - 0.35) / 1.2);
    const speed = Math.hypot(omega.x, omega.y, omega.z);
    const slowFactor = 1 / (1 + speed * 0.45);
    const restoreAlpha = 1 - Math.exp(-1.6 * quietFactor * slowFactor * dt);
    omega.y += (CAPTURE_BALL_IDLE_SPIN_Y - omega.y) * restoreAlpha;
  }

  // Integrate world/screen-space 3D rotation quaternion around the current angular velocity axis
  rotateCaptureBallByVec(omega.x * dt, omega.y * dt, omega.z * dt);
}

function resetCaptureMeter() {
  captureMeterHistory.fill(0);
  captureMeterLastShiftMs = 0;
  captureMeterPendingPeak = 0;
  captureMeterLiveLevel = 0;
  captureBallPhysics.omega.x = 0;
  captureBallPhysics.omega.y = CAPTURE_BALL_IDLE_SPIN_Y;
  captureBallPhysics.omega.z = 0;
  captureBallPhysics.lastFrameMs = 0;
  captureBallPhysics.lastFeedMs = 0;
  captureBallPhysics.lastStickMs = 0;
  captureBallPhysics.lastMotionMs = -1e9;
  resetCaptureBallTouchState();
  if (!captureMeterCanvas) return;
  if (!isAudioStreaming && !isCapturing && captureMeterCanvas.clientWidth > 0 && captureMeterCanvas.clientHeight > 0) {
    drawCapturePlayButton(performance.now());
    return;
  }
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
  if (!captureMeterCanvas || (!isAudioStreaming && !isCapturing)) return;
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

  const prep = prepareCanvas2D(captureMeterCanvas, width, height);
  if (!prep) return;
  const { ctx } = prep;

  const cx = width * 0.5;
  const cy = height * 0.5;
  const minDim = Math.min(width, height);
  const baseR = minDim * 0.285;
  const maxDeltaR = minDim * 0.165;
  const liveEnergy = captureMeterHistory[0];
  const maxSlice = CAPTURE_METER_SLICES - 2;

  // Soft crimson ambient glow behind the 3D crystalline recording dot
  const haloR = baseR * (1.55 + liveEnergy * 0.55);
  const halo = ctx.createRadialGradient(cx, cy, baseR * 0.25, cx, cy, haloR);
  halo.addColorStop(0, `rgba(239, 68, 68, ${(0.36 + liveEnergy * 0.28).toFixed(3)})`);
  halo.addColorStop(0.55, `rgba(220, 38, 38, ${(0.14 + liveEnergy * 0.14).toFixed(3)})`);
  halo.addColorStop(1, 'rgba(220, 38, 38, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
  ctx.fill();

  // Free 3D quaternion rotation driven by controller angular momentum, friction, and idle vertical spin
  stepCaptureBallPhysics(nowMs);
  const { w: qw, x: qx, y: qy, z: qz } = captureBallPhysics.quat;
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wxq = qw * qx, wyq = qw * qy, wzq = qw * qz;
  const m00 = 1 - 2 * (yy + zz), m01 = 2 * (xy - wzq), m02 = 2 * (xz + wyq);
  const m10 = 2 * (xy + wzq),    m11 = 1 - 2 * (xx + zz), m12 = 2 * (yz - wxq);
  const m20 = 2 * (xz - wyq),    m21 = 2 * (yz + wxq),    m22 = 1 - 2 * (xx + yy);
  const camDist = minDim * 2.55;

  const { verts, faces, wx, wy, wz, px, py, vAmp, drawList } = CAPTURE_SPHERE;
  for (let i = 0; i < verts.length; i++) {
    const [vx, vy, vz] = verts[i];
    // Rotate unit sphere vertex in right-handed screen space (+X right, +Y up, +Z front)
    const rx = m00 * vx + m01 * vy + m02 * vz;
    const ry = m10 * vx + m11 * vy + m12 * vz;
    const rz = m20 * vx + m21 * vy + m22 * vz;

    // Top-to-bottom radial warp always anchored to the drawn top (ry = +1 -> 0, ry = -1 -> 1)
    const verticalFrac = (1 - ry) * 0.5;
    const samplePos = Math.max(0, verticalFrac * maxSlice - subShift);
    const amp =
      0.25 * sampleCaptureSlice(samplePos - 0.85) +
      0.50 * sampleCaptureSlice(samplePos) +
      0.25 * sampleCaptureSlice(samplePos + 0.85);
    const r = baseR + amp * maxDeltaR;

    const xw = rx * r;
    const yw = ry * r;
    const zw = rz * r;
    wx[i] = xw;
    wy[i] = yw;
    wz[i] = zw;
    vAmp[i] = amp;

    const persp = camDist / Math.max(1, camDist - zw);
    px[i] = cx + xw * persp;
    py[i] = cy - yw * persp;
  }

  // Normalized key light (top-left front in Y-up space) and half-vector for crisp crystalline specular glints
  const lx = -0.44, ly = 0.56, lz = 0.70;
  const hx = lx, hy = ly, hz = lz + 1.0;
  const hLen = Math.hypot(hx, hy, hz) || 1;
  const nhx = hx / hLen, nhy = hy / hLen, nhz = hz / hLen;

  let drawCount = 0;
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    const { a, b, c } = face;
    const ax = wx[a], ay = wy[a], az = wz[a];
    const bx = wx[b], by = wy[b], bz = wz[b];
    const cx3 = wx[c], cy3 = wy[c], cz3 = wz[c];

    // Face normal from warped 3D positions so surface ripples physically catch the light
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx3 - ax, e2y = cy3 - ay, e2z = cz3 - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen <= 1e-5) continue;
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;

    const fcx = (ax + bx + cx3) / 3;
    const fcy = (ay + by + cy3) / 3;
    const fcz = (az + bz + cz3) / 3;
    // Perspective view vector toward camera at (0, 0, camDist)
    const viewDot = nx * -fcx + ny * -fcy + nz * (camDist - fcz);
    if (viewDot <= -1.5) continue;

    const faceAmp = (vAmp[a] + vAmp[b] + vAmp[c]) / 3;
    const [baseRCol, baseGCol, baseBCol] = sampleRedFacetPalette(
      face.gradBias * 0.78 + faceAmp * 0.42
    );

    const diff = Math.max(0, nx * lx + ny * ly + nz * lz);
    const spec = Math.pow(Math.max(0, nx * nhx + ny * nhy + nz * nhz), 16) * (0.45 + faceAmp * 0.35);
    const rim = Math.pow(1 - Math.max(0, nz), 2.3) * (0.22 + liveEnergy * 0.25);
    const lit = (0.34 + 0.76 * diff) * face.shadeMul + rim * 0.42;

    const item = drawList[drawCount++];
    item.faceIdx = f;
    item.zAvg = fcz;
    item.r = Math.min(255, Math.round(baseRCol * lit + 255 * spec * 0.65 + 255 * rim * 0.22));
    item.g = Math.min(255, Math.round(baseGCol * lit + 215 * spec * 0.55 + 85 * rim * 0.22));
    item.b = Math.min(255, Math.round(baseBCol * lit + 225 * spec * 0.55 + 105 * rim * 0.22));
  }

  rasterizeFacetedDrawList(ctx, faces, px, py, drawList, drawCount, 0.58, 0.48, 0.52);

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
        if (dualsense.controls.isHapticsEnabled) {
          perfHud.measure('filter.draw', () => {
            drawFilterResponse();
          });
        }
        if (isAudioStreaming || isCapturing) {
          perfHud.measure('capture.meter', () => {
            drawCaptureMeter(performance.now());
          });
        } else if (isCapturePlayAnimating()) {
          perfHud.measure('capture.play', () => {
            drawCapturePlayButton(performance.now());
          });
        } else {
          capturePlayPhysics.lastFrameMs = 0;
        }
        if (dualsense.isConnected) {
          perfHud.measure('lights.draw', () => {
            drawLightsLaneDisplay(performance.now());
          });
        }
        if (brandLogoScrollState.hasBeatLock || brandLogoScrollState.smoothedRate > BRAND_LOGO_STOP_EPS) {
          perfHud.measure('logo.draw', () => {
            stepBrandLogoScroll(performance.now());
            drawBrandLogo();
          });
        }
      });
    } catch (err) {
      console.error('[Visualizer] Render frame error:', err);
    }
  }
  visualizerLoopId = requestAnimationFrame(loop);
  syncCapturePlayLoop();
  syncLightsLaneLoop();
  syncBrandLogoCoastLoop();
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
  syncCapturePlayLoop();
  syncLightsLaneLoop();
  brandLogoScrollState.targetRate = 0;
  brandLogoScrollState.hasBeatLock = false;
  syncBrandLogoCoastLoop();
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

  const attachWorkerErrorHandlers = (worker, label, resetPending) => {
    worker.onerror = (err) => {
      resetPending();
      log(`[${label}] Worker error: ${err?.message || 'unknown error'}`);
    };
    worker.onmessageerror = () => {
      resetPending();
      log(`[${label}] Worker message error`);
    };
  };

  // Lazily spawn note-detector workers so inactive modes don't allocate worker isolates or DSP buffers
  const ensureNoteWorker = (mode) => {
    if (mode === 'basic-pitch') {
      if (basicPitchWorker) return basicPitchWorker;
      basicPitchWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
      attachWorkerErrorHandlers(basicPitchWorker, 'BasicPitch', () => { basicPitchWorkerPending = 0; });
      basicPitchWorker.onmessage = (e) => {
        if (e.data.type === 'audio-ack') {
          basicPitchWorkerPending = Math.max(0, basicPitchWorkerPending - 1);
          return;
        }
        if (!isMasterGraphActive || !isNoteDetectorActive('basic-pitch')) return;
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
      return basicPitchWorker;
    }

    if (mode === 'harmonic-salience') {
      if (harmonicSalienceWorker) return harmonicSalienceWorker;
      harmonicSalienceWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
      attachWorkerErrorHandlers(harmonicSalienceWorker, 'HarmonicSalience', () => { harmonicSalienceWorkerPending = 0; });
      harmonicSalienceWorker.onmessage = (e) => {
        if (e.data.type === 'audio-ack') {
          harmonicSalienceWorkerPending = Math.max(0, harmonicSalienceWorkerPending - 1);
          return;
        }
        if (!isMasterGraphActive || !isNoteDetectorActive('harmonic-salience')) return;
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
      return harmonicSalienceWorker;
    }

    if (mode === 'jit-mpe') {
      if (jitMpeWorker) return jitMpeWorker;
      jitMpeWorker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
      attachWorkerErrorHandlers(jitMpeWorker, 'JIT-MPE', () => { jitMpeWorkerPending = 0; });
      jitMpeWorker.onmessage = (e) => {
        if (e.data.type === 'audio-ack') {
          jitMpeWorkerPending = Math.max(0, jitMpeWorkerPending - 1);
          return;
        }
        if (!isMasterGraphActive || !isNoteDetectorActive('jit-mpe')) return;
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
      return jitMpeWorker;
    }

    return null;
  };

  if (!toggleNotesCb || toggleNotesCb.checked) {
    ensureNoteWorker(noteModeSelect ? noteModeSelect.value : 'jit-mpe');
  }

  loadedOptionalF0InWorker.clear();
  loadingOptionalF0InWorker.clear();
  swiftF0Worker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
  attachWorkerErrorHandlers(swiftF0Worker, 'PitchF0', () => { swiftF0WorkerPending = 0; });
  swiftF0Worker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      swiftF0WorkerPending = Math.max(0, swiftF0WorkerPending - 1);
      return;
    }
    if (e.data.type === 'f0-model-ready') {
      log(`[PitchDetector] ${e.data.mode.toUpperCase()} ready (${e.data.provider}).`);
      return;
    }
    if (e.data.type === 'f0-model-error') {
      log(`[PitchDetector] Failed to initialize ${e.data.mode}: ${e.data.error}`);
      loadedOptionalF0InWorker.delete(e.data.mode);
      loadingOptionalF0InWorker.delete(e.data.mode);
      if (activeF0Mode === e.data.mode) {
        activeF0Mode = 'swift-f0';
        if (f0ModeSelect) f0ModeSelect.value = 'swift-f0';
        applyF0ModeToRuntime();
      }
      return;
    }
    if (!isMasterGraphActive || !isF0SwiftActive()) return;
    if (waterfallVisualizer && e.data.type === 'swift-f0-frame' && activeF0Mode === 'swift-f0') {
      perfHud.measure('pitch.swiftf0.frame', () => {
        waterfallVisualizer.handleSwiftF0Frame(e.data.frame);
      });
    } else if (waterfallVisualizer && e.data.type === 'fcpe-frame' && activeF0Mode === 'fcpe') {
      perfHud.measure('pitch.fcpe.frame', () => {
        waterfallVisualizer.handleFcpeFrame(e.data.frame);
      });
    } else if (waterfallVisualizer && e.data.type === 'rmvpe-frame' && activeF0Mode === 'rmvpe') {
      perfHud.measure('pitch.rmvpe.frame', () => {
        waterfallVisualizer.handleRmvpeFrame(e.data.frame);
      });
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

  beatWorker = new Worker(new URL('./beat-worker.js', import.meta.url), { type: 'module' });
  attachWorkerErrorHandlers(beatWorker, 'BeatDetector', () => { beatWorkerPending = 0; });
  beatWorker.onmessage = (e) => {
    if (e.data.type === 'audio-ack') {
      beatWorkerPending = Math.max(0, beatWorkerPending - 1);
      return;
    }
    if (e.data.type === 'beat-status') {
      const currentBeatMode = beatModeSelect ? beatModeSelect.value : 'live-zero';
      if (e.data.status?.mode && e.data.status.mode !== currentBeatMode) return;
      if (waterfallVisualizer) waterfallVisualizer.handleBeatStatus(e.data.status);
      updateBeatsBpmBadge();
      if (e.data.status?.status === 'model-missing' || e.data.status?.status === 'error') {
        log(`[BeatDetector] ${e.data.status.mode}: ${e.data.status.detail || e.data.status.status}`);
      }
      return;
    }
    if (!isMasterGraphActive || (toggleBeatsCb && !toggleBeatsCb.checked)) return;
    if (waterfallVisualizer && e.data.type === 'drum-onset') {
      perfHud.measure('beat.onset', () => {
        waterfallVisualizer.handleDrumOnset(e.data.event);
      });
    } else if (waterfallVisualizer && e.data.type === 'beat-tick') {
      const currentBeatMode = beatModeSelect ? beatModeSelect.value : 'live-zero';
      if (e.data.event?.mode && e.data.event.mode !== currentBeatMode) return;
      const nowMs = performance.now();
      lastBeatBlinkMs = nowMs;
      if (e.data.event?.isDownbeat) {
        lastDownbeatBlinkMs = nowMs;
      }
      recordMeasureBeat(nowMs, e.data.event);
      notifyBrandLogoBeat(nowMs);
      if (orientationVisualizer) {
        const isBeatOne = Boolean(e.data.event?.isDownbeat) || measurePhaseState.beatInMeasure === 0;
        orientationVisualizer.handleBeatTick(nowMs, isBeatOne);
      }
      if (demoControls.isLightsEnabled) {
        applyDualSenseLights(lastEnergySample);
      }
      perfHud.measure('beat.tick', () => {
        waterfallVisualizer.handleBeatTick(e.data.event);
      });
      updateBeatsBpmBadge();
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
    if (enabled) {
      ensureNoteWorker(mode);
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

  const applyFftSize = (rawSize) => {
    const size = parseInt(String(rawSize), 10);
    if (!VALID_FFT_SIZES.has(size)) return;
    demoControls.fftSize = size;
    if (fftSizeSelect && fftSizeSelect.value !== String(size)) {
      fftSizeSelect.value = String(size);
    }
    if (analyserNode) {
      analyserNode.fftSize = size;
      dataArray = new Uint8Array(analyserNode.frequencyBinCount);
      if (waterfallVisualizer) {
        waterfallVisualizer.dataArray = dataArray;
      }
    }
  };

  if (toggleFftCb) {
    toggleFftCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showFft = e.target.checked;
      saveSettings();
    });
  }
  if (fftSizeSelect) {
    applyFftSize(demoControls.fftSize);
    fftSizeSelect.addEventListener('change', (e) => {
      applyFftSize(e.target.value);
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
      window.activeMediaStream.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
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

      // Register ended listener immediately so stopping tab share mid-startup cleans up cleanly
      audioTracks[0].onended = () => {
        log("[Audio] System audio stream stopped by user.");
        stopCaptureSystemAudio();
      };

      log("[Audio] System audio stream captured successfully.");
      updateUiState();

      const started = await startAudioStream();
      if (!started || window.activeMediaStream !== stream || audioTracks[0].readyState === 'ended') {
        await stopCaptureSystemAudio();
        return;
      }
      haptics.trigger('toggleOn');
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
  isCreateHeld = false;
  captureBallPhysics.lastFeedMs = 0;
  captureBallPhysics.lastStickMs = 0;
  resetCaptureBallTouchState();
  capturePlayPhysics.lastFeedMs = 0;
  capturePlayPhysics.lastStickMs = 0;
  resetCapturePlayTouchState();
  syncCapturePlayLoop();
  pianoSynth.stopAll();
  ocarinaSynth.stopAll();
  drumSynth.stopAll();
  resetDrumTriggerState();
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
  if (key === 'buttonCreate') {
    isCreateHeld = true;
    return;
  }
  if (key === 'buttonMute') {
    toggleControllerMute();
    return;
  }
  if (!(key in OOT_3D_OCARINA_BUTTONS)) return;
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
  if (isCreateHeld) {
    if (activePianoMidi !== null) {
      ocarinaButtonMap[key] = activePianoMidi;
      haptics.trigger('select');
      log(`Ocarina ${OCARINA_BUTTON_LABELS[key] || key} remapped to ${midiToNoteName(activePianoMidi)}`);
    } else {
      ocarinaButtonMap[key] = OOT_3D_OCARINA_BUTTONS[key];
      haptics.trigger('toggleOff');
      log(`Ocarina ${OCARINA_BUTTON_LABELS[key] || key} reset to ${midiToNoteName(ocarinaButtonMap[key])}`);
    }
    saveSettings();
    ocarinaSynth.pressNote(key, ocarinaButtonMap[key], { recordForSongs: false });
    return;
  }
  ocarinaSynth.pressNote(key, ocarinaButtonMap[key]);
});

dualsense.addEventListener('keyup', (e) => {
  const key = e.detail?.key;
  if (key === 'buttonCreate') {
    isCreateHeld = false;
    return;
  }
  if (!key || !(key in OOT_3D_OCARINA_BUTTONS)) return;
  ocarinaSynth.releaseNote(key);
});

window.addEventListener('blur', () => {
  isWindowBlurred = true;
  isCreateHeld = false;
  ocarinaSynth.stopAll();
  resetDrumTriggerState();
});
window.addEventListener('focus', () => {
  isWindowBlurred = false;
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    isCreateHeld = false;
    ocarinaSynth.stopAll();
    resetDrumTriggerState();
  } else {
    isWindowBlurred = !document.hasFocus();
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

const TRI_EMPTY_FILL = 'rgba(148, 163, 184, 0.17)';
const TRI_EMPTY_STROKE = 'rgba(148, 163, 184, 0.06)';
const TRI_CONTROL_ROW_H = 12.0;
const TRI_ADJACENT_GAP_PX = 0.88; // unified Euclidean gap between adjacent tessellated triangles

function drawInsetEquilateralTri(ctx, x0, y0, x1, y1, x2, y2, shrink, fillStyle, strokeStyle, lineWidth = 0.5) {
  const cx = (x0 + x1 + x2) / 3;
  const cy = (y0 + y1 + y2) / 3;
  ctx.beginPath();
  ctx.moveTo(cx + (x0 - cx) * shrink, cy + (y0 - cy) * shrink);
  ctx.lineTo(cx + (x1 - cx) * shrink, cy + (y1 - cy) * shrink);
  ctx.lineTo(cx + (x2 - cx) * shrink, cy + (y2 - cy) * shrink);
  ctx.closePath();
  if (fillStyle) {
    ctx.fillStyle = fillStyle;
    ctx.fill();
  }
  if (strokeStyle) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function getHexTriCols(usableW, targetHalfW, minCols = 7) {
  let n = Math.max(minCols, Math.round(usableW / Math.max(1, targetHalfW)) - 1);
  if (n % 2 === 0) n += 1;
  return n;
}

const audioTargetAnim = {
  phase: 0, // even = speaker (left), odd = headset (right); always advances +1 counterclockwise
  startPhase: 0,
  targetPhase: 0,
  startTime: 0,
  durationMs: 320,
  rafId: null,
};

function drawAudioTargetMosaic() {
  const prep = prepareCanvas2D(audioTargetCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  // Uniform Euclidean perpendicular inset on all 6 walls (top/bottom = d, 60° diagonals = d => dxTip = d * 2 / sqrt(3))
  const rowH = Math.max(4, Math.min(TRI_CONTROL_ROW_H, (height - 4) * 0.5));
  const euclidInset = Math.max(2.0, (height - rowH * 2) * 0.5);
  const padX = euclidInset * (2 / Math.sqrt(3));
  const innerW = Math.max(12, width - padX * 2);
  const nCols = getHexTriCols(innerW, rowH / Math.sqrt(3), 9);
  const halfW = innerW / (nCols + 1);
  const cy = height * 0.5;
  const shrink = 1 - (1.5 * TRI_ADJACENT_GAP_PX) / rowH;

  const enabled = !soundTile || soundTile.classList.contains('is-enabled');
  const litUp = enabled ? [56, 189, 248] : [116, 132, 154];
  const litDown = enabled ? [28, 146, 212] : [86, 100, 122];

  // Counterclockwise ring of 2 * nCols triangles:
  //   bottom row (r = 1): left -> right (0 .. nCols - 1)
  //   top row    (r = 0): right -> left (nCols .. 2 * nCols - 1)
  const totalTris = nCols * 2;
  const speakerStart = totalTris - Math.floor(nCols / 2);
  const winStart = ((speakerStart + audioTargetAnim.phase * nCols) % totalTris + totalTris) % totalTris;
  const isAnimating = audioTargetAnim.rafId !== null;
  const leadPos = (winStart + nCols - 0.5) % totalTris;

  for (let c = 0; c < nCols; c++) {
    const xBase = padX + c * halfW;
    const even = (c & 1) === 0;
    for (let r = 0; r < 2; r++) {
      const order = r === 1 ? c : (totalTris - 1 - c);
      const pointsUp = even ? (r === 0) : (r === 1);
      const yTop = r === 0 ? cy - rowH : cy;
      const yBot = r === 0 ? cy : cy + rowH;

      let x0, y0, x1, y1, x2, y2;
      if (pointsUp) {
        x0 = xBase + halfW; y0 = yTop;
        x1 = xBase + halfW * 2; y1 = yBot;
        x2 = xBase; y2 = yBot;
      } else {
        x0 = xBase; y0 = yTop;
        x1 = xBase + halfW * 2; y1 = yTop;
        x2 = xBase + halfW; y2 = yBot;
      }

      // Always draw recessed empty triangle slot first
      drawInsetEquilateralTri(ctx, x0, y0, x1, y1, x2, y2, shrink, TRI_EMPTY_FILL, TRI_EMPTY_STROKE, 0.35);

      // Circular overlap of [order, order + 1) with counterclockwise sliding arc [winStart, winStart + nCols)
      let fillFrac = 0;
      for (let k = -1; k <= 1; k++) {
        const a0 = winStart + k * totalTris;
        const a1 = a0 + nCols;
        const ov = Math.min(order + 1, a1) - Math.max(order, a0);
        if (ov > 0) fillFrac += ov;
      }
      fillFrac = Math.max(0, Math.min(1, fillFrac));

      if (fillFrac > 0.01) {
        const baseRgb = pointsUp ? litUp : litDown;
        let sparkle = 0;
        if (isAnimating && enabled) {
          let dist = Math.abs(order - leadPos);
          if (dist > totalTris * 0.5) dist = totalTris - dist;
          if (dist < 1.8) sparkle = (1 - dist / 1.8) * 0.65;
        }
        const rr = Math.round(baseRgb[0] + (255 - baseRgb[0]) * sparkle);
        const gg = Math.round(baseRgb[1] + (255 - baseRgb[1]) * sparkle);
        const bb = Math.round(baseRgb[2] + (255 - baseRgb[2]) * sparkle);
        const alpha = (enabled ? 0.90 : 0.68) * fillFrac;
        const strokeStyle = sparkle > 0.02
          ? `rgba(255, 255, 255, ${(sparkle * 0.45 * fillFrac).toFixed(3)})`
          : null;
        drawInsetEquilateralTri(
          ctx, x0, y0, x1, y1, x2, y2, shrink,
          `rgba(${rr}, ${gg}, ${bb}, ${alpha.toFixed(3)})`,
          strokeStyle,
          0.4
        );
      }
    }
  }

  ctx.restore();
}

function stepAudioTargetAnim(now) {
  const t = Math.max(0, Math.min(1, (now - audioTargetAnim.startTime) / audioTargetAnim.durationMs));
  const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  audioTargetAnim.phase =
    audioTargetAnim.startPhase + (audioTargetAnim.targetPhase - audioTargetAnim.startPhase) * eased;
  drawAudioTargetMosaic();
  if (t < 1) {
    audioTargetAnim.rafId = requestAnimationFrame(stepAudioTargetAnim);
  } else {
    const settled = Math.round(audioTargetAnim.targetPhase) & 1;
    audioTargetAnim.phase = settled;
    audioTargetAnim.startPhase = settled;
    audioTargetAnim.targetPhase = settled;
    audioTargetAnim.rafId = null;
    drawAudioTargetMosaic();
  }
}

function updateAudioTargetButtons(target, { animate = true } = {}) {
  const isHeadset = target === 'headset';
  if (audioTargetSpeakerBtn) {
    audioTargetSpeakerBtn.classList.toggle('is-active', !isHeadset);
  }
  if (audioTargetHeadsetBtn) {
    audioTargetHeadsetBtn.classList.toggle('is-active', isHeadset);
  }
  if (audioTargetRadio) {
    audioTargetRadio.setAttribute('aria-label', `Audio output target: ${isHeadset ? 'Headset' : 'Speaker'}`);
  }
  const wantParity = isHeadset ? 1 : 0;
  if (!animate) {
    if (audioTargetAnim.rafId !== null) {
      cancelAnimationFrame(audioTargetAnim.rafId);
      audioTargetAnim.rafId = null;
    }
    audioTargetAnim.phase = wantParity;
    audioTargetAnim.startPhase = wantParity;
    audioTargetAnim.targetPhase = wantParity;
    drawAudioTargetMosaic();
  } else if ((Math.round(audioTargetAnim.targetPhase) & 1) !== wantParity) {
    audioTargetAnim.startPhase = audioTargetAnim.phase;
    audioTargetAnim.targetPhase = Math.round(audioTargetAnim.targetPhase) + 1;
    audioTargetAnim.startTime = performance.now();
    if (audioTargetAnim.rafId === null) {
      audioTargetAnim.rafId = requestAnimationFrame(stepAudioTargetAnim);
    }
  }
}

/** @type {WeakMap<HTMLInputElement, boolean>} */
const triSliderHoverState = new WeakMap();

function getSliderCanvasForInput(input) {
  if (input === volumeSlider) return volumeSliderCanvas;
  if (input === hapticAmpSlider) return hapticAmpSliderCanvas;
  return null;
}

function drawTriSlider(input) {
  if (!(input instanceof HTMLInputElement)) return;
  const canvas = getSliderCanvasForInput(input);
  const prep = prepareCanvas2D(canvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  const min = parseFloat(input.min || '0');
  const max = parseFloat(input.max || '100');
  const val = parseFloat(input.value || String(min));
  const pct = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;

  const isVolume = input === volumeSlider;
  const tile = isVolume ? soundTile : hapticsTile;
  const enabled = !tile || tile.classList.contains('is-enabled');
  const hovered =
    (Boolean(triSliderHoverState.get(input)) && !document.documentElement.classList.contains('ds-gamepad-active')) ||
    input.classList.contains('ds-hover') ||
    document.activeElement === input;

  const cy = height * 0.5;
  const invSin60 = 2 / Math.sqrt(3); // converts perpendicular Euclidean inset -> horizontal shift on 60° diagonal walls
  // Concentric Euclidean inset #1: outer 32px hex pill -> recessed slider tray (2.0px perpendicular on all outer walls)
  const dTray = Math.min(2.0, Math.max(1.0, (height - TRI_CONTROL_ROW_H * 2) * 0.25));
  const trayHalfH = Math.max(6, cy - dTray);
  const trayCapW = trayHalfH / Math.sqrt(3);
  const trayLeftX = dTray * invSin60;
  const trayRightX = Math.max(trayLeftX + trayCapW * 2 + 8, width - 1.0);
  const yTopTray = cy - trayHalfH;
  const yBotTray = cy + trayHalfH;

  // Concentric Euclidean inset #2: recessed slider tray -> triangle mosaic (consistent 2.0px perpendicular on all 6 tray walls)
  const rowH = Math.min(TRI_CONTROL_ROW_H, Math.max(4, trayHalfH - dTray));
  const dInTray = Math.max(1.0, trayHalfH - rowH);
  const triInsetX = dInTray * invSin60;
  const triLeftX = trayLeftX + triInsetX;
  const triRightX = Math.max(triLeftX + 12, trayRightX - triInsetX);
  const innerW = triRightX - triLeftX;
  const nCols = getHexTriCols(innerW, rowH / Math.sqrt(3), 7);
  const halfW = innerW / (nCols + 1);
  const shrink = 1 - (1.5 * TRI_ADJACENT_GAP_PX) / rowH;

  // Recessed 120°-capped hexagonal slider tray inset evenly inside the outer pill
  ctx.beginPath();
  ctx.moveTo(trayLeftX + trayCapW, yTopTray);
  ctx.lineTo(trayRightX - trayCapW, yTopTray);
  ctx.lineTo(trayRightX, cy);
  ctx.lineTo(trayRightX - trayCapW, yBotTray);
  ctx.lineTo(trayLeftX + trayCapW, yBotTray);
  ctx.lineTo(trayLeftX, cy);
  ctx.closePath();
  ctx.fillStyle = 'rgba(148, 163, 184, 0.05)';
  ctx.fill();
  ctx.strokeStyle = hovered ? 'rgba(148, 163, 184, 0.3)' : 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 0.8;
  ctx.stroke();

  // Handle center spans from column 0 center (left 120° cap) to column nCols-1 center (right 120° cap)
  const hx = triLeftX + halfW + pct * Math.max(0, innerW - halfW * 2);

  const litUp = !enabled
    ? 'rgba(120, 136, 158, 0.78)'
    : isVolume
      ? 'rgba(68, 198, 252, 0.92)'
      : 'rgba(244, 96, 172, 0.92)';
  const litDown = !enabled
    ? 'rgba(92, 106, 128, 0.78)'
    : isVolume
      ? 'rgba(38, 164, 224, 0.9)'
      : 'rgba(212, 58, 136, 0.9)';
  const litStroke = null;
  const emptyUp = 'rgba(148, 163, 184, 0.17)';
  const emptyDown = 'rgba(148, 163, 184, 0.13)';
  const emptyStroke = TRI_EMPTY_STROKE;

  // Pass 1: draw all empty triangle slots inset evenly inside the slider tray
  for (let c = 0; c < nCols; c++) {
    const xBase = triLeftX + c * halfW;
    const even = (c & 1) === 0;
    for (let r = 0; r < 2; r++) {
      const pointsUp = even ? (r === 0) : (r === 1);
      const yTop = r === 0 ? cy - rowH : cy;
      const yBot = r === 0 ? cy : cy + rowH;

      let x0, y0, x1, y1, x2, y2;
      if (pointsUp) {
        x0 = xBase + halfW; y0 = yTop;
        x1 = xBase + halfW * 2; y1 = yBot;
        x2 = xBase; y2 = yBot;
      } else {
        x0 = xBase; y0 = yTop;
        x1 = xBase + halfW * 2; y1 = yTop;
        x2 = xBase + halfW; y2 = yBot;
      }
      drawInsetEquilateralTri(ctx, x0, y0, x1, y1, x2, y2, shrink, pointsUp ? emptyUp : emptyDown, emptyStroke, 0.35);
    }
  }

  // Pass 2: fill all triangles up to the handle centerline `hx` (including partial triangles tucked under the handle)
  if (hx > triLeftX + 0.5) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, hx, height);
    ctx.clip();
    for (let c = 0; c < nCols; c++) {
      const xBase = triLeftX + c * halfW;
      if (xBase >= hx) break;
      const even = (c & 1) === 0;
      for (let r = 0; r < 2; r++) {
        const pointsUp = even ? (r === 0) : (r === 1);
        const yTop = r === 0 ? cy - rowH : cy;
        const yBot = r === 0 ? cy : cy + rowH;

        let x0, y0, x1, y1, x2, y2;
        if (pointsUp) {
          x0 = xBase + halfW; y0 = yTop;
          x1 = xBase + halfW * 2; y1 = yBot;
          x2 = xBase; y2 = yBot;
        } else {
          x0 = xBase; y0 = yTop;
          x1 = xBase + halfW * 2; y1 = yTop;
          x2 = xBase + halfW; y2 = yBot;
        }
        drawInsetEquilateralTri(ctx, x0, y0, x1, y1, x2, y2, shrink, pointsUp ? litUp : litDown, litStroke, 0.35);
      }
    }
    ctx.restore();
  }

  // Stacked equilateral-triangle diamond handle (▲ over ▼) nestled into the 120° lattice & tray caps
  const handleH = Math.min(trayHalfH - 1.0, rowH * (hovered ? 1.04 : 0.98));
  const handleW = handleH / Math.sqrt(3);
  const handleTopFill = !enabled
    ? '#cbd5e1'
    : isVolume
      ? (hovered ? '#e0f2fe' : '#bae6fd')
      : (hovered ? '#fce7f3' : '#f9a8d4');
  const handleBotFill = !enabled
    ? '#64748b'
    : isVolume
      ? '#0ea5e9'
      : '#db2777';

  ctx.save();
  if (hovered && enabled) {
    ctx.shadowColor = isVolume ? '#38bdf8' : '#ec4899';
    ctx.shadowBlur = 7;
  }

  // Upper triangle (▲)
  ctx.beginPath();
  ctx.moveTo(hx, cy - handleH);
  ctx.lineTo(hx + handleW, cy);
  ctx.lineTo(hx - handleW, cy);
  ctx.closePath();
  ctx.fillStyle = handleTopFill;
  ctx.fill();

  // Lower triangle (▼)
  ctx.beginPath();
  ctx.moveTo(hx - handleW, cy);
  ctx.lineTo(hx + handleW, cy);
  ctx.lineTo(hx, cy + handleH);
  ctx.closePath();
  ctx.fillStyle = handleBotFill;
  ctx.fill();

  // Horizontal base seam between the two stacked triangles
  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.58)';
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  ctx.moveTo(hx - handleW + 0.8, cy);
  ctx.lineTo(hx + handleW - 0.8, cy);
  ctx.stroke();

  // Crisp outer diamond rim
  ctx.beginPath();
  ctx.moveTo(hx, cy - handleH);
  ctx.lineTo(hx + handleW, cy);
  ctx.lineTo(hx, cy + handleH);
  ctx.lineTo(hx - handleW, cy);
  ctx.closePath();
  ctx.strokeStyle = hovered ? '#ffffff' : 'rgba(248, 250, 252, 0.9)';
  ctx.lineWidth = hovered ? 1.35 : 1.1;
  ctx.stroke();
  ctx.restore();

  ctx.restore();
}

function redrawAllTriControls() {
  drawAudioTargetMosaic();
  drawTriSlider(volumeSlider);
  drawTriSlider(hapticAmpSlider);
  if (!isAudioStreaming && !isCapturing) {
    drawCapturePlayButton(performance.now());
  }
}

function initTriControlObservers() {
  const sliders = [volumeSlider, hapticAmpSlider].filter((el) => el instanceof HTMLInputElement);
  for (const slider of sliders) {
    slider.addEventListener('pointerenter', () => {
      triSliderHoverState.set(slider, true);
      drawTriSlider(slider);
    });
    slider.addEventListener('pointerleave', () => {
      triSliderHoverState.set(slider, false);
      drawTriSlider(slider);
    });
    slider.addEventListener('focus', () => drawTriSlider(slider));
    slider.addEventListener('blur', () => drawTriSlider(slider));
    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(() => drawTriSlider(slider));
      mo.observe(slider, { attributes: true, attributeFilter: ['class'] });
    }
  }
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      redrawAllTriControls();
      drawFilterResponse();
    });
    if (audioTargetCanvas) ro.observe(audioTargetCanvas);
    if (volumeSliderCanvas) ro.observe(volumeSliderCanvas);
    if (hapticAmpSliderCanvas) ro.observe(hapticAmpSliderCanvas);
    if (captureMeterCanvas) ro.observe(captureMeterCanvas);
  }
  window.addEventListener('resize', redrawAllTriControls);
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
    updateDrumTriggers(axes);
    feedCaptureBallTouches(touches);
    feedCaptureBallSticks(axes);
    feedCaptureBallMotion(motion, motionBatch);
    feedCapturePlayTouches(touches);
    feedCapturePlaySticks(axes);
    feedCapturePlayMotion(motion, motionBatch);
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
    appContextMenu.style.left = '0px';
    appContextMenu.style.top = '0px';
    appContextMenu.hidden = false;
    const rect = appContextMenu.getBoundingClientRect();
    const mw = Math.ceil(rect.width) || 190;
    const mh = Math.ceil(rect.height) || 46;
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
  drawAudioTargetMosaic();
  drawTriSlider(volumeSlider);
  saveSettings();
}

function setHapticsOutputEnabled(enabled) {
  const next = Boolean(enabled);
  dualsense.setHapticsEnabled(next);
  toggleHapticBtn.setAttribute('aria-pressed', String(next));
  if (hapticsTile) hapticsTile.classList.toggle('is-enabled', next);
  drawFilterResponse();
  drawTriSlider(hapticAmpSlider);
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
  if (!demoControls.isLightsEnabled) {
    const offLights = { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
    recordLightsLaneSample(offLights);
    if (orientationVisualizer) {
      orientationVisualizer.updateLights(offLights);
    }
  } else if (dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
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
  drawTriSlider(input);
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
    const prev = demoControls.filterFrequency;
    const step = Math.max(5, Math.round(prev * (e.shiftKey ? 0.14 : 0.06)));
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

function selectAudioTarget(target, { haptic = false } = {}) {
  if (dualsense.controls.currentTarget === target) return;
  dualsense.setAudioTarget(target);
  updateAudioTargetButtons(target);
  if (haptic) haptics.trigger('select');
  log(`Audio target switched to: ${target.toUpperCase()}`);
}

if (audioTargetRadio) {
  audioTargetRadio.addEventListener("click", () => {
    const next = dualsense.controls.currentTarget === 'headset' ? 'speaker' : 'headset';
    selectAudioTarget(next, { haptic: true });
  });
  audioTargetRadio.addEventListener("keydown", (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectAudioTarget('speaker', { haptic: true });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectAudioTarget('headset', { haptic: true });
    }
  });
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
      isHapticsEnabled: Boolean(dualsense.controls.isHapticsEnabled),
      hapticGain: Math.max(0, Math.min(100, parseInt(hapticAmpSlider?.value || '50', 10) || 0)),
      filterFrequency: demoControls.filterFrequency,
      isLightsEnabled: Boolean(demoControls.isLightsEnabled),
      showFft: toggleFftCb ? Boolean(toggleFftCb.checked) : true,
      fftSize: demoControls.fftSize,
      showBeats: toggleBeatsCb ? Boolean(toggleBeatsCb.checked) : true,
      beatMode: beatModeSelect ? beatModeSelect.value : 'live-zero',
      showNotes: toggleNotesCb ? Boolean(toggleNotesCb.checked) : true,
      noteMode: noteModeSelect ? noteModeSelect.value : 'jit-mpe',
      showF0: toggleF0Cb ? Boolean(toggleF0Cb.checked) : true,
      f0Mode: activeF0Mode,
      perfHudEnabled: Boolean(perfHud.enabled),
      ocarinaButtonMap: { ...ocarinaButtonMap },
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
    if (typeof saved.fftSize === 'number' && VALID_FFT_SIZES.has(saved.fftSize)) {
      demoControls.fftSize = saved.fftSize;
      if (fftSizeSelect) fftSizeSelect.value = String(saved.fftSize);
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
    if (saved.ocarinaButtonMap && typeof saved.ocarinaButtonMap === 'object') {
      for (const btnKey of Object.keys(OOT_3D_OCARINA_BUTTONS)) {
        const midi = saved.ocarinaButtonMap[btnKey];
        if (typeof midi === 'number' && Number.isInteger(midi) && midi >= 21 && midi <= 108) {
          ocarinaButtonMap[btnKey] = midi;
        }
      }
    }
  } finally {
    isRestoringSettings = false;
  }
}

async function init() {
  drawBrandLogo();
  initBatteryTriCells();
  initTriControlObservers();
  initNotificationsState();
  await loadAndApplySettings();
  syncRangeSliderFill(volumeSlider);
  syncRangeSliderFill(hapticAmpSlider);
  drawAudioTargetMosaic();
  drawFilterResponse();
  initWaterfallAndPitch();
  await dualsense.init();
  updateUiState();
  redrawAllTriControls();
}

init();
