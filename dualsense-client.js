/**
 * @fileoverview High-level DualSense USB + Bluetooth WebHID client for browser applications.
 *
 * Provides:
 * - `DualSenseClient` EventTarget managing WebHID permissions (enforcing a single active
 *   controller with automatic reconnect) and the `dualsense-worker.js` transport worker
 * - Automatic transport routing:
 *   - Bluetooth: Opus audio + 3 kHz HD haptics packed into 0x36/0x39 HID reports
 *   - USB: 0x02 HID state/LED/volume reports + 4-channel AudioContext.setSinkId()
 *     (Ch 0-1 speaker/headset audio, Ch 2-3 HD voice-coil haptics)
 * - Control setters:
 *   - Volume and speaker/headset output routing
 *   - HD haptics enable and gain
 *   - RGB lightbar, player indicator LEDs, mute LED, and light update interval
 * - `createAudioNode(audioContext)` AudioWorkletNode bridge for 4-channel
 *   [L, R, hapticL, hapticR] streaming
 * - Events:
 *   - `connect` / `disconnect` / `ready` / `error` / `log` / `usb-audio`
 *   - `input` (6-axis IMU motion, axes, buttons, touchpad, USB/headset plugged state, feedback)
 *   - `power` (battery percentage, charging, full, low-battery/fault flags)
 *   - `headset` (headset plugged state changes)
 *   - `keydown` / `keyup` (button transitions)
 *   - `metrics` (report counts, send interval deltas, haptic energy)
 */

import {
  VENDOR_SONY,
  PRODUCT_SONY_DUALSENSE,
  SAMPLE_RATE,
  CHANNELS,
  FRAMES_PER_OPUS_PACKET,
  OPUS_PACKET_BYTES,
  getDualSenseTransport,
  isDualSenseDevice,
} from './dualsense-protocol.js';

const DUALSENSE_AUDIO_WORKLET_CODE = `
  class DualSenseAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const framesPerPacket = options?.processorOptions?.framesPerPacket === 1 ? 1 : 2;
      this.chunkFrames = options?.processorOptions?.chunkFrames || (framesPerPacket === 1 ? 512 : 1024);
      this.samplesAccumulated = 0;
      this.bufferL = new Float32Array(1024);
      this.bufferR = new Float32Array(1024);
      this.bufferHapticL = new Float32Array(1024);
      this.bufferHapticR = new Float32Array(1024);
      this.active = true;
      this.workerPort = null;
      this.bufferPool = [
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
        new Float32Array(2048),
      ];

      this.port.onmessage = (e) => {
        if (e.data.action === 'stop') {
          this.active = false;
          if (this.workerPort) {
            this.workerPort.onmessage = null;
            try { this.workerPort.close(); } catch {}
            this.workerPort = null;
          }
        } else if (e.data.action === 'set-frames-per-packet') {
          this.chunkFrames = e.data.framesPerPacket === 1 ? 512 : 1024;
          this.samplesAccumulated = 0;
        } else if (e.data.action === 'set-chunk-frames') {
          const n = e.data.chunkFrames;
          if (n === 128 || n === 256 || n === 512 || n === 1024) {
            this.chunkFrames = n;
            this.samplesAccumulated = 0;
          }
        } else if (e.data.action === 'set-audio-port') {
          if (this.workerPort) {
            this.workerPort.onmessage = null;
            try { this.workerPort.close(); } catch {}
          }
          if (e.data.chunkFrames) {
            this.chunkFrames = e.data.chunkFrames;
            this.samplesAccumulated = 0;
          }
          this.workerPort = e.data.port;
          if (this.workerPort) {
            this.workerPort.onmessage = (we) => {
              if (we.data.action === 'recycle-buffers' && we.data.buffers) {
                for (let i = 0; i < we.data.buffers.length; i++) {
                  if (this.bufferPool.length < 16) {
                    this.bufferPool.push(new Float32Array(we.data.buffers[i]));
                  }
                }
              }
            };
          }
        }
      };
    }

    process(inputs, outputs) {
      if (!this.active) return false;

      const input = inputs[0];
      const inputL = input && input[0] ? input[0] : 0;
      const inputR = input && input[1] ? input[1] : inputL;
      const inputHapticL = input && input[2] ? input[2] : inputL;
      const inputHapticR = input && input[3] ? input[3] : inputR;
      const blockLen = inputL ? inputL.length : 128;

      for (let i = 0; i < blockLen; i++) {
        this.bufferL[this.samplesAccumulated] = inputL ? inputL[i] : 0;
        this.bufferR[this.samplesAccumulated] = inputR ? inputR[i] : 0;
        this.bufferHapticL[this.samplesAccumulated] = inputHapticL ? inputHapticL[i] : 0;
        this.bufferHapticR[this.samplesAccumulated] = inputHapticR ? inputHapticR[i] : 0;
        this.samplesAccumulated++;

        if (this.samplesAccumulated >= this.chunkFrames) {
          if (this.workerPort) {
            const frames = this.chunkFrames;
            const pcm = this.bufferPool.pop() || new Float32Array(2048);
            const hapticPcm = this.bufferPool.pop() || new Float32Array(2048);
            for (let s = 0; s < frames; s++) {
              pcm[s * 2] = this.bufferL[s];
              pcm[s * 2 + 1] = this.bufferR[s];
              hapticPcm[s * 2] = this.bufferHapticL[s];
              hapticPcm[s * 2 + 1] = this.bufferHapticR[s];
            }
            this.workerPort.postMessage(
              { type: 'audio-chunk', pcm, hapticPcm, frames },
              [pcm.buffer, hapticPcm.buffer]
            );
          }
          this.samplesAccumulated = 0;
        }
      }

      const output = outputs[0];
      if (output && input) {
        for (let ch = 0; ch < Math.min(output.length, input.length); ch++) {
          output[ch].set(input[ch]);
        }
      }

      return true;
    }
  }
  registerProcessor('dualsense-audio-processor', DualSenseAudioProcessor);
`;

const DUALSENSE_USB_OUTPUT_WORKLET_CODE = `
  function makeBiquad(b0, b1, b2, a1, a2) {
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
  function makeKWeight48k() {
    return [
      makeBiquad(1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585),
      makeBiquad(1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621),
    ];
  }
  function softLimit(x) {
    const a = x < 0 ? -x : x;
    if (a < 0.005) return 0;
    if (a <= 0.92) return x;
    const limited = 0.92 + 0.08 * Math.tanh((a - 0.92) / 0.08);
    return x < 0 ? -limited : limited;
  }

  class DualSenseUsbOutputProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = options?.processorOptions || {};
      this.controls = {
        isSoundEnabled: true,
        isHapticsEnabled: true,
        currentVolume: 80,
        currentHaptics: 50,
        currentTarget: 'speaker',
        ...(opts.controls || {}),
      };
      this.RING_CAP = 4096;
      this.RING_MASK = 4095;
      this.PREFILL = 256;
      this.MAX_BUFFERED = 1536;
      this.TRIM_TARGET = 384;
      this.bufL = new Float32Array(this.RING_CAP);
      this.bufR = new Float32Array(this.RING_CAP);
      this.bufHL = new Float32Array(this.RING_CAP);
      this.bufHR = new Float32Array(this.RING_CAP);
      this.readIdx = 0;
      this.writeIdx = 0;
      this.buffered = 0;
      this.started = false;
      this.active = true;
      this.probeMuted = false;
      this.inputPort = null;

      // ITU-R BS.1770-4 K-weighted 400 ms Momentary LUFS tracker
      this.lufsBlockFrames = 480;
      this.lufsBlocksCount = 40;
      this.lufsFiltL = makeKWeight48k();
      this.lufsFiltR = makeKWeight48k();
      this.lufsBlocks = new Float32Array(this.lufsBlocksCount);
      this.lufsBlockPos = 0;
      this.lufsBlockFilled = 0;
      this.lufsBlockCount = 0;
      this.lufsSumSqL = 0;
      this.lufsSumSqR = 0;
      this.momentaryLufs = -70;

      // Feedback emission every 4 quanta (~10.67 ms @ 48 kHz)
      this.quantaAccum = 0;
      this.fbSumSqL = 0;
      this.fbSumSqR = 0;
      this.fbSumSqHL = 0;
      this.fbSumSqHR = 0;
      this.fbSamples = 0;
      this.silentQuanta = 0;

      this.port.onmessage = (e) => {
        const msg = e.data || {};
        if (msg.action === 'stop') {
          this.active = false;
          if (this.inputPort) {
            this.inputPort.onmessage = null;
            try { this.inputPort.close(); } catch {}
            this.inputPort = null;
          }
        } else if (msg.action === 'update-controls' && msg.controls) {
          this.controls = { ...this.controls, ...msg.controls };
        } else if (msg.action === 'clear') {
          this.probeMuted = false;
          this._clearRing();
        } else if (msg.action === 'set-probe-mute') {
          this.probeMuted = Boolean(msg.muted);
        } else if (msg.action === 'set-input-port') {
          if (this.inputPort) {
            this.inputPort.onmessage = null;
            try { this.inputPort.close(); } catch {}
          }
          this.inputPort = msg.port || null;
          if (this.inputPort) {
            this.inputPort.onmessage = (ie) => {
              const { pcm, hapticPcm, frames } = ie.data || {};
              try {
                if (!pcm || !hapticPcm) return;
                const n = frames || (pcm.length >> 1);
                if (this.buffered + n > this.RING_CAP) {
                  const drop = Math.min(this.buffered, (this.buffered + n) - this.TRIM_TARGET);
                  this.readIdx = (this.readIdx + drop) & this.RING_MASK;
                  this.buffered -= drop;
                }
                let wi = this.writeIdx;
                const mask = this.RING_MASK;
                for (let i = 0; i < n; i++) {
                  const o = i << 1;
                  this.bufL[wi] = pcm[o];
                  this.bufR[wi] = pcm[o + 1];
                  this.bufHL[wi] = hapticPcm[o];
                  this.bufHR[wi] = hapticPcm[o + 1];
                  wi = (wi + 1) & mask;
                }
                this.writeIdx = wi;
                this.buffered += n;
                if (this.buffered > this.MAX_BUFFERED) {
                  const trim = this.buffered - this.TRIM_TARGET;
                  this.readIdx = (this.readIdx + trim) & mask;
                  this.buffered -= trim;
                }
                if (!this.started && this.buffered >= this.PREFILL) {
                  this.started = true;
                }
              } finally {
                if (this.inputPort) {
                  const buffers = [];
                  if (pcm && pcm.buffer) buffers.push(pcm.buffer);
                  if (hapticPcm && hapticPcm.buffer) buffers.push(hapticPcm.buffer);
                  if (buffers.length > 0) {
                    try { this.inputPort.postMessage({ action: 'recycle-buffers', buffers }, buffers); } catch {}
                  }
                }
              }
            };
          }
        }
      };
    }

    _resetLufs() {
      resetBiquad(this.lufsFiltL[0]); resetBiquad(this.lufsFiltL[1]);
      resetBiquad(this.lufsFiltR[0]); resetBiquad(this.lufsFiltR[1]);
      this.lufsBlocks.fill(0);
      this.lufsBlockPos = 0;
      this.lufsBlockFilled = 0;
      this.lufsBlockCount = 0;
      this.lufsSumSqL = 0;
      this.lufsSumSqR = 0;
      this.momentaryLufs = -70;
    }

    _clearRing() {
      this.readIdx = 0;
      this.writeIdx = 0;
      this.buffered = 0;
      this.started = false;
      this._resetLufs();
      this.quantaAccum = 0;
      this.fbSumSqL = 0;
      this.fbSumSqR = 0;
      this.fbSumSqHL = 0;
      this.fbSumSqHR = 0;
      this.fbSamples = 0;
      this.silentQuanta = 0;
      this.port.postMessage({
        type: 'usb-feedback',
        active: false,
        feedback: {
          soundLevel: 0,
          soundLeft: 0,
          soundRight: 0,
          audioTarget: this.controls.currentTarget,
          hapticLeft: 0,
          hapticRight: 0,
        },
        energy: 0,
      });
    }

    process(inputs, outputs) {
      if (!this.active) return false;
      const out = outputs[0];
      if (!out || out.length === 0) return true;
      const ch0 = out[0];
      const ch1 = out[1] || null;
      const ch2 = out.length >= 4 ? out[2] : null;
      const ch3 = out.length >= 4 ? out[3] : null;
      const blockLen = ch0.length;

      if (!this.started || this.buffered < blockLen) {
        ch0.fill(0);
        if (ch1) ch1.fill(0);
        if (ch2) ch2.fill(0);
        if (ch3) ch3.fill(0);
        if (this.buffered === 0) this.started = false;
        this.silentQuanta++;
        if (this.silentQuanta === 98) {
          this._resetLufs();
          this.port.postMessage({
            type: 'usb-feedback',
            active: false,
            feedback: {
              soundLevel: 0,
              soundLeft: 0,
              soundRight: 0,
              audioTarget: this.controls.currentTarget,
              hapticLeft: 0,
              hapticRight: 0,
            },
            energy: 0,
          });
        }
        return true;
      }

      const c = this.controls;
      const soundOn = Boolean(c.isSoundEnabled && c.currentVolume > 0);
      const soundOut = soundOn && !this.probeMuted;
      const vol = soundOn ? (c.currentVolume / 100) : 0;
      const isSpeaker = c.currentTarget !== 'headset';
      const hScale = c.currentHaptics > 0 ? (c.currentHaptics / 100) * 4.0 : 0;
      const hapticsOn = Boolean(c.isHapticsEnabled && hScale > 0 && ch2 && ch3);
      const hapticsOut = hapticsOn && !this.probeMuted;

      const fL0 = this.lufsFiltL[0], fL1 = this.lufsFiltL[1];
      const fR0 = this.lufsFiltR[0], fR1 = this.lufsFiltR[1];
      const mask = this.RING_MASK;
      let ri = this.readIdx;
      let hasSignal = false;
      let lufsUpdated = false;

      for (let i = 0; i < blockLen; i++) {
        const l = this.bufL[ri];
        const r = this.bufR[ri];
        const hl = this.bufHL[ri];
        const hr = this.bufHR[ri];
        ri = (ri + 1) & mask;

        if (soundOn) {
          if (l > 0.0004 || l < -0.0004 || r > 0.0004 || r < -0.0004) hasSignal = true;
          // Hardware DAC amp (HID 0x02 headphone/speaker volume) handles attenuation on USB,
          // so output unity-gain PCM here to avoid double-attenuating.
          if (soundOut) {
            if (isSpeaker) {
              const m = 0.5 * (l + r);
              ch0[i] = m;
              if (ch1) ch1[i] = m;
            } else {
              ch0[i] = l;
              if (ch1) ch1[i] = r;
            }
          } else {
            ch0[i] = 0;
            if (ch1) ch1[i] = 0;
          }
          const kl = stepBiquad(fL1, stepBiquad(fL0, l));
          const kr = stepBiquad(fR1, stepBiquad(fR0, r));
          this.lufsSumSqL += kl * kl;
          this.lufsSumSqR += kr * kr;
          this.lufsBlockCount++;
          if (this.lufsBlockCount >= this.lufsBlockFrames) {
            this.lufsBlocks[this.lufsBlockPos] = (this.lufsSumSqL + this.lufsSumSqR) / this.lufsBlockCount;
            this.lufsBlockPos = (this.lufsBlockPos + 1) % this.lufsBlocksCount;
            if (this.lufsBlockFilled < this.lufsBlocksCount) this.lufsBlockFilled++;
            this.lufsSumSqL = 0;
            this.lufsSumSqR = 0;
            this.lufsBlockCount = 0;
            lufsUpdated = true;
          }
          this.fbSumSqL += l * l;
          this.fbSumSqR += r * r;
        } else {
          ch0[i] = 0;
          if (ch1) ch1[i] = 0;
        }

        if (hScale > 0) {
          // Compute haptic energy even when physical haptics are muted (matches BT fillHapticBlocks)
          const ohL = softLimit(hl * hScale);
          const ohR = softLimit(hr * hScale);
          if (ohL > 0.0004 || ohL < -0.0004 || ohR > 0.0004 || ohR < -0.0004) hasSignal = true;
          this.fbSumSqHL += ohL * ohL;
          this.fbSumSqHR += ohR * ohR;
          if (hapticsOut) {
            ch2[i] = ohL;
            ch3[i] = ohR;
          } else if (ch2 && ch3) {
            ch2[i] = 0;
            ch3[i] = 0;
          }
        } else if (ch2 && ch3) {
          ch2[i] = 0;
          ch3[i] = 0;
        }
      }

      this.readIdx = ri;
      this.buffered -= blockLen;
      this.fbSamples += blockLen;

      if (!soundOn) {
        this._resetLufs();
      } else if (lufsUpdated && this.lufsBlockFilled > 0) {
        let sum = 0;
        for (let i = 0; i < this.lufsBlockFilled; i++) sum += this.lufsBlocks[i];
        const meanSq = sum / this.lufsBlocksCount;
        this.momentaryLufs = meanSq > 1e-10 ? Math.max(-70, -0.691 + 10 * Math.log10(meanSq)) : -70;
      }

      if (hasSignal) {
        this.silentQuanta = 0;
      } else {
        this.silentQuanta++;
        if (this.silentQuanta === 98) {
          this._resetLufs();
        }
      }

      this.quantaAccum++;
      if (this.quantaAccum >= 4) {
        this.quantaAccum = 0;
        const n = this.fbSamples || 1;
        let soundLevel = 0;
        let soundLeft = 0;
        let soundRight = 0;
        if (soundOn && this.silentQuanta < 98) {
          const effectiveLufs = this.momentaryLufs + 20 * Math.log10(Math.max(1e-4, vol));
          soundLevel = Math.max(0, Math.min(1, (effectiveLufs + 52) / 48));
          const volScale = 2.5 * vol;
          soundLeft = Math.min(1.0, Math.sqrt(this.fbSumSqL / n) * volScale);
          soundRight = Math.min(1.0, Math.sqrt(this.fbSumSqR / n) * volScale);
        }
        const meanSqHL = this.fbSumSqHL / n;
        const meanSqHR = this.fbSumSqHR / n;
        const hRmsL = (c.isHapticsEnabled && hScale > 0) ? Math.min(1.0, Math.sqrt(meanSqHL) * 1.4) : 0;
        const hRmsR = (c.isHapticsEnabled && hScale > 0) ? Math.min(1.0, Math.sqrt(meanSqHR) * 1.4) : 0;
        // Match Bluetooth 1-frame fillHapticBlocks() totalEnergy scale (sum over 32 haptic pairs per 10.67 ms)
        const energy = hScale > 0 ? (meanSqHL + meanSqHR) * 32 : 0;

        this.fbSumSqL = 0;
        this.fbSumSqR = 0;
        this.fbSumSqHL = 0;
        this.fbSumSqHR = 0;
        this.fbSamples = 0;

        this.port.postMessage({
          type: 'usb-feedback',
          active: this.silentQuanta < 98,
          feedback: {
            soundLevel,
            soundLeft,
            soundRight,
            audioTarget: c.currentTarget,
            hapticLeft: hRmsL,
            hapticRight: hRmsR,
          },
          energy,
        });
      }

      return true;
    }
  }
  registerProcessor('dualsense-usb-output-processor', DualSenseUsbOutputProcessor);
`;

function hex16(v) {
  return ('0000' + v.toString(16)).slice(-4);
}

/**
 * @typedef {'speaker' | 'headset'} DualSenseAudioTarget
 *
 * @typedef {Object} DualSenseLightsState
 * @property {[number, number, number]} rgb - Lightbar color [R, G, B], each 0..255.
 * @property {[number, number, number, number, number]} playerLights - Five player LED states (0 or 1).
 * @property {number} muteLight - Mute button LED state (0 = off, 1 = on).
 *
 * @typedef {Object} DualSenseControls
 * @property {boolean} isSoundEnabled - Whether speaker/headset audio output is enabled.
 * @property {boolean} isHapticsEnabled - Whether HD haptic waveform output is enabled.
 * @property {boolean} isLightsEnabled - Whether lightbar and player LED output is enabled.
 * @property {number} currentVolume - Output volume (0..100).
 * @property {number} currentHaptics - Haptic gain percentage (0..100).
 * @property {number} currentLightsInterval - Minimum interval (ms) between interleaved state reports during streaming.
 * @property {DualSenseAudioTarget} currentTarget - Active audio output route.
 * @property {1 | 2} framesPerPacket - Number of 10.67 ms Opus frames bundled per Bluetooth audio report.
 * @property {DualSenseLightsState} lights - Current lightbar and indicator LED state.
 *
 * @typedef {Object} DualSenseClientOptions
 * @property {URL | string} [workerUrl] - Module URL for `dualsense-worker.js`.
 *
 * @typedef {Object} DualSenseConnectDetail
 * @property {HIDDevice} device - Connected WebHID device instance.
 * @property {string} productName - Device product name.
 * @property {string} vidpid - Formatted `vvvv:pppp` hex vendor/product ID.
 *
 * @typedef {Object} DualSenseDisconnectDetail
 * @property {boolean} manual - `true` if disconnected via `disconnect()`, `false` on physical disconnect.
 *
 * @typedef {Object} DualSensePowerDetail
 * @property {number} percent - Estimated battery percentage (0..100).
 * @property {boolean} plugged - Whether USB data/power is connected.
 * @property {boolean} charging - Whether the battery is actively charging.
 * @property {boolean} full - Whether the battery is fully charged.
 * @property {boolean} error - Whether a battery error state was reported.
 * @property {boolean} abnormalVoltage - Whether abnormal USB voltage was reported.
 * @property {boolean} abnormalTemperature - Whether abnormal battery temperature was reported.
 * @property {boolean} lowBattery - `true` when discharging with <=20% battery or a power fault.
 *
 * @typedef {Object} DualSenseHeadsetDetail
 * @property {boolean} plugged - Whether a 3.5mm headset is plugged in.
 *
 * @typedef {Object} DualSenseVector3
 * @property {number} x
 * @property {number} y
 * @property {number} z
 *
 * @typedef {Object} DualSenseMotion
 * @property {number} timestamp - Controller sensor hardware timestamp.
 * @property {{ raw: DualSenseVector3, deg: DualSenseVector3, rad: DualSenseVector3 }} gyro - 3-axis gyroscope readings.
 * @property {{ raw: DualSenseVector3, g: DualSenseVector3, mps2: DualSenseVector3 }} accel - 3-axis accelerometer readings.
 *
 * @typedef {Object} DualSenseAxes
 * @property {number} leftStickX - Left stick X (0..255, 128 center).
 * @property {number} leftStickY - Left stick Y (0..255, 128 center).
 * @property {number} rightStickX - Right stick X (0..255, 128 center).
 * @property {number} rightStickY - Right stick Y (0..255, 128 center).
 * @property {number} triggerLeft - L2 analog trigger (0..255).
 * @property {number} triggerRight - R2 analog trigger (0..255).
 *
 * @typedef {Object} DualSenseButtons
 * @property {boolean} dpadUp
 * @property {boolean} dpadRight
 * @property {boolean} dpadDown
 * @property {boolean} dpadLeft
 * @property {number} buttonSquare
 * @property {number} buttonCross
 * @property {number} buttonCircle
 * @property {number} buttonTriangle
 * @property {number} buttonL1
 * @property {number} buttonR1
 * @property {number} buttonL2
 * @property {number} buttonR2
 * @property {number} buttonCreate
 * @property {number} buttonOptions
 * @property {number} buttonL3
 * @property {number} buttonR3
 * @property {number} buttonHome
 * @property {number} buttonPad
 * @property {number} buttonMute
 * @property {number} buttonLeftFunction
 * @property {number} buttonRightFunction
 * @property {number} buttonLeftPaddle
 * @property {number} buttonRightPaddle
 *
 * @typedef {Object} DualSenseTouchPoint
 * @property {boolean} active - Whether a finger is currently touching.
 * @property {number} id - Touch contact tracking ID (0..127).
 * @property {number} x - Touchpad X coordinate.
 * @property {number} y - Touchpad Y coordinate.
 *
 * @typedef {Object} DualSensePluggedState
 * @property {boolean} usb - Whether USB power or data is connected.
 * @property {boolean} headset - Whether a headset or mic is connected.
 *
 * @typedef {Object} DualSenseFeedback
 * @property {number} soundLevel - Combined audio RMS level (0..1).
 * @property {number} [soundLeft] - Left channel audio RMS level (0..1).
 * @property {number} [soundRight] - Right channel audio RMS level (0..1).
 * @property {DualSenseAudioTarget} audioTarget - Active audio output route.
 * @property {number} hapticLeft - Left actuator haptic intensity (0..1).
 * @property {number} hapticRight - Right actuator haptic intensity (0..1).
 *
 * @typedef {Object} DualSenseInputDetail
 * @property {DualSenseMotion} motion - Latest 6-axis IMU reading.
 * @property {DualSenseMotion[]} [motionBatch] - All full-rate IMU samples collected since the previous event.
 * @property {DualSenseAxes} axes - Analog sticks and triggers.
 * @property {DualSenseButtons} buttons - Digital button and D-pad states.
 * @property {DualSenseTouchPoint[]} touches - Two-point touchpad state.
 * @property {DualSensePluggedState} plugged - USB and headset plugged flags.
 * @property {DualSenseFeedback} feedback - Live audio and haptic output levels.
 *
 * @typedef {Object} DualSenseMetricsDetail
 * @property {number} inputsReceived - Total 0x31 input reports received.
 * @property {number} audioReportsSent - Total 0x39 audio/haptics reports sent.
 * @property {number} stateReportsSent - Total 0x32 state reports sent.
 * @property {number} pluggedUsbPower - Raw USB power flag (0 or 1).
 * @property {number} pluggedHeadphones - Raw headphones plugged flag (0 or 1).
 * @property {(number | null)[]} deltas - Send interval deltas (ms) since last heartbeat (`null` for skipped silent frames).
 * @property {number[]} energy - Haptic frame energy values since last heartbeat.
 */

/**
 * High-level WebHID DualSense Bluetooth client.
 * Manages WebHID connection lifecycle, Opus transport worker, and AudioWorklet bridging.
 *
 * @fires DualSenseClient#ready
 * @fires DualSenseClient#connect
 * @fires DualSenseClient#disconnect
 * @fires DualSenseClient#power
 * @fires DualSenseClient#headset
 * @fires DualSenseClient#input
 * @fires DualSenseClient#metrics
 * @fires DualSenseClient#keydown
 * @fires DualSenseClient#keyup
 * @fires DualSenseClient#error
 * @fires DualSenseClient#log
 */
export class DualSenseClient extends EventTarget {
  /**
   * @param {{ workerUrl?: string | URL | null, preferredTransport?: 'bluetooth' | 'usb' | null }} [options]
   */
  constructor({ workerUrl = null, preferredTransport = null } = {}) {
    super();
    this.workerUrl = workerUrl;
    /** @type {'bluetooth' | 'usb' | null} */
    this.preferredTransport = preferredTransport;
    this.worker = null;
    this._initPromise = null;
    this.isReady = false;
    this.hidDevice = null;
    /** @type {'bluetooth' | 'usb' | null} */
    this.transport = null;
    /** @type {string | null} */
    this.macAddress = null;
    /** @type {number[] | null} */
    this.macBytes = null;
    /** @type {{ sinkId: string, label: string, channelCount: number, maxChannelCount: number, hapticsCapable: boolean } | null} */
    this.usbAudioInfo = null;
    this._usbOutputContext = null;
    this._usbOutputNode = null;
    this._usbInitPromise = null;
    this._usbFeedback = null;
    this._usbFeedbackTimestamp = 0;
    this._lastUsbQuantumMs = 0;
    this._usbMetricsDeltas = [];
    this._usbMetricsEnergy = [];
    this._isConnecting = false;
    this._isDisconnecting = false;
    this._manuallyDisconnected = false;
    this._hasEmittedConnect = false;
    this.lastConnectWasSameDevice = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._pendingAutoReconnect = false;
    this._hidRequestSeq = 0;
    this._pendingHidReady = null;
    this._pendingHidDisconnected = null;
    this._registeredAudioContexts = new WeakSet();
    this._activeWorkletNode = null;
    this._workletConnected = false;
    this._attachedAudioNodes = null;
    /** @type {AudioContext | null} */
    this.audioContext = null;
    /** @type {GainNode | null} */
    this.audioInput = null;
    /** @type {GainNode | null} */
    this.hapticInput = null;
    this._audioAttachPromise = null;
    this._audioAttachContext = null;

    this.controls = {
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

    this._onHidConnect = (e) => {
      this._manuallyDisconnected = false;
      this._reconnectAttempt = 0;
      this._clearReconnectTimer();
      const target = e?.device && isDualSenseDevice(e.device) ? e.device : null;
      if (this._isConnecting) {
        this._pendingAutoReconnect = true;
        return;
      }
      this.autoConnect(target, { retryOnFail: true });
    };
    this._onMediaDeviceChange = () => {
      if (this.isConnected && this.transport === 'usb' && !this._usbOutputNode) {
        this._initUsbAudioOutput({ allowPermissionPrompt: false }).catch(() => {});
      }
    };
    this._onHidDisconnect = (e) => {
      if (e.device === this.hidDevice) {
        this._emitLog('Device physically disconnected.');
        if (this.worker) {
          this.worker.postMessage({ action: 'disconnect-hid', requestId: ++this._hidRequestSeq });
        }
        this._teardownUsbAudioOutput();
        this.hidDevice = null;
        this.transport = null;
        this.macAddress = null;
        this.macBytes = null;
        this._workletConnected = false;
        if (this._pendingHidReady) {
          const { resolve } = this._pendingHidReady;
          this._pendingHidReady = null;
          resolve({ ok: false, macAddress: null, macBytes: null });
        }
        if (this._hasEmittedConnect) {
          this._hasEmittedConnect = false;
          this.dispatchEvent(new CustomEvent('disconnect', { detail: { manual: false } }));
        }
      }
    };
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnectRetry() {
    if (this.isConnected || this._manuallyDisconnected) return;
    const delays = [250, 500, 1000, 2000, 3500];
    if (this._reconnectAttempt >= delays.length) return;
    const delayMs = delays[this._reconnectAttempt++];
    this._clearReconnectTimer();
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.isConnected && !this._manuallyDisconnected) {
        this.autoConnect(null, { retryOnFail: true });
      }
    }, delayMs);
  }

  /**
   * Whether a Bluetooth DualSense controller is currently connected and opened.
   * @returns {boolean}
   */
  get isConnected() {
    return Boolean(this.hidDevice && this.hidDevice.opened);
  }

  _emitLog(message) {
    this.dispatchEvent(new CustomEvent('log', { detail: { message } }));
  }

  /**
   * Initialize the Opus transport worker, attach WebHID connect/disconnect listeners,
   * and automatically connect if a permitted DualSense controller is already present.
   * @returns {Promise<void>}
   */
  async init() {
    if (this._initPromise) return this._initPromise;
    if (this.worker && this.isReady) return;

    this._initPromise = (async () => {
      const worker = this.workerUrl
        ? new Worker(this.workerUrl, { type: 'module' })
        : new Worker(new URL('./dualsense-worker.js', import.meta.url), { type: 'module' });
      this.worker = worker;

      try {
        await new Promise((resolve, reject) => {
          const failPending = (message) => {
            if (!this.isReady) {
              reject(new Error(message));
            }
            if (this._pendingHidReady) {
              this._pendingHidReady.resolve({ ok: false, macAddress: null, macBytes: null });
              this._pendingHidReady = null;
            }
            if (this._pendingHidDisconnected) {
              this._pendingHidDisconnected.resolve();
              this._pendingHidDisconnected = null;
            }
            this.dispatchEvent(new CustomEvent('error', { detail: { message } }));
          };

          worker.onerror = (ev) => {
            failPending(ev?.message || 'DualSense worker error');
          };
          worker.onmessageerror = () => {
            failPending('DualSense worker message serialization error');
          };

          worker.onmessage = (e) => {
            const { status } = e.data || {};
            if (status === 'ready') {
              this.isReady = true;
              this.dispatchEvent(new CustomEvent('ready'));
              resolve();
            } else if (status === 'hid-ready') {
              if (this._pendingHidReady && e.data.requestId === this._pendingHidReady.id) {
                const { resolve: resolveReady } = this._pendingHidReady;
                this._pendingHidReady = null;
                resolveReady({
                  ok: Boolean(e.data.ok),
                  macAddress: typeof e.data.macAddress === 'string' ? e.data.macAddress : null,
                  macBytes: Array.isArray(e.data.macBytes) ? e.data.macBytes : null,
                });
              }
            } else if (status === 'hid-disconnected') {
              if (this._pendingHidDisconnected && e.data.requestId === this._pendingHidDisconnected.id) {
                const { resolve: resolveDisc } = this._pendingHidDisconnected;
                this._pendingHidDisconnected = null;
                resolveDisc();
              }
            } else if (status === 'error') {
              if (!this.isReady) {
                reject(new Error(e.data.message));
              }
              this.dispatchEvent(new CustomEvent('error', { detail: { message: e.data.message } }));
            } else if (status === 'power') {
              if (!this.isConnected) return;
              const { percent, plugged, charging, full, error, abnormalVoltage, abnormalTemperature } = e.data;
              const isCharging = Boolean(charging || plugged);
              const lowBattery = !isCharging && !full && (error || percent <= 20 || abnormalVoltage || abnormalTemperature);
              this.dispatchEvent(new CustomEvent('power', {
                detail: { percent, plugged, charging: isCharging, full, error, abnormalVoltage, abnormalTemperature, lowBattery },
              }));
            } else if (status === 'heartbeat') {
              const m = e.data.metrics;
              if (this.transport === 'usb' && m) {
                m.deltas = this._usbMetricsDeltas.slice();
                m.energy = this._usbMetricsEnergy.slice();
                this._usbMetricsDeltas = [];
                this._usbMetricsEnergy = [];
              }
              this.dispatchEvent(new CustomEvent('metrics', { detail: m }));
            } else if (status === 'headset') {
              if (!this.isConnected) return;
              this.controls.currentTarget = e.data.plugged ? 'headset' : 'speaker';
              this.sendStateReport();
              this.dispatchEvent(new CustomEvent('headset', { detail: { plugged: Boolean(e.data.plugged) } }));
            } else if (status === 'motion') {
              if (!this.isConnected) return;
              let feedback = e.data.feedback;
              if (this.transport === 'usb') {
                const fresh = this._usbFeedback && (performance.now() - this._usbFeedbackTimestamp < 300);
                feedback = fresh
                  ? this._usbFeedback
                  : {
                      soundLevel: 0,
                      soundLeft: 0,
                      soundRight: 0,
                      audioTarget: this.controls.currentTarget,
                      hapticLeft: 0,
                      hapticRight: 0,
                    };
              }
              this.dispatchEvent(new CustomEvent('input', {
                detail: {
                  motion: e.data.motion,
                  motionBatch: e.data.motionBatch,
                  axes: e.data.axes,
                  buttons: e.data.buttons,
                  touches: e.data.touches,
                  plugged: e.data.plugged,
                  feedback,
                },
              }));
            } else if (status === 'keydown' || status === 'keyup') {
              if (!this.isConnected) return;
              this.dispatchEvent(new CustomEvent(status, { detail: { key: e.data.key } }));
            }
          };

          worker.postMessage({
            action: 'init-opus',
            config: {
              sampleRate: SAMPLE_RATE,
              channels: CHANNELS,
              application: 2049,
              bitrate: OPUS_PACKET_BYTES * 8 * 100,
              vbr: false,
              frameSize: FRAMES_PER_OPUS_PACKET,
              complexity: 10,
            },
          });
        });

        if (typeof navigator !== 'undefined' && navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
          navigator.mediaDevices.removeEventListener('devicechange', this._onMediaDeviceChange);
          navigator.mediaDevices.addEventListener('devicechange', this._onMediaDeviceChange);
        }
        if (typeof navigator !== 'undefined' && navigator.hid) {
          navigator.hid.removeEventListener('connect', this._onHidConnect);
          navigator.hid.removeEventListener('disconnect', this._onHidDisconnect);
          navigator.hid.addEventListener('connect', this._onHidConnect);
          navigator.hid.addEventListener('disconnect', this._onHidDisconnect);
          await this.autoConnect();
        }
      } catch (err) {
        if (!this.isReady) {
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          try { worker.terminate(); } catch {}
          if (this.worker === worker) {
            this.worker = null;
          }
          this._initPromise = null;
        }
        throw err;
      }
    })();

    return this._initPromise;
  }

  /**
   * Revoke persistent WebHID permissions for all permitted DualSense devices
   * except `keepDevice` (defaults to the currently active `this.hidDevice`).
   * Call after a device has been initialized and accepted so previously tried
   * devices remain marked "Paired" in the browser chooser while switching.
   * @param {HIDDevice | null} [keepDevice=this.hidDevice]
   * @returns {Promise<void>}
   */
  async forgetOtherDevices(keepDevice = this.hidDevice) {
    if (typeof navigator === 'undefined' || !navigator.hid) return;
    try {
      const existing = await navigator.hid.getDevices();
      for (const d of existing) {
        if (d === keepDevice || !isDualSenseDevice(d)) continue;
        if (d.opened) {
          try { await d.close(); } catch (e) {}
        }
        try { await d.forget(); } catch (e) {}
      }
    } catch {}
  }

  /**
   * Connect to an already-permitted USB or Bluetooth DualSense controller if none is currently connected.
   * Does not revoke other permitted devices until after initialization succeeds (when `forgetOthers` is true).
   * @param {HIDDevice | null} [preferredDevice=null]
   * @param {{ retryOnFail?: boolean, preferredTransport?: 'bluetooth' | 'usb' | null, forgetOthers?: boolean }} [options]
   * @returns {Promise<void>}
   */
  async autoConnect(preferredDevice = null, { retryOnFail = false, preferredTransport = null, forgetOthers = false } = {}) {
    if (this.isConnected || this._manuallyDisconnected) return;
    if (this._isConnecting) {
      if (retryOnFail) this._pendingAutoReconnect = true;
      return;
    }
    if (this.hidDevice && !this.hidDevice.opened) {
      this.hidDevice = null;
      this.transport = null;
    }
    let devices = await navigator.hid.getDevices();
    devices = devices.filter(isDualSenseDevice);
    let chosen = (preferredDevice && isDualSenseDevice(preferredDevice)) ? preferredDevice : null;
    const targetTransport = preferredTransport || this.preferredTransport;
    if (!chosen && devices.length > 0) {
      chosen = (targetTransport && devices.find((d) => getDualSenseTransport(d) === targetTransport)) || devices[0];
    }
    if (!chosen) {
      if (retryOnFail) this._scheduleReconnectRetry();
      return;
    }

    await this._onConnect(chosen, { allowAudioPermissionPrompt: false });
    if (this.isConnected) {
      if (forgetOthers) {
        await this.forgetOtherDevices(chosen);
      }
    } else if (retryOnFail) {
      this._scheduleReconnectRetry();
    }
  }

  /**
   * Prompt the user via `navigator.hid.requestDevice()` to select a USB or Bluetooth DualSense controller.
   * Requires a user gesture. Keeps previously granted permissions intact until initialization succeeds
   * (and until `forgetOtherDevices()` is called or `forgetOthers: true` is passed) so already-tried
   * entries remain visibly marked "Paired" in the browser's WebHID chooser.
   * @param {{ forgetOthers?: boolean }} [options]
   * @returns {Promise<boolean>} `true` if a controller is connected.
   */
  async connect({ forgetOthers = false } = {}) {
    this.lastConnectWasSameDevice = false;
    try {
      this._emitLog('Requesting WebHID device.');
      const devices = await navigator.hid.requestDevice({
        filters: [{ vendorId: VENDOR_SONY, productId: PRODUCT_SONY_DUALSENSE }],
      });

      if (devices.length === 0) {
        this._emitLog('No device selected.');
        return false;
      }

      const filteredDevices = devices.filter(isDualSenseDevice);
      if (filteredDevices.length === 0) {
        this._emitLog('Unsupported DualSense HID interface selected.');
        return false;
      }

      const selected = filteredDevices[0];
      if (this.isConnected && this.hidDevice === selected) {
        this.lastConnectWasSameDevice = true;
        return true;
      }

      // Close any previously active controller without revoking its permission yet
      // so the chooser keeps tracking already-tried devices until initialization completes.
      if (this.hidDevice && this.hidDevice !== selected) {
        await this.disconnect({ forget: false });
      }

      this._manuallyDisconnected = false;
      this._reconnectAttempt = 0;
      this._clearReconnectTimer();

      await this._onConnect(selected, { allowAudioPermissionPrompt: true });
      if (this.isConnected && forgetOthers) {
        await this.forgetOtherDevices(selected);
      }
      return this.isConnected;
    } catch (err) {
      this._emitLog(`Connection failed: ${err.message}`);
      return false;
    }
  }

  /**
   * Disconnect from the active DualSense controller, close its HID handle in both the
   * worker and main thread, tear down any USB audio sink, and optionally revoke persistent
   * WebHID permissions (`forget = true` by default).
   * @param {{ forget?: boolean }} [options]
   * @returns {Promise<void>}
   */
  async disconnect({ forget = true } = {}) {
    if (!this.hidDevice || this._isDisconnecting) return;
    this._isDisconnecting = true;
    this._manuallyDisconnected = true;
    this._clearReconnectTimer();
    const device = this.hidDevice;
    const shouldEmitDisconnect = this._hasEmittedConnect;
    this.hidDevice = null;
    this.transport = null;
    this.macAddress = null;
    this.macBytes = null;
    this._workletConnected = false;
    this._hasEmittedConnect = false;
    this._teardownUsbAudioOutput();
    try {
      if (this.worker) {
        const requestId = ++this._hidRequestSeq;
        await new Promise((resolve) => {
          this._pendingHidDisconnected = { id: requestId, resolve };
          this.worker.postMessage({ action: 'disconnect-hid', requestId });
        });
      }
      if (device.opened) {
        try { await device.close(); } catch (e) {}
      }
      if (forget) {
        try { await device.forget(); } catch (e) {}
        await this.forgetOtherDevices(null);
      }
      this._emitLog('Disconnected from device.');
      if (shouldEmitDisconnect) {
        this.dispatchEvent(new CustomEvent('disconnect', { detail: { manual: true } }));
      }
    } finally {
      this._isDisconnecting = false;
    }
  }

  async _findUsbAudioSink({ allowPermissionPrompt = false } = {}) {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return null;
    }
    const isMatch = (label) => /dualsense|wireless controller|054c.*0ce6/i.test(label || '');
    const pickFromList = (list) => {
      const outs = list.filter((d) => d.kind === 'audiooutput');
      const matched = outs.filter((d) => isMatch(d.label));
      if (matched.length === 0) return null;
      // Prefer the specific hardware deviceId over 'default'/'communications' aliases
      return (
        matched.find((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications') ||
        matched[0]
      );
    };

    let devices = await navigator.mediaDevices.enumerateDevices();
    let found = pickFromList(devices);
    if (found) return found;

    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const labelsHidden = outputs.length === 0 || outputs.every((d) => !d.label);
    if (labelsHidden && allowPermissionPrompt && navigator.mediaDevices.getUserMedia) {
      this._emitLog('Requesting audio device permission to locate DualSense USB audio sink...');
      let tmpStream = null;
      try {
        tmpStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        this._emitLog(`Audio device enumeration permission denied (${err?.message || 'unknown'}).`);
        return null;
      } finally {
        if (tmpStream) {
          for (const t of tmpStream.getTracks()) {
            try { t.stop(); } catch {}
          }
        }
      }
    }

    // Retry briefly in case the OS USB Audio Class endpoint is still finishing enumeration
    for (let attempt = 0; attempt < 3; attempt++) {
      devices = await navigator.mediaDevices.enumerateDevices();
      found = pickFromList(devices);
      if (found) return found;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return null;
  }

  async _initUsbAudioOutput({ allowPermissionPrompt = false } = {}) {
    if (this.transport !== 'usb') return false;
    if (this._usbOutputNode && this._usbOutputContext && this._usbOutputContext.state !== 'closed') {
      await this._resumeAudioContextSafe(this._usbOutputContext);
      return true;
    }
    if (this._usbInitPromise) return this._usbInitPromise;

    const initPromise = (async () => {
      if (typeof AudioContext === 'undefined' || typeof AudioContext.prototype.setSinkId !== 'function') {
        this._emitLog('USB audio routing requires AudioContext.setSinkId() (Chrome/Edge 110+).');
        return false;
      }

      const sink = await this._findUsbAudioSink({ allowPermissionPrompt });
      if (this.transport !== 'usb') return false;
      if (!sink) {
        this._emitLog(
          allowPermissionPrompt
            ? 'Could not find DualSense USB audio output ("Wireless Controller"). Check OS sound devices.'
            : 'DualSense USB audio sink not yet visible (will request device permission on next click/capture).'
        );
        return false;
      }

      // Pass sinkId in constructor to avoid briefly opening the OS default output (e.g. macOS Bluetooth headphones),
      // then explicitly await setSinkId() so destination.maxChannelCount reflects the 4ch DualSense endpoint.
      let usbCtx;
      try {
        usbCtx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive', sinkId: sink.deviceId });
      } catch {
        usbCtx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      }
      try {
        await usbCtx.setSinkId(sink.deviceId);
        if (this.transport !== 'usb') {
          try { await usbCtx.close(); } catch {}
          return false;
        }
        const maxCh = usbCtx.destination.maxChannelCount || 2;
        const outCh = maxCh >= 4 ? 4 : Math.min(2, maxCh);
        usbCtx.destination.channelCount = outCh;
        usbCtx.destination.channelCountMode = 'explicit';
        usbCtx.destination.channelInterpretation = 'discrete';

        const blob = new Blob([DUALSENSE_USB_OUTPUT_WORKLET_CODE], { type: 'application/javascript' });
        const workletUrl = URL.createObjectURL(blob);
        try {
          await usbCtx.audioWorklet.addModule(workletUrl);
        } finally {
          URL.revokeObjectURL(workletUrl);
        }

        if (this.transport !== 'usb') {
          try { await usbCtx.close(); } catch {}
          return false;
        }

        const outNode = new AudioWorkletNode(usbCtx, 'dualsense-usb-output-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [outCh],
          processorOptions: { controls: this.controls, outputChannels: outCh },
        });
        outNode.channelCount = outCh;
        outNode.channelCountMode = 'explicit';
        outNode.channelInterpretation = 'discrete';
        outNode.connect(usbCtx.destination);

        outNode.port.onmessage = (ev) => {
          const msg = ev.data;
          if (msg && msg.type === 'usb-feedback') {
            const nowMs = performance.now();
            this._usbFeedback = msg.feedback;
            this._usbFeedbackTimestamp = nowMs;
            if (msg.active) {
              if (this._lastUsbQuantumMs > 0) {
                const dt = nowMs - this._lastUsbQuantumMs;
                if (dt > 0 && dt < 200) {
                  this._usbMetricsDeltas.push(dt);
                }
              }
              this._lastUsbQuantumMs = nowMs;
              this._usbMetricsEnergy.push(msg.energy || 0);
            } else {
              this._lastUsbQuantumMs = 0;
              this._usbMetricsDeltas.push(null);
            }
          }
        };

        await this._resumeAudioContextSafe(usbCtx);
        this._usbOutputContext = usbCtx;
        this._usbOutputNode = outNode;
        this.usbAudioInfo = {
          sinkId: sink.deviceId,
          label: sink.label,
          channelCount: outCh,
          maxChannelCount: maxCh,
          hapticsCapable: outCh >= 4,
        };
        if (outCh >= 4) {
          this._emitLog(`USB audio routed via setSinkId: "${sink.label}" (${outCh}ch: Audio + HD Haptics, state=${usbCtx.state}).`);
        } else {
          this._emitLog(
            `USB audio routed via setSinkId: "${sink.label}" (${outCh}ch only, state=${usbCtx.state} — set Wireless Controller to Quadraphonic 4ch in OS Sound Settings for USB HD haptics).`
          );
        }
        this.dispatchEvent(new CustomEvent('usb-audio', { detail: { ...this.usbAudioInfo } }));
        if (this._activeWorkletNode) {
          this._connectAudioPipeline(this._activeWorkletNode);
        }
        return true;
      } catch (err) {
        this._emitLog(`USB setSinkId audio setup failed: ${err?.message || err}`);
        try { await usbCtx.close(); } catch {}
        return false;
      }
    })();

    this._usbInitPromise = initPromise;
    try {
      return await initPromise;
    } finally {
      if (this._usbInitPromise === initPromise) {
        this._usbInitPromise = null;
      }
    }
  }

  _teardownUsbAudioOutput() {
    this._usbFeedback = null;
    this._usbFeedbackTimestamp = 0;
    this._lastUsbQuantumMs = 0;
    this._usbMetricsDeltas = [];
    this._usbMetricsEnergy = [];
    this.usbAudioInfo = null;
    const node = this._usbOutputNode;
    this._usbOutputNode = null;
    if (node) {
      try {
        node.port.postMessage({ action: 'stop' });
        node.port.onmessage = null;
        node.port.close();
      } catch {}
      try { node.disconnect(); } catch {}
    }
    const ctx = this._usbOutputContext;
    this._usbOutputContext = null;
    if (ctx && ctx.state !== 'closed') {
      ctx.close().catch(() => {});
    }
  }

  /**
   * Check whether the DualSense USB audio output is currently the OS Default playback device.
   * When true, capturing OS-wide system audio (Entire Screen) creates a loopback feedback loop
   * with `setSinkId` output on the same endpoint.
   * @returns {Promise<boolean>}
   */
  async isUsbSinkSystemDefault() {
    if (this.transport !== 'usb') return false;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return false;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outs = devices.filter((d) => d.kind === 'audiooutput');
      const def = outs.find((d) => d.deviceId === 'default');
      if (!def) return false;
      if (/dualsense|wireless controller|054c.*0ce6/i.test(def.label || '')) {
        return true;
      }
      if (this.usbAudioInfo?.sinkId) {
        const ds = outs.find((d) => d.deviceId === this.usbAudioInfo.sinkId);
        if (ds && ds.groupId && def.groupId && ds.groupId === def.groupId) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  /**
   * Ensure USB setSinkId audio output is initialized and resumed (no-op on Bluetooth).
   * Call during a user gesture if an earlier autoConnect ran before audio device permissions.
   * @param {{ allowPermissionPrompt?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  async ensureUsbAudioReady({ allowPermissionPrompt = true } = {}) {
    if (this.transport !== 'usb') return true;
    const ok = await this._initUsbAudioOutput({ allowPermissionPrompt });
    if (ok && this._usbOutputContext) {
      await this._resumeAudioContextSafe(this._usbOutputContext);
    }
    return ok;
  }

  async _onConnect(device, { allowAudioPermissionPrompt = false } = {}) {
    if (this.hidDevice && !this.hidDevice.opened) {
      this.hidDevice = null;
      this.transport = null;
    }
    if (this.isConnected || this._isConnecting || !device) return;
    const detectedTransport = getDualSenseTransport(device);
    if (!detectedTransport) return;

    this._isConnecting = true;
    try {
      const vidpid = `${hex16(device.vendorId)}:${hex16(device.productId)}`;
      if (!device.opened) {
        this._emitLog(`Opening (${detectedTransport.toUpperCase()}): ${device.productName} [${vidpid}]`);
        await device.open();
      }
      if (!device.opened) {
        this._emitLog(`Failed to open: ${device.productName} [${vidpid}]`);
        return;
      }

      this.hidDevice = device;
      this.transport = detectedTransport;
      this.macAddress = null;
      this.macBytes = null;
      this._workletConnected = false;
      if (this.worker) {
        const requestId = ++this._hidRequestSeq;
        const readyResult = await new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            if (this._pendingHidReady && this._pendingHidReady.id === requestId) {
              this._pendingHidReady = null;
            }
            resolve(val);
          };
          const timeoutId = setTimeout(() => {
            this._emitLog('Worker HID handshake timed out; retrying reconnect.');
            finish({ ok: false, macAddress: null, macBytes: null });
          }, 5000);
          this._pendingHidReady = { id: requestId, resolve: finish };
          this.worker.postMessage({
            action: 'init-hid',
            requestId,
            transport: detectedTransport,
            controls: this.controls,
          });
        });
        if (!readyResult || !readyResult.ok) {
          if (this.hidDevice === device) {
            this.hidDevice = null;
            this.transport = null;
            this.macAddress = null;
            this.macBytes = null;
          }
          if (device.opened) {
            try { await device.close(); } catch (e) {}
          }
          return;
        }
        this.macAddress = readyResult.macAddress || null;
        this.macBytes = Array.isArray(readyResult.macBytes) ? readyResult.macBytes.slice() : null;
      }

      if (this.hidDevice !== device || !device.opened) {
        if (device.opened && this.hidDevice !== device) {
          try { await device.close(); } catch (e) {}
        }
        return;
      }

      if (detectedTransport === 'usb') {
        await this._initUsbAudioOutput({ allowPermissionPrompt: allowAudioPermissionPrompt });
      } else {
        this._teardownUsbAudioOutput();
      }

      const macSuffix = this.macAddress ? ` MAC ${this.macAddress}` : '';
      this._emitLog(`Connected (${detectedTransport.toUpperCase()}): ${device.productName} [${vidpid}]${macSuffix}`);

      if (this._activeWorkletNode && !this._workletConnected) {
        this._connectAudioPipeline(this._activeWorkletNode);
      }

      this._emitLog('Initial handshake completed successfully!');
      this._reconnectAttempt = 0;
      this._clearReconnectTimer();
      this._hasEmittedConnect = true;
      this.dispatchEvent(new CustomEvent('connect', {
        detail: {
          device,
          productName: device.productName,
          vendorId: device.vendorId,
          productId: device.productId,
          vidpid,
          macAddress: this.macAddress,
          macBytes: this.macBytes ? this.macBytes.slice() : null,
          transport: detectedTransport,
          usbAudio: this.usbAudioInfo ? { ...this.usbAudioInfo } : null,
        },
      }));
    } catch (err) {
      this._emitLog(`Failed to connect ${device.productName}: ${err.message}`);
      if (this.hidDevice === device) {
        this.hidDevice = null;
        this.transport = null;
        this.macAddress = null;
        this.macBytes = null;
      }
      this._teardownUsbAudioOutput();
      if (device && device.opened) {
        try { await device.close(); } catch (e) {}
      }
    } finally {
      this._isConnecting = false;
      if (this._pendingAutoReconnect && !this.isConnected && !this._manuallyDisconnected) {
        this._pendingAutoReconnect = false;
        this._scheduleReconnectRetry();
      } else {
        this._pendingAutoReconnect = false;
      }
    }
  }

  /**
   * Push the current `controls` state to the worker (0x32 BT / 0x02 USB) and USB audio output worklet.
   */
  sendStateReport() {
    if (this._usbOutputNode) {
      try {
        this._usbOutputNode.port.postMessage({ action: 'update-controls', controls: this.controls });
      } catch {}
    }
    if (!this.worker || !this.isConnected) return;
    this.worker.postMessage({ action: 'send-state-report', controls: this.controls });
  }

  /**
   * Set speaker/headset output volume and update the controller.
   * @param {number} volume - Volume level in [0, 100].
   */
  setVolume(volume) {
    this.controls.currentVolume = Math.max(0, Math.min(100, volume | 0));
    this.sendStateReport();
  }

  /**
   * Enable or mute speaker/headset audio output.
   * @param {boolean} enabled - Whether audio output is enabled.
   * @param {number} [volumeIfEnabled] - Volume (0..100) to restore when enabling.
   */
  setSoundEnabled(enabled, volumeIfEnabled = this.controls.currentVolume) {
    this.controls.isSoundEnabled = Boolean(enabled);
    this.controls.currentVolume = this.controls.isSoundEnabled ? volumeIfEnabled : 0;
    this.sendStateReport();
  }

  /**
   * Enable or disable HD haptic waveform output.
   * @param {boolean} enabled
   */
  setHapticsEnabled(enabled) {
    this.controls.isHapticsEnabled = Boolean(enabled);
    this.sendStateReport();
  }

  /**
   * Set HD haptic amplitude gain.
   * @param {number} gainPercent - Gain percentage in [0, 100].
   */
  setHapticGain(gainPercent) {
    this.controls.currentHaptics = Math.max(0, Math.min(100, gainPercent | 0));
    this.sendStateReport();
  }

  /**
   * Enable or disable lightbar, player, and mute LEDs.
   * @param {boolean} enabled
   */
  setLightsEnabled(enabled) {
    this.controls.isLightsEnabled = Boolean(enabled);
    this.sendStateReport();
  }

  /**
   * Set the minimum interval between interleaved 0x32 state reports during audio streaming.
   * @param {number} intervalMs - Interval in milliseconds (`0` for maximum rate).
   */
  setLightsInterval(intervalMs) {
    this.controls.currentLightsInterval = Math.max(0, intervalMs);
    this.sendStateReport();
  }

  /**
   * Set lightbar RGB color, player indicator LEDs, and mute LED state.
   * @param {DualSenseLightsState} lights
   */
  setLights({ rgb, playerLights, muteLight }) {
    this.controls.lights = {
      rgb: rgb || [0, 0, 0],
      playerLights: playerLights || [0, 0, 0, 0, 0],
      muteLight: muteLight ? 1 : 0,
    };
    this.sendStateReport();
  }

  /**
   * Switch the DualSense audio output route between internal speaker and 3.5mm headset.
   * @param {DualSenseAudioTarget} target
   */
  setAudioTarget(target) {
    this.controls.currentTarget = target === 'headset' ? 'headset' : 'speaker';
    this.sendStateReport();
  }

  /**
   * Set how many 10.67 ms Opus frames are bundled per Bluetooth audio report (`1` or `2`).
   * @param {1 | 2} framesPerPacket
   */
  setFramesPerPacket(framesPerPacket) {
    const normalized = framesPerPacket === 1 ? 1 : 2;
    this.controls.framesPerPacket = normalized;
    if (this._activeWorkletNode && this.transport !== 'usb') {
      try {
        this._activeWorkletNode.port.postMessage({ action: 'set-frames-per-packet', framesPerPacket: normalized });
      } catch (e) {}
    }
    if (this.worker) {
      this.worker.postMessage({ action: 'set-frames-per-packet', framesPerPacket: normalized });
    }
  }

  _connectAudioPipeline(workletNode) {
    if (!workletNode) return;
    if (this.transport === 'usb') {
      if (!this._usbOutputNode) {
        this._workletConnected = false;
        return;
      }
      const channel = new MessageChannel();
      this._usbOutputNode.port.postMessage({ action: 'set-input-port', port: channel.port2 }, [channel.port2]);
      workletNode.port.postMessage(
        { action: 'set-audio-port', port: channel.port1, chunkFrames: 128 },
        [channel.port1]
      );
      this._workletConnected = true;
      return;
    }
    if (!this.worker) return;
    const channel = new MessageChannel();
    const btChunkFrames = this.controls.framesPerPacket === 1 ? 512 : 1024;
    this.worker.postMessage(
      { action: 'init-audio-port', controls: this.controls, port: channel.port2 },
      [channel.port2]
    );
    workletNode.port.postMessage(
      { action: 'set-audio-port', port: channel.port1, chunkFrames: btChunkFrames },
      [channel.port1]
    );
    this._workletConnected = true;
  }

  _teardownAttachedAudioNodes() {
    const nodes = this._attachedAudioNodes;
    this._attachedAudioNodes = null;
    if (nodes) {
      for (const n of nodes) {
        try { n.disconnect(); } catch {}
      }
    }
    if (this._activeWorkletNode) {
      try {
        this._activeWorkletNode.port.postMessage({ action: 'stop' });
        this._activeWorkletNode.port.onmessage = null;
        this._activeWorkletNode.port.close();
      } catch {}
      try { this._activeWorkletNode.disconnect(); } catch {}
      this._activeWorkletNode = null;
      this._workletConnected = false;
    }
    this.audioContext = null;
    this.audioInput = null;
    this.hapticInput = null;
  }

  async _resumeAudioContextSafe(audioContext) {
    if (!audioContext || audioContext.state !== 'suspended') return;
    const hasActivation =
      typeof navigator === 'undefined' ||
      !navigator.userActivation ||
      navigator.userActivation.hasBeenActive;
    if (hasActivation) {
      await audioContext.resume();
    } else {
      // Avoid stalling attachAudioContext before the first DOM user gesture
      audioContext.resume().catch(() => {});
    }
  }

  /**
   * Attach an `AudioContext` to this client and expose mixable stereo `audioInput`
   * and `hapticInput` GainNodes routed into the 4-channel DualSense AudioWorkletNode.
   * Safe to call multiple times; reuses the existing graph for the same `AudioContext`.
   * @param {AudioContext} audioContext
   * @returns {Promise<{ audioInput: GainNode, hapticInput: GainNode, workletNode: AudioWorkletNode }>}
   */
  async attachAudioContext(audioContext) {
    if (!audioContext || audioContext.state === 'closed') {
      throw new Error('Cannot attach a closed AudioContext');
    }

    if (this.audioContext === audioContext && this._activeWorkletNode && this.audioInput && this.hapticInput) {
      await this._resumeAudioContextSafe(audioContext);
      if (this.transport === 'usb') {
        const allowPrompt =
          typeof navigator !== 'undefined' &&
          Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive);
        await this.ensureUsbAudioReady({ allowPermissionPrompt: allowPrompt });
        if (!this._workletConnected && this._usbOutputNode) {
          this._connectAudioPipeline(this._activeWorkletNode);
        }
      }
      return {
        audioInput: this.audioInput,
        hapticInput: this.hapticInput,
        workletNode: this._activeWorkletNode,
      };
    }

    if (this._audioAttachPromise && this._audioAttachContext === audioContext) {
      return this._audioAttachPromise;
    }

    const attachPromise = (async () => {
      if (this.audioContext && this.audioContext !== audioContext) {
        this._teardownAttachedAudioNodes();
      }
      await this._resumeAudioContextSafe(audioContext);
      if (audioContext.state === 'closed') {
        throw new Error('AudioContext closed during attach');
      }

      const workletNode = await this.createAudioNode(audioContext);
      const audioInput = audioContext.createGain();
      audioInput.channelCount = 2;
      audioInput.channelCountMode = 'explicit';
      const hapticInput = audioContext.createGain();
      hapticInput.channelCount = 2;
      hapticInput.channelCountMode = 'explicit';
      const merger = audioContext.createChannelMerger(4);
      const zeroGain = audioContext.createGain();
      zeroGain.gain.value = 0;

      // Use a splitter per bus so stereo L/R stay separated across the 4 worklet channels.
      const audioSplitter = audioContext.createChannelSplitter(2);
      const hapticSplitter = audioContext.createChannelSplitter(2);
      audioInput.connect(audioSplitter);
      hapticInput.connect(hapticSplitter);
      audioSplitter.connect(merger, 0, 0);
      audioSplitter.connect(merger, 1, 1);
      hapticSplitter.connect(merger, 0, 2);
      hapticSplitter.connect(merger, 1, 3);

      merger.connect(workletNode);
      workletNode.connect(zeroGain);
      zeroGain.connect(audioContext.destination);

      this.audioContext = audioContext;
      this.audioInput = audioInput;
      this.hapticInput = hapticInput;
      this._attachedAudioNodes = [audioInput, hapticInput, audioSplitter, hapticSplitter, merger, zeroGain];
      return { audioInput, hapticInput, workletNode };
    })();

    this._audioAttachPromise = attachPromise;
    this._audioAttachContext = audioContext;

    try {
      return await attachPromise;
    } finally {
      if (this._audioAttachPromise === attachPromise) {
        this._audioAttachPromise = null;
        this._audioAttachContext = null;
      }
    }
  }

  /**
   * Register the DualSense AudioWorkletProcessor (once per AudioContext),
   * wire it to the transport worker, and return a 4-channel AudioWorkletNode
   * expecting inputs `[audioL, audioR, hapticL, hapticR]`.
   * @param {AudioContext} audioContext
   * @returns {Promise<AudioWorkletNode>}
   */
  async createAudioNode(audioContext) {
    if (!this._registeredAudioContexts.has(audioContext)) {
      const blob = new Blob([DUALSENSE_AUDIO_WORKLET_CODE], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(blob);
      try {
        await audioContext.audioWorklet.addModule(workletUrl);
        this._registeredAudioContexts.add(audioContext);
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
    }

    if (this._activeWorkletNode) {
      try {
        this._activeWorkletNode.port.postMessage({ action: 'stop' });
        this._activeWorkletNode.port.onmessage = null;
        this._activeWorkletNode.port.close();
      } catch {}
      try { this._activeWorkletNode.disconnect(); } catch {}
    }

    const workletNode = new AudioWorkletNode(audioContext, 'dualsense-audio-processor', {
      outputChannelCount: [4],
      processorOptions: {
        framesPerPacket: this.controls.framesPerPacket,
        chunkFrames: this.transport === 'usb' ? 128 : (this.controls.framesPerPacket === 1 ? 512 : 1024),
      },
    });
    this._activeWorkletNode = workletNode;
    this._workletConnected = false;
    if (this.transport === 'usb') {
      const allowPrompt =
        typeof navigator !== 'undefined' &&
        Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive);
      await this.ensureUsbAudioReady({ allowPermissionPrompt: allowPrompt });
    }
    this._connectAudioPipeline(workletNode);

    return workletNode;
  }

  /**
   * Temporarily mute/unmute USB audio + haptic output channels (Ch 0-3) without clearing
   * or stalling the ring buffer (used for causal loopback feedback detection).
   * @param {boolean} muted
   */
  setUsbOutputMuted(muted) {
    if (!this._usbOutputNode) return;
    try {
      this._usbOutputNode.port.postMessage({ action: 'set-probe-mute', muted: Boolean(muted) });
    } catch {}
  }

  /**
   * Stop the audio/haptics stream and clear any queued ring buffer (Bluetooth or USB).
   */
  stopAudioStream() {
    if (this._usbOutputNode) {
      try {
        this._usbOutputNode.port.postMessage({ action: 'clear' });
      } catch {}
    }
    if (this.worker) {
      this.worker.postMessage({ action: 'stop-audio-stream' });
    }
  }
}
