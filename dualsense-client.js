/**
 * @fileoverview High-level DualSense Bluetooth WebHID client for browser applications.
 *
 * Provides:
 * - `DualSenseClient` EventTarget managing WebHID permissions (enforcing a single active
 *   controller with automatic reconnect) and the `dualsense-worker.js` transport worker
 * - Control setters:
 *   - Volume and speaker/headset output routing
 *   - HD haptics enable and gain
 *   - RGB lightbar, player indicator LEDs, mute LED, and light update interval
 * - `createAudioNode(audioContext)` AudioWorkletNode bridge for 4-channel
 *   [L, R, hapticL, hapticR] streaming
 * - Events:
 *   - `connect` / `disconnect` / `ready` / `error` / `log`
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
  isDualSenseBluetooth,
} from './dualsense-protocol.js';

const DUALSENSE_AUDIO_WORKLET_CODE = `
  class DualSenseAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const framesPerPacket = options?.processorOptions?.framesPerPacket === 1 ? 1 : 2;
      this.chunkFrames = framesPerPacket === 1 ? 512 : 1024;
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
        } else if (e.data.action === 'set-audio-port') {
          if (this.workerPort) {
            this.workerPort.onmessage = null;
            try { this.workerPort.close(); } catch {}
          }
          this.workerPort = e.data.port;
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
   * @param {DualSenseClientOptions} [options]
   */
  constructor({ workerUrl = null } = {}) {
    super();
    this.workerUrl = workerUrl;
    this.worker = null;
    this._initPromise = null;
    this.isReady = false;
    this.hidDevice = null;
    this._isConnecting = false;
    this._isDisconnecting = false;
    this._manuallyDisconnected = false;
    this._hasEmittedConnect = false;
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
      const target = e?.device && isDualSenseBluetooth(e.device) ? e.device : null;
      if (this._isConnecting) {
        this._pendingAutoReconnect = true;
        return;
      }
      this.autoConnect(target, { retryOnFail: true });
    };
    this._onHidDisconnect = (e) => {
      if (e.device === this.hidDevice) {
        this._emitLog('Device physically disconnected.');
        if (this.worker) {
          this.worker.postMessage({ action: 'disconnect-hid', requestId: ++this._hidRequestSeq });
        }
        this.hidDevice = null;
        if (this._pendingHidReady) {
          const { resolve } = this._pendingHidReady;
          this._pendingHidReady = null;
          resolve(false);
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
              this._pendingHidReady.resolve(false);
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
                resolveReady(Boolean(e.data.ok));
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
              this.dispatchEvent(new CustomEvent('metrics', { detail: e.data.metrics }));
            } else if (status === 'headset') {
              if (!this.isConnected) return;
              this.controls.currentTarget = e.data.plugged ? 'headset' : 'speaker';
              this.dispatchEvent(new CustomEvent('headset', { detail: { plugged: Boolean(e.data.plugged) } }));
            } else if (status === 'motion') {
              if (!this.isConnected) return;
              this.dispatchEvent(new CustomEvent('input', {
                detail: {
                  motion: e.data.motion,
                  motionBatch: e.data.motionBatch,
                  axes: e.data.axes,
                  buttons: e.data.buttons,
                  touches: e.data.touches,
                  plugged: e.data.plugged,
                  feedback: e.data.feedback,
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
   * Connect to an already-permitted Bluetooth DualSense controller if none is currently connected.
   * Enforces a single permitted controller by forgetting any extra entries.
   * @returns {Promise<void>}
   */
  async autoConnect(preferredDevice = null, { retryOnFail = false } = {}) {
    if (this.isConnected || this._manuallyDisconnected) return;
    if (this._isConnecting) {
      if (retryOnFail) this._pendingAutoReconnect = true;
      return;
    }
    if (this.hidDevice && !this.hidDevice.opened) {
      this.hidDevice = null;
    }
    let devices = await navigator.hid.getDevices();
    devices = devices.filter(isDualSenseBluetooth);
    const chosen = (preferredDevice && isDualSenseBluetooth(preferredDevice))
      ? preferredDevice
      : (devices.length > 0 ? devices[0] : null);
    if (!chosen) {
      if (retryOnFail) this._scheduleReconnectRetry();
      return;
    }

    for (const d of devices) {
      if (d !== chosen) {
        try { await d.forget(); } catch (e) {}
      }
    }
    await this._onConnect(chosen);
    if (!this.isConnected && retryOnFail) {
      this._scheduleReconnectRetry();
    }
  }

  /**
   * Prompt the user via `navigator.hid.requestDevice()` to select a Bluetooth DualSense controller.
   * Requires a user gesture. Enforces a single permitted controller by closing/forgetting others.
   * @returns {Promise<boolean>} `true` if a controller was successfully connected.
   */
  async connect() {
    try {
      this._emitLog('Requesting WebHID device.');
      const devices = await navigator.hid.requestDevice({
        filters: [{ vendorId: VENDOR_SONY, productId: PRODUCT_SONY_DUALSENSE }],
      });

      if (devices.length === 0) {
        this._emitLog('No device selected.');
        return false;
      }

      const filteredDevices = devices.filter(isDualSenseBluetooth);
      if (filteredDevices.length === 0) {
        this._emitLog('Must connect to the DualSense over Bluetooth.');
        await Promise.all(devices.map((d) => d.forget().catch(() => {})));
        return false;
      }

      const selected = filteredDevices[0];
      this._manuallyDisconnected = false;
      this._reconnectAttempt = 0;
      this._clearReconnectTimer();
      const existing = await navigator.hid.getDevices();
      for (const d of existing) {
        if (d !== selected) {
          if (d.opened) {
            try { await d.close(); } catch (e) {}
          }
          try { await d.forget(); } catch (e) {}
        }
      }

      await this._onConnect(selected);
      return this.isConnected;
    } catch (err) {
      this._emitLog(`Connection failed: ${err.message}`);
      return false;
    }
  }

  /**
   * Disconnect from the active DualSense controller, close its HID handle in both the
   * worker and main thread, and revoke its persistent WebHID permission.
   * @returns {Promise<void>}
   */
  async disconnect() {
    if (!this.hidDevice || this._isDisconnecting) return;
    this._isDisconnecting = true;
    this._manuallyDisconnected = true;
    this._clearReconnectTimer();
    const device = this.hidDevice;
    const shouldEmitDisconnect = this._hasEmittedConnect;
    this.hidDevice = null;
    this._hasEmittedConnect = false;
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
      try { await device.forget(); } catch (e) {}
      this._emitLog('Disconnected from device.');
      if (shouldEmitDisconnect) {
        this.dispatchEvent(new CustomEvent('disconnect', { detail: { manual: true } }));
      }
    } finally {
      this._isDisconnecting = false;
    }
  }

  async _onConnect(device) {
    if (this.hidDevice && !this.hidDevice.opened) {
      this.hidDevice = null;
    }
    if (this.isConnected || this._isConnecting || !device) return;
    this._isConnecting = true;
    try {
      const vidpid = `${hex16(device.vendorId)}:${hex16(device.productId)}`;
      if (!device.opened) {
        this._emitLog(`Opening: ${device.productName} [${vidpid}]`);
        await device.open();
      }
      if (!device.opened) {
        this._emitLog(`Failed to open: ${device.productName} [${vidpid}]`);
        return;
      }

      this.hidDevice = device;
      if (this.worker) {
        const requestId = ++this._hidRequestSeq;
        const ok = await new Promise((resolve) => {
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
            finish(false);
          }, 5000);
          this._pendingHidReady = { id: requestId, resolve: finish };
          this.worker.postMessage({ action: 'init-hid', requestId, controls: this.controls });
        });
        if (!ok) {
          if (this.hidDevice === device) {
            this.hidDevice = null;
          }
          if (device.opened) {
            try { await device.close(); } catch (e) {}
          }
          return;
        }
      }

      if (this.hidDevice !== device || !device.opened) {
        if (device.opened && this.hidDevice !== device) {
          try { await device.close(); } catch (e) {}
        }
        return;
      }

      this._emitLog(`Connected: ${device.productName} [${vidpid}]`);

      if (this._activeWorkletNode && !this._workletConnected) {
        this._connectWorkletToWorker(this._activeWorkletNode);
      }

      this._emitLog('Initial handshake completed successfully!');
      this._reconnectAttempt = 0;
      this._clearReconnectTimer();
      this._hasEmittedConnect = true;
      this.dispatchEvent(new CustomEvent('connect', {
        detail: { device, productName: device.productName, vidpid },
      }));
    } catch (err) {
      this._emitLog(`Failed to connect ${device.productName}: ${err.message}`);
      if (this.hidDevice === device) {
        this.hidDevice = null;
      }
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
   * Push the current `controls` state to the worker so a 0x32 state report is sent.
   */
  sendStateReport() {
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
    if (this._activeWorkletNode) {
      try {
        this._activeWorkletNode.port.postMessage({ action: 'set-frames-per-packet', framesPerPacket: normalized });
      } catch (e) {}
    }
    if (this.worker) {
      this.worker.postMessage({ action: 'set-frames-per-packet', framesPerPacket: normalized });
    }
  }

  _connectWorkletToWorker(workletNode) {
    if (!this.worker || !workletNode) return;
    const channel = new MessageChannel();
    this.worker.postMessage(
      { action: 'init-audio-port', controls: this.controls, port: channel.port2 },
      [channel.port2]
    );
    workletNode.port.postMessage({ action: 'set-audio-port', port: channel.port1 }, [channel.port1]);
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
      processorOptions: { framesPerPacket: this.controls.framesPerPacket },
    });
    this._activeWorkletNode = workletNode;
    this._workletConnected = false;
    this._connectWorkletToWorker(workletNode);

    return workletNode;
  }

  /**
   * Stop the worker's audio/haptics send loop and clear its ring buffer.
   */
  stopAudioStream() {
    if (this.worker) {
      this.worker.postMessage({ action: 'stop-audio-stream' });
    }
  }
}
