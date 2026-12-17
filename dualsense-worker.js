/**
 * @fileoverview Dedicated Web Worker for DualSense Bluetooth WebHID transport and audio encoding.
 *
 * Responsibilities:
 * - Owns the WebHID device handle in the worker thread
 * - Parses incoming 0x31 input reports and emits updates for:
 *   - Buttons, D-pad, analog sticks, triggers, and button down/up transitions
 *   - 6-axis IMU motion (gyroscope & accelerometer)
 *   - 2-point touchpad
 *   - Battery/charging power state
 *   - USB & headset/mic plugged state
 * - Resamples 48 kHz stereo PCM to 45 kHz Opus frames via libopus-wasm
 * - Packs 0x39 audio + HD haptics reports into a jitter-smoothing ring buffer
 * - Paces output reports at ~21.33 ms while interleaving 0x32 state reports
 *   (volume, speaker/headset routing, RGB lightbar, player LEDs, mute LED)
 */

import { createEncoder } from "libopus-wasm";
import {
  INPUT_REPORT_ID,
  STATE_REPORT_ID,
  SINGLE_AUDIO_REPORT_ID,
  AUDIO_REPORT_ID,
  USB_INPUT_REPORT_ID,
  USB_OUTPUT_REPORT_ID,
  USB_OUTPUT_PAYLOAD_MIN_LENGTH,
  PAIRING_INFO_REPORT_ID,
  FRAMES_PER_OPUS_PACKET,
  SAMPLES_PER_OPUS_PACKET,
  SINGLE_REPORT_LENGTH,
  FULL_REPORT_LENGTH,
  STATE_REPORT_LENGTH,
  AUDIO_INTERVAL_MS,
  getDualSenseTransport,
  isDualSenseDevice,
  getUsbOutputReportPayloadLength,
  fillSonyCrc,
  parseCalibrationReport,
  parseMacAddressReport,
  parseInputReport,
  writeStatePayload,
  writeStateReport,
  writeUsbStatePayload,
  writeAudioReport,
} from "./dualsense-protocol.js";

const stateReportBuffer = new Uint8Array(STATE_REPORT_LENGTH);
const stateReportPayload = stateReportBuffer.subarray(1);
let usbStatePayload = new Uint8Array(USB_OUTPUT_PAYLOAD_MIN_LENGTH);
const resampleOutputBuffer = new Float32Array(SAMPLES_PER_OPUS_PACKET * 2);
const frameA = resampleOutputBuffer.subarray(0, SAMPLES_PER_OPUS_PACKET);
const frameB = resampleOutputBuffer.subarray(SAMPLES_PER_OPUS_PACKET, SAMPLES_PER_OPUS_PACKET * 2);
const silentOpusFrame = new Float32Array(SAMPLES_PER_OPUS_PACKET);

// --- Ring Buffer for Timing Jitter Elimination ---
const RING_CAPACITY = 8;
const ringBuffers = Array.from({ length: RING_CAPACITY }, () => new Uint8Array(FULL_REPORT_LENGTH));
const ringPayloads = ringBuffers.map((b) => b.subarray(1));
const singleRingBuffers = ringBuffers.map((b) => b.subarray(0, SINGLE_REPORT_LENGTH));
const singleRingPayloads = ringBuffers.map((b) => b.subarray(1, SINGLE_REPORT_LENGTH));
let ringWriteIndex = 0;
let ringReadIndex = 0;
let ringCount = 0;

let isAudioLoopRunning = false;
let audioLoopGeneration = 0;
let audioTimerHandle = null;
let nextAudioSendTime = 0;
let lastHeartbeatTimestamp = null;
let silentChunkCount = 0;
// Keep the stream warm for ~260 ms of silence in both 1-frame (10.67 ms) and 2-frame (21.33 ms) modes.
const SILENT_IDLE_THRESHOLD_MS = 260;
// Prime the DualSense BT audio/haptics FIFO on cold start in 1-frame mode so short UI transients
// in the first active 10.67 ms packet aren't swallowed during controller stream startup.
const SINGLE_FRAME_PREROLL_PACKETS = 2;
const MAX_MOTION_BATCH = 64;
const BUTTON_KEYS = [
  'dpadUp', 'dpadRight', 'dpadDown', 'dpadLeft',
  'buttonSquare', 'buttonCross', 'buttonCircle', 'buttonTriangle',
  'buttonL1', 'buttonR1', 'buttonL2', 'buttonR2',
  'buttonCreate', 'buttonOptions', 'buttonL3', 'buttonR3',
  'buttonHome', 'buttonPad', 'buttonMute',
  'buttonLeftFunction', 'buttonRightFunction',
  'buttonLeftPaddle', 'buttonRightPaddle',
];

function hasNonSilentSignal(buf, sampleCount) {
  if (!buf || sampleCount <= 0) return false;
  const len = Math.min(sampleCount, buf.length);
  for (let i = 0; i + 1 < len; i += 4) {
    const vl = buf[i];
    const vr = buf[i + 1];
    if (vl > 0.0005 || vl < -0.0005 || vr > 0.0005 || vr < -0.0005) return true;
  }
  return false;
}

let encoder = null;
let encoderReady = false;
let audioPort = null;
let hidDevice = null;
/** @type {'bluetooth' | 'usb' | null} */
let hidTransport = null;
let initHidGeneration = 0;
let hidLifecycleQueue = Promise.resolve();
let imuCalibration = null;
let inputState = null;

let stateReportDirty = false;
let idleStateFlushScheduled = false;
let sendReportChain = Promise.resolve();
let packetCounter = 0;
let sequenceCounter = 0;
let controls = {
  isSoundEnabled: true,
  isHapticsEnabled: true,
  isLightsEnabled: true,
  currentVolume: 80,
  currentHaptics: 50,
  currentLightsInterval: 0,
  currentTarget: 'speaker',
  framesPerPacket: 1,
  lights: { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 },
};

const heartbeatInterval = 1000 / 30; // 30 Hz
let lastMotionPostTimestamp = 0;
const MOTION_POST_INTERVAL_MS = 16; // ~60 Hz UI update
let motionBatch = [];
let lastStateReportTimestamp = 0;
let lastAudioReportTimestamp = null;

const metrics = {
  inputsReceived: 0,
  audioReportsSent: 0,
  stateReportsSent: 0,
  pluggedUsbPower: false,
  pluggedHeadphones: false,
  deltas: [],
  energy: [],
};

function getNextSequenceByte() {
  const seqByte = (sequenceCounter << 4) & 0xFF;
  sequenceCounter = (sequenceCounter + 1) & 0x0F;
  return seqByte;
}

function resampleStereoLinear(input, inputFrames, output, outputFrames) {
  const step = inputFrames / outputFrames;
  for (let outputFrame = 0; outputFrame < outputFrames; outputFrame++) {
    const sourcePosition = outputFrame * step;
    const sourceFrame = Math.floor(sourcePosition);
    const fraction = sourcePosition - sourceFrame;
    const nextFrame = Math.min(sourceFrame + 1, inputFrames - 1);

    const sourceOffset = sourceFrame * 2;
    const nextOffset = nextFrame * 2;
    const outputOffset = outputFrame * 2;

    output[outputOffset] = input[sourceOffset] + (input[nextOffset] - input[sourceOffset]) * fraction;
    output[outputOffset + 1] = input[sourceOffset + 1] + (input[nextOffset + 1] - input[sourceOffset + 1]) * fraction;
  }
}

// --- ITU-R BS.1770-4 K-Weighted 400 ms Momentary LUFS Meter (48 kHz) ---
// Used to drive the radial sound triangles in the motion inputs display with perceptual loudness.
function createKWeightingBiquad(b0, b1, b2, a1, a2) {
  return { b0, b1, b2, a1, a2, x1: 0, x2: 0, y1: 0, y2: 0 };
}
function resetBiquad(f) {
  f.x1 = 0; f.x2 = 0; f.y1 = 0; f.y2 = 0;
}
function stepBiquad(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x;
  f.y2 = f.y1; f.y1 = y;
  return y;
}
function createKWeighting48k() {
  return [
    // Stage 1: pre-filter high-shelf (+4 dB @ ~1681 Hz)
    createKWeightingBiquad(1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585),
    // Stage 2: RLB high-pass (~38 Hz)
    createKWeightingBiquad(1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621),
  ];
}

const LUFS_BLOCK_FRAMES = 480; // 10 ms @ 48 kHz
const LUFS_MOMENTARY_BLOCKS = 40; // 40 x 10 ms = 400 ms ITU-R BS.1770 Momentary window
const lufsFiltL = createKWeighting48k();
const lufsFiltR = createKWeighting48k();
const lufsBlocks = new Float32Array(LUFS_MOMENTARY_BLOCKS);
let lufsBlockPos = 0;
let lufsBlockFilled = 0;
let lufsBlockCount = 0;
let lufsSumSqL = 0;
let lufsSumSqR = 0;
let momentaryLufs = -70;

function resetMomentaryLufs() {
  resetBiquad(lufsFiltL[0]); resetBiquad(lufsFiltL[1]);
  resetBiquad(lufsFiltR[0]); resetBiquad(lufsFiltR[1]);
  lufsBlocks.fill(0);
  lufsBlockPos = 0;
  lufsBlockFilled = 0;
  lufsBlockCount = 0;
  lufsSumSqL = 0;
  lufsSumSqR = 0;
  momentaryLufs = -70;
}

function feedMomentaryLufs(stereoInterleaved, sampleCount) {
  const len = Math.min(sampleCount, stereoInterleaved.length);
  const fL0 = lufsFiltL[0], fL1 = lufsFiltL[1];
  const fR0 = lufsFiltR[0], fR1 = lufsFiltR[1];
  let updated = false;
  for (let i = 0; i + 1 < len; i += 2) {
    const kl = stepBiquad(fL1, stepBiquad(fL0, stereoInterleaved[i]));
    const kr = stepBiquad(fR1, stepBiquad(fR0, stereoInterleaved[i + 1]));
    lufsSumSqL += kl * kl;
    lufsSumSqR += kr * kr;
    lufsBlockCount++;
    if (lufsBlockCount >= LUFS_BLOCK_FRAMES) {
      // ITU-R BS.1770-4 stereo sum of channel mean-squares (G_L = G_R = 1.0)
      lufsBlocks[lufsBlockPos] = (lufsSumSqL + lufsSumSqR) / lufsBlockCount;
      lufsBlockPos = (lufsBlockPos + 1) % LUFS_MOMENTARY_BLOCKS;
      if (lufsBlockFilled < LUFS_MOMENTARY_BLOCKS) lufsBlockFilled++;
      lufsSumSqL = 0;
      lufsSumSqR = 0;
      lufsBlockCount = 0;
      updated = true;
    }
  }
  if (updated && lufsBlockFilled > 0) {
    let sum = 0;
    for (let i = 0; i < lufsBlockFilled; i++) sum += lufsBlocks[i];
    const meanSq = sum / LUFS_MOMENTARY_BLOCKS;
    momentaryLufs = meanSq > 1e-10 ? Math.max(-70, -0.691 + 10 * Math.log10(meanSq)) : -70;
  }
  return momentaryLufs;
}

let latestFeedback = {
  soundLevel: 0,
  soundLeft: 0,
  soundRight: 0,
  audioTarget: 'speaker',
  hapticLeft: 0,
  hapticRight: 0,
};

function buildAudioReportIntoSlot(slotIndex, encodedA, encodedB, pcmFrame, inputFrames, { recordFeedback = true, soundPcm = null } = {}) {
  const framesPerPacket = controls.framesPerPacket === 1 ? 1 : 2;
  const report = framesPerPacket === 1 ? singleRingBuffers[slotIndex] : ringBuffers[slotIndex];
  const lights = controls.isLightsEnabled
    ? (controls.lights || { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 })
    : { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
  const { totalEnergy, totalEnergyL, totalEnergyR } = writeAudioReport(report, {
    encodedA,
    encodedB,
    hapticPcm: pcmFrame,
    hapticsEnabled: controls.isHapticsEnabled,
    hapticGain: controls.currentHaptics,
    target: controls.currentTarget,
    framesPerPacket,
    inputFrames,
    volume: controls.currentVolume,
    rgb: lights.rgb,
    playerLights: lights.playerLights,
    muteLight: lights.muteLight,
  });
  if (!recordFeedback) return;

  metrics.energy.push(totalEnergy);

  let soundLufsLevel = 0;
  let pcmRmsL = 0;
  let pcmRmsR = 0;
  const audioSrc = soundPcm || pcmFrame;
  const sampleCount = inputFrames > 0 && audioSrc ? Math.min(inputFrames * 2, audioSrc.length) : (audioSrc ? audioSrc.length : 0);
  if (audioSrc && sampleCount > 1 && controls.isSoundEnabled && controls.currentVolume > 0) {
    const lufs = feedMomentaryLufs(audioSrc, sampleCount);
    const vol = controls.currentVolume / 100;
    const effectiveLufs = lufs + 20 * Math.log10(Math.max(1e-4, vol));
    // Map perceptual Momentary LUFS (-52 .. -4 LUFS) smoothly to [0, 1] for radial sound triangles
    soundLufsLevel = Math.max(0, Math.min(1, (effectiveLufs + 52) / 48));

    let sumSqL = 0;
    let sumSqR = 0;
    const step = 8;
    let samples = 0;
    for (let i = 0; i + 1 < sampleCount; i += step) {
      const vl = audioSrc[i];
      const vr = audioSrc[i + 1];
      sumSqL += vl * vl;
      sumSqR += vr * vr;
      samples++;
    }
    const volScale = 2.5 * vol;
    pcmRmsL = Math.min(1.0, Math.sqrt(sumSqL / (samples || 1)) * volScale);
    pcmRmsR = Math.min(1.0, Math.sqrt(sumSqR / (samples || 1)) * volScale);
  } else {
    resetMomentaryLufs();
  }

  const totalHapticPairs = framesPerPacket === 1 ? 32 : 64;
  latestFeedback = {
    soundLevel: soundLufsLevel,
    soundLeft: pcmRmsL,
    soundRight: pcmRmsR,
    audioTarget: controls.currentTarget,
    hapticLeft: controls.isHapticsEnabled ? Math.min(1.0, Math.sqrt(totalEnergyL / totalHapticPairs) * 1.4) : 0,
    hapticRight: controls.isHapticsEnabled ? Math.min(1.0, Math.sqrt(totalEnergyR / totalHapticPairs) * 1.4) : 0,
  };
}

function enqueueAudioReport(encodedA, encodedB, pcmFrame, inputFrames, options) {
  if (ringCount < RING_CAPACITY) {
    buildAudioReportIntoSlot(ringWriteIndex, encodedA, encodedB, pcmFrame, inputFrames, options);
    ringWriteIndex = (ringWriteIndex + 1) % RING_CAPACITY;
    ringCount++;
  } else {
    buildAudioReportIntoSlot(ringWriteIndex, encodedA, encodedB, pcmFrame, inputFrames, options);
    ringWriteIndex = (ringWriteIndex + 1) % RING_CAPACITY;
    ringReadIndex = (ringReadIndex + 1) % RING_CAPACITY;
  }
}

function startAudioSendLoop({ immediate = false } = {}) {
  if (isAudioLoopRunning) return;
  isAudioLoopRunning = true;
  const gen = ++audioLoopGeneration;
  nextAudioSendTime = performance.now();
  if (immediate) {
    sendAudioReportTick(gen);
  } else {
    scheduleAudioSendTick(gen);
  }
}

function stopAudioSendLoop({ flushState = true } = {}) {
  isAudioLoopRunning = false;
  audioLoopGeneration++;
  silentChunkCount = 0;
  if (audioTimerHandle !== null) {
    clearTimeout(audioTimerHandle);
    audioTimerHandle = null;
  }
  ringCount = 0;
  ringReadIndex = 0;
  ringWriteIndex = 0;
  lastAudioReportTimestamp = null;
  resetMomentaryLufs();
  latestFeedback = {
    soundLevel: 0,
    soundLeft: 0,
    soundRight: 0,
    audioTarget: controls.currentTarget,
    hapticLeft: 0,
    hapticRight: 0,
  };
  if (flushState && stateReportDirty && hidDevice && hidDevice.opened) {
    triggerIdleStateFlush();
  }
}

function scheduleAudioSendTick(gen) {
  if (!isAudioLoopRunning || gen !== audioLoopGeneration) return;
  const now = performance.now();
  const intervalMs = controls.framesPerPacket === 1 ? AUDIO_INTERVAL_MS * 0.5 : AUDIO_INTERVAL_MS;
  nextAudioSendTime = Math.max(now, nextAudioSendTime + intervalMs);
  const delay = nextAudioSendTime - now;
  audioTimerHandle = setTimeout(() => sendAudioReportTick(gen), delay);
}

function maybePostHeartbeat(now = Date.now()) {
  if (!lastHeartbeatTimestamp || now - lastHeartbeatTimestamp > heartbeatInterval) {
    self.postMessage({ status: 'heartbeat', metrics });
    lastHeartbeatTimestamp = now;
    metrics.deltas = [];
    metrics.energy = [];
  }
}

function getCurrentStateOptions(transport = hidTransport || 'bluetooth', { lightbarReset = false } = {}) {
  const lights = controls.isLightsEnabled
    ? (controls.lights || { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 })
    : { rgb: [0, 0, 0], playerLights: [0, 0, 0, 0, 0], muteLight: 0 };
  return {
    volume: controls.currentVolume,
    isSoundEnabled: controls.isSoundEnabled,
    target: controls.currentTarget,
    transport,
    rgb: lights.rgb,
    playerLights: lights.playerLights,
    muteLight: lights.muteLight,
    lightbarReset,
  };
}

function runSerializedSend(fn) {
  const next = sendReportChain.then(fn, fn);
  sendReportChain = next.catch(() => {});
  return next;
}

function withTimeout(promise, ms, fallbackValue = null) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function sendStateReportDirect(device = hidDevice, transport = hidTransport, { lightbarReset = false } = {}) {
  if (!device || !device.opened) return false;
  const effectiveTransport = transport || getDualSenseTransport(device) || 'bluetooth';
  let reportId;
  let payload;
  if (effectiveTransport === 'usb') {
    const neededLen = getUsbOutputReportPayloadLength(device);
    if (usbStatePayload.length !== neededLen) {
      usbStatePayload = new Uint8Array(neededLen);
    }
    writeUsbStatePayload(usbStatePayload, getCurrentStateOptions('usb', { lightbarReset }));
    reportId = USB_OUTPUT_REPORT_ID;
    payload = usbStatePayload;
  } else {
    writeStateReport(stateReportBuffer, getNextSequenceByte(), getCurrentStateOptions('bluetooth', { lightbarReset }));
    reportId = STATE_REPORT_ID;
    payload = stateReportPayload;
  }
  try {
    const res = await withTimeout(
      device.sendReport(reportId, payload).then(() => true),
      1500,
      false
    );
    if (!res) {
      console.log('Send state report timed out');
      return false;
    }
    ++metrics.stateReportsSent;
    lastStateReportTimestamp = Date.now();
    return true;
  } catch (err) {
    console.log('Send state report error:', err);
    return false;
  }
}

function triggerIdleStateFlush() {
  if (idleStateFlushScheduled || isAudioLoopRunning) return;
  const gen = initHidGeneration;
  idleStateFlushScheduled = true;
  runSerializedSend(async () => {
    try {
      while (gen === initHidGeneration && stateReportDirty && !isAudioLoopRunning && hidDevice && hidDevice.opened) {
        if (hidTransport === 'usb' && lastStateReportTimestamp > 0) {
          const minGap = Math.max(8, controls.currentLightsInterval || 0);
          const elapsed = Date.now() - lastStateReportTimestamp;
          if (elapsed < minGap) {
            await new Promise((r) => setTimeout(r, minGap - elapsed));
            if (gen !== initHidGeneration || !hidDevice || !hidDevice.opened) break;
          }
        }
        stateReportDirty = false;
        const ok = await sendStateReportDirect(hidDevice, hidTransport);
        if (!ok) break;
      }
    } finally {
      if (gen === initHidGeneration) {
        idleStateFlushScheduled = false;
      }
    }
  });
}

async function sendAudioReportTick(gen) {
  audioTimerHandle = null;
  if (!isAudioLoopRunning || gen !== audioLoopGeneration) return;

  await runSerializedSend(async () => {
    if (!isAudioLoopRunning || gen !== audioLoopGeneration) return;

    let sentCombinedState = false;
    if (hidDevice && hidDevice.opened && ringCount > 0) {
      const slot = ringReadIndex;
      ringReadIndex = (ringReadIndex + 1) % RING_CAPACITY;
      ringCount--;

      const isSingle = ringBuffers[slot][0] === SINGLE_AUDIO_REPORT_ID;
      const report = isSingle ? singleRingBuffers[slot] : ringBuffers[slot];
      const payload = isSingle ? singleRingPayloads[slot] : ringPayloads[slot];
      const reportId = isSingle ? SINGLE_AUDIO_REPORT_ID : AUDIO_REPORT_ID;

      if (isSingle) {
        // Refresh embedded 0x90 SetStateData block at send time so queued 0x36 packets never drop state updates
        writeStatePayload(report, 13, getCurrentStateOptions());
        stateReportDirty = false;
      }

      report[1] = getNextSequenceByte();
      packetCounter = (packetCounter + (isSingle ? 1 : 2)) & 0xFF;
      report[isSingle ? 10 : 9] = packetCounter;
      fillSonyCrc(report);

      const now = performance.now();
      try {
        await hidDevice.sendReport(reportId, payload);
        if (lastAudioReportTimestamp) {
          metrics.deltas.push(now - lastAudioReportTimestamp);
        }
        lastAudioReportTimestamp = now;
        ++metrics.audioReportsSent;
        if (isSingle) {
          sentCombinedState = true;
          lastStateReportTimestamp = Date.now();
        }
      } catch (err) {
        console.log('Send audio report error:', err);
      }
    }

    if (!isAudioLoopRunning || gen !== audioLoopGeneration) return;

    const now = Date.now();
    if (!sentCombinedState && hidDevice && hidDevice.opened) {
      if (!stateReportDirty && now - lastStateReportTimestamp > controls.currentLightsInterval) {
        stateReportDirty = true;
      }

      if (stateReportDirty) {
        stateReportDirty = false;
        await sendStateReportDirect(hidDevice);
      }
    }
  });

  if (!isAudioLoopRunning || gen !== audioLoopGeneration) return;
  maybePostHeartbeat(Date.now());
  scheduleAudioSendTick(gen);
}

function onInputReport(event) {
  if (!encoderReady && hidTransport !== 'usb') return;

  const { reportId, data } = event;
  const expectedReportId = hidTransport === 'usb' ? USB_INPUT_REPORT_ID : INPUT_REPORT_ID;
  if (reportId !== expectedReportId) return;

  ++metrics.inputsReceived;
  const parsed = parseInputReport(data, imuCalibration, hidTransport || 'bluetooth');
  if (!parsed) return;
  if (motionBatch.length >= MAX_MOTION_BATCH) {
    motionBatch.shift();
  }
  motionBatch.push(parsed.motion);

  const now = performance.now();
  if (now - lastMotionPostTimestamp >= MOTION_POST_INTERVAL_MS) {
    lastMotionPostTimestamp = now;
    const batchToPost = motionBatch;
    motionBatch = [];
    self.postMessage({
      status: 'motion',
      motion: parsed.motion,
      motionBatch: batchToPost,
      axes: parsed.axes,
      buttons: parsed.buttons,
      touches: parsed.touches,
      plugged: {
        usb: parsed.plugged.usb,
        headset: parsed.plugged.headset,
      },
      feedback: isAudioLoopRunning
        ? latestFeedback
        : {
            soundLevel: 0,
            soundLeft: 0,
            soundRight: 0,
            audioTarget: controls.currentTarget,
            hapticLeft: 0,
            hapticRight: 0,
          },
    });
  }

  const oldState = inputState;
  for (let i = 0; i < BUTTON_KEYS.length; i++) {
    const key = BUTTON_KEYS[i];
    const down = (!oldState || !oldState.buttons[key]) && parsed.buttons[key];
    const up = oldState && oldState.buttons[key] && !parsed.buttons[key];
    if (down) {
      self.postMessage({ status: 'keydown', key });
    } else if (up) {
      self.postMessage({ status: 'keyup', key });
    }
  }

  inputState = parsed;

  if (
    !oldState ||
    oldState.power.powerPercent != parsed.power.powerPercent ||
    oldState.power.powerState != parsed.power.powerState ||
    oldState.power.plugged !== parsed.power.plugged
  ) {
    const { batteryPercent, charging, full, error, abnormalVoltage, abnormalTemperature, plugged } = parsed.power;
    self.postMessage({
      status: 'power',
      batteryText: `${batteryPercent}%${charging ? '🔌' : ''}${full ? ' (full)' : ''}`,
      percent: batteryPercent,
      plugged,
      charging,
      full,
      error,
      abnormalVoltage,
      abnormalTemperature,
    });
  }

  metrics.pluggedUsbPower = parsed.plugged.pluggedUsbPower;
  metrics.pluggedHeadphones = parsed.plugged.pluggedHeadphones;

  if (!oldState || oldState.plugged.pluggedHeadphones != parsed.plugged.pluggedHeadphones) {
    controls.currentTarget = parsed.plugged.pluggedHeadphones ? 'headset' : 'speaker';
    self.postMessage({ status: 'headset', plugged: parsed.plugged.pluggedHeadphones });
  }

  if (!isAudioLoopRunning) {
    maybePostHeartbeat();
  }
}

self.onmessage = async (e) => {
  const { action } = e.data;

  if (action === 'init-opus') {
    try {
      encoder = await createEncoder(e.data.config);
      self.postMessage({ status: 'ready' });
      encoderReady = true;
    } catch (err) {
      self.postMessage({ status: 'error', message: err.message });
    }
    return;
  }

  if (action === 'init-hid') {
    const gen = ++initHidGeneration;
    const requestId = e.data.requestId;
    const nextControls = e.data.controls;
    const requestedTransport = e.data.transport || null;
    // Detach from any hung sendReport promise belonging to a previously disconnected device
    sendReportChain = Promise.resolve();
    idleStateFlushScheduled = false;
    hidLifecycleQueue = hidLifecycleQueue.then(async () => {
      let ok = false;
      let candidateDevice = null;
      /** @type {'bluetooth' | 'usb' | null} */
      let candidateTransport = null;
      /** @type {{ bytes: number[], mac: string } | null} */
      let macInfo = null;
      try {
        if (nextControls) {
          controls = { ...controls, ...nextControls };
        }
        // Retry briefly if worker's navigator.hid.getDevices() lags behind main thread's connect event
        let devices = [];
        for (let attempt = 0; attempt < 6; attempt++) {
          if (gen !== initHidGeneration) break;
          devices = (await navigator.hid.getDevices()).filter(isDualSenseDevice);
          if (requestedTransport) {
            const matched = devices.filter((d) => getDualSenseTransport(d) === requestedTransport);
            if (matched.length > 0) {
              devices = matched;
              break;
            }
          } else if (devices.length > 0) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        if (gen === initHidGeneration && devices.length > 0) {
          const device = devices[0];
          candidateDevice = device;
          candidateTransport = getDualSenseTransport(device);
          if (!device.opened) {
            await withTimeout(device.open(), 2500, null);
          }
          if (gen === initHidGeneration && device.opened && candidateTransport) {
            if (candidateTransport === 'usb') {
              const payloadLen = getUsbOutputReportPayloadLength(device);
              if (usbStatePayload.length !== payloadLen) {
                usbStatePayload = new Uint8Array(payloadLen);
              }
            }
            imuCalibration = null;
            try {
              const calReport = await withTimeout(device.receiveFeatureReport(0x05), 1200, null);
              if (calReport) imuCalibration = parseCalibrationReport(calReport);
            } catch (err) {}
            try {
              const pairingReport = await withTimeout(device.receiveFeatureReport(PAIRING_INFO_REPORT_ID), 1200, null);
              if (pairingReport) macInfo = parseMacAddressReport(pairingReport);
            } catch (err) {}

            // Send initial state-report handshake before exposing `hidDevice` to the audio loop,
            // so audio routing/volume/LEDs initialize cleanly before audio/haptics start.
            // Packet 0 sends a one-shot lightbarReset (LIGHT_OUT) to cancel firmware startup animations;
            // packets 1-2 enable normal live RGB lightbar control.
            sendReportChain = Promise.resolve();
            for (let i = 0; i < 3; i++) {
              if (gen !== initHidGeneration || !device.opened) break;
              const sent = await runSerializedSend(() =>
                sendStateReportDirect(device, candidateTransport, { lightbarReset: i === 0 })
              );
              if (!sent) break;
              await new Promise((r) => setTimeout(r, 30));
            }

            if (gen === initHidGeneration && device.opened) {
              if (hidDevice && hidDevice !== device) {
                hidDevice.removeEventListener('inputreport', onInputReport);
              }
              hidDevice = device;
              hidTransport = candidateTransport;
              hidDevice.removeEventListener('inputreport', onInputReport);
              hidDevice.addEventListener('inputreport', onInputReport);
              ok = true;
            }
          }
        }
      } catch (err) {
        console.log('init-hid error:', err);
      } finally {
        if (!ok && candidateDevice && candidateDevice.opened && candidateDevice !== hidDevice) {
          try {
            await withTimeout(candidateDevice.close(), 1000, null);
          } catch (err) {}
        }
        self.postMessage({
          status: 'hid-ready',
          ok,
          transport: ok ? hidTransport : null,
          macAddress: ok && macInfo ? macInfo.mac : null,
          macBytes: ok && macInfo ? macInfo.bytes : null,
          requestId,
        });
      }
    });
    return;
  }

  if (action === 'disconnect-hid') {
    const requestId = e.data.requestId;
    initHidGeneration++;
    stopAudioSendLoop({ flushState: false });
    stateReportDirty = false;
    // Reset sendReportChain immediately so an in-flight idle LED write on the dead handle
    // can never block a future reconnect's init-hid handshake.
    sendReportChain = Promise.resolve();
    idleStateFlushScheduled = false;
    hidLifecycleQueue = hidLifecycleQueue.then(async () => {
      const oldDevice = hidDevice;
      hidDevice = null;
      hidTransport = null;
      if (oldDevice) {
        oldDevice.removeEventListener('inputreport', onInputReport);
        if (oldDevice.opened) {
          try {
            await withTimeout(oldDevice.close(), 1000, null);
          } catch (err) {}
        }
      }
      inputState = null;
      imuCalibration = null;
      stateReportDirty = false;
      motionBatch = [];
      lastMotionPostTimestamp = 0;
      lastStateReportTimestamp = 0;
      self.postMessage({ status: 'hid-disconnected', requestId });
    });
    return;
  }

  if (action === 'init-audio-port') {
    if (e.data.controls) {
      controls = { ...controls, ...e.data.controls };
    }
    if (audioPort) {
      audioPort.onmessage = null;
      try {
        audioPort.close();
      } catch (err) {}
    }
    const port = e.data.port;
    audioPort = port;

    port.onmessage = (event) => {
      const { pcm, hapticPcm, frames } = event.data;

      try {
        if (port !== audioPort || hidTransport !== 'bluetooth' || !encoder || !hidDevice || !hidDevice.opened) return;

        const inputFrames = frames || (pcm.length / 2);
        const isSingleFrame = inputFrames <= 512;
        if (isSingleFrame !== (controls.framesPerPacket === 1)) {
          // Discard stale in-flight chunks from before a 1 <-> 2 framesPerPacket switch
          return;
        }
        const sampleCount = inputFrames * 2;
        const hasAudio = hasNonSilentSignal(pcm, sampleCount);
        const hasHaptics = hasNonSilentSignal(hapticPcm, sampleCount);
        const chunkMs = isSingleFrame ? AUDIO_INTERVAL_MS * 0.5 : AUDIO_INTERVAL_MS;
        const silentIdleThresholdChunks = Math.ceil(SILENT_IDLE_THRESHOLD_MS / chunkMs);

        if (!hasAudio && !hasHaptics) {
          if (!isAudioLoopRunning) {
            metrics.deltas.push(null);
            return;
          }
          silentChunkCount++;
          if (silentChunkCount >= silentIdleThresholdChunks) {
            if (ringCount === 0) {
              stopAudioSendLoop();
            }
            metrics.deltas.push(null);
            return;
          }
        } else {
          silentChunkCount = 0;
        }

        const needsSingleFramePreroll =
          isSingleFrame &&
          controls.framesPerPacket === 1 &&
          !isAudioLoopRunning &&
          ringCount === 0;

        if (needsSingleFramePreroll) {
          for (let i = 0; i < SINGLE_FRAME_PREROLL_PACKETS; i++) {
            const silentEncoded = encoder.encodeFloat(silentOpusFrame);
            enqueueAudioReport(silentEncoded, null, null, inputFrames, { recordFeedback: false });
          }
        }

        let encodedA;
        let encodedB = null;
        if (isSingleFrame) {
          resampleStereoLinear(pcm, inputFrames, frameA, FRAMES_PER_OPUS_PACKET);
          encodedA = encoder.encodeFloat(frameA);
        } else {
          resampleStereoLinear(pcm, inputFrames, resampleOutputBuffer, FRAMES_PER_OPUS_PACKET * 2);
          encodedA = encoder.encodeFloat(frameA);
          encodedB = encoder.encodeFloat(frameB);
        }

        enqueueAudioReport(encodedA, encodedB, hapticPcm, inputFrames, { soundPcm: pcm });

        if (!isAudioLoopRunning && ringCount >= 1) {
          startAudioSendLoop({ immediate: needsSingleFramePreroll });
        }
      } catch (err) {
        console.log(err);
      } finally {
        if (port === audioPort) {
          const buffers = [];
          if (pcm && pcm.buffer) buffers.push(pcm.buffer);
          if (hapticPcm && hapticPcm.buffer) buffers.push(hapticPcm.buffer);
          if (buffers.length > 0) {
            try {
              port.postMessage({ action: 'recycle-buffers', buffers }, buffers);
            } catch (err) {}
          }
        }
      }
    };
    return;
  }

  if (action === 'stop-audio-stream') {
    stopAudioSendLoop();
    return;
  }

  if (action === 'set-frames-per-packet') {
    controls.framesPerPacket = e.data.framesPerPacket === 1 ? 1 : 2;
    ringCount = 0;
    ringReadIndex = 0;
    ringWriteIndex = 0;
    lastAudioReportTimestamp = null;
    return;
  }

  if (action === 'send-state-report') {
    if (e.data.controls) {
      controls = { ...controls, ...e.data.controls };
    }
    if (!hidDevice || !hidDevice.opened) {
      return;
    }
    stateReportDirty = true;
    if (!isAudioLoopRunning) {
      triggerIdleStateFlush();
    }
  }
};
