import { DualSenseClient } from './dualsense-client.js';
import { DualSenseHapticsPolyfill } from './dualsense-haptics-polyfill.js';
import { DualSenseCursor } from './dualsense-cursor.js';
import { WaterfallVisualizer } from './waterfall-visualizer.js';
import { PianoSynth } from './piano-synth.js';
import { OcarinaSynth, OOT_3D_OCARINA_BUTTONS } from './ocarina-synth.js';
import { DrumSynth } from './drum-synth.js';
import { DualSenseOrientationVisualizer, quatToEulerDeg } from './orientation-visualizer.js';
import { PerfHud } from './perf-hud.js';
import {
  OPTIONAL_F0_MODELS,
  isModelCached,
  getCachedModelBuffer,
  downloadAndCacheModel,
  formatBytes,
} from './model-cache.js';
import {
  DEFAULT_COLORMAP_STOPS,
  sampleColormapStops,
  buildLogoColormapCatalog,
} from './colormaps.js';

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

// --- Full-Band Stereo MIR Tap AudioWorklet Processor ---
const mirTapWorkletCode = `
  class MirTapProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.left = new Float32Array(512);
      this.right = new Float32Array(512);
      this.pos = 0;
      this.active = true;
      this.port.onmessage = (e) => {
        if (e.data && e.data.action === 'stop') {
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
          this.left[this.pos] = ch0[i];
          this.right[this.pos] = ch1[i];
          this.pos++;
          if (this.pos >= 512) {
            const outL = this.left;
            const outR = this.right;
            this.left = new Float32Array(512);
            this.right = new Float32Array(512);
            this.pos = 0;
            this.port.postMessage({ left: outL, right: outR }, [outL.buffer, outR.buffer]);
          }
        }
      }
      return true;
    }
  }
  registerProcessor('mir-tap-processor', MirTapProcessor);
`;

const SAMPLE_RATE = 48000;
const log = console.log;

/**
 * Detect host OS platform for DualSense transport recommendations:
 * - Windows: Bluetooth recommended (Chrome on Windows ignores setSinkId() routing to USB DualSense)
 * - macOS:   USB recommended (macOS throttles high-rate Bluetooth HID output reports)
 * @returns {'windows' | 'macos' | 'linux' | 'other'}
 */
function detectHostPlatform() {
  if (typeof navigator === 'undefined') return 'other';
  const uaDataPlatform = /** @type {any} */ (navigator).userAgentData?.platform || '';
  const platform = `${uaDataPlatform} ${navigator.platform || ''} ${navigator.userAgent || ''}`;
  if (/win/i.test(platform)) return 'windows';
  if (/mac|darwin/i.test(platform)) return 'macos';
  if (/linux|cros/i.test(platform)) return 'linux';
  return 'other';
}

const HOST_PLATFORM = detectHostPlatform();
const RECOMMENDED_TRANSPORT =
  HOST_PLATFORM === 'windows' ? 'bluetooth' :
  HOST_PLATFORM === 'macos' ? 'usb' :
  null;

function getTransportMismatchInfo(transport) {
  if (HOST_PLATFORM === 'windows' && transport === 'usb') {
    return {
      title: 'USB Mode Detected on Windows',
      badge: 'USB · Windows',
      desc:
        'Chrome on Windows does not reliably route Web Audio (setSinkId) to the DualSense USB audio device, so audio and HD haptics may play on your PC speakers or cause loopback feedback. Bluetooth is recommended on Windows — it streams Opus audio and HD haptics directly over WebHID.',
      tip:
        'Your current permission is kept for now so the USB entry you just tried stays marked "Paired" in the browser picker. Click Choose Another Device and pick the other DualSense Wireless Controller entry (or unplug the USB cable first).',
    };
  }
  if (HOST_PLATFORM === 'macos' && transport === 'bluetooth') {
    return {
      title: 'Bluetooth Mode Detected on macOS',
      badge: 'Bluetooth · macOS',
      desc:
        'macOS throttles high-rate Bluetooth HID output reports, which causes Bluetooth audio and HD haptics to stutter or drop out. USB is recommended on macOS — it routes 4-channel audio and HD haptics cleanly over USB audio.',
      tip:
        'Plug your DualSense in via USB, then click Choose Another Device. Your current Bluetooth permission stays marked "Paired" in the picker so you can easily pick the other DualSense Wireless Controller entry.',
    };
  }
  return null;
}

const dualsense = new DualSenseClient({ preferredTransport: RECOMMENDED_TRANSPORT });

// On USB auto-connect before the first user gesture (e.g. page reload on macOS),
// wake/initialize the setSinkId AudioContext on the first pointer or key interaction.
function wakeUsbAudioOnGesture() {
  if (dualsense.transport !== 'usb') return;
  if (!dualsense.usbAudioInfo || dualsense._usbOutputContext?.state === 'suspended') {
    dualsense.ensureUsbAudioReady({ allowPermissionPrompt: true }).catch(() => {});
  }
}
window.addEventListener('pointerdown', wakeUsbAudioOnGesture, { passive: true });
window.addEventListener('keydown', wakeUsbAudioOnGesture, { passive: true });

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

// Daigasso! Band Brothers (Nintendo DS) performance mode:
//   D-pad (clockwise from Down): Down=C, Left=D, Up=E, Right=F
//   Face buttons (Y/B/A/X positions): Square=G, Cross=A, Circle=B, Triangle=High C
//   Octave & accidentals: L1=octave down, R1=octave up (C1..C7), L2=flat (b), R2=sharp (#)
const BAND_BROS_MIN_OCTAVE = 1; // C1..C2 (lowest full octave on 88-key piano)
const BAND_BROS_MAX_OCTAVE = 7; // C7..C8 (highest full octave on 88-key piano)
const BAND_BROS_DEFAULT_OCTAVE = 4; // C4..C5 (Middle C)
const BAND_BROS_BUTTONS = [
  { key: 'dpadDown',       offset: 0,  symbol: 'dpadDown',  color: 'rgba(226, 232, 240, 0.94)' },
  { key: 'dpadLeft',       offset: 2,  symbol: 'dpadLeft',  color: 'rgba(226, 232, 240, 0.94)' },
  { key: 'dpadUp',         offset: 4,  symbol: 'dpadUp',    color: 'rgba(226, 232, 240, 0.94)' },
  { key: 'dpadRight',      offset: 5,  symbol: 'dpadRight', color: 'rgba(226, 232, 240, 0.94)' },
  { key: 'buttonSquare',   offset: 7,  symbol: 'square',    color: 'rgba(244, 114, 182, 0.96)' },
  { key: 'buttonCross',    offset: 9,  symbol: 'cross',     color: 'rgba(96, 165, 250, 0.96)'  },
  { key: 'buttonCircle',   offset: 11, symbol: 'circle',    color: 'rgba(248, 113, 113, 0.96)' },
  { key: 'buttonTriangle', offset: 12, symbol: 'triangle',  color: 'rgba(52, 211, 153, 0.96)'  },
];
const BAND_BROS_BUTTON_BY_KEY = Object.fromEntries(BAND_BROS_BUTTONS.map((b) => [b.key, b]));
let isBandBrosMode = false;
let bandBrosOctave = BAND_BROS_DEFAULT_OCTAVE;
const bandBrosModifiers = {
  buttonL2: false, // -1 semitone (b)
  buttonR2: false, // +1 semitone (#)
};
/** @type {Map<string, number>} */
const bandBrosHeldNotes = new Map();

function getBandBrosBaseMidi() {
  return (bandBrosOctave + 1) * 12;
}

function getBandBrosAccidentalShift() {
  return (bandBrosModifiers.buttonR2 ? 1 : 0) - (bandBrosModifiers.buttonL2 ? 1 : 0);
}

function stepBandBrosOctave(delta) {
  const next = Math.max(BAND_BROS_MIN_OCTAVE, Math.min(BAND_BROS_MAX_OCTAVE, bandBrosOctave + delta));
  if (next === bandBrosOctave) return;
  bandBrosOctave = next;
  haptics.trigger('tick');
  updateBandBrosPianoGuide();
}

function updateBandBrosPianoGuide() {
  if (!waterfallVisualizer) return;
  if (!isBandBrosMode) {
    waterfallVisualizer.setPianoButtonGuide(null);
    return;
  }
  const baseMidi = getBandBrosBaseMidi();
  const accidental = getBandBrosAccidentalShift();
  const guide = new Map();
  for (const spec of BAND_BROS_BUTTONS) {
    const midi = baseMidi + spec.offset + accidental;
    if (midi >= 21 && midi <= 108) {
      guide.set(midi, { symbol: spec.symbol, color: spec.color });
    }
  }
  waterfallVisualizer.setPianoButtonGuide(guide);
}

function syncBandBrosPressedHighlights() {
  if (!waterfallVisualizer) return;
  waterfallVisualizer.setExtraPressedPianoMidis(bandBrosHeldNotes.values());
}

function releaseAllBandBrosNotes({ resetModifiers = false } = {}) {
  for (const midi of bandBrosHeldNotes.values()) {
    if (activePianoMidi !== midi) {
      pianoSynth.noteOff(midi);
    }
  }
  bandBrosHeldNotes.clear();
  if (resetModifiers) {
    bandBrosModifiers.buttonL2 = false;
    bandBrosModifiers.buttonR2 = false;
    if (isBandBrosMode) {
      updateBandBrosPianoGuide();
    }
  }
  syncBandBrosPressedHighlights();
}

function toggleBandBrosMode() {
  isBandBrosMode = !isBandBrosMode;
  if (isBandBrosMode) {
    isCreateHeld = false;
    bandBrosOctave = BAND_BROS_DEFAULT_OCTAVE;
    ocarinaSynth.stopAll();
    drumSynth.stopAll();
    resetDrumTriggerState();
    simulatedCursor.resetGamepadState();
    releaseAllBandBrosNotes({ resetModifiers: true });
    updateBandBrosPianoGuide();
    haptics.trigger('toggleOn');
    log("[Band Bros] Mode ON — ↓=C ←=D ↑=E →=F □=G ✕=A ○=B △=C' | L1/R1=octave L2=♭ R2=♯ (Options to exit)");
  } else {
    releaseAllBandBrosNotes({ resetModifiers: true });
    updateBandBrosPianoGuide();
    haptics.trigger('toggleOff');
    log('[Band Bros] Mode OFF');
  }
}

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
let isCapturePermissionPromptOpen = false;
let postCaptureFocusGrace = false;
let capturePermissionSettledAt = -1e9;

function isGamepadActiveForPage() {
  if (document.visibilityState !== 'visible') return false;
  if (isCapturePermissionPromptOpen) return false;
  if (document.hasFocus() && !isWindowBlurred) return true;
  if (postCaptureFocusGrace) return true;
  if (performance.now() - capturePermissionSettledAt <= 1500) {
    postCaptureFocusGrace = true;
    return true;
  }
  return false;
}

function isPageActiveForAudio() {
  return isGamepadActiveForPage();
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
const simulatedCursor = new DualSenseCursor({
  haptics,
  perfHud,
  isFocusActive: () => isGamepadActiveForPage(),
});
const registeredPitchContexts = new WeakSet();
let masterInput = null;
let captureBusInput = null;
let captureAudioPassthroughGain = null;
let suppressCapturedAudioOutput = false;
/** @type {string | null} */
let capturedDisplaySurface = null;
let isCapturePausedForFeedback = false;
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
let captureAnalyserNodeR = null;
let captureRawAnalyser = null;
let captureTimeData = null;
let captureTimeDataR = null;
let captureRawTimeData = null;
let captureRawFreqData = null;
let captureMeterNodes = [];

// Two-stage USB capture feedback loop guard (only active on system/screen capture, never tab capture):
//   Stage 1 watches raw captured audio (true linear FFT power + time-domain RMS/peak) for sustained
//           runaway saturation/climb, haptic-band fold-down ringing, or narrowband comb howl.
//   Stage 2 verifies causality via USB output mute-probe:
//           - Immediate cut on >15 dB collapse that stays collapsed through the full mute window.
//           - For moderate drops (feedback riding on top of playing music), requires TWO asynchronous
//             mute-drop + unmute-rebound cycles (260 ms then 340 ms) so rhythmic beats can't fool it.
const usbFeedbackGuard = {
  history: [],
  runawaySinceMs: 0,
  climbSinceMs: 0,
  lowRingSinceMs: 0,
  tonalSinceMs: 0,
  /** @type {'idle' | 'muting1' | 'rebound1' | 'muting2'} */
  phase: 'idle',
  probeReason: '',
  probeStartMs: 0,
  probePreRms: 0,
  probePreLowRms: 0,
  probeMinPostRms: Infinity,
  probeMinPostLowRms: Infinity,
  probeEndRmsSum: 0,
  probeEndLowSum: 0,
  probeEndCount: 0,
  probeCollapsedFrames: 0,
  reboundStartMs: 0,
  reboundMaxRms: 0,
  reboundMaxLowRms: 0,
  mute2StartMs: 0,
  mute2EndRmsSum: 0,
  mute2EndLowSum: 0,
  mute2EndCount: 0,
  probeSafetyTimer: null,
  cooldownUntilMs: 0,
  falseAlarms: 0,
  stopping: false,
};

function setUsbProbeMuted(muted) {
  const m = Boolean(muted);
  if (typeof dualsense.setUsbOutputMuted === 'function') {
    dualsense.setUsbOutputMuted(m);
  } else if (dualsense._usbOutputNode) {
    try {
      dualsense._usbOutputNode.port.postMessage({ action: 'set-probe-mute', muted: m });
    } catch {}
  }
  if (dualsense.hapticInput) {
    dualsense.hapticInput.gain.value = m ? 0.0 : 1.0;
  }
  if (dualsense.audioInput) {
    dualsense.audioInput.gain.value = m ? 0.0 : 1.0;
  }
}

function resetUsbFeedbackGuard({ unmute = true } = {}) {
  if (usbFeedbackGuard.probeSafetyTimer !== null) {
    clearTimeout(usbFeedbackGuard.probeSafetyTimer);
    usbFeedbackGuard.probeSafetyTimer = null;
  }
  const wasMuted = usbFeedbackGuard.phase === 'muting1' || usbFeedbackGuard.phase === 'muting2';
  usbFeedbackGuard.history.length = 0;
  usbFeedbackGuard.runawaySinceMs = 0;
  usbFeedbackGuard.climbSinceMs = 0;
  usbFeedbackGuard.lowRingSinceMs = 0;
  usbFeedbackGuard.tonalSinceMs = 0;
  usbFeedbackGuard.phase = 'idle';
  usbFeedbackGuard.probeReason = '';
  usbFeedbackGuard.probeStartMs = 0;
  usbFeedbackGuard.probePreRms = 0;
  usbFeedbackGuard.probePreLowRms = 0;
  usbFeedbackGuard.probeMinPostRms = Infinity;
  usbFeedbackGuard.probeMinPostLowRms = Infinity;
  usbFeedbackGuard.probeEndRmsSum = 0;
  usbFeedbackGuard.probeEndLowSum = 0;
  usbFeedbackGuard.probeEndCount = 0;
  usbFeedbackGuard.probeCollapsedFrames = 0;
  usbFeedbackGuard.reboundStartMs = 0;
  usbFeedbackGuard.reboundMaxRms = 0;
  usbFeedbackGuard.reboundMaxLowRms = 0;
  usbFeedbackGuard.mute2StartMs = 0;
  usbFeedbackGuard.mute2EndRmsSum = 0;
  usbFeedbackGuard.mute2EndLowSum = 0;
  usbFeedbackGuard.mute2EndCount = 0;
  usbFeedbackGuard.cooldownUntilMs = 0;
  usbFeedbackGuard.falseAlarms = 0;
  usbFeedbackGuard.stopping = false;
  if (unmute && wasMuted) {
    setUsbProbeMuted(false);
  }
}

function triggerUsbFeedbackCut(reason, detail) {
  if (usbFeedbackGuard.probeSafetyTimer !== null) {
    clearTimeout(usbFeedbackGuard.probeSafetyTimer);
    usbFeedbackGuard.probeSafetyTimer = null;
  }
  usbFeedbackGuard.stopping = true;
  usbFeedbackGuard.phase = 'idle';
  isCapturePausedForFeedback = true;
  setUsbProbeMuted(true);
  log(
    `[Audio] Feedback loop detected on USB capture (${reason}: ${detail}) — pausing audio stream while holding capture. ` +
    `Switch to Bluetooth to resume automatically, or re-capture a Chrome Tab.`
  );
  // Stop audio routing immediately to kill feedback, but keep window.activeMediaStream alive
  // so switching to Bluetooth resumes the existing capture seamlessly.
  stopAudioStream();
  setUsbProbeMuted(false);
  usbFeedbackGuard.stopping = false;
  haptics.trigger('toggleOff');
  showFeedbackWarningDialog();
}

function finishUsbFeedbackFalseAlarm(nowMs) {
  if (usbFeedbackGuard.probeSafetyTimer !== null) {
    clearTimeout(usbFeedbackGuard.probeSafetyTimer);
    usbFeedbackGuard.probeSafetyTimer = null;
  }
  const prevReason = usbFeedbackGuard.probeReason;
  const wasMuted = usbFeedbackGuard.phase === 'muting1' || usbFeedbackGuard.phase === 'muting2';
  usbFeedbackGuard.phase = 'idle';
  usbFeedbackGuard.probeReason = '';
  usbFeedbackGuard.runawaySinceMs = 0;
  usbFeedbackGuard.climbSinceMs = 0;
  usbFeedbackGuard.lowRingSinceMs = 0;
  usbFeedbackGuard.tonalSinceMs = 0;
  if (wasMuted) {
    setUsbProbeMuted(false);
  }
  usbFeedbackGuard.falseAlarms++;
  const backoffMs = prevReason === 'runaway'
    ? 5000
    : Math.min(25000, 8000 + usbFeedbackGuard.falseAlarms * 4000);
  usbFeedbackGuard.cooldownUntilMs = nowMs + backoffMs;
}

function armUsbProbeSafetyTimer(timeoutMs) {
  if (usbFeedbackGuard.probeSafetyTimer !== null) {
    clearTimeout(usbFeedbackGuard.probeSafetyTimer);
  }
  usbFeedbackGuard.probeSafetyTimer = setTimeout(() => {
    usbFeedbackGuard.probeSafetyTimer = null;
    if (usbFeedbackGuard.phase === 'muting1' || usbFeedbackGuard.phase === 'muting2') {
      stepUsbFeedbackGuard(performance.now());
      if (usbFeedbackGuard.phase === 'muting1' || usbFeedbackGuard.phase === 'muting2') {
        finishUsbFeedbackFalseAlarm(performance.now());
      }
    }
  }, timeoutMs);
}

function stepUsbFeedbackGuard(nowMs = performance.now()) {
  if (
    usbFeedbackGuard.stopping ||
    !isCapturing ||
    !isAudioStreaming ||
    dualsense.transport !== 'usb' ||
    capturedDisplaySurface === 'browser' ||
    !captureRawAnalyser ||
    !captureRawTimeData ||
    !captureRawFreqData
  ) {
    if (usbFeedbackGuard.phase !== 'idle') {
      resetUsbFeedbackGuard({ unmute: true });
    }
    return;
  }

  const soundOutActive = Boolean(
    dualsense.controls.isSoundEnabled &&
    dualsense.controls.currentVolume > 0 &&
    !suppressCapturedAudioOutput
  );
  const hapticsOutActive = Boolean(
    dualsense.controls.isHapticsEnabled &&
    dualsense.controls.currentHaptics > 0 &&
    dualsense.usbAudioInfo?.hapticsCapable
  );
  if (!soundOutActive && !hapticsOutActive) {
    if (usbFeedbackGuard.phase !== 'idle') {
      resetUsbFeedbackGuard({ unmute: true });
    }
    usbFeedbackGuard.runawaySinceMs = 0;
    usbFeedbackGuard.climbSinceMs = 0;
    usbFeedbackGuard.lowRingSinceMs = 0;
    usbFeedbackGuard.tonalSinceMs = 0;
    return;
  }

  captureRawAnalyser.getFloatTimeDomainData(captureRawTimeData);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < captureRawTimeData.length; i++) {
    const s = captureRawTimeData[i];
    sumSq += s * s;
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSq / captureRawTimeData.length);

  // Compute TRUE linear power from float dB spectrum (bin width = 48000 / 1024 = 46.875 Hz)
  captureRawAnalyser.getFloatFrequencyData(captureRawFreqData);
  let lowPower = 0;
  let highPower = 0;
  let allPower = 0;
  let maxBinPower = 0;
  let binCount = 0;
  for (let b = 1; b <= 120 && b < captureRawFreqData.length; b++) {
    const db = captureRawFreqData[b];
    const p = (Number.isFinite(db) && db > -110) ? Math.pow(10, db / 10) : 0;
    if (b <= 8) lowPower += p;         // ~47 - 375 Hz (haptic band)
    else if (b >= 10) highPower += p;  // ~468 - 5625 Hz (mids & highs)
    allPower += p;
    if (p > maxBinPower) maxBinPower = p;
    binCount++;
  }
  const lowRms = Math.sqrt(lowPower);
  const lowRatio = lowPower / (lowPower + highPower + 1e-12);
  const tonalPeakRatio = maxBinPower / ((allPower / Math.max(1, binCount)) + 1e-12);

  // Stage 2A: First mute-probe (260 ms)
  if (usbFeedbackGuard.phase === 'muting1') {
    const elapsed = nowMs - usbFeedbackGuard.probeStartMs;
    if (elapsed >= 75) {
      if (rms < usbFeedbackGuard.probeMinPostRms) usbFeedbackGuard.probeMinPostRms = rms;
      if (lowRms < usbFeedbackGuard.probeMinPostLowRms) usbFeedbackGuard.probeMinPostLowRms = lowRms;
      if (rms < usbFeedbackGuard.probePreRms * 0.18) {
        usbFeedbackGuard.probeCollapsedFrames++;
      } else {
        usbFeedbackGuard.probeCollapsedFrames = 0;
      }
    }
    if (elapsed >= 195) {
      usbFeedbackGuard.probeEndRmsSum += rms;
      usbFeedbackGuard.probeEndLowSum += lowRms;
      usbFeedbackGuard.probeEndCount++;
    }

    if (elapsed < 260) return;

    const endRms = usbFeedbackGuard.probeEndCount > 0 ? usbFeedbackGuard.probeEndRmsSum / usbFeedbackGuard.probeEndCount : rms;
    const endLowRms = usbFeedbackGuard.probeEndCount > 0 ? usbFeedbackGuard.probeEndLowSum / usbFeedbackGuard.probeEndCount : lowRms;
    const endRmsRatio = endRms / Math.max(1e-5, usbFeedbackGuard.probePreRms);
    const endLowRatio = usbFeedbackGuard.probePreLowRms > 1e-5
      ? (endLowRms / usbFeedbackGuard.probePreLowRms)
      : endRmsRatio;
    const dropDb = (-20 * Math.log10(Math.max(1e-4, Math.min(endRmsRatio, endLowRatio)))).toFixed(1);

    // Unambiguous >15 dB collapse that STAYS collapsed through the full mute window
    if (
      (endRmsRatio < 0.18 && usbFeedbackGuard.probeCollapsedFrames >= 3) ||
      (usbFeedbackGuard.probeReason === 'haptic-ringing' && endLowRatio < 0.16 && endRmsRatio < 0.30)
    ) {
      triggerUsbFeedbackCut(usbFeedbackGuard.probeReason, `capture collapsed ${dropDb} dB on output mute`);
      return;
    }

    // Moderate drop (e.g. feedback riding on top of playing music): require a second asynchronous
    // unmute-rebound + mute-drop cycle so rhythmic beats can never trigger a false cut.
    if (endRmsRatio < 0.52 || endLowRatio < 0.40) {
      usbFeedbackGuard.phase = 'rebound1';
      usbFeedbackGuard.reboundStartMs = nowMs;
      usbFeedbackGuard.reboundMaxRms = 0;
      usbFeedbackGuard.reboundMaxLowRms = 0;
      usbFeedbackGuard.probeMinPostRms = endRms;
      usbFeedbackGuard.probeMinPostLowRms = endLowRms;
      setUsbProbeMuted(false);
      return;
    }

    finishUsbFeedbackFalseAlarm(nowMs);
    return;
  }

  // Stage 2B: Rebound check (200 ms unmuted) -> if signal rebounds, launch asynchronous Mute #2 (340 ms)
  if (usbFeedbackGuard.phase === 'rebound1') {
    const elapsed = nowMs - usbFeedbackGuard.reboundStartMs;
    if (elapsed >= 60) {
      if (rms > usbFeedbackGuard.reboundMaxRms) usbFeedbackGuard.reboundMaxRms = rms;
      if (lowRms > usbFeedbackGuard.reboundMaxLowRms) usbFeedbackGuard.reboundMaxLowRms = lowRms;
    }
    if (elapsed < 200) return;

    const rmsRebounded = usbFeedbackGuard.reboundMaxRms > Math.max(0.025, usbFeedbackGuard.probeMinPostRms * 1.65);
    const lowRebounded =
      usbFeedbackGuard.probeMinPostLowRms > 1e-6 &&
      usbFeedbackGuard.reboundMaxLowRms > usbFeedbackGuard.probeMinPostLowRms * 1.8 &&
      usbFeedbackGuard.reboundMaxLowRms > usbFeedbackGuard.probePreLowRms * 0.65;

    if (rmsRebounded || lowRebounded) {
      usbFeedbackGuard.phase = 'muting2';
      usbFeedbackGuard.mute2StartMs = nowMs;
      usbFeedbackGuard.mute2EndRmsSum = 0;
      usbFeedbackGuard.mute2EndLowSum = 0;
      usbFeedbackGuard.mute2EndCount = 0;
      setUsbProbeMuted(true);
      armUsbProbeSafetyTimer(400);
      return;
    }

    finishUsbFeedbackFalseAlarm(nowMs);
    return;
  }

  // Stage 2C: Second mute-probe at a different duration (340 ms) to rule out periodic beat coincidence
  if (usbFeedbackGuard.phase === 'muting2') {
    const elapsed = nowMs - usbFeedbackGuard.mute2StartMs;
    if (elapsed >= 250) {
      usbFeedbackGuard.mute2EndRmsSum += rms;
      usbFeedbackGuard.mute2EndLowSum += lowRms;
      usbFeedbackGuard.mute2EndCount++;
    }
    if (elapsed < 340) return;

    const endRms2 = usbFeedbackGuard.mute2EndCount > 0 ? usbFeedbackGuard.mute2EndRmsSum / usbFeedbackGuard.mute2EndCount : rms;
    const endLowRms2 = usbFeedbackGuard.mute2EndCount > 0 ? usbFeedbackGuard.mute2EndLowSum / usbFeedbackGuard.mute2EndCount : lowRms;
    const rmsDrop2 = endRms2 / Math.max(1e-5, usbFeedbackGuard.reboundMaxRms);
    const lowDrop2 = usbFeedbackGuard.reboundMaxLowRms > 1e-5
      ? (endLowRms2 / usbFeedbackGuard.reboundMaxLowRms)
      : rmsDrop2;

    if (rmsDrop2 < 0.52 || lowDrop2 < 0.40) {
      triggerUsbFeedbackCut(
        usbFeedbackGuard.probeReason,
        `2x confirmed mute-drop/rebound lock (rms ${usbFeedbackGuard.reboundMaxRms.toFixed(3)} -> ${endRms2.toFixed(3)})`
      );
      return;
    }

    finishUsbFeedbackFalseAlarm(nowMs);
    return;
  }

  // Record ~550 ms history for multi-round-trip climb & pre-probe stability checks
  const hist = usbFeedbackGuard.history;
  hist.push({ t: nowMs, rms, peak, lowRms });
  while (hist.length > 2 && nowMs - hist[0].t > 560) {
    hist.shift();
  }

  if (nowMs < usbFeedbackGuard.cooldownUntilMs || rms < 0.018) {
    usbFeedbackGuard.runawaySinceMs = 0;
    usbFeedbackGuard.climbSinceMs = 0;
    usbFeedbackGuard.lowRingSinceMs = 0;
    usbFeedbackGuard.tonalSinceMs = 0;
    return;
  }

  // Reference levels from ~100 ms ago (stability) and ~340 ms ago (multi-cycle loopback climb)
  let earlier100Rms = 0;
  let earlier340Rms = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    const age = nowMs - hist[i].t;
    if (!earlier100Rms && age >= 95) earlier100Rms = hist[i].rms;
    if (!earlier340Rms && age >= 320) {
      earlier340Rms = hist[i].rms;
      break;
    }
  }
  const isSteadyOrRising = earlier100Rms <= 0 || rms >= earlier100Rms * 0.72;

  // Trigger A: Sustained runaway saturation or multi-cycle climb (longer than kick transients)
  if (peak >= 0.60 && rms >= 0.28) {
    if (!usbFeedbackGuard.runawaySinceMs) usbFeedbackGuard.runawaySinceMs = nowMs;
  } else {
    usbFeedbackGuard.runawaySinceMs = 0;
  }
  if (rms >= 0.18 && peak >= 0.42 && earlier340Rms >= 0.015 && rms >= earlier340Rms * 2.2) {
    if (!usbFeedbackGuard.climbSinceMs) usbFeedbackGuard.climbSinceMs = nowMs;
  } else {
    usbFeedbackGuard.climbSinceMs = 0;
  }

  // Trigger B: Sustained haptic-band fold-down ringing (true linear power < 375 Hz dominates)
  if (hapticsOutActive && rms >= 0.022 && lowRatio >= 0.90 && isSteadyOrRising) {
    if (!usbFeedbackGuard.lowRingSinceMs) usbFeedbackGuard.lowRingSinceMs = nowMs;
  } else {
    usbFeedbackGuard.lowRingSinceMs = 0;
  }

  // Trigger C: Sustained narrowband comb/howl ringing
  if (rms >= 0.025 && tonalPeakRatio >= 28 && isSteadyOrRising) {
    if (!usbFeedbackGuard.tonalSinceMs) usbFeedbackGuard.tonalSinceMs = nowMs;
  } else {
    usbFeedbackGuard.tonalSinceMs = 0;
  }

  let suspectReason = '';
  if (usbFeedbackGuard.runawaySinceMs && nowMs - usbFeedbackGuard.runawaySinceMs >= 300) {
    suspectReason = 'runaway';
  } else if (usbFeedbackGuard.climbSinceMs && nowMs - usbFeedbackGuard.climbSinceMs >= 180) {
    suspectReason = 'runaway';
  } else if (usbFeedbackGuard.lowRingSinceMs && nowMs - usbFeedbackGuard.lowRingSinceMs >= 550) {
    suspectReason = 'haptic-ringing';
  } else if (usbFeedbackGuard.tonalSinceMs && nowMs - usbFeedbackGuard.tonalSinceMs >= 450) {
    suspectReason = 'tonal-ringing';
  }
  if (!suspectReason) return;

  // Compute baseline pre-probe RMS & haptic-band RMS from last ~75 ms
  let preSum = 0;
  let preLowSum = 0;
  let preCount = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    if (nowMs - hist[i].t <= 80) {
      preSum += hist[i].rms;
      preLowSum += hist[i].lowRms;
      preCount++;
    } else {
      break;
    }
  }
  const preRms = Math.max(0.02, preCount > 0 ? preSum / preCount : rms);
  const preLowRms = preCount > 0 ? preLowSum / preCount : lowRms;

  usbFeedbackGuard.phase = 'muting1';
  usbFeedbackGuard.probeReason = suspectReason;
  usbFeedbackGuard.probeStartMs = nowMs;
  usbFeedbackGuard.probePreRms = preRms;
  usbFeedbackGuard.probePreLowRms = preLowRms;
  usbFeedbackGuard.probeMinPostRms = Infinity;
  usbFeedbackGuard.probeMinPostLowRms = Infinity;
  usbFeedbackGuard.probeEndRmsSum = 0;
  usbFeedbackGuard.probeEndLowSum = 0;
  usbFeedbackGuard.probeEndCount = 0;
  usbFeedbackGuard.probeCollapsedFrames = 0;
  setUsbProbeMuted(true);
  armUsbProbeSafetyTimer(320);
}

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
let beatBlinkOffTimer = null;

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
const lightsLaneExpandBtn = document.getElementById("lights-lane-expand-btn");
const lightsExpandOverlaySvg = document.getElementById("lights-expand-overlay-svg");
const lightsLaneCanvas = document.getElementById("lights-lane-canvas");
const hapticAmpSlider = document.getElementById("haptic-amp-slider");
const hapticAmpSliderCanvas = document.getElementById("haptic-amp-slider-canvas");
const hapticAmpVal = document.getElementById("haptic-amp-val");
const filterWidget = document.getElementById("filter-widget");
const filterFrequencyVal = document.getElementById("filter-frequency-val");
const filterResponseCanvas = document.getElementById("filter-response-canvas");

const brandLogoCanvas = document.getElementById("brand-logo-canvas");
const jitterPill = document.getElementById("jitter-pill");
const controllerIdBadge = document.getElementById("controller-id-badge");
const controllerIdTris = document.getElementById("controller-id-tris");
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

// --- MIR Analysis Panel Controls (Rows 3 & 4) ---
const toggleSpeechCb = document.getElementById("toggle-speech-cb");
const speechBadgeVal = document.getElementById("speech-badge-val");
const speechModeSelect = document.getElementById("speech-mode-select");
const mirSpeechCanvas = document.getElementById("mir-speech-canvas");

const toggleVocalsCb = document.getElementById("toggle-vocals-cb");
const vocalsBadgeVal = document.getElementById("vocals-badge-val");
const vocalsModeSelect = document.getElementById("vocals-mode-select");
const mirVocalsCanvas = document.getElementById("mir-vocals-canvas");

const toggleChordsCb = document.getElementById("toggle-chords-cb");
const chordsBadgeVal = document.getElementById("chords-badge-val");
const chordsModeSelect = document.getElementById("chords-mode-select");
const mirChordsCanvas = document.getElementById("mir-chords-canvas");

const toggleEventsCb = document.getElementById("toggle-events-cb");
const eventsBadgeVal = document.getElementById("events-badge-val");
const eventsModeSelect = document.getElementById("events-mode-select");
const mirEventsCanvas = document.getElementById("mir-events-canvas");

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

// Transport compatibility & feedback warning dialogs
const transportWarningDialog = document.getElementById("transport-warning-dialog");
const transportWarningTitle = document.getElementById("transport-warning-title");
const transportWarningBadge = document.getElementById("transport-warning-badge");
const transportWarningDesc = document.getElementById("transport-warning-desc");
const transportWarningTip = document.getElementById("transport-warning-tip");
const transportSameDeviceNote = document.getElementById("transport-same-device-note");
const transportRetryBtn = document.getElementById("transport-retry-btn");
const transportContinueBtn = document.getElementById("transport-continue-btn");
const transportDisconnectBtn = document.getElementById("transport-disconnect-btn");

const feedbackWarningDialog = document.getElementById("feedback-warning-dialog");
const feedbackWarningTip = document.getElementById("feedback-warning-tip");
const feedbackSameDeviceNote = document.getElementById("feedback-same-device-note");
const feedbackDismissBtn = document.getElementById("feedback-dismiss-btn");
const feedbackSwitchBtBtn = document.getElementById("feedback-switch-bt-btn");
const feedbackRetryBtn = document.getElementById("feedback-retry-btn");

function syncTransportWarningButtons() {
  if (!transportWarningDialog || transportWarningDialog.hidden) return;
  const connected = dualsense.isConnected;
  if (transportContinueBtn) transportContinueBtn.hidden = !connected;
  if (transportDisconnectBtn) transportDisconnectBtn.textContent = connected ? 'Disconnect' : 'Cancel';
}

function hideTransportWarningDialog() {
  if (transportWarningDialog) transportWarningDialog.hidden = true;
  if (transportSameDeviceNote) transportSameDeviceNote.hidden = true;
}

function showTransportWarningDialog(info) {
  if (!transportWarningDialog || !info) return;
  if (transportWarningTitle) transportWarningTitle.textContent = info.title;
  if (transportWarningBadge) transportWarningBadge.textContent = info.badge;
  if (transportWarningDesc) transportWarningDesc.textContent = info.desc;
  if (transportWarningTip) transportWarningTip.textContent = info.tip;
  if (transportSameDeviceNote) transportSameDeviceNote.hidden = true;
  transportWarningDialog.hidden = false;
  syncTransportWarningButtons();
  if (transportRetryBtn) transportRetryBtn.focus();
}

function hideFeedbackWarningDialog() {
  if (feedbackWarningDialog) feedbackWarningDialog.hidden = true;
  if (feedbackSameDeviceNote) feedbackSameDeviceNote.hidden = true;
}

async function dismissFeedbackWarningDialog() {
  hideFeedbackWarningDialog();
  if (isCapturePausedForFeedback) {
    isCapturePausedForFeedback = false;
    await stopCaptureSystemAudio();
  }
}

function showFeedbackWarningDialog() {
  if (!feedbackWarningDialog) return;
  const offerBtSwitch = HOST_PLATFORM === 'windows';
  if (feedbackWarningTip) {
    feedbackWarningTip.textContent = offerBtSwitch
      ? 'Tip: Click Switch to Bluetooth to keep your current screen capture — you can unplug the USB cable first (this prompt stays open), and capture will resume automatically as soon as Bluetooth connects.'
      : 'Tip: To use Entire Screen capture over USB, set your OS default sound output to your computer speakers or headphones instead of the DualSense, or pick a Chrome Tab instead.';
  }
  if (feedbackSameDeviceNote) feedbackSameDeviceNote.hidden = true;
  if (feedbackSwitchBtBtn) {
    feedbackSwitchBtBtn.hidden = !offerBtSwitch;
  }
  if (feedbackRetryBtn) {
    feedbackRetryBtn.classList.toggle('btn-warning-primary', !offerBtSwitch);
    feedbackRetryBtn.classList.toggle('btn-secondary', offerBtSwitch);
  }
  feedbackWarningDialog.hidden = false;
  if (offerBtSwitch && feedbackSwitchBtBtn) {
    feedbackSwitchBtBtn.focus();
  } else if (feedbackRetryBtn) {
    feedbackRetryBtn.focus();
  }
}

if (transportRetryBtn) {
  transportRetryBtn.addEventListener('click', async () => {
    if (transportSameDeviceNote) transportSameDeviceNote.hidden = true;
    // Keep the prompt open while granting permission so the user can pick another option if they cancel.
    const ok = await dualsense.connect();
    syncTransportWarningButtons();
    if (ok && dualsense.lastConnectWasSameDevice && transportSameDeviceNote) {
      transportSameDeviceNote.hidden = false;
    }
  });
}

if (transportContinueBtn) {
  transportContinueBtn.addEventListener('click', async () => {
    hideTransportWarningDialog();
    // User explicitly accepted this device; now revoke any other previously tried permissions.
    await dualsense.forgetOtherDevices();
  });
}

if (transportDisconnectBtn) {
  transportDisconnectBtn.addEventListener('click', async () => {
    hideTransportWarningDialog();
    if (dualsense.isConnected) {
      stopAudioStream();
      await dualsense.disconnect({ forget: true });
    } else {
      await dualsense.forgetOtherDevices(null);
    }
    updateUiState();
  });
}

if (feedbackDismissBtn) {
  feedbackDismissBtn.addEventListener('click', () => {
    dismissFeedbackWarningDialog();
  });
}

if (feedbackRetryBtn) {
  feedbackRetryBtn.addEventListener('click', () => {
    hideFeedbackWarningDialog();
    isCapturePausedForFeedback = false;
    // Drop the old Entire Screen capture synchronously before launching getDisplayMedia on this click gesture
    stopCaptureSystemAudio();
    toggleCaptureSystemAudio();
  });
}

if (feedbackSwitchBtBtn) {
  feedbackSwitchBtBtn.addEventListener('click', async () => {
    if (feedbackSameDeviceNote) feedbackSameDeviceNote.hidden = true;
    // Keep the prompt open while granting Bluetooth HID permission so the user can still choose
    // another option if they cancel or unplug USB first.
    const ok = await dualsense.connect();
    if (ok && (dualsense.lastConnectWasSameDevice || dualsense.transport === 'usb')) {
      if (feedbackSameDeviceNote) feedbackSameDeviceNote.hidden = false;
    }
  });
}

if (feedbackWarningDialog) {
  feedbackWarningDialog.addEventListener('click', (e) => {
    if (e.target === feedbackWarningDialog) dismissFeedbackWarningDialog();
  });
}

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (feedbackWarningDialog && !feedbackWarningDialog.hidden) {
    e.preventDefault();
    dismissFeedbackWarningDialog();
  } else if (transportWarningDialog && !transportWarningDialog.hidden) {
    e.preventDefault();
    hideTransportWarningDialog();
    if (dualsense.isConnected) {
      dualsense.forgetOtherDevices();
    } else {
      dualsense.forgetOtherDevices(null);
    }
  }
});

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
let mirWorker = null;
let mirWorkerPending = 0;
const MAX_PITCH_WORKER_PENDING = 8;
const MAX_MIR_WORKER_PENDING = 8;
let waterfallVisualizer = null;
let visualizerLoopId = null;

// --- MIR Analysis Live State & Mini-Visualizers ---
const MIR_PITCH_CLASSES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MIR_EVENTS_SLOT_COUNT = 6;
const MIR_EVENTS_SEEN_PROB = 0.08;
const MIR_EVENTS_ENTER_EMPTY_PROB = 0.10;
const MIR_EVENTS_ENTER_EVICT_PROB = 0.15;
const MIR_EVENTS_EVICT_HOLD_MS = 450;
const MIR_EVENTS_STALE_MS = 4500;
const MIR_EVENTS_MIN_DWELL_MS = 1800;

const mirStatus = { silero: 'idle', yamnet: 'idle', firered: 'idle' };
const mirVizState = {
  speechHist: new Float32Array(64),
  vocalsHist: new Float32Array(64),
  eventsSlots: new Array(MIR_EVENTS_SLOT_COUNT).fill(null),
  eventsCandidates: new Map(),
  eventsLastUpdateMs: 0,
  eventsLastMode: '',
  eventsBadgeLeader: null,
  latestFrame: null,
};

function isAnyMirPanelEnabled() {
  return Boolean(
    (toggleSpeechCb && toggleSpeechCb.checked) ||
    (toggleVocalsCb && toggleVocalsCb.checked) ||
    (toggleChordsCb && toggleChordsCb.checked) ||
    (toggleEventsCb && toggleEventsCb.checked)
  );
}

function getMirConfig() {
  return {
    speechEnabled: Boolean(toggleSpeechCb && toggleSpeechCb.checked),
    speechMode: speechModeSelect ? speechModeSelect.value : 'firered-speech',
    vocalsEnabled: Boolean(toggleVocalsCb && toggleVocalsCb.checked),
    vocalsMode: vocalsModeSelect ? vocalsModeSelect.value : 'firered-vocals',
    chordsEnabled: Boolean(toggleChordsCb && toggleChordsCb.checked),
    chordsMode: chordsModeSelect ? chordsModeSelect.value : 'chroma-hmm',
    eventsEnabled: Boolean(toggleEventsCb && toggleEventsCb.checked),
    eventsMode: eventsModeSelect ? eventsModeSelect.value : 'yamnet-all',
  };
}

function pushMirHistory(buf, value) {
  buf.copyWithin(0, 1);
  buf[buf.length - 1] = value;
}

function resetMirEventsSlots() {
  mirVizState.eventsSlots.fill(null);
  mirVizState.eventsCandidates.clear();
  mirVizState.eventsLastUpdateMs = 0;
  mirVizState.eventsBadgeLeader = null;
}

function updateMirEventsSlots(items, nowMs = performance.now()) {
  const mode = eventsModeSelect ? eventsModeSelect.value : 'yamnet-all';
  if (mirVizState.eventsLastMode && mirVizState.eventsLastMode !== mode) {
    resetMirEventsSlots();
  }
  mirVizState.eventsLastMode = mode;

  const dt = mirVizState.eventsLastUpdateMs > 0
    ? Math.max(0.01, Math.min(0.25, (nowMs - mirVizState.eventsLastUpdateMs) / 1000))
    : 0.05;
  mirVizState.eventsLastUpdateMs = nowMs;

  const incomingMap = new Map();
  if (Array.isArray(items)) {
    for (const item of items) {
      const name = String(item?.name ?? item?.label ?? '').trim();
      if (!name) continue;
      const prob = Math.max(0, Math.min(1, item?.prob ?? item?.score ?? 0));
      const prev = incomingMap.get(name) || 0;
      if (prob > prev) incomingMap.set(name, prob);
    }
  }

  const alphaAttack = 1 - Math.exp(-dt / 0.35);
  const alphaRelease = 1 - Math.exp(-dt / 1.10);
  const slots = mirVizState.eventsSlots;
  const slottedNames = new Set();

  // 1) Update probabilities & lastSeen timestamps for existing fixed slots, expiring stale items
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot) continue;
    const rawProb = incomingMap.get(slot.name) || 0;
    const alpha = rawProb > slot.prob ? alphaAttack : alphaRelease;
    slot.prob += (rawProb - slot.prob) * alpha;
    slot.rawProb = rawProb;
    if (rawProb >= MIR_EVENTS_SEEN_PROB) {
      slot.lastSeenMs = nowMs;
    }
    if (nowMs - slot.lastSeenMs >= MIR_EVENTS_STALE_MS && slot.prob < 0.06) {
      slots[i] = null;
      continue;
    }
    if (nowMs - slot.lastSeenMs >= MIR_EVENTS_STALE_MS * 1.45) {
      slots[i] = null;
      continue;
    }
    slottedNames.add(slot.name);
  }

  // 2) Maintain debounce candidates for unslotted items
  const candidates = mirVizState.eventsCandidates;
  for (const [name, cand] of candidates) {
    if (slottedNames.has(name) || nowMs - cand.lastSeenMs > 700) {
      candidates.delete(name);
    }
  }

  const incomingSorted = Array.from(incomingMap.entries()).sort((a, b) => b[1] - a[1]);

  for (const [name, rawProb] of incomingSorted) {
    if (slottedNames.has(name)) continue;
    if (rawProb < MIR_EVENTS_ENTER_EMPTY_PROB) continue;

    let cand = candidates.get(name);
    if (!cand) {
      cand = { firstSeenMs: nowMs, lastSeenMs: nowMs, prob: rawProb };
      candidates.set(name, cand);
    } else {
      cand.lastSeenMs = nowMs;
      cand.prob = cand.prob * 0.5 + rawProb * 0.5;
    }

    // Prefer claiming an empty slot immediately on first sighting
    const emptyIdx = slots.findIndex((s) => s === null);
    if (emptyIdx !== -1) {
      slots[emptyIdx] = {
        name,
        prob: rawProb * 0.7,
        rawProb,
        firstSeenMs: nowMs,
        lastSeenMs: nowMs,
      };
      slottedNames.add(name);
      candidates.delete(name);
      continue;
    }

    // All slots full: require strong/persisted newcomer before evicting the least-recently-seen slot
    const heldEnough = nowMs - cand.firstSeenMs >= MIR_EVENTS_EVICT_HOLD_MS || rawProb >= 0.35;
    if (rawProb < MIR_EVENTS_ENTER_EVICT_PROB || !heldEnough) continue;

    let victimIdx = -1;
    let oldestSeenMs = Infinity;
    let lowestProb = Infinity;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s) continue;
      if (nowMs - s.firstSeenMs < MIR_EVENTS_MIN_DWELL_MS) continue;
      // Do not evict an actively strong item for a weaker newcomer
      if (nowMs - s.lastSeenMs < 900 && s.prob >= rawProb - 0.05) continue;
      if (
        s.lastSeenMs < oldestSeenMs - 150 ||
        (Math.abs(s.lastSeenMs - oldestSeenMs) <= 150 && s.prob < lowestProb)
      ) {
        oldestSeenMs = s.lastSeenMs;
        lowestProb = s.prob;
        victimIdx = i;
      }
    }

    if (victimIdx !== -1) {
      slottedNames.delete(slots[victimIdx].name);
      slots[victimIdx] = {
        name,
        prob: rawProb * 0.7,
        rawProb,
        firstSeenMs: nowMs,
        lastSeenMs: nowMs,
      };
      slottedNames.add(name);
      candidates.delete(name);
    }
  }

  // 3) Smoothly pick badge leader from occupied slots with hysteresis
  let currentLeaderSlot = null;
  let bestSlot = null;
  for (const s of slots) {
    if (!s || s.prob < 0.08) continue;
    if (s.name === mirVizState.eventsBadgeLeader) currentLeaderSlot = s;
    if (!bestSlot || s.prob > bestSlot.prob) bestSlot = s;
  }
  if (!bestSlot) {
    mirVizState.eventsBadgeLeader = null;
  } else if (!currentLeaderSlot || bestSlot.prob > currentLeaderSlot.prob + 0.08) {
    mirVizState.eventsBadgeLeader = bestSlot.name;
  }
}

function resetMirVizState() {
  mirVizState.speechHist.fill(0);
  mirVizState.vocalsHist.fill(0);
  resetMirEventsSlots();
  mirVizState.latestFrame = null;
  updateMirBadges();
  drawAllMirCanvases();
}

function setMirBadge(el, text, kind = '') {
  if (!el) return;
  el.textContent = text;
  el.className = kind ? `spectrum-tile-badge ${kind}` : 'spectrum-tile-badge';
}

function resolveModelStatusForBadge(status) {
  if (status === 'loading') return { text: 'Loading…', kind: 'is-status' };
  if (status === 'missing') return { text: 'No model', kind: 'is-error' };
  if (status === 'error') return { text: 'Error', kind: 'is-error' };
  return null;
}

function updateMirBadges() {
  const cfg = getMirConfig();
  const f = mirVizState.latestFrame;

  // Speech
  if (!cfg.speechEnabled) {
    setMirBadge(speechBadgeVal, '');
  } else {
    const reqStatus = cfg.speechMode === 'silero-vad'
      ? mirStatus.silero
      : (cfg.speechMode === 'firered-speech'
        ? mirStatus.firered
        : (cfg.speechMode === 'yamnet-speech' ? mirStatus.yamnet : 'ready'));
    const st = resolveModelStatusForBadge(f?.speech?.status || reqStatus);
    if (st) {
      setMirBadge(speechBadgeVal, st.text, st.kind);
    } else if (f?.speech) {
      const pct = Math.round(f.speech.prob * 100);
      setMirBadge(speechBadgeVal, `${pct}%`);
    } else {
      setMirBadge(speechBadgeVal, '');
    }
  }

  // Vocals
  if (!cfg.vocalsEnabled) {
    setMirBadge(vocalsBadgeVal, '');
  } else {
    const reqStatus = cfg.vocalsMode === 'firered-vocals'
      ? mirStatus.firered
      : (cfg.vocalsMode === 'yamnet-vocals' ? mirStatus.yamnet : 'ready');
    const st = resolveModelStatusForBadge(f?.vocals?.status || reqStatus);
    if (st) {
      setMirBadge(vocalsBadgeVal, st.text, st.kind);
    } else if (f?.vocals) {
      const pct = Math.round(f.vocals.prob * 100);
      setMirBadge(vocalsBadgeVal, `${pct}%`);
    } else {
      setMirBadge(vocalsBadgeVal, '');
    }
  }

  // Chords & Key (no top-corner pick)
  setMirBadge(chordsBadgeVal, '');

  // Instruments / Events (no top-corner pick; only show model load/error status if needed)
  if (!cfg.eventsEnabled) {
    setMirBadge(eventsBadgeVal, '');
  } else {
    const reqStatus = (cfg.eventsMode === 'yamnet-instruments' || cfg.eventsMode === 'yamnet-all')
      ? mirStatus.yamnet
      : 'ready';
    const st = resolveModelStatusForBadge(f?.events?.status || reqStatus);
    if (st) {
      setMirBadge(eventsBadgeVal, st.text, st.kind);
    } else {
      setMirBadge(eventsBadgeVal, '');
    }
  }
}

function drawMirProbabilityTrace(canvas, hist, { enabled, strokeColor, fillTop, fillBottom }) {
  const prep = prepareCanvas2D(canvas);
  if (!prep) return;
  const { ctx, width: w, height: h } = prep;
  try {
    if (!enabled) return;

    const n = hist.length;
    const padX = 2;
    const drawW = Math.max(1, w - padX * 2);
    const padY = 4;
    const drawH = Math.max(1, h - padY * 2);

    const grad = ctx.createLinearGradient(0, padY, 0, h);
    grad.addColorStop(0, fillTop);
    grad.addColorStop(1, fillBottom);

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = padX + (i / (n - 1)) * drawW;
      const v = Math.max(0, Math.min(1, hist[i]));
      const y = padY + (1 - v) * drawH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(padX + drawW, h);
    ctx.lineTo(padX, h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = padX + (i / (n - 1)) * drawW;
      const v = Math.max(0, Math.min(1, hist[i]));
      const y = padY + (1 - v) * drawH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Live head indicator dot
    const lastV = Math.max(0, Math.min(1, hist[n - 1]));
    const lastY = padY + (1 - lastV) * drawH;
    ctx.beginPath();
    ctx.arc(padX + drawW - 1, lastY, 2 + lastV * 1.1, 0, Math.PI * 2);
    ctx.fillStyle = lastV > 0.65 ? '#ffffff' : strokeColor;
    ctx.fill();
  } finally {
    ctx.restore();
  }
}

function drawMirSpeechCanvas() {
  const enabled = Boolean(toggleSpeechCb && toggleSpeechCb.checked);
  drawMirProbabilityTrace(mirSpeechCanvas, mirVizState.speechHist, {
    enabled,
    strokeColor: '#38bdf8',
    fillTop: 'rgba(56, 189, 248, 0.38)',
    fillBottom: 'rgba(56, 189, 248, 0.02)',
  });
}

function drawMirVocalsCanvas() {
  const enabled = Boolean(toggleVocalsCb && toggleVocalsCb.checked);
  drawMirProbabilityTrace(mirVocalsCanvas, mirVizState.vocalsHist, {
    enabled,
    strokeColor: '#f472b6',
    fillTop: 'rgba(244, 114, 182, 0.38)',
    fillBottom: 'rgba(244, 114, 182, 0.02)',
  });
}

function drawMirChordsCanvas() {
  const prep = prepareCanvas2D(mirChordsCanvas);
  if (!prep) return;
  const { ctx, width: w, height: h } = prep;
  try {
    const enabled = Boolean(toggleChordsCb && toggleChordsCb.checked);
    const chords = mirVizState.latestFrame?.chords;
    const chroma = chords?.chroma;
    const toneSet = new Set(Array.isArray(chords?.tones) ? chords.tones : []);

    const padX = 5;
    const labelH = 11;
    const barAreaH = Math.max(8, h - labelH - 4);
    const step = (w - padX * 2) / 12;
    const barW = Math.max(3, step - 3);

    ctx.font = '600 8px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    for (let i = 0; i < 12; i++) {
      const x = padX + i * step + (step - barW) * 0.5;
      const val = enabled && chroma ? Math.max(0, Math.min(1, chroma[i] || 0)) : 0;
      const isTone = enabled && toneSet.has(i);

      // Recessed track slot
      ctx.fillStyle = 'rgba(148, 163, 184, 0.1)';
      ctx.fillRect(x, 3, barW, barAreaH);

      if (val > 0.01) {
        const bh = Math.max(2, val * barAreaH);
        const by = 3 + (barAreaH - bh);
        ctx.fillStyle = isTone ? '#c4b5fd' : 'rgba(167, 139, 250, 0.48)';
        ctx.fillRect(x, by, barW, bh);
        if (isTone) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(x, by, barW, Math.min(2, bh));
        }
      }

      ctx.fillStyle = isTone ? '#e9d5ff' : 'rgba(148, 163, 184, 0.55)';
      ctx.fillText(MIR_PITCH_CLASSES[i], x + barW * 0.5, h - 1);
    }
  } finally {
    ctx.restore();
  }
}

function drawMirEventsCanvas() {
  const prep = prepareCanvas2D(mirEventsCanvas);
  if (!prep) return;
  const { ctx, width: w, height: h } = prep;
  try {
    const enabled = Boolean(toggleEventsCb && toggleEventsCb.checked);
    const slots = enabled ? mirVizState.eventsSlots : [];
    const nowMs = performance.now();

    // 2 columns x 3 rows = 6 fixed LRU slots inside the compact 44px well
    const cols = 2;
    const rows = Math.ceil(MIR_EVENTS_SLOT_COUNT / cols);
    const padX = 3;
    const padY = 3;
    const colGap = 3;
    const rowGap = 2;
    const cellW = Math.max(10, (w - padX * 2 - colGap * (cols - 1)) / cols);
    const rowH = Math.max(5, (h - padY * 2 - rowGap * (rows - 1)) / rows);
    const showPct = cellW >= 122;

    ctx.font = '600 9px "Inter", system-ui, sans-serif';
    ctx.textBaseline = 'middle';

    for (let idx = 0; idx < MIR_EVENTS_SLOT_COUNT; idx++) {
      const col = idx % cols;
      const r = Math.floor(idx / cols);
      const x = padX + col * (cellW + colGap);
      const y = padY + r * (rowH + rowGap);
      const slot = slots[idx];

      if (!slot) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.055)';
        ctx.fillRect(x, y, cellW, rowH);
        continue;
      }

      const prob = Math.max(0, Math.min(1, slot.prob || 0));
      const staleFrac = Math.max(0, Math.min(1, (nowMs - slot.lastSeenMs) / MIR_EVENTS_STALE_MS));
      // Perceptual brightness from estimated probability, gently fading out as it goes stale
      const probBright = Math.pow(prob, 0.62);
      const freshness = 1 - staleFrac * 0.68;
      const bright = Math.max(0, Math.min(1, probBright * freshness));

      // Uniformly shaded cell — brighter = higher probability
      const fillAlpha = 0.045 + 0.42 * bright;
      ctx.fillStyle = `rgba(52, 211, 153, ${fillAlpha.toFixed(3)})`;
      ctx.fillRect(x, y, cellW, rowH);

      // Subtle luminous border scaled by probability
      const borderAlpha = 0.06 + 0.44 * bright;
      ctx.strokeStyle = `rgba(110, 231, 183, ${borderAlpha.toFixed(3)})`;
      ctx.lineWidth = 0.75;
      ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, rowH - 1);

      // Crisp left probability indicator pip
      ctx.fillStyle = `rgba(110, 231, 183, ${(0.16 + 0.84 * bright).toFixed(3)})`;
      ctx.fillRect(x, y, 2, rowH);

      const midY = y + rowH * 0.5 + 0.5;
      const pctText = `${Math.round(prob * 100)}%`;
      const maxLabelW = Math.max(20, cellW - (showPct ? 30 : 8));
      let label = slot.name;
      if (ctx.measureText(label).width > maxLabelW) {
        while (label.length > 2 && ctx.measureText(`${label}…`).width > maxLabelW) {
          label = label.slice(0, -1);
        }
        label += '…';
      }

      // Text brightness smoothly scales from dim slate to crisp white with probability
      const txtR = Math.round(148 + (255 - 148) * bright);
      const txtG = Math.round(163 + (255 - 163) * bright);
      const txtB = Math.round(184 + (255 - 184) * bright);
      const txtA = (0.42 + 0.58 * bright) * Math.max(0.45, freshness);
      ctx.textAlign = 'left';
      ctx.fillStyle = `rgba(${txtR}, ${txtG}, ${txtB}, ${txtA.toFixed(3)})`;
      ctx.fillText(label, x + 5, midY);

      if (showPct) {
        const pctA = (0.30 + 0.70 * bright) * Math.max(0.45, freshness);
        ctx.textAlign = 'right';
        ctx.fillStyle = `rgba(110, 231, 183, ${pctA.toFixed(3)})`;
        ctx.fillText(pctText, x + cellW - 3, midY);
      }
    }
  } finally {
    ctx.restore();
  }
}

function drawAllMirCanvases() {
  drawMirSpeechCanvas();
  drawMirVocalsCanvas();
  drawMirChordsCanvas();
  drawMirEventsCanvas();
}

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

      // 5 slanted 4-triangle strips (pairIdx 0..4), each climbing bottom-left -> top-right (▲ ▼ ▲ ▼)
      // so both battery fill and the charging pulse always flow cleanly from bottom to top.
      const chunkSize = rows * 2;
      const posInChunk = (rows - 1 - r) * 2 + (u % 2);
      const order = pairIdx * chunkSize + posInChunk;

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
  isLowBattery = false;
  batteryIsCharging = false;
  setBatteryVisualLevel(0);
  if (batteryTile) {
    batteryTile.classList.remove('is-charging', 'is-low');
    batteryTile.setAttribute('aria-label', 'Controller battery');
  }
}

const CONTROLLER_BADGE_SALT_STORAGE_KEY = 'dullshark-controller-badge-salt-v1';
const CONTROLLER_BADGE_PALETTE_16 = [
  '#ef4444', // 0: crimson red
  '#f97316', // 1: tangerine orange
  '#f59e0b', // 2: amber gold
  '#facc15', // 3: canary yellow
  '#a3e635', // 4: lime chartreuse
  '#22c55e', // 5: emerald green
  '#14b8a6', // 6: teal
  '#06b6d4', // 7: cyan
  '#38bdf8', // 8: sky blue
  '#3b82f6', // 9: royal blue
  '#818cf8', // A: indigo periwinkle
  '#a855f7', // B: vivid purple
  '#e879f9', // C: orchid magenta
  '#ec4899', // D: hot pink
  '#fda4af', // E: soft rose coral
  '#f8fafc', // F: crisp ice white
];

/** @type {Uint8Array | null} */
let cachedBadgeSaltBytes = null;
let controllerBadgeRenderSeq = 0;

function getOrCreateControllerBadgeSalt() {
  if (cachedBadgeSaltBytes) return cachedBadgeSaltBytes;
  try {
    const stored = localStorage.getItem(CONTROLLER_BADGE_SALT_STORAGE_KEY);
    if (stored && /^[0-9a-f]{32}$/i.test(stored)) {
      const bytes = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        bytes[i] = parseInt(stored.slice(i * 2, i * 2 + 2), 16);
      }
      cachedBadgeSaltBytes = bytes;
      return bytes;
    }
  } catch {}

  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    localStorage.setItem(CONTROLLER_BADGE_SALT_STORAGE_KEY, hex);
  } catch {}
  cachedBadgeSaltBytes = bytes;
  return bytes;
}

/**
 * Derive 12 irreversible 4-bit nibbles (0..15) from client salt + VID + PID + full 6-byte MAC
 * using SHA-256 so badges are deterministic per client but screenshots cannot leak the raw MAC.
 * @param {number[]} macBytes
 * @param {number | undefined} vendorId
 * @param {number | undefined} productId
 * @returns {Promise<number[]>}
 */
async function computeSaltedBadgeNibbles(macBytes, vendorId, productId) {
  const salt = getOrCreateControllerBadgeSalt();
  const payload = new Uint8Array(salt.length + 4 + macBytes.length);
  payload.set(salt, 0);
  const vid = typeof vendorId === 'number' ? vendorId : 0;
  const pid = typeof productId === 'number' ? productId : 0;
  payload[salt.length + 0] = (vid >> 8) & 0xFF;
  payload[salt.length + 1] = vid & 0xFF;
  payload[salt.length + 2] = (pid >> 8) & 0xFF;
  payload[salt.length + 3] = pid & 0xFF;
  for (let i = 0; i < macBytes.length; i++) {
    payload[salt.length + 4 + i] = macBytes[i] & 0xFF;
  }

  let digestBytes;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const hashBuf = await crypto.subtle.digest('SHA-256', payload);
    digestBytes = new Uint8Array(hashBuf);
  } else {
    // Synchronous fallback mixer if SubtleCrypto is unavailable
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < payload.length; i++) {
      h1 = Math.imul(h1 ^ payload[i], 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((payload[i] + i) & 0xFF), 0x85ebca6b) >>> 0;
    }
    digestBytes = new Uint8Array([
      (h1 >>> 24) & 0xFF,
      (h1 >>> 16) & 0xFF,
      (h1 >>> 8) & 0xFF,
      h1 & 0xFF,
      (h2 >>> 24) & 0xFF,
      (h2 >>> 16) & 0xFF,
    ]);
  }

  const nibbles = [];
  for (let i = 0; i < 6; i++) {
    nibbles.push((digestBytes[i] >> 4) & 0x0F, digestBytes[i] & 0x0F);
  }
  return nibbles;
}

function renderControllerIdTriangles(nibbles) {
  if (!controllerIdTris) return;
  // Build 12 equilateral triangles (2 rows x 6) in a 60° right-tilted parallelogram matching the battery pill
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const triH = 13.0;
  const triW = triH / 0.8660254;
  const halfW = triW * 0.5;
  const topY = 5.0;
  const bottomLeftX = 7.93;
  const shrink = 1 - (1.5 * 0.88) / triH; // exact DullShark 0.88px Euclidean gap

  controllerIdTris.innerHTML = '';
  let idx = 0;
  for (let row = 0; row < 2; row++) {
    const rowY = topY + row * triH;
    // Row 0 is shifted right by halfW relative to Row 1 to maintain a 60° right-tilted silhouette
    const rowStartX = bottomLeftX + (1 - row) * halfW;
    for (let col = 0; col < 6; col++) {
      const up = (col % 2) === 0;
      const sx = rowStartX + col * halfW;
      let x0, y0, x1, y1, x2, y2;
      if (up) {
        x0 = sx + halfW; y0 = rowY;
        x1 = sx;         y1 = rowY + triH;
        x2 = sx + triW;  y2 = rowY + triH;
      } else {
        x0 = sx;         y0 = rowY;
        x1 = sx + triW;  y1 = rowY;
        x2 = sx + halfW; y2 = rowY + triH;
      }

      const mx = (x0 + x1 + x2) / 3;
      const my = (y0 + y1 + y2) / 3;
      const p0x = mx + (x0 - mx) * shrink;
      const p0y = my + (y0 - my) * shrink;
      const p1x = mx + (x1 - mx) * shrink;
      const p1y = my + (y1 - my) * shrink;
      const p2x = mx + (x2 - mx) * shrink;
      const p2y = my + (y2 - my) * shrink;

      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute(
        'points',
        `${p0x.toFixed(2)},${p0y.toFixed(2)} ${p1x.toFixed(2)},${p1y.toFixed(2)} ${p2x.toFixed(2)},${p2y.toFixed(2)}`
      );
      const color = nibbles
        ? CONTROLLER_BADGE_PALETTE_16[nibbles[idx] & 0x0F]
        : 'rgba(148, 163, 184, 0.28)';
      poly.setAttribute('fill', color);
      controllerIdTris.appendChild(poly);
      idx++;
    }
  }
}

async function updateControllerIdBadge(info = null) {
  if (!controllerIdBadge || !controllerIdTris) return;
  const renderSeq = ++controllerBadgeRenderSeq;
  const device = info?.device || dualsense.hidDevice;
  const isConnected = Boolean(info || dualsense.isConnected);
  controllerIdBadge.hidden = !isConnected;
  if (!isConnected) {
    controllerIdTris.innerHTML = '';
    controllerIdBadge.title = '';
    return;
  }

  const productName = info?.productName || device?.productName || 'DualSense Wireless Controller';
  const vendorId = typeof info?.vendorId === 'number' ? info.vendorId : device?.vendorId;
  const productId = typeof info?.productId === 'number' ? info.productId : device?.productId;
  const vendorHex = typeof vendorId === 'number' ? `0x${vendorId.toString(16).toUpperCase().padStart(4, '0')}` : null;
  const productHex = typeof productId === 'number' ? `0x${productId.toString(16).toUpperCase().padStart(4, '0')}` : null;
  const vendorName = vendorId === 0x054C ? 'Sony' : null;
  const vendorLabel = vendorName && vendorHex ? `${vendorName} (${vendorHex})` : (vendorHex || 'Unknown');
  const productLabel = productHex || 'Unknown';
  const macAddress = info?.macAddress || dualsense.macAddress || null;
  const macBytes = (Array.isArray(info?.macBytes) && info.macBytes.length === 6)
    ? info.macBytes
    : (Array.isArray(dualsense.macBytes) && dualsense.macBytes.length === 6 ? dualsense.macBytes : null);
  const transport = info?.transport || dualsense.transport;
  const transportTag = transport === 'usb' ? 'USB' : transport === 'bluetooth' ? 'Bluetooth' : '';

  const headerLine = transportTag ? `${productName} (${transportTag})` : productName;
  const tooltip = `${headerLine}\nVendor: ${vendorLabel}\nProduct: ${productLabel}\nDevice address: ${macAddress || 'Unavailable'}`;
  controllerIdBadge.title = tooltip;
  controllerIdBadge.setAttribute(
    'aria-label',
    `${headerLine}, Vendor ${vendorLabel}, Product ${productLabel}, Device address ${macAddress || 'unavailable'}`
  );

  if (!macBytes) {
    renderControllerIdTriangles(null);
    return;
  }

  const nibbles = await computeSaltedBadgeNibbles(macBytes, vendorId, productId);
  if (renderSeq !== controllerBadgeRenderSeq || !dualsense.isConnected) return;
  renderControllerIdTriangles(nibbles);
}

function updateUiState() {
  const isConnected = dualsense.isConnected;

  document.body.classList.toggle('is-disconnected', !isConnected);
  if (connectBtn) connectBtn.hidden = isConnected;
  if (jitterPill) jitterPill.hidden = !isConnected || dualsense.transport === 'usb';
  if (controllerIdBadge) controllerIdBadge.hidden = !isConnected;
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
      if (dualsense.transport !== 'usb') {
        drawJitterChart();
      }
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
  if (lightsLaneExpandBtn) {
    updateLightsExpandOverlaySvg();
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

  if (isConnected && demoControls.isLightsEnabled && idleLightsPulseState.idleSinceMs !== null) {
    applyDualSenseLights(lastEnergySample);
  }
}

// --- Demo Audio-Reactive Lighting Policy (Active DualSense Colormap Cycle) ---
let activeColormapStops = DEFAULT_COLORMAP_STOPS;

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
  return sampleColormapStops(activeColormapStops, phase);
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

// Gentle breathing lightbar indicator when audio is silent and no other LEDs are active:
//   - Dim red while capturing system audio
//   - Dim green while connected and not capturing
const IDLE_PULSE_DELAY_MS = 300;   // Brief silence grace window so short musical pauses don't flicker
const IDLE_PULSE_PERIOD_MS = 3200; // Calm ~3.2s breathing cycle
const IDLE_PULSE_TICK_MS = 40;     // 25 Hz check; HID state reports are only sent when integer RGB changes
const IDLE_PULSE_FADE_IN_MS = 350; // Smooth ramp from dark into the dim trough floor
const IDLE_PULSE_MIN_LEVEL = 4;
const IDLE_PULSE_RED_PEAK = 64;
const IDLE_PULSE_GREEN_PEAK = 52;

const idleLightsPulseState = {
  idleSinceMs: null,
  timerId: null,
};
let lastSentLights = null;
let lastActiveEnergyMs = 0;

function computeIdlePulseRgb(nowMs, capturingActive) {
  if (idleLightsPulseState.idleSinceMs === null) return [0, 0, 0];
  const elapsedMs = nowMs - idleLightsPulseState.idleSinceMs - IDLE_PULSE_DELAY_MS;
  if (elapsedMs <= 0) return [0, 0, 0];
  const phase = (elapsedMs % IDLE_PULSE_PERIOD_MS) / IDLE_PULSE_PERIOD_MS;
  const wave = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);
  const fadeIn = Math.min(1, elapsedMs / IDLE_PULSE_FADE_IN_MS);
  const peak = capturingActive ? IDLE_PULSE_RED_PEAK : IDLE_PULSE_GREEN_PEAK;
  const level = Math.round(IDLE_PULSE_MIN_LEVEL * fadeIn + (peak - IDLE_PULSE_MIN_LEVEL) * wave);
  return capturingActive ? [level, 0, 0] : [0, level, 0];
}

function stopIdleLightsPulse({ resetIdleSince = true } = {}) {
  if (idleLightsPulseState.timerId !== null) {
    clearInterval(idleLightsPulseState.timerId);
    idleLightsPulseState.timerId = null;
  }
  if (resetIdleSince) {
    idleLightsPulseState.idleSinceMs = null;
  }
}

function ensureIdleLightsPulseTimer() {
  if (idleLightsPulseState.timerId !== null) return;
  idleLightsPulseState.timerId = setInterval(() => {
    if (!demoControls.isLightsEnabled || !dualsense.isConnected) {
      stopIdleLightsPulse();
      return;
    }
    applyDualSenseLights(lastEnergySample);
  }, IDLE_PULSE_TICK_MS);
}

function lightsEqual(a, b) {
  if (!a || !b) return false;
  if (a.muteLight !== b.muteLight) return false;
  if (a.rgb[0] !== b.rgb[0] || a.rgb[1] !== b.rgb[1] || a.rgb[2] !== b.rgb[2]) return false;
  const ap = a.playerLights;
  const bp = b.playerLights;
  return (
    ap[0] === bp[0] &&
    ap[1] === bp[1] &&
    ap[2] === bp[2] &&
    ap[3] === bp[3] &&
    ap[4] === bp[4]
  );
}

const LIGHTS_LANE_SPEED_MULT = 3;
const LIGHTS_LANE_FADE_SEC = 6.0;
const LIGHTS_LANE_MAX_HISTORY = 192;
const LIGHTS_TILT_DEADZONE_DEG = 6.5; // level deadband around flat flight so desk/neutral hold doesn't drift
const LIGHTS_TILT_MAX_DEG = 38.0;     // full flight-speed bank/pitch tilt angle (degrees)
const LIGHTS_CAM_SPEED_X = 2.4;       // corridor-units/sec left/right at full bank angle
const LIGHTS_CAM_CENTER_PULL = 1.8;   // elastic return-to-center rate (1/s) when controller levels out
const LIGHTS_CAM_SPEED_Y = 1.25;      // altitude-units/sec up/down at full pitch angle
const LIGHTS_CAM_FOLLOW_TAU = 0.16;   // StarFox trailing camera follow lag (seconds)

const lightsHighwayCamera = {
  // Invisible Arwing position inside the bounded flight box: x in [-1, 1] (P1..P5 center), y in [0, 1] (low..maxCamH)
  arwingX: 0,
  arwingY: 0.75,
  // Level trailing camera position smoothly following the Arwing (pure translation, zero pitch/roll tilt)
  camX: 0,
  camY: 0.75,
  steerX: 0,
  steerY: 0,
  lastFrameMs: 0,
};

const lightsLaneState = {
  current: { rgb: [0, 0, 0], intensity: 0, playerLights: [0, 0, 0, 0, 0], muteLight: 0 },
  pending: {
    r: 0, g: 0, b: 0, rgbMag: 0, intensity: 0, p: [0, 0, 0, 0, 0], mute: 0, hasSample: false,
    leftU: null, rightU: null, dLeftOffset: null, dRightOffset: null,
  },
  history: new Array(LIGHTS_LANE_MAX_HISTORY).fill(null),
  historyHead: 0,
  historyCount: 0,
  scrollPhase: 0,
  rowOffset: 0,
  lastFrameMs: 0,
  standaloneRafId: null,
  clearedWhileIdle: false,
  bloomMips: null,
  towerDrawList: [],
  ledFalloffKey: '',
  ledFalloff: null,
  ledMaskFalloff: null,
  rowGlows: null,
};

function pushLightsHistory(snap) {
  lightsLaneState.history[lightsLaneState.historyHead] = snap;
  lightsLaneState.historyHead = (lightsLaneState.historyHead + 1) % LIGHTS_LANE_MAX_HISTORY;
  if (lightsLaneState.historyCount < LIGHTS_LANE_MAX_HISTORY) {
    lightsLaneState.historyCount++;
  }
}

function getLightsHistoryAt(ageIdx) {
  if (ageIdx < 0 || ageIdx >= lightsLaneState.historyCount) return null;
  const idx = (lightsLaneState.historyHead - 1 - ageIdx + LIGHTS_LANE_MAX_HISTORY) % LIGHTS_LANE_MAX_HISTORY;
  return lightsLaneState.history[idx];
}

// 16-bucket coordinate batchers for Player LED crystal prisms (collapses ~28k fills -> ~1k fills in expanded mode)
const PLAYER_FLAT_BUCKETS = 16;
const buildBucketAlphaLut = (r, g, b, scale) => Array.from({ length: PLAYER_FLAT_BUCKETS }, (_, i) => {
  const a = ((i + 0.5) / PLAYER_FLAT_BUCKETS) * scale;
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
});
const playerFlatBucketLut = buildBucketAlphaLut(255, 255, 255, 0.50);
const PLAYER_WALL_UP_BR_16 = buildBucketAlphaLut(162, 180, 206, 0.42);
const PLAYER_WALL_UP_BL_16 = buildBucketAlphaLut(118, 134, 162, 0.42);
const PLAYER_WALL_UP_FR_16 = buildBucketAlphaLut(232, 240, 250, 0.42);
const PLAYER_WALL_DN_FR_16 = buildBucketAlphaLut(225, 236, 248, 0.42);
const PLAYER_WALL_DN_FL_16 = buildBucketAlphaLut(168, 186, 212, 0.42);

const playerFlatBuckets = Array.from({ length: PLAYER_FLAT_BUCKETS }, () => new Float32Array(256 * 6));
const playerFlatBucketCounts = new Int32Array(PLAYER_FLAT_BUCKETS);

const createQuadBatcher = () => ({
  buckets: Array.from({ length: PLAYER_FLAT_BUCKETS }, () => new Float32Array(64 * 8)),
  counts: new Int32Array(PLAYER_FLAT_BUCKETS),
  hasAny: false,
});
const playerWallBatch0 = createQuadBatcher();
const playerWallBatch1 = createQuadBatcher();
const playerWallBatch2 = createQuadBatcher();

function pushPlayerQuad(batch, bucketIdx, x0, y0, x1, y1, x2, y2, x3, y3) {
  let buf = batch.buckets[bucketIdx];
  const off = batch.counts[bucketIdx];
  if (off + 8 > buf.length) {
    const grown = new Float32Array(buf.length * 2);
    grown.set(buf);
    batch.buckets[bucketIdx] = grown;
    buf = grown;
  }
  buf[off] = x0;
  buf[off + 1] = y0;
  buf[off + 2] = x1;
  buf[off + 3] = y1;
  buf[off + 4] = x2;
  buf[off + 5] = y2;
  buf[off + 6] = x3;
  buf[off + 7] = y3;
  batch.counts[bucketIdx] = off + 8;
  batch.hasAny = true;
}

function flushPlayerQuadBatch(ctx, batch, colorLut) {
  if (!batch.hasAny) return;
  const buckets = batch.buckets;
  const counts = batch.counts;
  for (let b = 0; b < PLAYER_FLAT_BUCKETS; b++) {
    const len = counts[b];
    if (len === 0) continue;
    const buf = buckets[b];
    ctx.beginPath();
    for (let i = 0; i < len; i += 8) {
      ctx.moveTo(buf[i], buf[i + 1]);
      ctx.lineTo(buf[i + 2], buf[i + 3]);
      ctx.lineTo(buf[i + 4], buf[i + 5]);
      ctx.lineTo(buf[i + 6], buf[i + 7]);
      ctx.closePath();
    }
    ctx.fillStyle = colorLut[b];
    ctx.fill();
    counts[b] = 0;
  }
  batch.hasAny = false;
}

function pushPlayerFlatTri(bucketIdx, x0, y0, x1, y1, x2, y2) {
  let buf = playerFlatBuckets[bucketIdx];
  const off = playerFlatBucketCounts[bucketIdx];
  if (off + 6 > buf.length) {
    const grown = new Float32Array(buf.length * 2);
    grown.set(buf);
    playerFlatBuckets[bucketIdx] = grown;
    buf = grown;
  }
  buf[off] = x0;
  buf[off + 1] = y0;
  buf[off + 2] = x1;
  buf[off + 3] = y1;
  buf[off + 4] = x2;
  buf[off + 5] = y2;
  playerFlatBucketCounts[bucketIdx] = off + 6;
}

function flushPlayerFlatBuckets(ctx) {
  for (let b = 0; b < PLAYER_FLAT_BUCKETS; b++) {
    const len = playerFlatBucketCounts[b];
    if (len === 0) continue;
    const buf = playerFlatBuckets[b];
    ctx.beginPath();
    for (let i = 0; i < len; i += 6) {
      ctx.moveTo(buf[i], buf[i + 1]);
      ctx.lineTo(buf[i + 2], buf[i + 3]);
      ctx.lineTo(buf[i + 4], buf[i + 5]);
      ctx.closePath();
    }
    ctx.fillStyle = playerFlatBucketLut[b];
    ctx.fill();
    playerFlatBucketCounts[b] = 0;
  }
}

// Reusable typed scratch buffers for drawLightbarTowerPrism (zero per-prism array allocations)
const towerScratchBu = new Float64Array(3);
const towerScratchBd = new Float64Array(3);
const towerScratchBx = new Float64Array(3);
const towerScratchBy = new Float64Array(3);
const towerScratchTy = new Float64Array(3);
const TOWER_RGB_SCALE_LUT = Float32Array.from({ length: 256 }, (_, maxRgb) => (
  maxRgb > 0 ? Math.max(1.15, Math.pow(maxRgb / 255, 0.65) / (maxRgb / 255)) : 1.15
));
const TOWER_H_CURVE_LUT = Float32Array.from({ length: 256 }, (_, i) => Math.pow(i / 255, 0.9));

function applyLightsEmissiveBloom(ctx, srcCanvas, width, height) {
  // Ultra-cheap 3-level bilinear mip bloom (~2,600 px total, zero shadowBlur/filter cost)
  if (!lightsLaneState.bloomMips) {
    lightsLaneState.bloomMips = [3, 6, 12].map((div) => {
      const c = document.createElement('canvas');
      return { div, canvas: c, ctx: c.getContext('2d') };
    });
  }
  const mips = lightsLaneState.bloomMips;
  let prev = srcCanvas;
  for (let i = 0; i < mips.length; i++) {
    const m = mips[i];
    const mw = Math.max(4, Math.round(width / m.div));
    const mh = Math.max(2, Math.round(height / m.div));
    if (m.canvas.width !== mw || m.canvas.height !== mh) {
      m.canvas.width = mw;
      m.canvas.height = mh;
    }
    const mctx = m.ctx;
    if (!mctx) return;
    mctx.clearRect(0, 0, mw, mh);
    mctx.imageSmoothingEnabled = true;
    mctx.drawImage(prev, 0, 0, mw, mh);
    prev = m.canvas;
  }

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.imageSmoothingEnabled = true;
  ctx.globalAlpha = 0.42;
  ctx.drawImage(mips[0].canvas, 0, 0, width, height);
  ctx.globalAlpha = 0.46;
  ctx.drawImage(mips[1].canvas, 0, 0, width, height);
  ctx.globalAlpha = 0.28;
  ctx.drawImage(mips[2].canvas, 0, 0, width, height);
  ctx.restore();
}

function mapLightsTiltAxis(deg) {
  const abs = Math.abs(deg);
  if (abs <= LIGHTS_TILT_DEADZONE_DEG) return 0;
  const norm = Math.min(1, (abs - LIGHTS_TILT_DEADZONE_DEG) / (LIGHTS_TILT_MAX_DEG - LIGHTS_TILT_DEADZONE_DEG));
  return Math.sign(deg) * Math.pow(norm, 1.25);
}

function feedLightsLaneOrientation() {
  if (!dualsense.isConnected || !orientationVisualizer || !orientationVisualizer.filter || !isGamepadActiveForPage()) {
    lightsHighwayCamera.steerX = 0;
    lightsHighwayCamera.steerY = 0;
    return;
  }
  // Hold controller like an Arwing flying forward toward the USB port:
  //   roll: bank right (+) / bank left (-) -> steer right / left
  //   pitch: nose up (+) / nose down (-)   -> fly higher / lower
  const { pitch, roll } = quatToEulerDeg(orientationVisualizer.filter.displayQuat);
  lightsHighwayCamera.steerX = mapLightsTiltAxis(roll);
  lightsHighwayCamera.steerY = mapLightsTiltAxis(pitch);
}

function stepLightsHighwayCamera(nowMs) {
  const c = lightsHighwayCamera;
  const dt = c.lastFrameMs > 0
    ? Math.max(0, Math.min(0.05, (nowMs - c.lastFrameMs) / 1000))
    : 0;
  c.lastFrameMs = nowMs;
  if (dt <= 0) return;

  // Bank left/right steers laterally inside [-1, 1] while always pulling smoothly back toward center (0)
  const lateralVel = c.steerX * LIGHTS_CAM_SPEED_X - c.arwingX * LIGHTS_CAM_CENTER_PULL;
  c.arwingX = Math.max(-1, Math.min(1, c.arwingX + lateralVel * dt));
  if (c.steerX === 0 && Math.abs(c.arwingX) < 1e-4) c.arwingX = 0;

  if (c.steerY !== 0) {
    c.arwingY = Math.max(0, Math.min(1, c.arwingY + c.steerY * LIGHTS_CAM_SPEED_Y * dt));
  }

  // Trailing camera smoothly tracks the Arwing's position without angling up or down
  const follow = 1 - Math.exp(-dt / LIGHTS_CAM_FOLLOW_TAU);
  c.camX += (c.arwingX - c.camX) * follow;
  c.camY += (c.arwingY - c.camY) * follow;
  if (Math.abs(c.arwingX - c.camX) < 1e-4) c.camX = c.arwingX;
  if (Math.abs(c.arwingY - c.camY) < 1e-4) c.camY = c.arwingY;
}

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
  for (let i = 0; i < lightsLaneState.historyCount; i++) {
    if (isLightsSampleLit(getLightsHistoryAt(i))) return true;
  }
  return false;
}

// Cached canvas CSS dimensions updated via ResizeObserver to avoid synchronous reflow inside rAF
const canvasCssSizeCache = new WeakMap();
const observedCssCanvases = new WeakSet();
const canvasCssSizeObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target;
        const rect = entry.contentRect;
        if (el instanceof HTMLCanvasElement && rect) {
          canvasCssSizeCache.set(el, { w: rect.width, h: rect.height });
        }
      }
    })
  : null;

function getCachedCanvasCssSize(canvas) {
  let cached = canvasCssSizeCache.get(canvas);
  if (!cached || cached.w <= 0 || cached.h <= 0) {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    cached = { w, h };
    if (canvasCssSizeObserver && !observedCssCanvases.has(canvas)) {
      observedCssCanvases.add(canvas);
      canvasCssSizeObserver.observe(canvas);
    }
    if (w > 0 && h > 0) {
      canvasCssSizeCache.set(canvas, cached);
    }
  }
  return cached;
}

/**
 * Resize a 2D canvas to match its DPR backing store, clear the entire device-pixel
 * buffer at identity transform (avoiding 1px fractional-DPR edge strips), and apply DPR scaling.
 */
function prepareCanvas2D(canvas, cssW = null, cssH = null) {
  if (!(canvas instanceof HTMLCanvasElement)) return null;
  let w = cssW;
  let h = cssH;
  if (w === null || h === null) {
    const cached = getCachedCanvasCssSize(canvas);
    if (w === null) w = cached.w;
    if (h === null) h = cached.h;
  }
  if (w <= 0 || h <= 0) return null;
  const dpr = window.devicePixelRatio || 1;
  const tw = Math.round(w * dpr);
  const th = Math.round(h * dpr);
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
  return { ctx, width: w, height: h, dpr, tw, th };
}

function recordLightsLaneSample(lights, rawIntensity = null) {
  if (!lights) return;
  const rgb = Array.isArray(lights.rgb) ? lights.rgb : [0, 0, 0];
  const r = rgb[0] || 0;
  const g = rgb[1] || 0;
  const b = rgb[2] || 0;
  const rgbMag = r + g + b;
  const intensity = typeof rawIntensity === 'number'
    ? Math.max(0, Math.min(1, rawIntensity))
    : Math.max(r, g, b) / 255;
  const pl = Array.isArray(lights.playerLights) ? lights.playerLights : [0, 0, 0, 0, 0];
  const mute = lights.muteLight ? 1 : 0;
  lightsLaneState.current = {
    rgb: [r, g, b],
    intensity,
    playerLights: [pl[0] ? 1 : 0, pl[1] ? 1 : 0, pl[2] ? 1 : 0, pl[3] ? 1 : 0, pl[4] ? 1 : 0],
    muteLight: mute,
  };
  // Latch any on/off LED that was ever lit during the current row interval, and peak-hold brightest RGB hue/intensity
  const pend = lightsLaneState.pending;
  if (!pend.hasSample) {
    pend.r = r;
    pend.g = g;
    pend.b = b;
    pend.rgbMag = rgbMag;
    pend.intensity = intensity;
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
    if (intensity > pend.intensity) {
      pend.intensity = intensity;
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
  lightsLaneState.current = { rgb: [0, 0, 0], intensity: 0, playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
  lightsLaneState.pending = {
    r: 0, g: 0, b: 0, rgbMag: 0, intensity: 0, p: [0, 0, 0, 0, 0], mute: 0, hasSample: false,
    leftU: null, rightU: null, dLeftOffset: null, dRightOffset: null,
  };
  lightsLaneState.history.fill(null);
  lightsLaneState.historyHead = 0;
  lightsLaneState.historyCount = 0;
  lightsLaneState.scrollPhase = 0;
  lightsLaneState.lastFrameMs = 0;
  lightsLaneState.clearedWhileIdle = false;
  lightsHighwayCamera.arwingX = 0;
  lightsHighwayCamera.arwingY = 0.75;
  lightsHighwayCamera.camX = 0;
  lightsHighwayCamera.camY = 0.75;
  lightsHighwayCamera.steerX = 0;
  lightsHighwayCamera.steerY = 0;
  lightsHighwayCamera.lastFrameMs = 0;
}

function drawLightsLaneDisplay(nowMs = performance.now()) {
  const prep = prepareCanvas2D(lightsLaneCanvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  // Compute exact 60° equilateral triangle geometry in foreground highway space:
  //   - Unified full-width Player LED diffuser strip spanning [-roadHalfU, +roadHalfU]
  //     with optical Gaussian plastic falloff around the 5 DualSense Player LEDs
  //   - Single wide solid-color Mute LED zigzag lane running underground beneath center P3
  const padX = 4;
  const usableW = Math.max(40, width - padX * 2);
  const gap = Math.max(2.4, Math.min(14, width * 0.019));
  const maxCapHalfW = Math.max(4.8, Math.min(7.5, height * 0.04));
  const maxHalfW = (usableW - gap * 6) / 38;
  const halfW = Math.max(2.8, Math.min(maxCapHalfW, maxHalfW));
  const rowH = halfW * Math.sqrt(3);
  const cx = width * 0.5;
  const roadHalfU = Math.max(20, cx - padX);
  const stripHalfU = roadHalfU * 1.06;

  // Odd triangle count centers the middle triangle's centroid dead-on at u = 0 (Player LED 3)
  // and ensures plenty of triangles beyond P1/P5 for the full outer bleed to fade to zero
  const rawStripTris = Math.max(23, Math.ceil((stripHalfU * 2) / halfW) + 1);
  const stripTris = (rawStripTris & 1) === 1 ? rawStripTris : rawStripTris + 1;
  const stripStartU = -(stripTris + 1) * 0.5 * halfW;

  // Real DualSense lower lightbar two-component optics (sharp pinpoint core + wider plastic bleed):
  //   - Center LED (P3) has a brighter core and wider bleed reaching the same outer boundary
  //     (~±0.50*roadHalfU) as the flanking inner pair (P2, P4)
  //   - P1, P2, P4, P5 share the same tight core + medium-wide bleed; P1 & P5 sit far out
  //     (±0.76*roadHalfU) with full falloff margin out to ±1.06*roadHalfU
  const innerLedU = 0.24 * roadHalfU;
  const outerLedU = 0.76 * roadHalfU;
  const playerLedCenters = [
    -outerLedU,
    -innerLedU,
    0,
    innerLedU,
    outerLedU,
  ];
  const sideCoreSigma = 0.045 * roadHalfU;
  const centerCoreSigma = 0.062 * roadHalfU;
  const sideBleedSigma = 0.165 * roadHalfU;
  const centerBleedSigma = 0.31 * roadHalfU;
  const playerLedCoreSigmas = [sideCoreSigma, sideCoreSigma, centerCoreSigma, sideCoreSigma, sideCoreSigma];
  const playerLedBleedSigmas = [sideBleedSigma, sideBleedSigma, centerBleedSigma, sideBleedSigma, sideBleedSigma];
  const playerLedBleedWeights = [0.38, 0.38, 0.44, 0.38, 0.38];
  const playerLedPeaks = [0.88, 0.88, 1.0, 0.88, 0.88];

  // Single wide underground Mute LED lane centered under P3 so its solid amber glow
  // shines clearly through P3's translucent diffuser falloff
  const muteTargetW = 0.42 * roadHalfU;
  const muteTris = Math.max(6, Math.round((muteTargetW / halfW - 1) / 2) * 2);
  const muteStartU = -(muteTris + 1) * 0.5 * halfW;
  const towerHalfW = Math.max(halfW * 1.35, width * 0.022, 6.0);

  // Advance scrolling at 3x spectrum speed for higher temporal resolution without shrinking triangles
  const basePxPerSec = waterfallVisualizer ? waterfallVisualizer.pixelsPerSecond : (220 / 3.5);
  const pxPerSec = basePxPerSec * LIGHTS_LANE_SPEED_MULT;
  const dtSec = lightsLaneState.lastFrameMs > 0
    ? Math.max(0, Math.min(0.1, (nowMs - lightsLaneState.lastFrameMs) / 1000))
    : 0;
  lightsLaneState.lastFrameMs = nowMs;

  stepLightsHighwayCamera(nowMs);

  // Reverse Guitar Hero perspective highway framing the full 6s light history:
  //   - Lateral pan is strictly bounded between Player LED 1 & Player LED 5 centers and pulls back to center
  //   - Camera altitude camWorldH stays strictly below maxTowerH so peak tower tops are always above the camera
  //   - zNear is solved directly from camWorldH so road d = 0 always enters flush at the bottom edge (zero black gap)
  //   - Each new Lightbar tower spawns at a scattered lateral distance beyond the outer diffuser edge, with its
  //     exact Star Guitar screen-edge depth frozen at spawn time so placed towers stay anchored in 3D world space
  const maxDist = LIGHTS_LANE_FADE_SEC * pxPerSec;
  const refDist = 3.0 * pxPerSec;
  const { camX, camY } = lightsHighwayCamera;
  const zRef = refDist * 0.58;
  const yHorizon = height * 0.08;
  const yBottom = height + 1.0;
  const ySpan = Math.max(1, yBottom - yHorizon);
  const maxTowerH = height * 1.18;
  const camWorldH = maxTowerH * (0.44 + 0.36 * camY); // capped at 0.80 * maxTowerH (always below peak tower tops)
  const zNear = Math.max(20, (zRef * camWorldH) / ySpan); // guarantees projectY(_, 0, 0) === yBottom at every camY
  const muteUndergroundY = -maxTowerH * 0.16; // deep underground layer beneath the translucent Player LED road
  const p5CenterU = playerLedCenters[4]; // symmetric with p1CenterU = -p5CenterU
  const camWorldX = camX * p5CenterU;
  const minProjZ = zNear * 0.55;

  // Scatter towers anywhere beyond the outer diffuser strip out into the distance,
  // biasing higher-intensity lights farther from the camera while preserving organic left/right scatter,
  // and constrained per-side so each newly spawned tower enters right at the current screen edge (d >= 0)
  const laneOuterClearU = stripHalfU + gap * 1.5;
  const edgeSpanU = cx * (zNear / Math.max(1, zRef));
  const minLeftInnerU = Math.max(laneOuterClearU, -camWorldX + edgeSpanU + 4);
  const minRightInnerU = Math.max(laneOuterClearU, camWorldX + edgeSpanU + 4);
  const scatterSpanU = Math.max(cx * 2.8, laneOuterClearU * 1.9);
  const resolveTowerIntensity = (intensityVal, rVal, gVal, bVal) => Math.max(
    0,
    Math.min(1, typeof intensityVal === 'number' && intensityVal > 0 ? intensityVal : Math.max(rVal, gVal, bVal) / 255)
  );
  const pickScatteredTowerSpawn = (rawInt = 0) => {
    const intensityT = Math.pow(Math.max(0, Math.min(1, rawInt)), 1.05);
    const leftT = intensityT * 0.68 + Math.random() * 0.32;
    const rightT = intensityT * 0.68 + Math.random() * 0.32;
    const leftInnerU = minLeftInnerU + leftT * scatterSpanU;
    const rightInnerU = minRightInnerU + rightT * scatterSpanU;
    return {
      leftU: -leftInnerU - 3 * towerHalfW,
      rightU: rightInnerU,
      dLeftOffset: Math.max(0, zRef * ((leftInnerU + camWorldX) / Math.max(1, cx)) - zNear),
      dRightOffset: Math.max(0, zRef * ((rightInnerU - camWorldX) / Math.max(1, cx)) - zNear),
    };
  };

  lightsLaneState.scrollPhase += (dtSec * pxPerSec) / rowH;
  const active = demoControls.isLightsEnabled && dualsense.isConnected;

  let steps = 0;
  while (lightsLaneState.scrollPhase >= 1 && steps < 8) {
    lightsLaneState.scrollPhase -= 1;
    lightsLaneState.rowOffset += 1;
    const pend = lightsLaneState.pending;
    const cur = lightsLaneState.current;
    let snap;
    if (active || pend.hasSample) {
      const sr = pend.hasSample ? pend.r : cur.rgb[0];
      const sg = pend.hasSample ? pend.g : cur.rgb[1];
      const sb = pend.hasSample ? pend.b : cur.rgb[2];
      const sInt = pend.hasSample ? pend.intensity : cur.intensity;
      const hasSnapPlacement = pend.leftU !== null && pend.dLeftOffset !== null;
      const snapSpawn = hasSnapPlacement
        ? null
        : pickScatteredTowerSpawn(resolveTowerIntensity(sInt, sr, sg, sb));
      snap = {
        r: sr,
        g: sg,
        b: sb,
        intensity: sInt,
        p: pend.hasSample ? [...pend.p] : [...cur.playerLights],
        mute: pend.hasSample ? pend.mute : cur.muteLight,
        leftU: hasSnapPlacement ? pend.leftU : snapSpawn.leftU,
        rightU: hasSnapPlacement ? pend.rightU : snapSpawn.rightU,
        dLeftOffset: hasSnapPlacement ? pend.dLeftOffset : snapSpawn.dLeftOffset,
        dRightOffset: hasSnapPlacement ? pend.dRightOffset : snapSpawn.dRightOffset,
      };
    } else {
      snap = {
        r: 0, g: 0, b: 0, intensity: 0, p: [0, 0, 0, 0, 0], mute: 0,
        leftU: null, rightU: null, dLeftOffset: null, dRightOffset: null,
      };
    }

    pushLightsHistory(snap);
    // Seed next interval with live state; defer tower placement until lit so intensity sets its distance
    pend.r = active ? cur.rgb[0] : 0;
    pend.g = active ? cur.rgb[1] : 0;
    pend.b = active ? cur.rgb[2] : 0;
    pend.rgbMag = pend.r + pend.g + pend.b;
    pend.intensity = active ? cur.intensity : 0;
    for (let i = 0; i < 5; i++) pend.p[i] = active ? cur.playerLights[i] : 0;
    pend.mute = active ? cur.muteLight : 0;
    pend.hasSample = active;
    if (pend.r > 2 || pend.g > 2 || pend.b > 2) {
      const nextSpawn = pickScatteredTowerSpawn(resolveTowerIntensity(pend.intensity, pend.r, pend.g, pend.b));
      pend.leftU = nextSpawn.leftU;
      pend.rightU = nextSpawn.rightU;
      pend.dLeftOffset = nextSpawn.dLeftOffset;
      pend.dRightOffset = nextSpawn.dRightOffset;
    } else {
      pend.leftU = null;
      pend.rightU = null;
      pend.dLeftOffset = null;
      pend.dRightOffset = null;
    }
    steps++;
  }
  if (lightsLaneState.scrollPhase >= 1) {
    lightsLaneState.scrollPhase %= 1;
  }

  // Freeze pending row's tower placement on its first lit frame using its real intensity
  if (active && (lightsLaneState.pending.leftU === null || lightsLaneState.pending.dLeftOffset === null)) {
    const pend = lightsLaneState.pending;
    const cur = lightsLaneState.current;
    const pr = pend.hasSample ? pend.r : cur.rgb[0];
    const pg = pend.hasSample ? pend.g : cur.rgb[1];
    const pb = pend.hasSample ? pend.b : cur.rgb[2];
    if (pr > 2 || pg > 2 || pb > 2) {
      const pInt = pend.hasSample ? pend.intensity : cur.intensity;
      const initSpawn = pickScatteredTowerSpawn(resolveTowerIntensity(pInt, pr, pg, pb));
      pend.leftU = initSpawn.leftU;
      pend.rightU = initSpawn.rightU;
      pend.dLeftOffset = initSpawn.dLeftOffset;
      pend.dRightOffset = initSpawn.dRightOffset;
    }
  }

  const projectX = (u, d) => {
    const z = zNear + d;
    return cx + (u - camWorldX) * (zRef / (z < minProjZ ? minProjZ : z));
  };
  const projectY = (_u, d, yH = 0) => {
    const z = zNear + d;
    const safeZ = z < minProjZ ? minProjZ : z;
    return yHorizon + (camWorldH - yH) * (zRef / safeZ);
  };

  // Consistent ~0.88px foreground Euclidean gap in highway space (shrinks naturally under perspective)
  const shrink = Math.max(0.84, Math.min(0.92, 1 - (1.5 * 0.88) / rowH));
  const scrollPx = lightsLaneState.scrollPhase * rowH;
  const maxRows = Math.min(
    lightsLaneState.historyCount + 1,
    Math.ceil((maxDist + rowH) / rowH) + 1
  );

  const traceProjectedTri = (u0, d0, u1, d1, u2, d2, yH = 0) => {
    const cu = (u0 + u1 + u2) / 3;
    const cd = (d0 + d1 + d2) / 3;
    const iu0 = cu + (u0 - cu) * shrink;
    const id0 = cd + (d0 - cd) * shrink;
    const iu1 = cu + (u1 - cu) * shrink;
    const id1 = cd + (d1 - cd) * shrink;
    const iu2 = cu + (u2 - cu) * shrink;
    const id2 = cd + (d2 - cd) * shrink;

    ctx.moveTo(projectX(iu0, id0), projectY(iu0, id0, yH));
    ctx.lineTo(projectX(iu1, id1), projectY(iu1, id1, yH));
    ctx.lineTo(projectX(iu2, id2), projectY(iu2, id2, yH));
    ctx.closePath();
  };

  const drawZigzagStrip = (u0, dFar, dNear, numTris, slantRight, fillUp, fillDown, yH = 0) => {
    ctx.beginPath();
    for (let k = 0; k < numTris; k++) {
      const pointsUp = slantRight ? (k & 1) === 0 : (k & 1) === 1;
      if (!pointsUp) continue;
      traceProjectedTri(
        u0 + (k + 1) * halfW, dFar,
        u0 + k * halfW, dNear,
        u0 + (k + 2) * halfW, dNear,
        yH
      );
    }
    ctx.fillStyle = fillUp;
    ctx.fill();

    ctx.beginPath();
    for (let k = 0; k < numTris; k++) {
      const pointsUp = slantRight ? (k & 1) === 0 : (k & 1) === 1;
      if (pointsUp) continue;
      traceProjectedTri(
        u0 + k * halfW, dFar,
        u0 + (k + 2) * halfW, dFar,
        u0 + (k + 1) * halfW, dNear,
        yH
      );
    }
    ctx.fillStyle = fillDown;
    ctx.fill();
  };

  // Cache per-column two-component diffuser profile keyed on geometry (only recomputed on resize)
  const falloffKey = `${width}|${height}|${stripTris}`;
  let ledFalloff = lightsLaneState.ledFalloff;
  if (lightsLaneState.ledFalloffKey !== falloffKey || !ledFalloff) {
    ledFalloff = new Float32Array(5 * stripTris);
    for (let i = 0; i < 5; i++) {
      const center = playerLedCenters[i];
      const coreSigma = playerLedCoreSigmas[i];
      const bleedSigma = playerLedBleedSigmas[i];
      const invCore2 = 1 / Math.max(1, coreSigma * coreSigma);
      const invBleed2 = 1 / Math.max(1, bleedSigma * bleedSigma);
      const bleedW = playerLedBleedWeights[i];
      const coreW = 1 - bleedW;
      const peak = playerLedPeaks[i];
      const rowOff = i * stripTris;
      for (let k = 0; k < stripTris; k++) {
        const triU = stripStartU + (k + 1) * halfW;
        const du = triU - center;
        const du2 = du * du;
        const w = peak * (coreW * Math.exp(-du2 * invCore2) + bleedW * Math.exp(-du2 * invBleed2));
        ledFalloff[rowOff + k] = w >= 0.015 ? w : 0;
      }
    }
    lightsLaneState.ledFalloff = ledFalloff;
    lightsLaneState.ledMaskFalloff = new Array(32).fill(null);
    lightsLaneState.ledFalloffKey = falloffKey;
  }
  const getLedMaskFalloff = (mask) => {
    let arr = lightsLaneState.ledMaskFalloff[mask];
    if (!arr) {
      arr = new Float32Array(stripTris);
      for (let k = 0; k < stripTris; k++) {
        let g = 0;
        if (mask & 1) g += ledFalloff[k];
        if (mask & 2) g += ledFalloff[stripTris + k];
        if (mask & 4) g += ledFalloff[stripTris * 2 + k];
        if (mask & 8) g += ledFalloff[stripTris * 3 + k];
        if (mask & 16) g += ledFalloff[stripTris * 4 + k];
        arr[k] = g <= 0.015 ? 0 : (g > 1 ? 1 : g);
      }
      lightsLaneState.ledMaskFalloff[mask] = arr;
    }
    return arr;
  };

  // Precompute constant per-edge unit-normal lighting factors for ▲ and ▼ tower prisms once per frame
  // (eliminates ~1,500 Math.hypot() square roots per frame inside drawLightbarTowerPrism)
  const slantLen = Math.hypot(rowH, towerHalfW) || 1;
  const slantNx = rowH / slantLen;
  const slantNz = towerHalfW / slantLen;
  const computeEdgeLight = (nx, nz) => {
    const dot = Math.max(0, Math.min(1, 0.5 + 0.5 * (nx * 0.45 - nz * 0.89)));
    return [0.66 + 0.34 * dot, 0.55 + 0.45 * dot];
  };
  // ▲ CW edges: e0=(top->right): (+rowH, +towerHalfW), e1=(right->left): (0, -2*towerHalfW), e2=(left->top): (-rowH, +towerHalfW)
  const upL0 = computeEdgeLight(slantNx, slantNz);
  const upL1 = computeEdgeLight(0, -1);
  const upL2 = computeEdgeLight(-slantNx, slantNz);
  const upEdgeShade = [upL0[0], upL1[0], upL2[0]];
  const upEdgeLift = [upL0[1], upL1[1], upL2[1]];
  // ▼ CW edges: e0=(left->right): (0, +2*towerHalfW), e1=(right->bottom): (+rowH, -towerHalfW), e2=(bottom->left): (-rowH, -towerHalfW)
  const dnL0 = computeEdgeLight(0, 1);
  const dnL1 = computeEdgeLight(slantNx, -slantNz);
  const dnL2 = computeEdgeLight(-slantNx, -slantNz);
  const dnEdgeShade = [dnL0[0], dnL1[0], dnL2[0]];
  const dnEdgeLift = [dnL0[1], dnL1[1], dnL2[1]];

  const drawLightbarTowerPrism = (u0, d0, u1, d1, u2, d2, towerH, rawInt, lr, lg, lb, pointsUp, wallAlpha, capAlpha, liftScale) => {
    const cu = (u0 + u1 + u2) / 3;
    const cd = (d0 + d1 + d2) / 3;
    const iu0 = cu + (u0 - cu) * shrink;
    const id0 = cd + (d0 - cd) * shrink;
    const iu1 = cu + (u1 - cu) * shrink;
    const id1 = cd + (d1 - cd) * shrink;
    const iu2 = cu + (u2 - cu) * shrink;
    const id2 = cd + (d2 - cd) * shrink;

    if (zNear + Math.max(id0, id1, id2) <= minProjZ) return;

    const bx0 = projectX(iu0, id0);
    const bx1 = projectX(iu1, id1);
    const bx2 = projectX(iu2, id2);
    // Horizontal frustum cull: skip towers completely outside [0, width]
    if ((bx0 < 0 && bx1 < 0 && bx2 < 0) || (bx0 > width && bx1 > width && bx2 > width)) return;

    const bu = towerScratchBu;
    const bd = towerScratchBd;
    const bx = towerScratchBx;
    const by = towerScratchBy;
    const ty = towerScratchTy;
    bu[0] = iu0; bu[1] = iu1; bu[2] = iu2;
    bd[0] = id0; bd[1] = id1; bd[2] = id2;
    bx[0] = bx0; bx[1] = bx1; bx[2] = bx2;
    by[0] = projectY(iu0, id0, 0); by[1] = projectY(iu1, id1, 0); by[2] = projectY(iu2, id2, 0);
    ty[0] = projectY(iu0, id0, towerH); ty[1] = projectY(iu1, id1, towerH); ty[2] = projectY(iu2, id2, towerH);

    const edgeShade = pointsUp ? upEdgeShade : dnEdgeShade;
    const edgeLift = pointsUp ? upEdgeLift : dnEdgeLift;
    const baseCoreLift = (10 + 34 * rawInt) * liftScale;
    // Draw only front-facing vertical diffuser walls using CW outward normal in (u, d)
    for (let e = 0; e < 3; e++) {
      const n = e === 2 ? 0 : e + 1;
      const p0u = bu[e];
      const p0d = bd[e];
      const p1u = bu[n];
      const p1d = bd[n];
      const nu = -(p1d - p0d);
      const nd = p1u - p0u;
      if (nu * (camWorldX - (p0u + p1u) * 0.5) + nd * (-zNear - (p0d + p1d) * 0.5) <= 0) continue;

      const shade = edgeShade[e];
      const coreLift = baseCoreLift * edgeLift[e];
      const wr = Math.min(255, Math.round(lr * shade + coreLift));
      const wg = Math.min(255, Math.round(lg * shade + coreLift));
      const wb = Math.min(255, Math.round(lb * shade + coreLift));

      ctx.beginPath();
      ctx.moveTo(bx[e], by[e]);
      ctx.lineTo(bx[n], by[n]);
      ctx.lineTo(bx[n], ty[n]);
      ctx.lineTo(bx[e], ty[e]);
      ctx.closePath();
      ctx.fillStyle = `rgba(${wr}, ${wg}, ${wb}, ${wallAlpha})`;
      ctx.fill();
    }

    // Draw luminous roof cap only when the camera is above the tower top
    if (camWorldH > towerH) {
      const capLift = ((pointsUp ? 26 : 16) + 28 * rawInt) * liftScale;
      const cr = Math.min(255, Math.round(lr + capLift));
      const cg = Math.min(255, Math.round(lg + capLift));
      const cb = Math.min(255, Math.round(lb + capLift));
      ctx.beginPath();
      ctx.moveTo(bx[0], ty[0]);
      ctx.lineTo(bx[1], ty[1]);
      ctx.lineTo(bx[2], ty[2]);
      ctx.closePath();
      ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${capAlpha})`;
      ctx.fill();
    }
  };

  const drawLightbarTowerStrip = (u0, dFar, dNear, slantRight, towerH, rawInt, lr, lg, lb, fadeAlpha) => {
    const dimAlpha = Math.min(1, 0.28 + rawInt * 4.2);
    const liftScale = Math.min(1, rawInt * 3.5);
    const wallAlpha = (0.94 * dimAlpha * fadeAlpha).toFixed(3);
    const capAlpha = (0.98 * dimAlpha * fadeAlpha).toFixed(3);
    // Draw farther-centroid ▼ triangle first, then nearer-centroid ▲ triangle for exact far-to-near occlusion
    const firstK = slantRight ? 1 : 0;
    const secondK = slantRight ? 0 : 1;
    for (let pass = 0; pass < 2; pass++) {
      const k = pass === 0 ? firstK : secondK;
      const pointsUp = slantRight ? (k & 1) === 0 : (k & 1) === 1;
      if (pointsUp) {
        drawLightbarTowerPrism(
          u0 + (k + 1) * towerHalfW, dFar,
          u0 + (k + 2) * towerHalfW, dNear,
          u0 + k * towerHalfW, dNear,
          towerH, rawInt, lr, lg, lb, true, wallAlpha, capAlpha, liftScale
        );
      } else {
        drawLightbarTowerPrism(
          u0 + k * towerHalfW, dFar,
          u0 + (k + 2) * towerHalfW, dFar,
          u0 + (k + 1) * towerHalfW, dNear,
          towerH, rawInt, lr, lg, lb, false, wallAlpha, capAlpha, liftScale
        );
      }
    }
  };

  const getRowSample = (r) => {
    if (r === 0) {
      return active
        ? {
            r: lightsLaneState.pending.hasSample ? lightsLaneState.pending.r : lightsLaneState.current.rgb[0],
            g: lightsLaneState.pending.hasSample ? lightsLaneState.pending.g : lightsLaneState.current.rgb[1],
            b: lightsLaneState.pending.hasSample ? lightsLaneState.pending.b : lightsLaneState.current.rgb[2],
            intensity: lightsLaneState.pending.hasSample ? lightsLaneState.pending.intensity : lightsLaneState.current.intensity,
            p: lightsLaneState.pending.hasSample ? lightsLaneState.pending.p : lightsLaneState.current.playerLights,
            mute: lightsLaneState.pending.hasSample ? lightsLaneState.pending.mute : lightsLaneState.current.muteLight,
            leftU: lightsLaneState.pending.leftU,
            rightU: lightsLaneState.pending.rightU,
            dLeftOffset: lightsLaneState.pending.dLeftOffset,
            dRightOffset: lightsLaneState.pending.dRightOffset,
          }
        : null;
    }
    return getLightsHistoryAt(r - 1);
  };

  let drewAnyLit = false;

  // Pass 1a: Underground Mute LED layer — single wide solid-color amber zigzag lane centered under P3
  // Pass 1b: 3D Player LED crystal prism towers centered on ground level (-towerH/2 .. +towerH/2)
  //          (drawn strictly far-to-near, ▼ before ▲, outer-to-inner toward camWorldX for exact 3D occlusion)
  const maxPlayerTowerH = maxTowerH * 0.10;
  if (!lightsLaneState.rowGlows || lightsLaneState.rowGlows.length !== stripTris) {
    lightsLaneState.rowGlows = new Float32Array(stripTris);
  }
  const rowGlows = lightsLaneState.rowGlows;

  const halfWShrink = halfW * shrink;
  const WALL_EXTRUDE_MIN_PX = 1.1;

  const queuePlayerLedPrism = (k, pointsUp, alpha, yBaseFar, yBaseNear, scaleFar, scaleNear, idFar, idNear) => {
    const towerH = alpha * maxPlayerTowerH;
    const halfH = towerH * 0.5;
    const cu = stripStartU + (k + 1) * halfW;
    const iuLeft = cu - halfWShrink;
    const iuRight = cu + halfWShrink;

    const screenH = towerH * scaleNear;
    const drawWalls = screenH >= WALL_EXTRUDE_MIN_PX;
    const halfFarPx = halfH * scaleFar;
    const halfNearPx = halfH * scaleNear;
    const tyFar = yBaseFar - halfFarPx;
    const tyNear = yBaseNear - halfNearPx;
    const bIdx = Math.max(0, Math.min(PLAYER_FLAT_BUCKETS - 1, Math.floor(alpha * PLAYER_FLAT_BUCKETS)));

    if (pointsUp) {
      const x0 = cx + (cu - camWorldX) * scaleFar;
      const x1 = cx + (iuRight - camWorldX) * scaleNear;
      const x2 = cx + (iuLeft - camWorldX) * scaleNear;
      if ((x1 < 0 && x2 < 0) || (x1 > width && x2 > width)) return;

      if (drawWalls) {
        const byFar = yBaseFar + halfFarPx;
        const byNear = yBaseNear + halfNearPx;
        const halfD = (idFar + idNear) * 0.5;
        const nu0 = idFar - idNear;
        const nd0 = halfWShrink;
        if (nu0 * (camWorldX - (cu + iuRight) * 0.5) + nd0 * (-zNear - halfD) > 0) {
          pushPlayerQuad(playerWallBatch0, bIdx, x0, byFar, x1, byNear, x1, tyNear, x0, tyFar);
        }
        const nu2 = idNear - idFar;
        const nd2 = halfWShrink;
        if (nu2 * (camWorldX - (iuLeft + cu) * 0.5) + nd2 * (-zNear - halfD) > 0) {
          pushPlayerQuad(playerWallBatch1, bIdx, x2, byNear, x0, byFar, x0, tyFar, x2, tyNear);
        }
        pushPlayerQuad(playerWallBatch2, bIdx, x1, byNear, x2, byNear, x2, tyNear, x1, tyNear);
      }
      pushPlayerFlatTri(bIdx, x0, tyFar, x1, tyNear, x2, tyNear);
    } else {
      const x0 = cx + (iuLeft - camWorldX) * scaleFar;
      const x1 = cx + (iuRight - camWorldX) * scaleFar;
      const x2 = cx + (cu - camWorldX) * scaleNear;
      if ((x0 < 0 && x1 < 0) || (x0 > width && x1 > width)) return;

      if (drawWalls) {
        const byFar = yBaseFar + halfFarPx;
        const byNear = yBaseNear + halfNearPx;
        const halfD = (idFar + idNear) * 0.5;
        const nu1 = idFar - idNear;
        const nd1 = -halfWShrink;
        if (nu1 * (camWorldX - (iuRight + cu) * 0.5) + nd1 * (-zNear - halfD) > 0) {
          pushPlayerQuad(playerWallBatch0, bIdx, x1, byFar, x2, byNear, x2, tyNear, x1, tyFar);
        }
        const nu2 = idNear - idFar;
        const nd2 = -halfWShrink;
        if (nu2 * (camWorldX - (cu + iuLeft) * 0.5) + nd2 * (-zNear - halfD) > 0) {
          pushPlayerQuad(playerWallBatch1, bIdx, x2, byNear, x0, byFar, x0, tyFar, x2, tyNear);
        }
      }
      pushPlayerFlatTri(bIdx, x0, tyFar, x1, tyFar, x2, tyNear);
    }
  };

  // Pass 1a: Draw full underground Mute LED lane first so translucent Player LED towers composite cleanly over it
  for (let r = maxRows - 1; r >= 0; r--) {
    const dNear = (r - 1) * rowH + scrollPx;
    const dFar = r * rowH + scrollPx;
    const rowCenterD = (r - 0.5) * rowH + scrollPx;
    const ageSec = Math.max(0, rowCenterD / pxPerSec);
    if (ageSec >= LIGHTS_LANE_FADE_SEC) continue;

    const ageFrac = ageSec / LIGHTS_LANE_FADE_SEC;
    const fadeT = Math.max(0, Math.min(1, (ageFrac - 0.50) / 0.50));
    const fadeAlpha = 1 - fadeT * fadeT * (3 - 2 * fadeT);
    if (fadeAlpha <= 0.01) continue;

    const sample = getRowSample(r);
    if (!sample || !sample.mute) continue;

    drewAnyLit = true;
    const rowId = lightsLaneState.rowOffset - r;
    const slantRight = (rowId & 1) === 0;
    const muteUp = `rgba(182, 120, 36, ${(0.72 * fadeAlpha).toFixed(3)})`;
    const muteDown = `rgba(156, 84, 12, ${(0.70 * fadeAlpha).toFixed(3)})`;
    drawZigzagStrip(muteStartU, dFar, dNear, muteTris, slantRight, muteUp, muteDown, muteUndergroundY);
  }

  // Pass 1b: Draw 3D translucent Player LED crystal towers far-to-near
  for (let r = maxRows - 1; r >= 0; r--) {
    const dNear = (r - 1) * rowH + scrollPx;
    const dFar = r * rowH + scrollPx;
    const rowCenterD = (r - 0.5) * rowH + scrollPx;
    const ageSec = Math.max(0, rowCenterD / pxPerSec);
    if (ageSec >= LIGHTS_LANE_FADE_SEC) continue;

    // Smooth ~6s horizon fade-out (vivid through foreground/midground, easing smoothly to 0 at 6.0s)
    const ageFrac = ageSec / LIGHTS_LANE_FADE_SEC;
    const fadeT = Math.max(0, Math.min(1, (ageFrac - 0.50) / 0.50));
    const fadeAlpha = 1 - fadeT * fadeT * (3 - 2 * fadeT);
    if (fadeAlpha <= 0.01) continue;

    const sample = getRowSample(r);
    if (!sample) continue;

    const p = sample.p;
    const pMask = (p[0] ? 1 : 0) | (p[1] ? 2 : 0) | (p[2] ? 4 : 0) | (p[3] ? 8 : 0) | (p[4] ? 16 : 0);
    if (pMask === 0) continue;

    drewAnyLit = true;
    const rowId = lightsLaneState.rowOffset - r;
    const slantRight = (rowId & 1) === 0;
    const maskFalloff = getLedMaskFalloff(pMask);

    // Compute dithered opacity per column in this row (1 LUT lookup per column via 5-bit LED mask)
    const rowHashBase = Math.imul(rowId, 374761393);
    for (let k = 0; k < stripTris; k++) {
      const glow = maskFalloff[k];
      if (glow === 0) {
        rowGlows[k] = 0;
        continue;
      }

      // World-locked deterministic hash so dithered frosted-plastic grain scrolls smoothly with each row
      let h = rowHashBase ^ Math.imul(k, 668265263);
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      const grain = ((h ^ (h >>> 16)) >>> 0) / 4294967296 - 0.5;

      const falloffMask = Math.min(1, 3.6 * glow * (1 - glow * 0.85));
      const texturedGlow = glow + grain * 0.42 * falloffMask;
      if (texturedGlow < 0.045) {
        rowGlows[k] = 0;
        continue;
      }
      const alpha = (texturedGlow > 1 ? 1 : texturedGlow) * fadeAlpha;
      rowGlows[k] = alpha >= 0.02 ? alpha : 0;
    }

    const cdDn = (dFar + dFar + dNear) / 3;
    const idDnFar = cdDn + (dFar - cdDn) * shrink;
    const idDnNear = cdDn + (dNear - cdDn) * shrink;
    const scaleDnFar = zRef / Math.max(minProjZ, zNear + idDnFar);
    const scaleDnNear = zRef / Math.max(minProjZ, zNear + idDnNear);
    const yDnFar = yHorizon + camWorldH * scaleDnFar;
    const yDnNear = yHorizon + camWorldH * scaleDnNear;

    const cdUp = (dFar + dNear + dNear) / 3;
    const idUpFar = cdUp + (dFar - cdUp) * shrink;
    const idUpNear = cdUp + (dNear - cdUp) * shrink;
    const scaleUpFar = zRef / Math.max(minProjZ, zNear + idUpFar);
    const scaleUpNear = zRef / Math.max(minProjZ, zNear + idUpNear);
    const yUpFar = yHorizon + camWorldH * scaleUpFar;
    const yUpNear = yHorizon + camWorldH * scaleUpNear;

    // Fast path for distant flat rows (~75-85% of all rows): single linear pass directly into 16 flat buckets
    const rowCanExtrude = maxPlayerTowerH * scaleUpNear >= WALL_EXTRUDE_MIN_PX || maxPlayerTowerH * scaleDnNear >= WALL_EXTRUDE_MIN_PX;
    if (!rowCanExtrude) {
      for (let k = 0; k < stripTris; k++) {
        const a = rowGlows[k];
        if (a <= 0) continue;
        const pointsUp = slantRight ? (k & 1) === 0 : (k & 1) === 1;
        if (pointsUp) {
          queuePlayerLedPrism(k, true, a, yUpFar, yUpNear, scaleUpFar, scaleUpNear, idUpFar, idUpNear);
        } else {
          queuePlayerLedPrism(k, false, a, yDnFar, yDnNear, scaleDnFar, scaleDnNear, idDnFar, idDnNear);
        }
      }
      continue;
    }

    flushPlayerFlatBuckets(ctx);

    // Foreground extruded rows: batch all walls + caps per parity (▼ then ▲) so draw calls drop ~20x
    // while keeping exact far-to-near 3D occlusion between ▼, ▲, walls, and roof caps.
    for (let k = slantRight ? 1 : 0; k < stripTris; k += 2) {
      const a = rowGlows[k];
      if (a <= 0) continue;
      queuePlayerLedPrism(k, false, a, yDnFar, yDnNear, scaleDnFar, scaleDnNear, idDnFar, idDnNear);
    }
    flushPlayerQuadBatch(ctx, playerWallBatch0, PLAYER_WALL_DN_FR_16);
    flushPlayerQuadBatch(ctx, playerWallBatch1, PLAYER_WALL_DN_FL_16);
    flushPlayerFlatBuckets(ctx);

    for (let k = slantRight ? 0 : 1; k < stripTris; k += 2) {
      const a = rowGlows[k];
      if (a <= 0) continue;
      queuePlayerLedPrism(k, true, a, yUpFar, yUpNear, scaleUpFar, scaleUpNear, idUpFar, idUpNear);
    }
    flushPlayerQuadBatch(ctx, playerWallBatch0, PLAYER_WALL_UP_BR_16);
    flushPlayerQuadBatch(ctx, playerWallBatch1, PLAYER_WALL_UP_BL_16);
    flushPlayerQuadBatch(ctx, playerWallBatch2, PLAYER_WALL_UP_FR_16);
    flushPlayerFlatBuckets(ctx);
  }
  flushPlayerFlatBuckets(ctx);

  // Pass 2: Wide flanking Lightbar towers — each tower stays permanently anchored at its spawn-time depth offset
  //         and is depth-sorted far-to-near so camera movement never shifts placed towers or breaks occlusion
  const drawList = lightsLaneState.towerDrawList;
  let towerCount = 0;
  const pushTower = (u0, dFar, dNear, slantRight, towerH, rawInt, lr, lg, lb, fadeAlpha) => {
    let item = drawList[towerCount];
    if (!item) {
      item = { u0: 0, dFar: 0, dNear: 0, slantRight: false, towerH: 0, rawInt: 0, lr: 0, lg: 0, lb: 0, fadeAlpha: 0 };
      drawList[towerCount] = item;
    }
    item.u0 = u0;
    item.dFar = dFar;
    item.dNear = dNear;
    item.slantRight = slantRight;
    item.towerH = towerH;
    item.rawInt = rawInt;
    item.lr = lr;
    item.lg = lg;
    item.lb = lb;
    item.fadeAlpha = fadeAlpha;
    towerCount++;
  };

  for (let r = maxRows - 1; r >= 0; r--) {
    const rowCenterD = (r - 0.5) * rowH + scrollPx;
    const ageSec = Math.max(0, rowCenterD / pxPerSec);
    if (ageSec >= LIGHTS_LANE_FADE_SEC) continue;

    const ageFrac = ageSec / LIGHTS_LANE_FADE_SEC;
    const fadeT = Math.max(0, Math.min(1, (ageFrac - 0.50) / 0.50));
    const fadeAlpha = 1 - fadeT * fadeT * (3 - 2 * fadeT);
    if (fadeAlpha <= 0.01) continue;

    const sample = getRowSample(r);
    if (!sample) continue;
    const hasRgb = sample.r > 2 || sample.g > 2 || sample.b > 2;
    if (!hasRgb) continue;

    drewAnyLit = true;
    const leftU = typeof sample.leftU === 'number' ? sample.leftU : (-minLeftInnerU - 3 * towerHalfW);
    const rightU = typeof sample.rightU === 'number' ? sample.rightU : minRightInnerU;
    const leftOff = typeof sample.dLeftOffset === 'number'
      ? sample.dLeftOffset
      : Math.max(0, zRef * ((minLeftInnerU + camWorldX) / Math.max(1, cx)) - zNear);
    const rightOff = typeof sample.dRightOffset === 'number'
      ? sample.dRightOffset
      : Math.max(0, zRef * ((minRightInnerU - camWorldX) / Math.max(1, cx)) - zNear);
    const dLeftNear = (r - 1) * rowH + scrollPx + leftOff;
    const dLeftFar = r * rowH + scrollPx + leftOff;
    const dRightNear = (r - 1) * rowH + scrollPx + rightOff;
    const dRightFar = r * rowH + scrollPx + rightOff;
    const rowId = lightsLaneState.rowOffset - r;
    const slantRight = (rowId & 1) === 0;
    const maxRgb = Math.max(sample.r, sample.g, sample.b) & 255;
    const rgbScale = TOWER_RGB_SCALE_LUT[maxRgb];
    const lr = Math.min(255, Math.round(sample.r * rgbScale));
    const lg = Math.min(255, Math.round(sample.g * rgbScale));
    const lb = Math.min(255, Math.round(sample.b * rgbScale));
    const rawInt = resolveTowerIntensity(sample.intensity, sample.r, sample.g, sample.b);
    const towerH = Math.max(1.5, TOWER_H_CURVE_LUT[Math.round(rawInt * 255)] * maxTowerH);
    pushTower(leftU, dLeftFar, dLeftNear, slantRight, towerH, rawInt, lr, lg, lb, fadeAlpha);
    pushTower(rightU, dRightFar, dRightNear, slantRight, towerH, rawInt, lr, lg, lb, fadeAlpha);
  }

  // Insertion sort active slice far-to-near (nearly sorted already -> O(n) with zero allocations)
  for (let i = 1; i < towerCount; i++) {
    const cur = drawList[i];
    const curD = cur.dFar;
    let j = i - 1;
    while (j >= 0 && drawList[j].dFar < curD) {
      drawList[j + 1] = drawList[j];
      j--;
    }
    drawList[j + 1] = cur;
  }

  for (let i = 0; i < towerCount; i++) {
    const t = drawList[i];
    drawLightbarTowerStrip(t.u0, t.dFar, t.dNear, t.slantRight, t.towerH, t.rawInt, t.lr, t.lg, t.lb, t.fadeAlpha);
  }

  if (drewAnyLit) {
    applyLightsEmissiveBloom(ctx, lightsLaneCanvas, width, height);
  }

  ctx.restore();
  if (!drewAnyLit && !hasLightsLaneActivity()) {
    lightsLaneState.clearedWhileIdle = true;
    lightsLaneState.lastFrameMs = 0;
    lightsHighwayCamera.lastFrameMs = 0;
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

function applyDualSenseLights(energy, { forceSend = false, immediateIdle = false } = {}) {
  if (!demoControls.isLightsEnabled || !dualsense.isConnected) {
    stopIdleLightsPulse();
    return;
  }
  const nowMs = performance.now();
  const beatRemainMs = isAudioStreaming && lastBeatBlinkMs > 0 ? 110 - (nowMs - lastBeatBlinkMs) : 0;
  const downbeatRemainMs = isAudioStreaming && lastDownbeatBlinkMs > 0 ? 130 - (nowMs - lastDownbeatBlinkMs) : 0;
  const isBeatBlink = beatRemainMs > 0;
  const isDownbeatBlink = downbeatRemainMs > 0;
  const isMuted = !dualsense.controls.isSoundEnabled && !dualsense.controls.isHapticsEnabled;
  const measurePhase = getMeasurePhase(nowMs);
  const lights = computeLightsFromEnergy(energy, isLowBattery, isBeatBlink, isDownbeatBlink, isMuted, measurePhase);
  const rawIntensity = Math.max(0, Math.min(1, (energy || 0) / 10));

  const hasOtherLedActivity =
    isLowBattery ||
    rawIntensity > 0.015 ||
    isBeatBlink ||
    isDownbeatBlink ||
    isMuted ||
    lights.muteLight !== 0 ||
    lights.rgb[0] > 0 || lights.rgb[1] > 0 || lights.rgb[2] > 0 ||
    lights.playerLights.some(Boolean);

  let lightbarIntensity = isDownbeatBlink ? Math.max(rawIntensity, 0.92) : rawIntensity;

  if (!hasOtherLedActivity) {
    if (idleLightsPulseState.idleSinceMs === null) {
      idleLightsPulseState.idleSinceMs = immediateIdle ? nowMs - IDLE_PULSE_DELAY_MS : nowMs;
    } else if (immediateIdle && nowMs - idleLightsPulseState.idleSinceMs < IDLE_PULSE_DELAY_MS) {
      idleLightsPulseState.idleSinceMs = nowMs - IDLE_PULSE_DELAY_MS;
    }
    const capturingActive = isAudioStreaming || isCapturing;
    lights.rgb = computeIdlePulseRgb(nowMs, capturingActive);
    lightbarIntensity = Math.max(lights.rgb[0], lights.rgb[1], lights.rgb[2]) / 255;
    ensureIdleLightsPulseTimer();
  } else {
    stopIdleLightsPulse();
  }

  if (forceSend || !lightsEqual(lights, lastSentLights)) {
    lastSentLights = {
      rgb: [lights.rgb[0], lights.rgb[1], lights.rgb[2]],
      playerLights: [...lights.playerLights],
      muteLight: lights.muteLight,
    };
    dualsense.setLights(lights);
  }
  recordLightsLaneSample(lights, lightbarIntensity);
  if (orientationVisualizer) {
    orientationVisualizer.updateLights(lights);
  }

  // Always schedule an expiration refresh so mute/downbeat blinks never stay stuck ON if audio pauses or goes silent
  if (beatBlinkOffTimer !== null) {
    clearTimeout(beatBlinkOffTimer);
    beatBlinkOffTimer = null;
  }
  if (isBeatBlink || isDownbeatBlink) {
    const nextRefreshMs = Math.ceil(Math.max(beatRemainMs, downbeatRemainMs)) + 12;
    beatBlinkOffTimer = setTimeout(() => {
      beatBlinkOffTimer = null;
      if (demoControls.isLightsEnabled && dualsense.isConnected) {
        applyDualSenseLights(lastEnergySample);
      }
    }, nextRefreshMs);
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
      const blob = new Blob([pitchTapWorkletCode + '\n' + mirTapWorkletCode], { type: 'application/javascript' });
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
      // Synths (piano/ocarina/drums) feed localMasterInput -> ALWAYS routed to both audio & haptics/visualizers
      const localMasterInput = trackNode(audioContext.createGain());
      localMasterInput.channelCount = 2;
      localMasterInput.channelCountMode = 'explicit';

      // Captured system/tab audio feeds localCaptureInput -> audio output can be muted independently
      // when USB DualSense is already the OS default playback device (avoids re-playing OS audio on Ch 0-1)
      const localCaptureInput = trackNode(audioContext.createGain());
      localCaptureInput.channelCount = 2;
      localCaptureInput.channelCountMode = 'explicit';
      localCaptureInput.channelInterpretation = 'discrete';

      const localCaptureToAudio = trackNode(audioContext.createGain());
      localCaptureToAudio.channelCount = 2;
      localCaptureToAudio.channelCountMode = 'explicit';
      localCaptureToAudio.gain.value = suppressCapturedAudioOutput ? 0.0 : 1.0;

      const audioMixBus = trackNode(audioContext.createGain());
      audioMixBus.channelCount = 2;
      audioMixBus.channelCountMode = 'explicit';
      localMasterInput.connect(audioMixBus);
      localCaptureInput.connect(localCaptureToAudio);
      localCaptureToAudio.connect(audioMixBus);

      const audioSplitter = trackNode(audioContext.createChannelSplitter(2));
      audioMixBus.connect(audioSplitter);
      const audioBusMerger = trackNode(audioContext.createChannelMerger(2));
      audioSplitter.connect(audioBusMerger, 0, 0);
      audioSplitter.connect(audioBusMerger, 1, 1);
      audioBusMerger.connect(audioInput);

      const analysisAndHapticBus = trackNode(audioContext.createGain());
      analysisAndHapticBus.channelCount = 2;
      analysisAndHapticBus.channelCountMode = 'explicit';
      localMasterInput.connect(analysisAndHapticBus);
      localCaptureInput.connect(analysisAndHapticBus);

      const splitter = trackNode(audioContext.createChannelSplitter(2));
      analysisAndHapticBus.connect(splitter);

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

      // Full-band stereo tap for real-time MIR worker (Speech, Vocals, Chords, Instruments)
      const mirTapNode = trackNode(new AudioWorkletNode(audioContext, 'mir-tap-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'explicit',
      }));
      audioBusMerger.connect(mirTapNode);
      mirTapNode.connect(dummyOutputGain);
      mirTapNode.port.onmessage = (e) => {
        if (!isMasterGraphActive || myGraphToken !== masterGraphToken) return;
        const { left, right } = e.data || {};
        if (!left || !right) return;
        if (mirWorker && isAnyMirPanelEnabled() && mirWorkerPending < MAX_MIR_WORKER_PENDING) {
          mirWorkerPending++;
          mirWorker.postMessage(
            { action: 'process-audio', left, right, currentTime: audioContext.currentTime },
            [left.buffer, right.buffer]
          );
        }
      };

      // Stereo PC speaker monitor bus (avoids summing L+R to mono at +6 dB)
      const localSpeakerGain = trackNode(audioContext.createGain());
      localSpeakerGain.gain.value = (!dualsense.isConnected && !isAudioStreaming) ? 1.0 : 0.0;
      audioBusMerger.connect(localSpeakerGain);
      localSpeakerGain.connect(audioContext.destination);

      masterInput = localMasterInput;
      captureBusInput = localCaptureInput;
      captureAudioPassthroughGain = localCaptureToAudio;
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
  captureBusInput = null;
  captureAudioPassthroughGain = null;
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
  if (beatBlinkOffTimer !== null) {
    clearTimeout(beatBlinkOffTimer);
    beatBlinkOffTimer = null;
  }
  measurePhaseState.lastBeatMs = 0;
  measurePhaseState.beatInMeasure = 0;
  measurePhaseState.beatsSinceDownbeat = 0;
  if (beatWorker) beatWorker.postMessage({ action: 'reset' });
  mirWorkerPending = 0;
  if (mirWorker) mirWorker.postMessage({ action: 'reset' });
  resetMirVizState();
  if (demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(0);
  }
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
        activeSourceNode.channelInterpretation = 'discrete';

        // Extract strictly Front L/R (Ch 0 & 1) and discard any Rear/Surround channels (Ch 2 & 3)
        // so 4-channel Quadraphonic DualSense haptic outputs are never mixed back into capture.
        const frontSplitter = audioContext.createChannelSplitter(4);
        frontSplitter.channelInterpretation = 'discrete';
        const frontOnlyMerger = audioContext.createChannelMerger(2);
        activeSourceNode.connect(frontSplitter);
        frontSplitter.connect(frontOnlyMerger, 0, 0);
        frontSplitter.connect(frontOnlyMerger, 1, 1);

        frontOnlyMerger.connect(captureBusInput || bus);
        if (captureAudioPassthroughGain) {
          captureAudioPassthroughGain.gain.value = suppressCapturedAudioOutput ? 0.0 : 1.0;
        }
        captureAnalyserNode = audioContext.createAnalyser();
        captureAnalyserNode.fftSize = 1024;
        captureAnalyserNodeR = audioContext.createAnalyser();
        captureAnalyserNodeR.fftSize = 1024;
        captureRawAnalyser = audioContext.createAnalyser();
        captureRawAnalyser.fftSize = 1024;
        captureRawAnalyser.smoothingTimeConstant = 0.25;
        captureTimeData = new Float32Array(captureAnalyserNode.fftSize);
        captureTimeDataR = new Float32Array(captureAnalyserNodeR.fftSize);
        captureRawTimeData = new Float32Array(captureRawAnalyser.fftSize);
        captureRawFreqData = new Float32Array(captureRawAnalyser.frequencyBinCount);
        frontOnlyMerger.connect(captureRawAnalyser);
        resetUsbFeedbackGuard({ unmute: true });
        const splitter = audioContext.createChannelSplitter(2);
        captureMeterNodes = [frontSplitter, frontOnlyMerger, splitter];
        if (typeof audioContext.createIIRFilter === 'function') {
          // Exact ITU-R BS.1770-4 48 kHz K-weighting stages on the audio thread
          const kStage1 = audioContext.createIIRFilter(
            [1.53512485958697, -2.69169618940638, 1.19839281085285],
            [1.0, -1.69065929318241, 0.73248077421585]
          );
          const kStage2 = audioContext.createIIRFilter(
            [1.0, -2.0, 1.0],
            [1.0, -1.99004745483398, 0.99007225036621]
          );
          frontOnlyMerger.connect(kStage1);
          kStage1.connect(kStage2);
          kStage2.connect(splitter);
          captureMeterNodes.push(kStage1, kStage2);
        } else {
          frontOnlyMerger.connect(splitter);
        }
        splitter.connect(captureAnalyserNode, 0);
        splitter.connect(captureAnalyserNodeR, 1);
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
  if (captureAnalyserNodeR) {
    try { captureAnalyserNodeR.disconnect(); } catch (e) {}
    captureAnalyserNodeR = null;
  }
  if (captureRawAnalyser) {
    try { captureRawAnalyser.disconnect(); } catch (e) {}
    captureRawAnalyser = null;
  }
  for (const n of captureMeterNodes) {
    try { n.disconnect(); } catch (e) {}
  }
  captureMeterNodes = [];
  captureTimeData = null;
  captureTimeDataR = null;
  captureRawTimeData = null;
  captureRawFreqData = null;
  resetUsbFeedbackGuard({ unmute: true });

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

let logoColormapCatalog = null;
let defaultColormapIndex = 0;
let selectedColormapIndex = null;
let hoveredLogoTriIndex = -1;
let isHoveringBrandLogo = false;
let lastLogoHoverHapticAt = 0;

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

function syncColorScrollPhase() {
  const phase = brandLogoScrollState.scrollPhase;
  if (waterfallVisualizer) waterfallVisualizer.setColorScrollPhase(phase);
  if (orientationVisualizer) orientationVisualizer.setColorScrollPhase(phase);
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
    syncColorScrollPhase();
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

  const triW = 13.4; // triH ≈ 11.6px, closely matching TRI_CONTROL_ROW_H (12px) and UI tessellated triangles
  const halfW = triW * 0.5;
  const triH = triW * 0.8660254;
  const padX = 14;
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

    // Unified ~0.88px Euclidean gap between adjacent tessellated triangles across the UI
    const cx = (x0 + x1 + x2) / 3;
    const cy = (y0 + y1 + y2) / 3;
    const shrink = 1 - (1.5 * TRI_ADJACENT_GAP_PX) / triH;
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
    return {
      p0x, p0y, p1x, p1y, p2x, p2y,
      x0, y0, x1, y1, x2, y2,
      cx, cy, r, gc, up, tx, shade,
    };
  });

  // Pin the default DullShark colormap to the triangle all the way in the lower-left corner
  let bestBottomLeftIdx = 0;
  let bestBottomLeftScore = -Infinity;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const score = t.r * 10000 - t.cx;
    if (score > bestBottomLeftScore) {
      bestBottomLeftScore = score;
      bestBottomLeftIdx = i;
    }
  }
  defaultColormapIndex = bestBottomLeftIdx;
  if (selectedColormapIndex === null) {
    selectedColormapIndex = defaultColormapIndex;
  }
  logoColormapCatalog = buildLogoColormapCatalog(tris, defaultColormapIndex);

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

function getActiveColormapIndex() {
  ensureBrandLogoLayout();
  if (!logoColormapCatalog || logoColormapCatalog.length === 0) return 0;
  const fallback = selectedColormapIndex !== null ? selectedColormapIndex : defaultColormapIndex;
  const idx = hoveredLogoTriIndex >= 0 ? hoveredLogoTriIndex : fallback;
  return Math.max(0, Math.min(logoColormapCatalog.length - 1, idx));
}

function getActiveColormapStops() {
  const idx = getActiveColormapIndex();
  return (logoColormapCatalog && logoColormapCatalog[idx]?.stops) || DEFAULT_COLORMAP_STOPS;
}

function syncActiveColormap({ redrawLogo = true } = {}) {
  const stops = getActiveColormapStops();
  activeColormapStops = stops;
  if (orientationVisualizer) {
    orientationVisualizer.setColormap(stops);
  }
  if (waterfallVisualizer) {
    waterfallVisualizer.setColormap(stops);
  }
  if (demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
  }
  if (redrawLogo) {
    drawBrandLogo();
  }
}

function pointInTriangle(px, py, x0, y0, x1, y1, x2, y2) {
  const d1 = (px - x1) * (y0 - y1) - (x0 - x1) * (py - y1);
  const d2 = (px - x2) * (y1 - y2) - (x1 - x2) * (py - y2);
  const d3 = (px - x0) * (y2 - y0) - (x2 - x0) * (py - y0);
  const hasNeg = (d1 < 0) || (d2 < 0) || (d3 < 0);
  const hasPos = (d1 > 0) || (d2 > 0) || (d3 > 0);
  return !(hasNeg && hasPos);
}

function hitTestBrandLogoTriangle(clientX, clientY) {
  if (!brandLogoCanvas) return -1;
  const layout = ensureBrandLogoLayout();
  if (!layout) return -1;
  const rect = brandLogoCanvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return -1;
  const lx = ((clientX - rect.left) / rect.width) * layout.cssW;
  const ly = ((clientY - rect.top) / rect.height) * layout.cssH;
  const { tris } = layout;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    if (pointInTriangle(lx, ly, t.x0, t.y0, t.x1, t.y1, t.x2, t.y2)) {
      return i;
    }
  }
  return -1;
}

function initBrandLogoColormapPicker() {
  if (!brandLogoCanvas) return;
  ensureBrandLogoLayout();

  const handlePointerMove = (e) => {
    const wasHovering = isHoveringBrandLogo;
    isHoveringBrandLogo = true;
    const hitIdx = hitTestBrandLogoTriangle(e.clientX, e.clientY);
    brandLogoCanvas.style.cursor = hitIdx >= 0 ? 'pointer' : '';
    if (hitIdx !== hoveredLogoTriIndex) {
      hoveredLogoTriIndex = hitIdx;
      if (hitIdx >= 0) {
        const now = performance.now();
        if (now - lastLogoHoverHapticAt >= 40) {
          lastLogoHoverHapticAt = now;
          haptics.trigger('hover');
        }
      }
      syncActiveColormap({ redrawLogo: true });
    } else if (!wasHovering) {
      drawBrandLogo();
    }
    syncBrandLogoCoastLoop();
  };

  const handlePointerLeave = () => {
    const hadHover = isHoveringBrandLogo || hoveredLogoTriIndex !== -1;
    isHoveringBrandLogo = false;
    brandLogoCanvas.style.cursor = '';
    if (hoveredLogoTriIndex !== -1) {
      hoveredLogoTriIndex = -1;
      syncActiveColormap({ redrawLogo: true });
    } else if (hadHover) {
      drawBrandLogo();
    }
    syncBrandLogoCoastLoop();
  };

  const handlePointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const hitIdx = hitTestBrandLogoTriangle(e.clientX, e.clientY);
    if (hitIdx < 0) return;
    isHoveringBrandLogo = true;
    hoveredLogoTriIndex = hitIdx;
    selectedColormapIndex = hitIdx;
    haptics.trigger('select');
    saveSettings();
    syncActiveColormap({ redrawLogo: true });
    const entry = logoColormapCatalog?.[hitIdx];
    log(`[Colormap] Selected #${hitIdx}${entry?.name ? ` (${entry.name})` : ''}`);
  };

  brandLogoCanvas.addEventListener('pointerenter', handlePointerMove);
  brandLogoCanvas.addEventListener('pointermove', handlePointerMove);
  brandLogoCanvas.addEventListener('pointerleave', handlePointerLeave);
  brandLogoCanvas.addEventListener('pointercancel', handlePointerLeave);
  brandLogoCanvas.addEventListener('pointerdown', handlePointerDown);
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
    brandLogoCanvas.style.height = 'auto';
    brandLogoCanvas.style.aspectRatio = `${cssW} / ${cssH}`;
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

  // Pass 2: faceted triangular pixels scrolling through the active colormap loop
  const scrollPhase = brandLogoScrollState.scrollPhase;
  const activeSelIdx = selectedColormapIndex !== null ? selectedColormapIndex : defaultColormapIndex;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const [br, bg, bb] = sampleDullSharkLedCycle(t.tx * 0.44 - scrollPhase);
    // Keep any deep return trough crisply readable on the dark background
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

  // Pass 3: While hovering the logo, light the currently selected colormap's triangle white
  //         (pulsing with the detected beat if a beat lock is active)
  if (isHoveringBrandLogo && activeSelIdx >= 0 && activeSelIdx < tris.length) {
    const sel = tris[activeSelIdx];
    const nowMs = performance.now();
    const beatStaleMs = Math.max(2500, measurePhaseState.beatPeriodMs * 4);
    const hasBeat =
      brandLogoScrollState.hasBeatLock &&
      brandLogoScrollState.lastBeatMs > 0 &&
      nowMs - brandLogoScrollState.lastBeatMs < beatStaleMs;
    const beatPulse = hasBeat ? Math.exp(-Math.max(0, nowMs - brandLogoScrollState.lastBeatMs) / 130) : 0;
    const pulseScale = 1 + 0.34 * beatPulse;

    const sx0 = sel.cx + (sel.p0x - sel.cx) * pulseScale;
    const sy0 = sel.cy + (sel.p0y - sel.cy) * pulseScale;
    const sx1 = sel.cx + (sel.p1x - sel.cx) * pulseScale;
    const sy1 = sel.cy + (sel.p1y - sel.cy) * pulseScale;
    const sx2 = sel.cx + (sel.p2x - sel.cx) * pulseScale;
    const sy2 = sel.cy + (sel.p2y - sel.cy) * pulseScale;

    ctx.save();
    ctx.shadowColor = `rgba(255, 255, 255, ${(0.78 + 0.22 * beatPulse).toFixed(3)})`;
    ctx.shadowBlur = 6 + 15 * beatPulse;
    ctx.beginPath();
    ctx.moveTo(sx0, sy0);
    ctx.lineTo(sx1, sy1);
    ctx.lineTo(sx2, sy2);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    if (beatPulse > 0.02) {
      ctx.strokeStyle = `rgba(255, 255, 255, ${(0.55 + 0.45 * beatPulse).toFixed(3)})`;
      ctx.lineWidth = 1.2 + 1.4 * beatPulse;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
    ctx.restore();
  }

  // Pass 4: Blue interactable outline around the hovered triangle
  if (hoveredLogoTriIndex >= 0 && hoveredLogoTriIndex < tris.length) {
    const hov = tris[hoveredLogoTriIndex];
    const outlineScale = 1.12;
    const ox0 = hov.cx + (hov.p0x - hov.cx) * outlineScale;
    const oy0 = hov.cy + (hov.p0y - hov.cy) * outlineScale;
    const ox1 = hov.cx + (hov.p1x - hov.cx) * outlineScale;
    const oy1 = hov.cy + (hov.p1y - hov.cy) * outlineScale;
    const ox2 = hov.cx + (hov.p2x - hov.cx) * outlineScale;
    const oy2 = hov.cy + (hov.p2y - hov.cy) * outlineScale;

    ctx.save();
    ctx.shadowColor = 'rgba(56, 189, 248, 0.85)';
    ctx.shadowBlur = 6;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.96)';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(ox0, oy0);
    ctx.lineTo(ox1, oy1);
    ctx.lineTo(ox2, oy2);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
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

  const nominalMs = (dualsense.transport === 'usb' || dualsense.controls.framesPerPacket === 1) ? 10.67 : 21.33;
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
const CAPTURE_LUFS_BLOCKS = 3; // 3 x 32 ms = ~96 ms K-weighted LUFS window (snappy enough for beat ripples)
const captureMeterHistory = new Float32Array(CAPTURE_METER_SLICES);
const captureLufsBlocks = new Float32Array(CAPTURE_LUFS_BLOCKS);
let captureLufsBlockPos = 0;
let captureLufsLastBlockMs = 0;
let captureLufsAccumSum = 0;
let captureLufsAccumCount = 0;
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
  captureLufsBlocks.fill(0);
  captureLufsBlockPos = 0;
  captureLufsLastBlockMs = 0;
  captureLufsAccumSum = 0;
  captureLufsAccumCount = 0;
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

function recordCaptureInputChunk(samplesL, samplesR, nowMs = performance.now()) {
  if (!samplesL || samplesL.length === 0) return;
  let sumSqL = 0;
  let sumSqR = 0;
  const len = samplesL.length;
  const hasR = Boolean(samplesR && samplesR.length === len);
  for (let i = 0; i < len; i++) {
    const sl = samplesL[i];
    sumSqL += sl * sl;
    const sr = hasR ? samplesR[i] : sl;
    sumSqR += sr * sr;
  }
  // ITU-R BS.1770-4 stereo sum of K-weighted channel mean-squares (G_L = G_R = 1.0)
  const meanSq = (sumSqL + sumSqR) / len;
  captureLufsAccumSum += meanSq;
  captureLufsAccumCount++;

  if (captureLufsLastBlockMs === 0) {
    captureLufsLastBlockMs = nowMs;
    captureLufsBlocks[captureLufsBlockPos] = meanSq;
    captureLufsBlockPos = (captureLufsBlockPos + 1) % CAPTURE_LUFS_BLOCKS;
    captureLufsAccumSum = 0;
    captureLufsAccumCount = 0;
  } else {
    const elapsed = nowMs - captureLufsLastBlockMs;
    if (elapsed >= CAPTURE_METER_STEP_MS) {
      const blockAvg = captureLufsAccumSum / Math.max(1, captureLufsAccumCount);
      const steps = Math.min(CAPTURE_LUFS_BLOCKS, Math.floor(elapsed / CAPTURE_METER_STEP_MS));
      captureLufsLastBlockMs += Math.floor(elapsed / CAPTURE_METER_STEP_MS) * CAPTURE_METER_STEP_MS;
      for (let s = 0; s < steps; s++) {
        captureLufsBlocks[captureLufsBlockPos] = s === steps - 1 ? blockAvg : blockAvg * 0.5;
        captureLufsBlockPos = (captureLufsBlockPos + 1) % CAPTURE_LUFS_BLOCKS;
      }
      captureLufsAccumSum = 0;
      captureLufsAccumCount = 0;
    }
  }

  let ringSum = 0;
  for (let i = 0; i < CAPTURE_LUFS_BLOCKS; i++) ringSum += captureLufsBlocks[i];
  const momMeanSq = ringSum / CAPTURE_LUFS_BLOCKS;
  const momentaryLufs = momMeanSq > 1e-10 ? Math.max(-70, -0.691 + 10 * Math.log10(momMeanSq)) : -70;
  // Map -44 .. -2 LUFS with a quadratic curve so typical -18..-6 LUFS music spans ~0.38..0.82
  // instead of pinning near 1.0, leaving headroom for loud hits and crisp ripples.
  const norm = Math.max(0, Math.min(1, (momentaryLufs + 44) / 42));
  const level = norm * norm;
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
    if (captureAnalyserNodeR && captureTimeDataR) {
      captureAnalyserNodeR.getFloatTimeDomainData(captureTimeDataR);
    }
    recordCaptureInputChunk(captureTimeData, captureTimeDataR, nowMs);
  } else {
    captureLufsBlocks.fill(0);
    captureLufsLastBlockMs = 0;
    captureLufsAccumSum = 0;
    captureLufsAccumCount = 0;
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

// Track viewport visibility of upper cards so scrolled-off controls don't burn rAF work
let isAudioCardVisible = true;
let isConnectionCardVisible = true;
if (typeof IntersectionObserver !== 'undefined') {
  const cardVisObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === audioCard) isAudioCardVisible = entry.isIntersecting;
      if (entry.target === spectralChartHeader) isConnectionCardVisible = entry.isIntersecting;
    }
  }, { threshold: 0 });
  if (audioCard) cardVisObserver.observe(audioCard);
  if (spectralChartHeader) cardVisObserver.observe(spectralChartHeader);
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
        const nowMs = performance.now();
        if (
          isConnectionCardVisible &&
          (brandLogoScrollState.hasBeatLock || brandLogoScrollState.smoothedRate > BRAND_LOGO_STOP_EPS || isHoveringBrandLogo)
        ) {
          perfHud.measure('logo.draw', () => {
            stepBrandLogoScroll(nowMs);
            drawBrandLogo();
          });
        }
        const currentEnergy = intensityHistory.length > 0 ? intensityHistory[intensityHistory.length - 1] : 0;
        if (waterfallVisualizer) {
          perfHud.measure('waterfall.render', () => {
            waterfallVisualizer.render(audioContext.currentTime, currentEnergy);
          });
        }
        if (isAudioStreaming && isCapturing && dualsense.transport === 'usb') {
          stepUsbFeedbackGuard(nowMs);
        }
        if (isAudioCardVisible && !isLightsExpanded) {
          if (dualsense.controls.isHapticsEnabled) {
            perfHud.measure('filter.draw', () => {
              drawFilterResponse();
            });
          }
          if (isAudioStreaming || isCapturing) {
            perfHud.measure('capture.meter', () => {
              drawCaptureMeter(nowMs);
            });
          } else if (isCapturePlayAnimating()) {
            perfHud.measure('capture.play', () => {
              drawCapturePlayButton(nowMs);
            });
          } else {
            capturePlayPhysics.lastFrameMs = 0;
          }
        }
        if (dualsense.isConnected) {
          if (isAudioCardVisible) {
            perfHud.measure('lights.draw', () => {
              drawLightsLaneDisplay(nowMs);
            });
          } else {
            lightsLaneState.lastFrameMs = nowMs;
          }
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
  waterfallVisualizer.setColormap(getActiveColormapStops());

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
      if (waterfallVisualizer) {
        waterfallVisualizer.showFft = e.target.checked;
        if (!isMasterGraphActive) {
          waterfallVisualizer.render(audioContext ? audioContext.currentTime : 0, 0);
        }
      }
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

  // --- MIR Analysis Worker (Speech, Vocals, Chords, Instruments) ---
  mirWorker = new Worker(new URL('./mir-worker.js', import.meta.url), { type: 'module' });
  attachWorkerErrorHandlers(mirWorker, 'MIR', () => { mirWorkerPending = 0; });
  mirWorker.onmessage = (e) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'audio-ack') {
      mirWorkerPending = Math.max(0, mirWorkerPending - 1);
      return;
    }
    if (msg.type === 'mir-status' && msg.status) {
      if (msg.status.silero) mirStatus.silero = msg.status.silero;
      if (msg.status.yamnet) mirStatus.yamnet = msg.status.yamnet;
      if (msg.status.firered) mirStatus.firered = msg.status.firered;
      updateMirBadges();
      return;
    }
    if (msg.type === 'mir-frame' && msg.data) {
      if (!isMasterGraphActive) return;
      perfHud.measure('mir.frame', () => {
        const d = msg.data;
        mirVizState.latestFrame = d;
        if (d.speech) pushMirHistory(mirVizState.speechHist, d.speech.prob || 0);
        if (d.vocals) pushMirHistory(mirVizState.vocalsHist, d.vocals.prob || 0);
        if (d.events) updateMirEventsSlots(d.events.top, performance.now());
        updateMirBadges();
        drawAllMirCanvases();
      });
    }
  };

  mirWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    config: getMirConfig(),
    modelUrls: {
      sileroVad: new URL('./model/silero_vad.onnx', window.location.href).href,
      yamnet: new URL('./model/yamnet.onnx', window.location.href).href,
      yamnetCsv: new URL('./model/yamnet_class_map.csv', window.location.href).href,
      fireredAed: new URL('./model/fireredvad_aed.onnx', window.location.href).href,
      fireredCmvn: new URL('./model/fireredvad_cmvn.ark', window.location.href).href,
    },
  });

  const syncMirConfig = () => {
    const cfg = getMirConfig();
    if (mirWorker) {
      mirWorker.postMessage({ action: 'set-config', config: cfg });
    }
    if (!cfg.speechEnabled) mirVizState.speechHist.fill(0);
    if (!cfg.vocalsEnabled) mirVizState.vocalsHist.fill(0);
    if (!cfg.eventsEnabled || mirVizState.eventsLastMode !== cfg.eventsMode) {
      resetMirEventsSlots();
      mirVizState.eventsLastMode = cfg.eventsMode;
    }
    updateMirBadges();
    drawAllMirCanvases();
    saveSettings();
  };

  for (const el of [
    toggleSpeechCb, speechModeSelect,
    toggleVocalsCb, vocalsModeSelect,
    toggleChordsCb, chordsModeSelect,
    toggleEventsCb, eventsModeSelect,
  ]) {
    if (el) el.addEventListener('change', syncMirConfig);
  }
  updateMirBadges();
  drawAllMirCanvases();
}

// --- System Audio Capture ---
async function stopCaptureSystemAudio() {
  isCapturing = false;
  isCapturePausedForFeedback = false;
  suppressCapturedAudioOutput = false;
  capturedDisplaySurface = null;
  if (captureAudioPassthroughGain) {
    captureAudioPassthroughGain.gain.value = 1.0;
  }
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
      let stream;
      isCapturePermissionPromptOpen = true;
      postCaptureFocusGrace = false;
      capturePermissionSettledAt = -1e9;
      simulatedCursor.resetGamepadState();
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            suppressLocalAudioPlayback: true,
            channelCount: { ideal: 4 },
          },
        });
      } finally {
        isCapturePermissionPromptOpen = false;
        capturePermissionSettledAt = performance.now();
        if (document.visibilityState === 'visible') {
          try { window.focus(); } catch {}
          if (!document.hasFocus()) {
            postCaptureFocusGrace = true;
            isWindowBlurred = false;
          }
        }
      }

      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) {
        alert("No audio track was shared. Please make sure to check 'Share audio' in the prompt.");
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      // When USB DualSense is the OS default playback device and capturing Entire Screen,
      // Windows already plays system audio to DualSense Ch 0-1, so mute captured audio passthrough
      // on Ch 0-1 (keeping haptics on Ch 2-3 plus DullShark synths & UI clicks/boops on Ch 0-1).
      const videoTrack = stream.getVideoTracks()[0];
      const displaySurface = videoTrack && typeof videoTrack.getSettings === 'function'
        ? videoTrack.getSettings().displaySurface
        : null;
      capturedDisplaySurface = displaySurface || null;
      suppressCapturedAudioOutput = false;
      if (dualsense.transport === 'usb' && displaySurface === 'monitor') {
        const isDefault = await dualsense.isUsbSinkSystemDefault();
        if (isDefault) {
          suppressCapturedAudioOutput = true;
          log('[Audio] USB DualSense is OS default output: muting captured audio passthrough on Ch 0-1 (haptics + synths/UI cues remain active).');
        }
      }

      window.activeMediaStream = stream;
      isCapturing = true;

      // Register ended listener immediately so stopping tab share mid-startup cleans up cleanly
      audioTracks[0].onended = () => {
        log("[Audio] System audio stream stopped by user.");
        stopCaptureSystemAudio();
      };

      const audioTrackSettings = typeof audioTracks[0].getSettings === 'function'
        ? audioTracks[0].getSettings()
        : null;
      log(
        `[Audio] System audio stream captured successfully (channels=${audioTrackSettings?.channelCount ?? 'unknown'}, rate=${audioTrackSettings?.sampleRate ?? 'unknown'}).`
      );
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

window.addEventListener('focus', () => {
  closeActiveNotification();
  if (!dualsense.isConnected && !dualsense._manuallyDisconnected) {
    dualsense.autoConnect(null, { retryOnFail: true });
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (document.hasFocus()) closeActiveNotification();
    if (!dualsense.isConnected && !dualsense._manuallyDisconnected) {
      dualsense.autoConnect(null, { retryOnFail: true });
    }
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
  updateControllerIdBadge(e.detail);
  updateUiState();
  updateSpeakerMonitorGain();
  if (audioContext && audioContext.state === 'suspended') {
    try { await audioContext.resume(); } catch (err) {}
  }
  if (isCapturing && window.activeMediaStream) {
    const videoTrack = window.activeMediaStream.getVideoTracks()[0];
    const displaySurface = videoTrack && typeof videoTrack.getSettings === 'function'
      ? videoTrack.getSettings().displaySurface
      : null;
    if (dualsense.transport === 'usb' && displaySurface === 'monitor') {
      suppressCapturedAudioOutput = await dualsense.isUsbSinkSystemDefault();
    } else {
      suppressCapturedAudioOutput = false;
    }
    if (captureAudioPassthroughGain) {
      captureAudioPassthroughGain.gain.value = suppressCapturedAudioOutput ? 0.0 : 1.0;
    }
  }
  const connectedTransport = e.detail?.transport || dualsense.transport;
  const mismatchInfo = getTransportMismatchInfo(connectedTransport);
  const feedbackPromptOpen = Boolean(feedbackWarningDialog && !feedbackWarningDialog.hidden);

  if (isCapturePausedForFeedback && connectedTransport === 'bluetooth') {
    // User switched to Bluetooth while holding their capture — resume automatically!
    isCapturePausedForFeedback = false;
    hideFeedbackWarningDialog();
    hideTransportWarningDialog();
  }

  if (isCapturing && !isAudioStreaming && !isCapturePausedForFeedback) {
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
    lastSentLights = null;
    applyDualSenseLights(lastEnergySample, { forceSend: true, immediateIdle: true });
  }
  if (mismatchInfo) {
    if (feedbackPromptOpen) {
      // Stay on the feedback prompt if the user accidentally re-picked USB while trying to switch
      if (feedbackSameDeviceNote) feedbackSameDeviceNote.hidden = false;
    } else {
      // Keep previously tried WebHID permissions intact while the warning is shown so the user
      // can see which entry is already "Paired" if they go back to pick the other DualSense.
      showTransportWarningDialog(mismatchInfo);
    }
  } else {
    hideTransportWarningDialog();
    hideFeedbackWarningDialog();
    // Connection initialized cleanly on the recommended transport — revoke any leftover permissions.
    dualsense.forgetOtherDevices();
  }
  notifyBackgroundConnection(true, e.detail?.productName);
});

dualsense.addEventListener('disconnect', (e) => {
  const isManual = Boolean(e.detail?.manual);
  // Keep transport & feedback prompts open even when the device is unplugged,
  // since unplugging USB (or turning off BT) helps ensure the user picks the right device.
  syncTransportWarningButtons();
  stopIdleLightsPulse();
  lastSentLights = null;
  if (beatBlinkOffTimer !== null) {
    clearTimeout(beatBlinkOffTimer);
    beatBlinkOffTimer = null;
  }
  isCreateHeld = false;
  releaseAllBandBrosNotes({ resetModifiers: true });
  resetUsbFeedbackGuard({ unmute: true });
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
  updateControllerIdBadge(null);
  updateUiState();
});

dualsense.addEventListener('keydown', (e) => {
  const key = e.detail?.key;
  if (!key) return;
  if (key === 'buttonMute') {
    toggleControllerMute();
    return;
  }
  if (key === 'buttonOptions') {
    if (!isGamepadActiveForPage()) return;
    toggleBandBrosMode();
    return;
  }
  if (isBandBrosMode) {
    if (!isGamepadActiveForPage()) return;
    if (key === 'buttonL1') {
      stepBandBrosOctave(-1);
      return;
    }
    if (key === 'buttonR1') {
      stepBandBrosOctave(1);
      return;
    }
    if (key in bandBrosModifiers) {
      bandBrosModifiers[key] = true;
      updateBandBrosPianoGuide();
      return;
    }
    const spec = BAND_BROS_BUTTON_BY_KEY[key];
    if (spec) {
      const midi = getBandBrosBaseMidi() + spec.offset + getBandBrosAccidentalShift();
      if (midi < 21 || midi > 108) return;
      const prevMidi = bandBrosHeldNotes.get(key);
      if (prevMidi !== undefined && prevMidi !== midi) {
        let heldElsewhere = activePianoMidi === prevMidi;
        for (const [k, m] of bandBrosHeldNotes) {
          if (k !== key && m === prevMidi) {
            heldElsewhere = true;
            break;
          }
        }
        if (!heldElsewhere) pianoSynth.noteOff(prevMidi);
      }
      bandBrosHeldNotes.set(key, midi);
      pianoSynth.noteOn(midi, 0.88);
      syncBandBrosPressedHighlights();
    }
    return;
  }
  if (key === 'buttonCreate') {
    isCreateHeld = true;
    return;
  }
  if (!(key in OOT_3D_OCARINA_BUTTONS)) return;
  if (!isGamepadActiveForPage()) return;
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
  if (!key) return;
  if (key in bandBrosModifiers && bandBrosModifiers[key]) {
    bandBrosModifiers[key] = false;
    if (isBandBrosMode) {
      updateBandBrosPianoGuide();
    }
  }
  if (bandBrosHeldNotes.has(key)) {
    const midi = bandBrosHeldNotes.get(key);
    bandBrosHeldNotes.delete(key);
    let stillHeld = activePianoMidi === midi;
    for (const m of bandBrosHeldNotes.values()) {
      if (m === midi) {
        stillHeld = true;
        break;
      }
    }
    if (!stillHeld && midi !== undefined) {
      pianoSynth.noteOff(midi);
    }
    syncBandBrosPressedHighlights();
  }
  if (isBandBrosMode) return;
  if (key === 'buttonCreate') {
    isCreateHeld = false;
    return;
  }
  if (!(key in OOT_3D_OCARINA_BUTTONS)) return;
  ocarinaSynth.releaseNote(key);
});

window.addEventListener('blur', () => {
  if (
    !isCapturePermissionPromptOpen &&
    document.visibilityState === 'visible' &&
    performance.now() - capturePermissionSettledAt <= 1500
  ) {
    postCaptureFocusGrace = true;
    isWindowBlurred = false;
    return;
  }
  isWindowBlurred = true;
  postCaptureFocusGrace = false;
  isCreateHeld = false;
  lightsHighwayCamera.steerX = 0;
  lightsHighwayCamera.steerY = 0;
  ocarinaSynth.stopAll();
  releaseAllBandBrosNotes({ resetModifiers: true });
  resetDrumTriggerState();
});
window.addEventListener('focus', () => {
  isWindowBlurred = false;
  postCaptureFocusGrace = false;
  capturePermissionSettledAt = -1e9;
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    postCaptureFocusGrace = false;
    capturePermissionSettledAt = -1e9;
    isCreateHeld = false;
    lightsHighwayCamera.steerX = 0;
    lightsHighwayCamera.steerY = 0;
    ocarinaSynth.stopAll();
    releaseAllBandBrosNotes({ resetModifiers: true });
    resetDrumTriggerState();
  } else {
    isWindowBlurred = !document.hasFocus();
  }
});

dualsense.addEventListener('power', (e) => {
  const { percent, charging, full, error, lowBattery } = e.detail;
  const prevLowBattery = isLowBattery;
  isLowBattery = lowBattery;
  if (prevLowBattery !== isLowBattery && demoControls.isLightsEnabled && dualsense.isConnected) {
    applyDualSenseLights(lastEnergySample);
  }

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
/** @type {WeakMap<HTMLInputElement, any>} */
const triSliderState = new WeakMap();

function getSliderCanvasForInput(input) {
  if (input === volumeSlider) return volumeSliderCanvas;
  if (input === hapticAmpSlider) return hapticAmpSliderCanvas;
  return null;
}

function getTriSliderLayout(width, height) {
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
  const trackStart = triLeftX + halfW;
  const trackEnd = triLeftX + nCols * halfW;
  const trackLen = Math.max(1, trackEnd - trackStart);
  // Every even column (0, 2, 4, ..., nCols - 1) is an exact ▲/▼ diamond socket matching the handle
  const snapIntervals = Math.max(1, (nCols - 1) >> 1);
  const snapStepPx = trackLen / snapIntervals;

  return {
    cy,
    trayHalfH,
    trayCapW,
    trayLeftX,
    trayRightX,
    yTopTray,
    yBotTray,
    rowH,
    triLeftX,
    triRightX,
    innerW,
    nCols,
    halfW,
    trackStart,
    trackEnd,
    trackLen,
    snapIntervals,
    snapStepPx,
  };
}

function triSliderStopToValue(min, max, stopIdx, snapIntervals) {
  const clampedStop = Math.max(0, Math.min(snapIntervals, stopIdx));
  return Math.max(min, Math.min(max, Math.round(min + (clampedStop / snapIntervals) * (max - min))));
}

function getTriSliderHandleLocalX(input, layout) {
  const min = parseFloat(input.min || '0');
  const max = parseFloat(input.max || '100');
  const val = parseFloat(input.value || String(min));
  const state = triSliderState.get(input);
  if (state && state.snappedStop !== null && !state.fineMode) {
    const stopIdx = Math.max(0, Math.min(layout.snapIntervals, state.snappedStop));
    if (triSliderStopToValue(min, max, stopIdx, layout.snapIntervals) === Math.round(val)) {
      return layout.trackStart + (stopIdx / layout.snapIntervals) * layout.trackLen;
    }
    state.snappedStop = null;
  }
  const pct = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
  return layout.trackStart + pct * layout.trackLen;
}

function drawTriSlider(input) {
  if (!(input instanceof HTMLInputElement)) return;
  const canvas = getSliderCanvasForInput(input);
  const prep = prepareCanvas2D(canvas);
  if (!prep) return;
  const { ctx, width, height } = prep;

  const isVolume = input === volumeSlider;
  const tile = isVolume ? soundTile : hapticsTile;
  const enabled = !tile || tile.classList.contains('is-enabled');
  const state = triSliderState.get(input);
  const isDragging = Boolean(state && state.dragging);
  const isFineDrag = Boolean(state && state.dragging && state.fineMode);
  const hovered =
    isDragging ||
    (Boolean(triSliderHoverState.get(input)) && !document.documentElement.classList.contains('ds-gamepad-active')) ||
    input.classList.contains('ds-hover') ||
    document.activeElement === input;

  const layout = getTriSliderLayout(width, height);
  const {
    cy,
    trayHalfH,
    trayCapW,
    trayLeftX,
    trayRightX,
    yTopTray,
    yBotTray,
    rowH,
    triLeftX,
    nCols,
    halfW,
  } = layout;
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
  const hx = getTriSliderHandleLocalX(input, layout);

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
  const handleScale = isFineDrag ? 0.94 : (hovered ? 1.04 : 0.98);
  const handleH = Math.min(trayHalfH - 1.0, rowH * handleScale);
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

  // Subtle precision-mode centerline cue while broken out of triangle snap
  if (isFineDrag) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 1.0;
    ctx.beginPath();
    ctx.moveTo(hx, cy - handleH * 0.58);
    ctx.lineTo(hx, cy + handleH * 0.58);
    ctx.stroke();
  }
  ctx.restore();

  ctx.restore();
}

function attachTriSliderController(input) {
  const state = {
    dragging: false,
    fromGamepad: false,
    pointerId: null,
    fineMode: false,
    snappedStop: null,
    dragStartVal: '',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastMoveMs: 0,
    segDir: 0,
    segOriginX: 0,
    segStartMs: 0,
    pendingReversal: null,
    recentReversals: [],
    slowCreepDist: 0,
    lastSnapChangeMs: 0,
    nudgeFineUntilMs: 0,
    nudgeLastDir: 0,
    nudgeReversals: [],
  };
  triSliderState.set(input, state);

  const measure = () => {
    const canvas = getSliderCanvasForInput(input);
    const rect = (canvas || input).getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { rect, layout: getTriSliderLayout(rect.width, rect.height) };
  };

  const commitValue = (nextVal, { hapticKind = 'tick' } = {}) => {
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const clamped = Math.max(min, Math.min(max, Math.round(nextVal)));
    if (String(clamped) !== input.value) {
      input.value = String(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const now = performance.now();
      if (hapticKind === 'detent') {
        lastSliderTickAt = now;
        haptics.trigger('click', { intensity: 0.55 });
      } else if (hapticKind === 'tick' && now - lastSliderTickAt >= 28) {
        lastSliderTickAt = now;
        haptics.trigger('tick');
      }
      return true;
    }
    return false;
  };

  const beginDrag = (clientX, clientY, { shiftKey = false, altKey = false, pointerId = null, fromGamepad = false } = {}) => {
    const m = measure();
    if (!m) return;
    const { rect, layout } = m;
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const now = performance.now();
    const localX = clientX - rect.left;
    const curHx = getTriSliderHandleLocalX(input, layout);
    const hitHandle = Math.abs(localX - curHx) <= Math.max(10, layout.halfW * 1.35);

    state.dragging = true;
    state.fromGamepad = Boolean(fromGamepad);
    state.pointerId = pointerId;
    state.fineMode = Boolean(shiftKey || altKey);
    state.dragStartVal = input.value;
    state.startX = clientX;
    state.startY = clientY;
    state.lastX = clientX;
    state.lastY = clientY;
    state.lastMoveMs = now;
    state.lastSnapChangeMs = now;
    state.segDir = 0;
    state.segOriginX = clientX;
    state.segStartMs = now;
    state.pendingReversal = null;
    state.recentReversals = [];
    state.slowCreepDist = 0;

    const rawRatio = Math.max(0, Math.min(1, (localX - layout.trackStart) / layout.trackLen));
    if (state.fineMode) {
      if (!hitHandle) {
        state.snappedStop = null;
        commitValue(min + rawRatio * (max - min), { hapticKind: 'tick' });
      }
    } else if (!hitHandle) {
      const stopIdx = Math.max(0, Math.min(layout.snapIntervals, Math.round(rawRatio * layout.snapIntervals)));
      state.snappedStop = stopIdx;
      state.lastSnapChangeMs = now;
      commitValue(triSliderStopToValue(min, max, stopIdx, layout.snapIntervals), { hapticKind: 'detent' });
    }
    drawTriSlider(input);
  };

  const moveDrag = (clientX, clientY, { shiftKey = false, altKey = false } = {}) => {
    if (!state.dragging) return;
    const m = measure();
    if (!m) return;
    const { rect, layout } = m;
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const now = performance.now();

    const dx = clientX - state.lastX;
    const absDx = Math.abs(dx);
    const dt = Math.max(1, now - state.lastMoveMs);
    const speedPxPerSec = (absDx / dt) * 1000;

    if (!state.fineMode) {
      let breakOut = Boolean(shiftKey || altKey);

      // Vertical pull-away from the slider pill unlocks precision fine scrubbing
      if (!breakOut) {
        const pillCenterY = rect.top + rect.height * 0.5;
        if (Math.abs(clientY - pillCenterY) >= 22 && Math.abs(clientY - state.startY) >= 12) {
          breakOut = true;
        }
      }

      // Wiggle-free gesture: short back-and-forth direction reversal breaks out of magnetic snap
      if (!breakOut && absDx >= 0.75) {
        const dir = dx > 0 ? 1 : -1;
        if (state.segDir === 0) {
          state.segDir = dir;
          state.segOriginX = state.lastX;
          state.segStartMs = now;
        } else if (dir !== state.segDir) {
          const prevTravel = Math.abs(state.lastX - state.segOriginX);
          if (prevTravel >= 2.5) {
            state.pendingReversal = { originX: state.lastX, prevTravel, atMs: now };
            state.recentReversals = state.recentReversals.filter((t) => now - t <= 850);
            state.recentReversals.push(now);
            state.segDir = dir;
            state.segOriginX = state.lastX;
            state.segStartMs = now;
            if (state.recentReversals.length >= 2) {
              breakOut = true;
            }
          }
        }

        if (!breakOut && state.pendingReversal) {
          const revTravel = Math.abs(clientX - state.pendingReversal.originX);
          const revAge = now - state.pendingReversal.atMs;
          if (revAge <= 700 && revTravel >= 3.0 && state.pendingReversal.prevTravel <= layout.snapStepPx * 1.5) {
            breakOut = true;
          } else if (revAge > 700 || revTravel > layout.snapStepPx * 1.5) {
            state.pendingReversal = null;
          }
        }
      }

      // Slow fine-tuning creep inside a snap cell gently breaks out into 1% mode
      if (!breakOut) {
        if (absDx > 0 && speedPxPerSec < 34) {
          state.slowCreepDist += absDx;
          const dwellMs = now - state.lastSnapChangeMs;
          if ((dwellMs >= 260 && state.slowCreepDist >= 3.0) || (dwellMs >= 420 && state.slowCreepDist >= 1.5)) {
            breakOut = true;
          }
        } else if (speedPxPerSec >= 65) {
          state.slowCreepDist = 0;
        }
      }

      if (breakOut) {
        state.fineMode = true;
        state.snappedStop = null;
        lastSliderTickAt = now;
        haptics.trigger('tick', { intensity: 0.85 });
      }
    }

    state.lastX = clientX;
    state.lastY = clientY;
    state.lastMoveMs = now;

    const rawRatio = Math.max(0, Math.min(1, (clientX - rect.left - layout.trackStart) / layout.trackLen));
    if (state.fineMode) {
      state.snappedStop = null;
      const changed = commitValue(min + rawRatio * (max - min), { hapticKind: 'tick' });
      if (!changed) drawTriSlider(input);
    } else {
      // If grabbing directly on a non-snapped handle, wait for a small move before snapping so fine gestures start smoothly
      if (state.snappedStop === null && Math.abs(clientX - state.startX) < 3.5) {
        return;
      }
      const exactStop = rawRatio * layout.snapIntervals;
      let stopIdx = Math.round(exactStop);
      if (state.snappedStop !== null && Math.abs(exactStop - state.snappedStop) < 0.58) {
        stopIdx = state.snappedStop;
      }
      stopIdx = Math.max(0, Math.min(layout.snapIntervals, stopIdx));
      if (stopIdx !== state.snappedStop) {
        state.snappedStop = stopIdx;
        state.lastSnapChangeMs = now;
        state.slowCreepDist = 0;
        const nextVal = triSliderStopToValue(min, max, stopIdx, layout.snapIntervals);
        const changed = commitValue(nextVal, { hapticKind: 'detent' });
        if (!changed) drawTriSlider(input);
      }
    }
  };

  const endDrag = () => {
    if (!state.dragging) return;
    const pid = state.pointerId;
    state.dragging = false;
    state.fromGamepad = false;
    state.pointerId = null;
    state.fineMode = false;
    if (pid !== null && typeof input.releasePointerCapture === 'function') {
      try {
        if (input.hasPointerCapture(pid)) input.releasePointerCapture(pid);
      } catch {}
    }
    if (input.value !== state.dragStartVal) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    drawTriSlider(input);
  };

  const nudge = (dir, { fine = false } = {}) => {
    const m = measure();
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const curVal = Math.round(parseFloat(input.value || String(min)));
    const now = performance.now();

    if (!fine) {
      if (state.nudgeLastDir !== 0 && dir !== state.nudgeLastDir) {
        state.nudgeReversals = state.nudgeReversals.filter((t) => now - t <= 950);
        state.nudgeReversals.push(now);
        if (state.nudgeReversals.length >= 2) {
          state.nudgeFineUntilMs = now + 1600;
          state.nudgeReversals = [];
        }
      }
      state.nudgeLastDir = dir;
    }

    const useFine = fine || !m || now < state.nudgeFineUntilMs;
    if (useFine) {
      if (now < state.nudgeFineUntilMs) state.nudgeFineUntilMs = now + 1600;
      state.snappedStop = null;
      commitValue(curVal + dir, { hapticKind: 'tick' });
      return;
    }

    const { snapIntervals } = m.layout;
    let nextStop;
    if (
      state.snappedStop !== null &&
      triSliderStopToValue(min, max, state.snappedStop, snapIntervals) === curVal
    ) {
      nextStop = Math.max(0, Math.min(snapIntervals, state.snappedStop + dir));
    } else if (dir > 0) {
      nextStop = snapIntervals;
      for (let k = 0; k <= snapIntervals; k++) {
        if (triSliderStopToValue(min, max, k, snapIntervals) > curVal) {
          nextStop = k;
          break;
        }
      }
    } else {
      nextStop = 0;
      for (let k = snapIntervals; k >= 0; k--) {
        if (triSliderStopToValue(min, max, k, snapIntervals) < curVal) {
          nextStop = k;
          break;
        }
      }
    }
    state.snappedStop = nextStop;
    const changed = commitValue(triSliderStopToValue(min, max, nextStop, snapIntervals), { hapticKind: 'detent' });
    if (!changed) drawTriSlider(input);
  };

  input.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    input.focus({ preventScroll: true });
    if (e.isTrusted && typeof input.setPointerCapture === 'function') {
      try { input.setPointerCapture(e.pointerId); } catch {}
    }
    beginDrag(e.clientX, e.clientY, {
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      pointerId: e.isTrusted ? e.pointerId : null,
    });
  });

  window.addEventListener('pointermove', (e) => {
    if (!state.dragging || state.fromGamepad) return;
    if (state.pointerId !== null && e.pointerId !== state.pointerId) return;
    moveDrag(e.clientX, e.clientY, { shiftKey: e.shiftKey, altKey: e.altKey });
  });

  const handlePointerEnd = (e) => {
    if (!state.dragging || state.fromGamepad) return;
    if (state.pointerId !== null && e.pointerId !== state.pointerId) return;
    endDrag();
  };
  window.addEventListener('pointerup', handlePointerEnd);
  window.addEventListener('pointercancel', handlePointerEnd);
  window.addEventListener('blur', () => {
    if (state.dragging && !state.fromGamepad) endDrag();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      nudge(-1, { fine: e.shiftKey || e.altKey });
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      nudge(1, { fine: e.shiftKey || e.altKey });
    } else if (e.key === 'Home') {
      e.preventDefault();
      state.snappedStop = 0;
      commitValue(parseFloat(input.min || '0'), { hapticKind: 'detent' });
      drawTriSlider(input);
    } else if (e.key === 'End') {
      e.preventDefault();
      const m = measure();
      state.snappedStop = m ? m.layout.snapIntervals : null;
      commitValue(parseFloat(input.max || '100'), { hapticKind: 'detent' });
      drawTriSlider(input);
    }
  });

  input.addEventListener('blur', () => {
    state.nudgeFineUntilMs = 0;
    state.nudgeLastDir = 0;
    state.nudgeReversals = [];
  });

  input._triSliderApi = {
    getTrackGeometry() {
      const m = measure();
      if (!m) return null;
      const { rect, layout } = m;
      return {
        trackStart: rect.left + layout.trackStart,
        trackEnd: rect.left + layout.trackEnd,
        trackLength: layout.trackLen,
        centerY: rect.top + layout.cy,
        handleClientX: rect.left + getTriSliderHandleLocalX(input, layout),
      };
    },
    beginDrag: (x, y) => beginDrag(x, y, { fromGamepad: true }),
    moveDrag: (x, y) => moveDrag(x, y),
    endDrag: () => endDrag(),
    nudge: (dir, opts) => nudge(dir, opts),
  };
}

function redrawAllTriControls() {
  drawAudioTargetMosaic();
  drawTriSlider(volumeSlider);
  drawTriSlider(hapticAmpSlider);
  updateLightsExpandOverlaySvg();
  drawAllMirCanvases();
  if (!isAudioStreaming && !isCapturing) {
    drawCapturePlayButton(performance.now());
  }
}

let isLightsExpanded = false;

function updateLightsExpandOverlaySvg() {
  if (!lightsLaneExpandBtn || !lightsExpandOverlaySvg) return;
  const w = lightsLaneExpandBtn.clientWidth;
  const h = lightsLaneExpandBtn.clientHeight;
  if (w <= 0 || h <= 0) return;

  lightsExpandOverlaySvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const minDim = Math.min(w, h);
  const side = Math.max(14, Math.min(34, minDim * 0.28));
  const R = side / Math.sqrt(3);
  const margin = Math.max(7, Math.min(18, minDim * 0.12));
  const travel = Math.max(7, Math.min(20, minDim * 0.16));
  const restMargin = isLightsExpanded ? margin + travel * 0.55 : margin;

  const corners = [
    { sel: '.lights-corner-tri--tl', cornerX: 0, cornerY: 0, sx: -1, sy: -1 },
    { sel: '.lights-corner-tri--tr', cornerX: w, cornerY: 0, sx: 1, sy: -1 },
    { sel: '.lights-corner-tri--bl', cornerX: 0, cornerY: h, sx: -1, sy: 1 },
    { sel: '.lights-corner-tri--br', cornerX: w, cornerY: h, sx: 1, sy: 1 },
  ];

  const invSqrt2 = Math.SQRT1_2;
  const twoPiThird = (Math.PI * 2) / 3;

  for (const c of corners) {
    const g = lightsExpandOverlaySvg.querySelector(c.sel);
    const poly = g ? g.querySelector('polygon') : null;
    if (!g || !poly) continue;

    const ux = c.sx * invSqrt2;
    const uy = c.sy * invSqrt2;
    const tipX = c.cornerX - c.sx * restMargin;
    const tipY = c.cornerY - c.sy * restMargin;
    const cx = tipX - R * ux;
    const cy = tipY - R * uy;

    const dirAngle = Math.atan2(uy, ux) + (isLightsExpanded ? Math.PI : 0);
    const pts = [];
    for (let k = 0; k < 3; k++) {
      const a = dirAngle + k * twoPiThird;
      pts.push(`${(cx + R * Math.cos(a)).toFixed(2)},${(cy + R * Math.sin(a)).toFixed(2)}`);
    }
    poly.setAttribute('points', pts.join(' '));

    const startSign = isLightsExpanded ? 1 : -1;
    const dx = startSign * ux * travel;
    const dy = startSign * uy * travel;
    g.style.setProperty('--tri-dx', `${dx.toFixed(2)}px`);
    g.style.setProperty('--tri-dy', `${dy.toFixed(2)}px`);
  }
}

function setLightsExpanded(expanded) {
  const next = Boolean(expanded);
  if (next === isLightsExpanded || !audioCard) return;
  if (next) {
    const measuredH = audioCard.offsetHeight;
    if (measuredH > 0) {
      const clampedH = Math.max(240, Math.min(440, measuredH));
      audioCard.style.setProperty('--lights-expanded-h', `${clampedH}px`);
    }
  }
  isLightsExpanded = next;
  audioCard.classList.toggle('is-lights-expanded', isLightsExpanded);
  if (lightsLaneExpandBtn) {
    lightsLaneExpandBtn.setAttribute('aria-pressed', String(isLightsExpanded));
    lightsLaneExpandBtn.setAttribute(
      'aria-label',
      isLightsExpanded ? 'Shrink lights display' : 'Expand lights display'
    );
  }
  haptics.trigger(isLightsExpanded ? 'toggleOn' : 'toggleOff');
  updateLightsExpandOverlaySvg();
  if (lightsLaneCanvas) canvasCssSizeCache.delete(lightsLaneCanvas);
  if (dualsense.isConnected) {
    drawLightsLaneDisplay(performance.now());
  }
  syncScrollSpectrumHeight();
  simulatedCursor.refreshHover();
  requestAnimationFrame(() => simulatedCursor.refreshHover());
}

function initTriControlObservers() {
  const sliders = [volumeSlider, hapticAmpSlider].filter((el) => el instanceof HTMLInputElement);
  for (const slider of sliders) {
    attachTriSliderController(slider);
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
    if (lightsLaneExpandBtn) ro.observe(lightsLaneExpandBtn);
    if (mirSpeechCanvas) ro.observe(mirSpeechCanvas);
    if (mirEventsCanvas) ro.observe(mirEventsCanvas);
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
    if (isBandBrosMode) {
      // Keep touchpad/thumbstick pointer & clicks working while suppressing D-pad/face UI navigation and drum triggers
      simulatedCursor.updateInput({
        axes,
        buttons: {
          buttonPad: Boolean(buttons?.buttonPad),
          buttonL3: Boolean(buttons?.buttonL3),
          buttonR3: Boolean(buttons?.buttonR3),
        },
        touches,
      });
    } else {
      simulatedCursor.updateInput({ axes, buttons, touches });
      updateDrumTriggers(axes);
    }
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
    feedLightsLaneOrientation();
  });
});

dualsense.addEventListener('metrics', (e) => {
  perfHud.measure('dualsense.metrics', () => {
    const { deltas, energy } = e.detail;
    energy.forEach((d) => intensityHistory.push(d));
    while (intensityHistory.length > 500) intensityHistory.shift();
    if (dualsense.transport !== 'usb') {
      deltas.forEach((d) => intervalHistory.push(d));
      while (intervalHistory.length > 500) intervalHistory.shift();
      perfHud.measure('jitter.draw', () => {
        drawJitterChart();
      });
    }

    if (demoControls.isLightsEnabled) {
      const enteredSilentIdle = deltas.length > 0 && deltas[deltas.length - 1] === null;
      if (enteredSilentIdle) {
        // Worker is in silent idle mode: clear stale energy & beat blinks and ensure idle pulse is running
        if (
          lastEnergySample !== 0 ||
          lastBeatBlinkMs > 0 ||
          lastDownbeatBlinkMs > 0 ||
          idleLightsPulseState.timerId === null
        ) {
          lastEnergySample = 0;
          lastBeatBlinkMs = 0;
          lastDownbeatBlinkMs = 0;
          applyDualSenseLights(0);
        }
      } else if (energy.length > 0) {
        lastEnergySample = energy[energy.length - 1];
        if (lastEnergySample > 0.15) {
          lastActiveEnergyMs = performance.now();
        }
        applyDualSenseLights(lastEnergySample);
      } else if (
        lastEnergySample > 0 &&
        performance.now() - lastActiveEnergyMs > 350
      ) {
        // Safeguard: clear stale energy if audio frames stopped without a null delta marker
        lastEnergySample = 0;
        lastBeatBlinkMs = 0;
        lastDownbeatBlinkMs = 0;
        applyDualSenseLights(0);
      } else if (
        dualsense.isConnected &&
        idleLightsPulseState.timerId === null &&
        lastEnergySample <= 0.15 &&
        !isLowBattery &&
        (dualsense.controls.isSoundEnabled || dualsense.controls.isHapticsEnabled)
      ) {
        // Self-heal idle pulse if controller is connected and silent with no other LED activity
        applyDualSenseLights(lastEnergySample);
      }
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
    mir: mirWorkerPending,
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
    stopIdleLightsPulse();
    lastSentLights = null;
    if (beatBlinkOffTimer !== null) {
      clearTimeout(beatBlinkOffTimer);
      beatBlinkOffTimer = null;
    }
    const offLights = { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
    recordLightsLaneSample(offLights);
    if (orientationVisualizer) {
      orientationVisualizer.updateLights(offLights);
    }
  } else if (dualsense.isConnected) {
    lastSentLights = null;
    applyDualSenseLights(lastEnergySample, { forceSend: true, immediateIdle: true });
  }
  toggleLightsBtn.setAttribute('aria-pressed', String(demoControls.isLightsEnabled));
  saveSettings();
  log(`Lights ${demoControls.isLightsEnabled ? 'on' : 'off'}`);
});

if (lightsLaneExpandBtn) {
  lightsLaneExpandBtn.addEventListener("click", () => {
    setLightsExpanded(!isLightsExpanded);
  });
}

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
    if (demoControls.isLightsEnabled && dualsense.isConnected) {
      applyDualSenseLights(lastEnergySample);
    }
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
    if (demoControls.isLightsEnabled && dualsense.isConnected) {
      applyDualSenseLights(lastEnergySample);
    }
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
    if (target.dataset.haptic === 'custom') return;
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
      showSpeech: toggleSpeechCb ? Boolean(toggleSpeechCb.checked) : true,
      speechMode: speechModeSelect ? speechModeSelect.value : 'firered-speech',
      showVocals: toggleVocalsCb ? Boolean(toggleVocalsCb.checked) : true,
      vocalsMode: vocalsModeSelect ? vocalsModeSelect.value : 'firered-vocals',
      showChords: toggleChordsCb ? Boolean(toggleChordsCb.checked) : true,
      chordsMode: chordsModeSelect ? chordsModeSelect.value : 'chroma-hmm',
      showEvents: toggleEventsCb ? Boolean(toggleEventsCb.checked) : true,
      eventsMode: eventsModeSelect ? eventsModeSelect.value : 'yamnet-all',
      perfHudEnabled: Boolean(perfHud.enabled),
      colormapIndex: selectedColormapIndex !== null ? selectedColormapIndex : defaultColormapIndex,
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
    if (typeof saved.showSpeech === 'boolean' && toggleSpeechCb) {
      toggleSpeechCb.checked = saved.showSpeech;
    }
    if (hasSelectOption(speechModeSelect, saved.speechMode)) {
      speechModeSelect.value = saved.speechMode;
    }
    if (typeof saved.showVocals === 'boolean' && toggleVocalsCb) {
      toggleVocalsCb.checked = saved.showVocals;
    }
    if (hasSelectOption(vocalsModeSelect, saved.vocalsMode)) {
      vocalsModeSelect.value = saved.vocalsMode;
    }
    if (typeof saved.showChords === 'boolean' && toggleChordsCb) {
      toggleChordsCb.checked = saved.showChords;
    }
    if (hasSelectOption(chordsModeSelect, saved.chordsMode)) {
      chordsModeSelect.value = saved.chordsMode;
    }
    if (typeof saved.showEvents === 'boolean' && toggleEventsCb) {
      toggleEventsCb.checked = saved.showEvents;
    }
    if (hasSelectOption(eventsModeSelect, saved.eventsMode)) {
      eventsModeSelect.value = saved.eventsMode;
    }
    if (typeof saved.perfHudEnabled === 'boolean') {
      perfHud.setEnabled(saved.perfHudEnabled);
    }
    if (typeof saved.colormapIndex === 'number' && Number.isInteger(saved.colormapIndex)) {
      const layout = ensureBrandLogoLayout();
      if (layout && saved.colormapIndex >= 0 && saved.colormapIndex < layout.tris.length) {
        selectedColormapIndex = saved.colormapIndex;
        syncActiveColormap({ redrawLogo: true });
      }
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
  initBrandLogoColormapPicker();
  drawBrandLogo();
  initBatteryTriCells();
  initTriControlObservers();
  initNotificationsState();
  await loadAndApplySettings();
  syncActiveColormap({ redrawLogo: true });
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
