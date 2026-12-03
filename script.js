import { DualSenseClient } from './dualsense-client.js';
import { DualSenseHapticsPolyfill } from './dualsense-haptics-polyfill.js';
import { DualSenseCursor } from './dualsense-cursor.js';
import { WaterfallVisualizer } from './waterfall-visualizer.js';
import { PianoSynth } from './piano-synth.js';
import { OcarinaSynth, OOT_3D_OCARINA_BUTTONS } from './ocarina-synth.js';
import { DualSenseOrientationVisualizer } from './orientation-visualizer.js';
import { PerfHud } from './perf-hud.js';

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

const simulatedCursor = new DualSenseCursor({ haptics });
const perfHud = new PerfHud({
  toggleBtn: document.getElementById("toggle-perf-hud-btn"),
});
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
let lastEnergySample = 0;

// --- DOM Elements ---
const connectBtn = document.getElementById("connect-btn");
const toggleNotificationsBtn = document.getElementById("toggle-notifications-btn");
const connectionStatus = document.getElementById("connection-status");
const statusText = document.getElementById("status-text");
const toggleAudioBtn = document.getElementById("toggle-audio-btn");
const packetFrames2Btn = document.getElementById("packet-frames-2-btn");
const packetFrames1Btn = document.getElementById("packet-frames-1-btn");
const volumeSlider = document.getElementById("volume-slider");
const volumeVal = document.getElementById("volume-val");
const audioTargetSpeakerBtn = document.getElementById("audio-target-speaker-btn");
const audioTargetHeadsetBtn = document.getElementById("audio-target-headset-btn");
const toggleSoundBtn = document.getElementById("toggle-sound-btn");
const toggleHapticBtn = document.getElementById("toggle-haptic-btn");
const toggleLightsBtn = document.getElementById("toggle-lights-btn");
const hapticAmpSlider = document.getElementById("haptic-amp-slider");
const hapticAmpVal = document.getElementById("haptic-amp-val");
const lightFrameRateSlider = document.getElementById("light-frame-rate-slider");
const lightFrameRateVal = document.getElementById("light-frame-rate-val");
const filterWidget = document.getElementById("filter-widget");
const filterFrequencyVal = document.getElementById("filter-frequency-val");
const filterQSlider = document.getElementById("filter-q-slider");
const filterQVal = document.getElementById("filter-q-val");
const filterResponseCanvas = document.getElementById("filter-response-canvas");

const jitterCanvas = document.getElementById("jitter-canvas");
const jitterStats = document.getElementById("jitter-stats");
const spectralCanvas = document.getElementById('spectral-canvas');
const spectralCtx = spectralCanvas.getContext('2d');

const toggleFftCb = document.getElementById("toggle-fft-cb");
const toggleBeatsCb = document.getElementById("toggle-beats-cb");
const beatModeSelect = document.getElementById("beat-mode-select");
const toggleBasicPitchCb = document.getElementById("toggle-basic-pitch-cb");
const toggleHarmonicSalienceCb = document.getElementById("toggle-harmonic-salience-cb");
const toggleSwiftF0Cb = document.getElementById("toggle-swift-f0-cb");
const togglePitchYinCb = document.getElementById("toggle-pitch-yin-cb");
const pitchYinModeSelect = document.getElementById("pitch-yin-mode-select");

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
    })
  : null;

const YIN_BANDS = [
  { name: 'bass', minFreq: 45, maxFreq: 180, frameSize: 4096, confidence: 0.58 },
  { name: 'mid', minFreq: 180, maxFreq: 900, frameSize: 2048, confidence: 0.60 },
  { name: 'high', minFreq: 900, maxFreq: 3500, frameSize: 1024, confidence: 0.62 },
  { name: 'single', minFreq: 140, maxFreq: 2000, frameSize: 2048, confidence: 0.60 },
];
const pitchYinWorkers = {};
const pitchYinPending = { bass: 0, mid: 0, high: 0, single: 0 };

function isYinBandActive(bandName) {
  if (togglePitchYinCb && !togglePitchYinCb.checked) return false;
  const mode = pitchYinModeSelect ? pitchYinModeSelect.value : '3-band';
  if (mode === '3-band') return bandName === 'bass' || bandName === 'mid' || bandName === 'high';
  return bandName === mode;
}

let basicPitchWorker = null;
let basicPitchWorkerPending = 0;
let harmonicSalienceWorker = null;
let harmonicSalienceWorkerPending = 0;
let swiftF0Worker = null;
let swiftF0WorkerPending = 0;
let beatWorker = null;
let beatWorkerPending = 0;
const MAX_PITCH_WORKER_PENDING = 8;
let waterfallVisualizer = null;
let visualizerLoopId = null;

function updateUiState() {
  const isConnected = dualsense.isConnected;

  if (isConnected) {
    if (connectionStatus.className === "status-badge") {
      connectionStatus.className = "status-badge connected";
      statusText.textContent = "Connected";
    }
    connectBtn.disabled = false;
    connectBtn.textContent = "Disconnect DualSense";
    connectBtn.className = "btn btn-danger pulse";
  } else {
    connectionStatus.className = "status-badge";
    statusText.textContent = "Disconnected";
    connectBtn.disabled = false;
    connectBtn.textContent = "Connect DualSense";
    connectBtn.className = "btn btn-primary";
    if (orientationVisualizer) {
      orientationVisualizer.reset();
    }
  }

  if (orientationVisualizer) {
    orientationVisualizer.setConnected(isConnected);
  }

  toggleAudioBtn.disabled = !dualsense.isReady;

  if (isAudioStreaming) {
    toggleAudioBtn.textContent = "⏹ Stop capture";
    toggleAudioBtn.className = "btn btn-danger pulse";
  } else if (isCapturing) {
    toggleAudioBtn.textContent = "⏹ Stop capture";
    toggleAudioBtn.className = "btn btn-danger";
  } else {
    toggleAudioBtn.textContent = "▶ Start capture";
    toggleAudioBtn.className = "btn btn-success";
  }
}

// --- Demo Audio-Reactive Lighting Policy ---
function computeLightsFromEnergy(energy, lowBattery, isBeatBlink = false) {
  const intensity = Math.min(1.0, (energy || 0) / 10);
  let coldR = 30, coldG = 0, coldB = 30;
  let hotR = 30, hotG = 255, hotB = 30;
  if (lowBattery) {
    coldR = 30; coldG = 0; coldB = 0;
    hotR = 255; hotG = 0; hotB = 0;
  }

  const rgb = [
    Math.round(Math.sqrt(0.5 * (hotR * hotR * intensity + coldR * coldR * (1 - intensity)))),
    Math.round(Math.sqrt(0.5 * (hotG * hotG * intensity + coldG * coldG * (1 - intensity)))),
    Math.round(Math.sqrt(0.5 * (hotB * hotB * intensity + coldB * coldB * (1 - intensity)))),
  ];

  let playerLights = [0, 0, 0, 0, 0];
  if (intensity > 0.9) playerLights = [1, 0, 0, 0, 1];
  else if (intensity > 0.8) playerLights = [1, 1, 0, 1, 1];
  else if (intensity > 0.7) playerLights = [0, 1, 0, 1, 0];
  else if (intensity > 0.6) playerLights = [0, 1, 1, 1, 0];
  else if (intensity > 0.3) playerLights = [0, 0, 1, 0, 0];

  const muteLight = isBeatBlink ? 1 : 0;
  return { rgb, playerLights, muteLight };
}

function applyDualSenseLights(energy) {
  const isBeatBlink = isAudioStreaming && lastBeatBlinkMs > 0 && (performance.now() - lastBeatBlinkMs) < 110;
  const lights = computeLightsFromEnergy(energy, isLowBattery, isBeatBlink);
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

    const audioBusMerger = audioContext.createChannelMerger(2);
    splitter.connect(audioBusMerger, 0, 0);
    splitter.connect(audioBusMerger, 1, 1);
    audioBusMerger.connect(audioInput);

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

    const bandAudioNodes = [];
    for (const band of YIN_BANDS) {
      const hp1 = audioContext.createBiquadFilter();
      hp1.type = 'highpass';
      hp1.frequency.value = band.minFreq;
      hp1.Q.value = 0.707;
      const hp2 = audioContext.createBiquadFilter();
      hp2.type = 'highpass';
      hp2.frequency.value = band.minFreq;
      hp2.Q.value = 0.707;

      const lp1 = audioContext.createBiquadFilter();
      lp1.type = 'lowpass';
      lp1.frequency.value = band.maxFreq;
      lp1.Q.value = 0.707;
      const lp2 = audioContext.createBiquadFilter();
      lp2.type = 'lowpass';
      lp2.frequency.value = band.maxFreq;
      lp2.Q.value = 0.707;

      const bandTap = new AudioWorkletNode(audioContext, 'pitch-tap-processor');
      pitchMonoMix.connect(hp1);
      hp1.connect(hp2);
      hp2.connect(lp1);
      lp1.connect(lp2);
      lp2.connect(bandTap);
      bandTap.connect(dummyOutputGain);
      bandAudioNodes.push(hp1, hp2, lp1, lp2, bandTap);

      bandTap.port.onmessage = (e) => {
        if (!isMasterGraphActive) return;
        const samples = e.data;
        const currentTime = audioContext.currentTime;
        const w = pitchYinWorkers[band.name];
        const sendYin = w && isYinBandActive(band.name) && pitchYinPending[band.name] < MAX_PITCH_WORKER_PENDING;
        if (sendYin) {
          pitchYinPending[band.name]++;
          w.postMessage({ action: 'process-audio', samples, currentTime }, [samples.buffer]);
        }
      };
    }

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
      const samples = e.data;
      const currentTime = audioContext.currentTime;
      const sendBasic = basicPitchWorker && (!toggleBasicPitchCb || toggleBasicPitchCb.checked) && basicPitchWorkerPending < MAX_PITCH_WORKER_PENDING;
      const sendSalience = harmonicSalienceWorker && (!toggleHarmonicSalienceCb || toggleHarmonicSalienceCb.checked) && harmonicSalienceWorkerPending < MAX_PITCH_WORKER_PENDING;
      const sendSwift = swiftF0Worker && (!toggleSwiftF0Cb || toggleSwiftF0Cb.checked) && swiftF0WorkerPending < MAX_PITCH_WORKER_PENDING;
      const sendBeat = beatWorker && (!toggleBeatsCb || toggleBeatsCb.checked) && beatWorkerPending < MAX_PITCH_WORKER_PENDING;

      if (sendBasic) {
        const basicSamples = (sendSalience || sendSwift || sendBeat) ? samples.slice() : samples;
        basicPitchWorkerPending++;
        basicPitchWorker.postMessage({ action: 'process-audio', samples: basicSamples, currentTime }, [basicSamples.buffer]);
      }
      if (sendSalience) {
        const salienceSamples = (sendSwift || sendBeat) ? samples.slice() : samples;
        harmonicSalienceWorkerPending++;
        harmonicSalienceWorker.postMessage({ action: 'process-audio', samples: salienceSamples, currentTime }, [salienceSamples.buffer]);
      }
      if (sendSwift) {
        const swiftSamples = sendBeat ? samples.slice() : samples;
        swiftF0WorkerPending++;
        swiftF0Worker.postMessage({ action: 'process-audio', samples: swiftSamples, currentTime }, [swiftSamples.buffer]);
      }
      if (sendBeat) {
        beatWorkerPending++;
        beatWorker.postMessage({ action: 'process-audio', samples, currentTime }, [samples.buffer]);
      }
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
      ...bandAudioNodes,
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

  for (const band of YIN_BANDS) {
    pitchYinPending[band.name] = 0;
    if (pitchYinWorkers[band.name]) {
      pitchYinWorkers[band.name].postMessage({ action: 'reset' });
    }
  }
  basicPitchWorkerPending = 0;
  if (basicPitchWorker) basicPitchWorker.postMessage({ action: 'reset' });
  harmonicSalienceWorkerPending = 0;
  if (harmonicSalienceWorker) harmonicSalienceWorker.postMessage({ action: 'reset' });
  swiftF0WorkerPending = 0;
  if (swiftF0Worker) swiftF0Worker.postMessage({ action: 'reset' });
  beatWorkerPending = 0;
  lastBeatBlinkMs = 0;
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

  pianoSynth.stopAll();
  ocarinaSynth.stopAll();
  teardownMasterAudioGraph();
  dualsense.stopAudioStream();
  updateUiState();
  log('[Audio & Haptics] Stream stopped');
}

// --- Canvas Renderers ---
function drawJitterChart() {
  if (!jitterCanvas) return;
  const ctx = jitterCanvas.getContext('2d');
  const width = jitterCanvas.clientWidth;
  const height = jitterCanvas.clientHeight;
  if (width <= 0 || height <= 0) return;

  if (jitterCanvas.width !== width || jitterCanvas.height !== height) {
    jitterCanvas.width = width;
    jitterCanvas.height = height;
  }

  ctx.clearRect(0, 0, width, height);

  ctx.strokeStyle = '#1e2235';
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
}

const FILTER_MIN_FREQ = 20;
const FILTER_MAX_FREQ = 500;
const FILTER_DISPLAY_MAX_FREQ = 1000;
const CUTOFF_HIT_RADIUS_PX = 14;

let cachedFilterCurve = null;
let isCutoffNearby = false;
let isDraggingCutoff = false;

function freqFromClientX(clientX) {
  if (!filterResponseCanvas) return demoControls.filterFrequency;
  const rect = filterResponseCanvas.getBoundingClientRect();
  if (rect.width <= 0) return demoControls.filterFrequency;
  const t = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const rawFreq = FILTER_MIN_FREQ * Math.pow(FILTER_DISPLAY_MAX_FREQ / FILTER_MIN_FREQ, t);
  return Math.max(FILTER_MIN_FREQ, Math.min(FILTER_MAX_FREQ, Math.round(rawFreq)));
}

function setFilterFrequency(frequency, { haptic = false } = {}) {
  const clamped = Math.max(FILTER_MIN_FREQ, Math.min(FILTER_MAX_FREQ, Math.round(frequency)));
  if (clamped === demoControls.filterFrequency) return;
  demoControls.filterFrequency = clamped;
  if (filterFrequencyVal) filterFrequencyVal.textContent = `${clamped} Hz`;
  if (filterWidget) filterWidget.setAttribute('aria-valuenow', String(clamped));
  drawFilterResponse();
  if (filterL) filterL.frequency.value = clamped;
  if (filterR) filterR.frequency.value = clamped;
  if (haptic) {
    const now = performance.now();
    if (now - lastSliderTickAt >= 28) {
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

  if (isMasterGraphActive && analyserNode && dataArray) {
    const binHz = SAMPLE_RATE / analyserNode.fftSize;
    const minBin = Math.max(1, Math.floor(fMin / binHz));
    const maxBin = Math.min(dataArray.length - 1, Math.ceil(fMax / binHz));
    ctx.fillStyle = 'rgba(192, 132, 252, 0.38)';
    for (let i = minBin; i <= maxBin; i++) {
      const amp = dataArray[i] / 255;
      if (amp <= 0.01) continue;
      const x0 = Math.max(0, (Math.log10((i * binHz) / fMin) / logDenom) * width);
      const x1 = Math.min(width, (Math.log10(((i + 1) * binHz) / fMin) / logDenom) * width);
      const bh = amp * height;
      ctx.fillRect(x0, height - bh, Math.max(1, x1 - x0), bh);
    }
  }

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

    const fcX = Math.round((Math.log10(Math.max(fMin, Math.min(fMax, fc)) / fMin) / logDenom) * width) + 0.5;
    const fillPath = new Path2D();
    const strokePath = new Path2D();
    fillPath.moveTo(0, height);

    const steps = Math.max(48, Math.floor(width));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const f = fMin * Math.pow(fMax / fMin, t);
      const w = (2 * Math.PI * f) / SAMPLE_RATE;
      const c1 = Math.cos(w), s1 = Math.sin(w);
      const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);

      const numRe = b0 + b1 * c1 + b2 * c2;
      const numIm = -(b1 * s1 + b2 * s2);
      const denRe = a0 + a1 * c1 + a2 * c2;
      const denIm = -(a1 * s1 + a2 * s2);

      const mag = Math.hypot(numRe, numIm) / Math.max(1e-9, Math.hypot(denRe, denIm));
      const db = 20 * Math.log10(Math.max(1e-5, mag));
      const px = t * width;
      const py = dbToY(db);

      fillPath.lineTo(px, py);
      if (i === 0) strokePath.moveTo(px, py);
      else strokePath.lineTo(px, py);
    }
    fillPath.lineTo(width, height);
    fillPath.closePath();

    cachedFilterCurve = { fc, qDb, width, height, fcX, fillPath, strokePath };
  }

  ctx.fillStyle = 'rgba(236, 72, 153, 0.18)';
  ctx.fill(cachedFilterCurve.fillPath);

  ctx.strokeStyle = '#ec4899';
  ctx.lineWidth = 1.75;
  ctx.stroke(cachedFilterCurve.strokePath);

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

function startVisualizerLoop() {
  if (visualizerLoopId) cancelAnimationFrame(visualizerLoopId);
  function loop() {
    if (isMasterGraphActive && audioContext) {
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
      });
      visualizerLoopId = requestAnimationFrame(loop);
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

    const releaseActivePianoKey = (e) => {
      if (!isPianoPointerDown) return;
      isPianoPointerDown = false;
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
      if (e && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        pianoUpperLane = waterfallVisualizer.isPianoUpperLaneClientY(e.clientY);
        waterfallVisualizer.setHoveredPianoMidi(
          waterfallVisualizer.getPianoMidiAtClientPoint(e.clientX, e.clientY)
        );
      } else {
        waterfallVisualizer.setHoveredPianoMidi(null);
      }
    };

    pianoCanvas.addEventListener('pointermove', (e) => {
      pianoUpperLane = waterfallVisualizer.isPianoUpperLaneClientY(e.clientY);
      const midi = waterfallVisualizer.getPianoMidiAtClientPoint(e.clientX, e.clientY);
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

  for (const band of YIN_BANDS) {
    const w = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      if (e.data.type === 'audio-ack') {
        pitchYinPending[band.name] = Math.max(0, pitchYinPending[band.name] - 1);
        return;
      }
      if (waterfallVisualizer && e.data.type === 'pitch-yin-frame') {
        perfHud.measure('pitch.yin.frame', () => {
          waterfallVisualizer.handlePitchYinFrame(e.data.frame);
        });
      }
    };
    w.postMessage({
      action: 'init',
      sampleRate: SAMPLE_RATE,
      modelUrl: new URL('./model/model.json', window.location.href).href,
      enablePitchYin: isYinBandActive(band.name),
      enableBasicPitch: false,
      enableHarmonicSalience: false,
      yinFrameSize: band.frameSize,
      yinMinFreq: band.minFreq,
      yinMaxFreq: band.maxFreq,
      yinBand: band.name,
      yinConfidenceThreshold: band.confidence,
    });
    pitchYinWorkers[band.name] = w;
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
    enablePitchYin: false,
    enableBasicPitch: toggleBasicPitchCb ? toggleBasicPitchCb.checked : false,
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
    enablePitchYin: false,
    enableBasicPitch: false,
    enableHarmonicSalience: toggleHarmonicSalienceCb ? toggleHarmonicSalienceCb.checked : true,
  });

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
    }
  };
  swiftF0Worker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    swiftF0ModelUrl: new URL('./model/swift-f0.onnx', window.location.href).href,
    enablePitchYin: false,
    enableBasicPitch: false,
    enableHarmonicSalience: false,
    enableSwiftF0: toggleSwiftF0Cb ? toggleSwiftF0Cb.checked : true,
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
      lastBeatBlinkMs = performance.now();
      if (demoControls.isLightsEnabled) {
        applyDualSenseLights(lastEnergySample);
      }
      perfHud.measure('beat.tick', () => {
        waterfallVisualizer.handleBeatTick(e.data.event);
      });
    } else if (e.data.type === 'beat-status') {
      if (waterfallVisualizer) waterfallVisualizer.handleBeatStatus(e.data.status);
      if (e.data.status?.status === 'model-missing' || e.data.status?.status === 'error') {
        log(`[BeatDetector] ${e.data.status.mode}: ${e.data.status.detail || e.data.status.status}`);
      }
    }
  };
  beatWorker.postMessage({
    action: 'init',
    sampleRate: SAMPLE_RATE,
    enabled: toggleBeatsCb ? toggleBeatsCb.checked : true,
    mode: beatModeSelect ? beatModeSelect.value : 'superflux',
    tcnModelUrl: new URL('./model/beat_this_small0.onnx', window.location.href).href,
    logmelModelUrl: new URL('./model/logmel.onnx', window.location.href).href,
  });

  if (waterfallVisualizer) {
    if (toggleBasicPitchCb) waterfallVisualizer.showBasicPitch = toggleBasicPitchCb.checked;
    if (toggleHarmonicSalienceCb) waterfallVisualizer.showHarmonicSalience = toggleHarmonicSalienceCb.checked;
    if (toggleSwiftF0Cb) waterfallVisualizer.showSwiftF0 = toggleSwiftF0Cb.checked;
    if (toggleBeatsCb) waterfallVisualizer.showBeats = toggleBeatsCb.checked;
    if (beatModeSelect) waterfallVisualizer.beatMode = beatModeSelect.value;
  }

  if (toggleFftCb) {
    toggleFftCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showFft = e.target.checked;
    });
  }
  if (toggleBeatsCb) {
    toggleBeatsCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showBeats = e.target.checked;
      if (beatWorker) beatWorker.postMessage({ action: 'set-enabled', enabled: e.target.checked });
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
    });
  }
  if (toggleHarmonicSalienceCb) {
    toggleHarmonicSalienceCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showHarmonicSalience = e.target.checked;
      if (harmonicSalienceWorker) harmonicSalienceWorker.postMessage({ action: 'set-enabled', enableHarmonicSalience: e.target.checked });
    });
  }
  if (toggleBasicPitchCb) {
    toggleBasicPitchCb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showBasicPitch = e.target.checked;
      if (basicPitchWorker) basicPitchWorker.postMessage({ action: 'set-enabled', enableBasicPitch: e.target.checked });
    });
  }
  if (toggleSwiftF0Cb) {
    toggleSwiftF0Cb.addEventListener('change', (e) => {
      if (waterfallVisualizer) waterfallVisualizer.showSwiftF0 = e.target.checked;
      if (swiftF0Worker) swiftF0Worker.postMessage({ action: 'set-enabled', enableSwiftF0: e.target.checked });
    });
  }
  const syncPitchYinWorkers = () => {
    if (waterfallVisualizer) {
      waterfallVisualizer.showPitchYin = togglePitchYinCb ? togglePitchYinCb.checked : true;
    }
    for (const band of YIN_BANDS) {
      const w = pitchYinWorkers[band.name];
      if (w) w.postMessage({ action: 'set-enabled', enablePitchYin: isYinBandActive(band.name) });
    }
  };
  if (togglePitchYinCb) togglePitchYinCb.addEventListener('change', syncPitchYinWorkers);
  if (pitchYinModeSelect) pitchYinModeSelect.addEventListener('change', syncPitchYinWorkers);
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
      await stopCaptureSystemAudio();
      log("[Audio] System audio capture stopped.");
      return;
    }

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
  if (typeof Notification === 'undefined') {
    toggleNotificationsBtn.disabled = true;
    toggleNotificationsBtn.textContent = '🔕 Alerts';
    toggleNotificationsBtn.className = 'btn btn-secondary';
    toggleNotificationsBtn.setAttribute('aria-pressed', 'false');
    toggleNotificationsBtn.title = 'System notifications are not supported in this browser';
    return;
  }

  const permission = Notification.permission;
  if (permission === 'denied') {
    notificationsEnabled = false;
    toggleNotificationsBtn.textContent = '🔕 Alerts blocked';
    toggleNotificationsBtn.className = 'btn btn-secondary';
    toggleNotificationsBtn.setAttribute('aria-pressed', 'false');
    toggleNotificationsBtn.title = 'Notifications are blocked in browser site settings';
    return;
  }

  const active = notificationsEnabled && permission === 'granted';
  toggleNotificationsBtn.textContent = active ? '🔔 Alerts' : '🔕 Alerts';
  toggleNotificationsBtn.className = active ? 'btn btn-primary' : 'btn btn-secondary';
  toggleNotificationsBtn.setAttribute('aria-pressed', String(active));
  toggleNotificationsBtn.title = active
    ? 'Background connect/disconnect notifications enabled'
    : 'Notify when DualSense connects or disconnects in the background';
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
  if (isCapturing && !isAudioStreaming) {
    await startAudioStream();
  }
  notifyBackgroundConnection(true, e.detail?.productName);
});

dualsense.addEventListener('disconnect', (e) => {
  const isManual = Boolean(e.detail?.manual);
  ocarinaSynth.stopAll();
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
  if (!key || !(key in OOT_3D_OCARINA_BUTTONS)) return;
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
  const { percent, charging, lowBattery } = e.detail;
  isLowBattery = lowBattery;
  statusText.textContent = `Connected | ${percent}%${charging ? ' 🔌' : ''}`;
  connectionStatus.className = lowBattery ? "status-badge low-battery" : "status-badge connected";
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
    yin: pitchYinPending.bass + pitchYinPending.mid + pitchYinPending.high + pitchYinPending.single,
    basic: basicPitchWorkerPending,
    salience: harmonicSalienceWorkerPending,
    swiftF0: swiftF0WorkerPending,
  }),
});

// --- UI Event Listeners ---
connectBtn.addEventListener("click", async () => {
  if (dualsense.isConnected) {
    stopAudioStream();
    await dualsense.disconnect();
    updateUiState();
    return;
  }
  await dualsense.connect();
});

if (toggleNotificationsBtn) {
  toggleNotificationsBtn.addEventListener("click", async () => {
    if (typeof Notification === 'undefined') return;
    if (notificationsEnabled) {
      notificationsEnabled = false;
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '0'); } catch (e) {}
      closeActiveNotification();
      updateNotificationsButton();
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
      log('Background notifications enabled.');
    } else {
      notificationsEnabled = false;
      log('Notification permission not granted.');
    }
    updateNotificationsButton();
  });
}

toggleAudioBtn.addEventListener("click", () => {
  toggleCaptureSystemAudio();
});

function selectPacketFrames(frames) {
  if (dualsense.controls.framesPerPacket === frames) return;
  dualsense.setFramesPerPacket(frames);
  if (packetFrames2Btn) {
    packetFrames2Btn.classList.toggle('is-active', frames === 2);
    packetFrames2Btn.setAttribute('aria-checked', String(frames === 2));
  }
  if (packetFrames1Btn) {
    packetFrames1Btn.classList.toggle('is-active', frames === 1);
    packetFrames1Btn.setAttribute('aria-checked', String(frames === 1));
  }
  intervalHistory = new Array(500).fill(null);
  drawJitterChart();
  log(`Packet framing switched to ${frames} frame${frames === 1 ? '' : 's'} per report`);
}

if (packetFrames2Btn) {
  packetFrames2Btn.addEventListener("click", () => selectPacketFrames(2));
}
if (packetFrames1Btn) {
  packetFrames1Btn.addEventListener("click", () => selectPacketFrames(1));
}

toggleSoundBtn.addEventListener("click", () => {
  const next = !dualsense.controls.isSoundEnabled;
  dualsense.setSoundEnabled(next, parseInt(volumeSlider.value, 10));
  toggleSoundBtn.textContent = next ? "😮 Sound" : "😶 Sound";
  toggleSoundBtn.className = next ? "btn btn-haptic" : "btn btn-secondary";
  log(`Sound ${next ? 'on' : 'off'}`);
});

toggleHapticBtn.addEventListener("click", () => {
  const next = !dualsense.controls.isHapticsEnabled;
  dualsense.setHapticsEnabled(next);
  toggleHapticBtn.textContent = next ? "📳 Haptics" : "📱 Haptics";
  toggleHapticBtn.className = next ? "btn btn-haptic" : "btn btn-secondary";
  log(`Haptics ${next ? 'on' : 'off'}`);
});

toggleLightsBtn.addEventListener("click", () => {
  demoControls.isLightsEnabled = !demoControls.isLightsEnabled;
  dualsense.setLightsEnabled(demoControls.isLightsEnabled);
  if (!demoControls.isLightsEnabled && orientationVisualizer) {
    orientationVisualizer.updateLights({ rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 });
  }
  toggleLightsBtn.textContent = demoControls.isLightsEnabled ? "🌕 Lights" : "🌑 Lights";
  toggleLightsBtn.className = demoControls.isLightsEnabled ? "btn btn-haptic" : "btn btn-secondary";
  log(`Lights ${demoControls.isLightsEnabled ? 'on' : 'off'}`);
});

hapticAmpSlider.addEventListener("input", (e) => {
  if (!dualsense.controls.isHapticsEnabled) {
    dualsense.setHapticsEnabled(true);
    toggleHapticBtn.textContent = "📳 Haptics";
    toggleHapticBtn.className = "btn btn-haptic";
  }
  hapticAmpVal.textContent = e.target.value;
  dualsense.setHapticGain(parseInt(e.target.value, 10));
});

lightFrameRateSlider.addEventListener("input", (e) => {
  const isMax = e.target.value >= 51;
  lightFrameRateVal.textContent = isMax ? 'max' : `${e.target.value} Hz`;
  dualsense.setLightsInterval(isMax ? 0 : 1000 / e.target.value);
});

if (filterWidget && filterResponseCanvas) {
  const isNearCutoff = (clientX) => {
    if (!cachedFilterCurve) drawFilterResponse();
    if (!cachedFilterCurve) return false;
    const rect = filterResponseCanvas.getBoundingClientRect();
    const x = clientX - rect.left;
    return Math.abs(x - cachedFilterCurve.fcX) <= CUTOFF_HIT_RADIUS_PX;
  };

  filterWidget.addEventListener("pointermove", (e) => {
    if (isDraggingCutoff) return;
    const nearby = isNearCutoff(e.clientX);
    if (nearby !== isCutoffNearby) {
      isCutoffNearby = nearby;
      filterWidget.style.cursor = nearby ? 'ew-resize' : 'pointer';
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
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      setFilterFrequency(demoControls.filterFrequency - step, { haptic: true });
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFilterFrequency(demoControls.filterFrequency + step, { haptic: true });
    } else if (e.key === 'Home') {
      e.preventDefault();
      setFilterFrequency(FILTER_MIN_FREQ, { haptic: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      setFilterFrequency(FILTER_MAX_FREQ, { haptic: true });
    }
  });
}

filterQSlider.addEventListener("input", (e) => {
  const q = parseInt(e.target.value, 10) / 10;
  filterQVal.textContent = `${q}`;
  demoControls.filterQ = q;
  drawFilterResponse();
  if (filterL) filterL.Q.value = q;
  if (filterR) filterR.Q.value = q;
});

function selectAudioTarget(target) {
  if (dualsense.controls.currentTarget === target) return;
  dualsense.setAudioTarget(target);
  updateAudioTargetButtons(target);
  log(`Audio target switched to: ${target.toUpperCase()}`);
}

if (audioTargetSpeakerBtn) {
  audioTargetSpeakerBtn.addEventListener("click", () => selectAudioTarget('speaker'));
}
if (audioTargetHeadsetBtn) {
  audioTargetHeadsetBtn.addEventListener("click", () => selectAudioTarget('headset'));
}

volumeSlider.addEventListener("input", (e) => {
  if (!dualsense.controls.isSoundEnabled) {
    dualsense.setSoundEnabled(true, parseInt(e.target.value, 10));
    toggleSoundBtn.textContent = "😮 Sound";
    toggleSoundBtn.className = "btn btn-haptic";
  }
  volumeVal.textContent = e.target.value;
  dualsense.setVolume(parseInt(e.target.value, 10));
});

// --- Delegated UI Haptic Feedback ---
let lastSliderTickAt = 0;

document.addEventListener('click', (e) => {
  const target = e.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest('button')) {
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

async function init() {
  initNotificationsState();
  drawFilterResponse();
  initWaterfallAndPitch();
  await dualsense.init();
  updateUiState();
}

init();
