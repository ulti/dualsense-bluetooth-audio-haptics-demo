/**
 * @fileoverview Pure DualSense Bluetooth & USB WebHID protocol definitions and packet codecs.
 * Zero DOM, WebAudio, or Worker dependencies.
 *
 * Handles:
 * - Sony DualSense Bluetooth & USB constants, device matching, and CRC32 calculation
 * - 0x31 (Bluetooth) & 0x01 (USB) input report parsing:
 *   - Buttons, D-pad, analog sticks, and triggers
 *   - 6-axis IMU motion (gyroscope & accelerometer)
 *   - 2-point touchpad
 *   - Battery/charging power state
 *   - USB & headset/mic plugged state
 * - 0x32 (BT) / 0x02 (USB) state & 0x36/0x39 (BT) audio + HD haptics report serialization:
 *   - Speaker/headset volume and output path routing
 *   - RGB lightbar, player indicator LEDs, and mute LED
 *   - HD haptic waveform blocks and Opus audio framing (Bluetooth)
 */

export const VENDOR_SONY = 0x054C;
export const PRODUCT_SONY_DUALSENSE = 0x0CE6;
export const INPUT_REPORT_ID = 0x31;
export const STATE_REPORT_ID = 0x32;
export const SINGLE_AUDIO_REPORT_ID = 0x36;
export const AUDIO_REPORT_ID = 0x39;
export const USB_INPUT_REPORT_ID = 0x01;
export const USB_OUTPUT_REPORT_ID = 0x02;
export const USB_OUTPUT_PAYLOAD_MIN_LENGTH = 47;
export const PAIRING_INFO_REPORT_ID = 0x09;

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
export const FRAMES_PER_OPUS_PACKET = 480;
export const SAMPLES_PER_CHUNK = 1024;
export const SAMPLES_PER_OPUS_PACKET = FRAMES_PER_OPUS_PACKET * CHANNELS;
export const OPUS_PACKET_BYTES = 200;
export const SINGLE_REPORT_LENGTH = 398;
export const FULL_REPORT_LENGTH = 547;
export const STATE_REPORT_LENGTH = 142;
export const AUDIO_INTERVAL_MS = 21.333333;

export function isDualSenseBluetooth(device) {
  return Boolean(
    device &&
    device.vendorId === VENDOR_SONY &&
    device.productId === PRODUCT_SONY_DUALSENSE &&
    device.collections &&
    device.collections.length === 1 &&
    device.collections[0].outputReports.some((r) => r.reportId == STATE_REPORT_ID) &&
    device.collections[0].outputReports.some((r) => r.reportId == AUDIO_REPORT_ID)
  );
}

export function isDualSenseUsb(device) {
  if (
    !device ||
    device.vendorId !== VENDOR_SONY ||
    device.productId !== PRODUCT_SONY_DUALSENSE ||
    !device.collections ||
    isDualSenseBluetooth(device)
  ) {
    return false;
  }
  return device.collections.some(
    (c) =>
      c.inputReports?.some((r) => r.reportId == USB_INPUT_REPORT_ID) &&
      c.outputReports?.some((r) => r.reportId == USB_OUTPUT_REPORT_ID)
  );
}

/**
 * Determine the transport type of a WebHID DualSense device.
 * @param {HIDDevice | null | undefined} device
 * @returns {'bluetooth' | 'usb' | null}
 */
export function getDualSenseTransport(device) {
  if (isDualSenseBluetooth(device)) return 'bluetooth';
  if (isDualSenseUsb(device)) return 'usb';
  return null;
}

export function isDualSenseDevice(device) {
  return getDualSenseTransport(device) !== null;
}

/**
 * Read the declared byte length of USB output report 0x02 payload from the WebHID descriptor.
 * Falls back to 47 bytes (standard DualSense USB common output payload).
 * @param {HIDDevice | null | undefined} device
 * @returns {number}
 */
export function getUsbOutputReportPayloadLength(device) {
  if (!device || !device.collections) return USB_OUTPUT_PAYLOAD_MIN_LENGTH;
  for (const col of device.collections) {
    const out = col.outputReports?.find((r) => r.reportId == USB_OUTPUT_REPORT_ID);
    if (out && Array.isArray(out.items) && out.items.length > 0) {
      let totalBits = 0;
      for (const item of out.items) {
        totalBits += (item.reportSize || 0) * (item.reportCount || 0);
      }
      const bytes = Math.ceil(totalBits / 8);
      if (bytes >= USB_OUTPUT_PAYLOAD_MIN_LENGTH && bytes <= 128) {
        return bytes;
      }
    }
  }
  return USB_OUTPUT_PAYLOAD_MIN_LENGTH;
}

// --- Sony DualSense CRC32 ---
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function fillSonyCrc(report) {
  const dataLen = report.length - 4;
  let crc = ~0xEADA2D49 >>> 0;
  for (let i = 0; i < dataLen; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ report[i]) & 0xFF];
  }
  crc = (~crc) >>> 0;
  report[dataLen] = crc & 0xFF;
  report[dataLen + 1] = (crc >>> 8) & 0xFF;
  report[dataLen + 2] = (crc >>> 16) & 0xFF;
  report[dataLen + 3] = (crc >>> 24) & 0xFF;
  return crc;
}

const GYRO_SCALE_DEG = 1 / 16.384;
const GYRO_SCALE_RAD = (Math.PI / 180) / 16.384;
const ACCEL_SCALE_G = 1 / 8192;
const ACCEL_SCALE_MPS2 = 9.80665 / 8192;
const DEG_TO_RAD = Math.PI / 180;
const GRAVITY_MPS2 = 9.80665;

/**
 * Parse a DualSense Bluetooth 0x05 IMU factory calibration feature report DataView.
 * Supports both 41-byte (with leading 0x05 report ID) and 40-byte (stripped ID) views.
 * Returns per-axis bias and scale factors, or null if the report is malformed/out-of-range.
 */
export function parseCalibrationReport(data) {
  if (!data || data.byteLength < 34) return null;

  const hasReportId = data.byteLength >= 41 && data.getUint8(0) === 0x05;
  const base = hasReportId ? 1 : 0;
  if (data.byteLength < base + 34) return null;

  const i16 = (offset) => data.getInt16(base + offset, true);

  const gyroPitchBias = i16(0);
  const gyroYawBias = i16(2);
  const gyroRollBias = i16(4);
  const gyroPitchPlus = i16(6);
  const gyroPitchMinus = i16(8);
  const gyroYawPlus = i16(10);
  const gyroYawMinus = i16(12);
  const gyroRollPlus = i16(14);
  const gyroRollMinus = i16(16);
  const gyroSpeedPlus = i16(18);
  const gyroSpeedMinus = i16(20);

  const accXPlus = i16(22);
  const accXMinus = i16(24);
  const accYPlus = i16(26);
  const accYMinus = i16(28);
  const accZPlus = i16(30);
  const accZMinus = i16(32);

  const speed2x = gyroSpeedPlus + gyroSpeedMinus;
  const makeGyroAxis = (bias, plus, minus) => {
    const denom = Math.abs(plus - bias) + Math.abs(minus - bias);
    if (speed2x <= 0 || denom <= 0 || Math.abs(bias) > 4000) {
      return { bias: 0, scaleDeg: GYRO_SCALE_DEG, scaleRad: GYRO_SCALE_RAD };
    }
    const scaleDeg = speed2x / denom;
    if (scaleDeg < 0.02 || scaleDeg > 0.2) {
      return { bias: 0, scaleDeg: GYRO_SCALE_DEG, scaleRad: GYRO_SCALE_RAD };
    }
    return { bias, scaleDeg, scaleRad: scaleDeg * DEG_TO_RAD };
  };

  const makeAccelAxis = (plus, minus) => {
    const range2g = plus - minus;
    if (range2g <= 0) {
      return { bias: 0, scaleG: ACCEL_SCALE_G, scaleMps2: ACCEL_SCALE_MPS2 };
    }
    const bias = (plus + minus) * 0.5;
    const scaleG = 2 / range2g;
    if (Math.abs(bias) > 4000 || scaleG < ACCEL_SCALE_G * 0.5 || scaleG > ACCEL_SCALE_G * 2.0) {
      return { bias: 0, scaleG: ACCEL_SCALE_G, scaleMps2: ACCEL_SCALE_MPS2 };
    }
    return { bias, scaleG, scaleMps2: scaleG * GRAVITY_MPS2 };
  };

  return {
    gyro: {
      x: makeGyroAxis(gyroPitchBias, gyroPitchPlus, gyroPitchMinus),
      y: makeGyroAxis(gyroYawBias, gyroYawPlus, gyroYawMinus),
      z: makeGyroAxis(gyroRollBias, gyroRollPlus, gyroRollMinus),
    },
    accel: {
      x: makeAccelAxis(accXPlus, accXMinus),
      y: makeAccelAxis(accYPlus, accYMinus),
      z: makeAccelAxis(accZPlus, accZMinus),
    },
  };
}

/**
 * Parse DualSense pairing info feature report 0x09 (`DS_FEATURE_REPORT_PAIRING_INFO`)
 * to extract the controller's unique 6-byte Bluetooth MAC address.
 * Bytes are stored little-endian in the report and returned in canonical big-endian order.
 * @param {DataView} data
 * @returns {{ bytes: number[], mac: string } | null}
 */
export function parseMacAddressReport(data) {
  if (!data || data.byteLength < 6) return null;
  const hasReportId = data.byteLength >= 20 && data.getUint8(0) === PAIRING_INFO_REPORT_ID;
  const base = hasReportId ? 1 : 0;
  if (data.byteLength < base + 6) return null;

  // DualSense stores Bluetooth BD_ADDR little-endian at base..base+5 (same as Linux hid-playstation %pMR)
  const bytes = [
    data.getUint8(base + 5),
    data.getUint8(base + 4),
    data.getUint8(base + 3),
    data.getUint8(base + 2),
    data.getUint8(base + 1),
    data.getUint8(base + 0),
  ];
  const allZero = bytes.every((b) => b === 0x00);
  const allFf = bytes.every((b) => b === 0xFF);
  if (allZero || allFf) return null;

  const mac = bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
  return { bytes, mac };
}

function parseTouchPoint(data, offset) {
  const contact = data.getUint8(offset);
  const active = (contact & 0x80) === 0;
  const id = contact & 0x7F;
  const b1 = data.getUint8(offset + 1);
  const b2 = data.getUint8(offset + 2);
  const b3 = data.getUint8(offset + 3);
  const x = b1 | ((b2 & 0x0F) << 8);
  const y = ((b2 & 0xF0) >> 4) | (b3 << 4);
  return { active, id, x, y };
}

/**
 * Parse a DualSense Bluetooth 0x31 or USB 0x01 input report DataView.
 * Over USB (report 0x01), the payload starts immediately at leftStickX (base = 0);
 * over Bluetooth (report 0x31), a 1-byte seq_tag precedes it (base = 1).
 * @param {DataView} data
 * @param {ReturnType<typeof parseCalibrationReport>} [calibration=null]
 * @param {'bluetooth' | 'usb'} [transport='bluetooth']
 */
export function parseInputReport(data, calibration = null, transport = 'bluetooth') {
  const isUsb = transport === 'usb';
  const base = isUsb ? 0 : 1;
  if (!data || data.byteLength < base + 54) return null;

  let hasHid = 1;
  let hasMic = 0;
  let seqNo = 0;
  if (!isUsb) {
    const byte0 = data.getUint8(0);
    hasHid = (byte0 >> 0) & 0x01;
    hasMic = (byte0 >> 1) & 0x01;
    seqNo = (byte0 >> 4) & 0x0F;
  } else {
    seqNo = data.getUint8(6);
  }

  const leftStickX = data.getUint8(base + 0);
  const leftStickY = data.getUint8(base + 1);
  const rightStickX = data.getUint8(base + 2);
  const rightStickY = data.getUint8(base + 3);
  const triggerLeft = data.getUint8(base + 4);
  const triggerRight = data.getUint8(base + 5);

  const byte8 = data.getUint8(base + 7);
  const dpad = (byte8 >> 0) & 0x0F;
  const buttonSquare = (byte8 >> 4) & 0x01;
  const buttonCross = (byte8 >> 5) & 0x01;
  const buttonCircle = (byte8 >> 6) & 0x01;
  const buttonTriangle = (byte8 >> 7) & 0x01;

  const byte9 = data.getUint8(base + 8);
  const buttonL1 = (byte9 >> 0) & 0x01;
  const buttonR1 = (byte9 >> 1) & 0x01;
  const buttonL2 = (byte9 >> 2) & 0x01;
  const buttonR2 = (byte9 >> 3) & 0x01;
  const buttonCreate = (byte9 >> 4) & 0x01;
  const buttonOptions = (byte9 >> 5) & 0x01;
  const buttonL3 = (byte9 >> 6) & 0x01;
  const buttonR3 = (byte9 >> 7) & 0x01;

  const byte10 = data.getUint8(base + 9);
  const buttonHome = (byte10 >> 0) & 0x01;
  const buttonPad = (byte10 >> 1) & 0x01;
  const buttonMute = (byte10 >> 2) & 0x01;
  const buttonLeftFunction = (byte10 >> 4) & 0x01;
  const buttonRightFunction = (byte10 >> 5) & 0x01;
  const buttonLeftPaddle = (byte10 >> 6) & 0x01;
  const buttonRightPaddle = (byte10 >> 7) & 0x01;

  const rawGyroX = data.getInt16(base + 15, true);
  const rawGyroY = data.getInt16(base + 17, true);
  const rawGyroZ = data.getInt16(base + 19, true);
  const rawAccelX = data.getInt16(base + 21, true);
  const rawAccelY = data.getInt16(base + 23, true);
  const rawAccelZ = data.getInt16(base + 25, true);
  const sensorTimestamp = data.getUint32(base + 27, true);

  const gxCal = calibration ? calibration.gyro.x : null;
  const gyCal = calibration ? calibration.gyro.y : null;
  const gzCal = calibration ? calibration.gyro.z : null;
  const axCal = calibration ? calibration.accel.x : null;
  const ayCal = calibration ? calibration.accel.y : null;
  const azCal = calibration ? calibration.accel.z : null;

  const calGyroX = gxCal ? rawGyroX - gxCal.bias : rawGyroX;
  const calGyroY = gyCal ? rawGyroY - gyCal.bias : rawGyroY;
  const calGyroZ = gzCal ? rawGyroZ - gzCal.bias : rawGyroZ;
  const calAccelX = axCal ? rawAccelX - axCal.bias : rawAccelX;
  const calAccelY = ayCal ? rawAccelY - ayCal.bias : rawAccelY;
  const calAccelZ = azCal ? rawAccelZ - azCal.bias : rawAccelZ;

  const motion = {
    timestamp: sensorTimestamp,
    gyro: {
      raw: { x: rawGyroX, y: rawGyroY, z: rawGyroZ },
      deg: {
        x: calGyroX * (gxCal ? gxCal.scaleDeg : GYRO_SCALE_DEG),
        y: calGyroY * (gyCal ? gyCal.scaleDeg : GYRO_SCALE_DEG),
        z: calGyroZ * (gzCal ? gzCal.scaleDeg : GYRO_SCALE_DEG),
      },
      rad: {
        x: calGyroX * (gxCal ? gxCal.scaleRad : GYRO_SCALE_RAD),
        y: calGyroY * (gyCal ? gyCal.scaleRad : GYRO_SCALE_RAD),
        z: calGyroZ * (gzCal ? gzCal.scaleRad : GYRO_SCALE_RAD),
      },
    },
    accel: {
      raw: { x: rawAccelX, y: rawAccelY, z: rawAccelZ },
      g: {
        x: calAccelX * (axCal ? axCal.scaleG : ACCEL_SCALE_G),
        y: calAccelY * (ayCal ? ayCal.scaleG : ACCEL_SCALE_G),
        z: calAccelZ * (azCal ? azCal.scaleG : ACCEL_SCALE_G),
      },
      mps2: {
        x: calAccelX * (axCal ? axCal.scaleMps2 : ACCEL_SCALE_MPS2),
        y: calAccelY * (ayCal ? ayCal.scaleMps2 : ACCEL_SCALE_MPS2),
        z: calAccelZ * (azCal ? azCal.scaleMps2 : ACCEL_SCALE_MPS2),
      },
    },
  };

  const byte53 = data.getUint8(base + 52);
  const powerPercent = (byte53 >> 0) & 0x0F;
  const powerState = (byte53 >> 4) & 0x0F;

  const byte54 = data.getUint8(base + 53);
  const pluggedHeadphones = (byte54 >> 0) & 0x01;
  const pluggedMic = (byte54 >> 1) & 0x01;
  const micMuted = (byte54 >> 2) & 0x01;
  const pluggedUsbData = isUsb ? 1 : ((byte54 >> 3) & 0x01);
  const pluggedUsbPower = isUsb ? 1 : ((byte54 >> 4) & 0x01);
  const usbPowerOnBt = isUsb ? 0 : pluggedUsbPower;

  const dpadUp = dpad == 0 || dpad == 1 || dpad == 7;
  const dpadRight = dpad == 1 || dpad == 2 || dpad == 3;
  const dpadDown = dpad == 3 || dpad == 4 || dpad == 5;
  const dpadLeft = dpad == 5 || dpad == 6 || dpad == 7;

  let batteryPercent = 0;
  if (powerState == 2 || powerPercent >= 10) {
    batteryPercent = 100;
  } else if (powerState == 0 || powerState == 1) {
    batteryPercent = 10 * powerPercent + 5;
  }

  return {
    hasHid,
    seqNo,
    axes: { leftStickX, leftStickY, rightStickX, rightStickY, triggerLeft, triggerRight },
    buttons: {
      dpadUp, dpadRight, dpadDown, dpadLeft,
      buttonSquare, buttonCross, buttonCircle, buttonTriangle,
      buttonL1, buttonR1, buttonL2, buttonR2,
      buttonCreate, buttonOptions, buttonL3, buttonR3,
      buttonHome, buttonPad, buttonMute,
      buttonLeftFunction, buttonRightFunction,
      buttonLeftPaddle, buttonRightPaddle,
    },
    touches: [parseTouchPoint(data, base + 32), parseTouchPoint(data, base + 36)],
    motion,
    power: {
      powerState,
      powerPercent,
      usbPowerOnBt,
      batteryPercent,
      charging: powerState == 1,
      full: powerState == 2,
      abnormalVoltage: powerState == 10,
      abnormalTemperature: powerState == 11,
      error: powerState == 15,
      plugged: Boolean(isUsb || pluggedUsbPower || pluggedUsbData),
    },
    plugged: {
      pluggedHeadphones,
      pluggedMic,
      pluggedUsbData,
      pluggedUsbPower,
      usb: Boolean(isUsb || pluggedUsbPower || pluggedUsbData || usbPowerOnBt || powerState === 1 || powerState === 2),
      headset: Boolean(pluggedHeadphones || pluggedMic),
    },
    mic: { hasMic, micMuted },
  };
}

export function writeStatePayload(report, state, {
  volume = 80,
  isSoundEnabled = true,
  target = 'speaker',
  transport = 'bluetooth',
  rgb = [0, 0, 0],
  playerLights = [0, 0, 0, 0, 0],
  muteLight = 0,
  playerLightFade = 1,
  lightbarReset = false,
} = {}) {
  const isUsb = transport === 'usb';
  // valid_flag0 = 0xF0 enables headphone vol, speaker vol, mic vol, and audio control
  // while leaving bits 0 & 1 (legacy rumble) cleared so USB audio ch 3/4 voice coils stay unlocked.
  report[state + 0] = 0xF0;
  // On USB, valid_flag1 = 0x97 enables mute LED (0x01), power save (0x02, byte 9 = 0x00 all unmuted),
  // lightbar (0x04), player LEDs (0x10), and audio_control2 speaker preamp (0x80).
  // During the one-shot lightbarReset handshake packet, clear 0x04 so LIGHT_OUT takes cleanly.
  const baseFlag1 = isUsb ? 0x97 : 0xB7;
  report[state + 1] = lightbarReset ? (baseFlag1 & ~0x04) : baseFlag1;
  if (isUsb) {
    // Use the controller's hardware headphone (0..0x7F) and speaker (0..0x64) volume registers
    // so the volume slider scales BOTH WebAudio setSinkId output and OS-routed audio uniformly.
    const clampedVol = isSoundEnabled ? Math.max(0, Math.min(100, volume | 0)) : 0;
    report[state + 4] = Math.round((clampedVol / 100) * 0x7F) & 0x7F;
    report[state + 5] = Math.round((clampedVol / 100) * 0x64) & 0x7F;
  } else {
    report[state + 4] = volume & 0x7F;
    report[state + 5] = volume & 0x7F;
  }
  report[state + 6] = 0x00;
  // On USB, audio_control bits [5:4] select the physical output path:
  //   0x00 = stereo L/R to 3.5mm headphones (speaker muted)
  //   0x30 = internal mono speaker active (headphones muted)
  report[state + 7] = isUsb
    ? (target === 'headset' ? 0x00 : 0x30)
    : (target === 'headset' ? 0x20 : 0x00);
  report[state + 8] = muteLight ? 0x01 : 0x00;
  report[state + 9] = 0x00;
  report[state + 37] = isUsb ? 0x02 : 0x01; // speaker preamp gain (+6 dB on USB)
  // Only set valid_flag2 bit 0x02 (LIGHTBAR_SETUP_CONTROL_ENABLE) + lightbar_setup = 0x02 (LIGHT_OUT)
  // on the initial handshake reset packet; leaving it set on subsequent reports keeps the RGB lightbar off!
  report[state + 38] = lightbarReset ? (isUsb ? 0x02 : 0x03) : (isUsb ? 0x00 : 0x01);
  report[state + 39] = isUsb ? 0x00 : 0x01;
  report[state + 41] = lightbarReset ? 0x02 : 0x00;
  report[state + 42] = 0x00;
  report[state + 43] =
    ((playerLights[0] ? 1 : 0) << 0) |
    ((playerLights[1] ? 1 : 0) << 1) |
    ((playerLights[2] ? 1 : 0) << 2) |
    ((playerLights[3] ? 1 : 0) << 3) |
    ((playerLights[4] ? 1 : 0) << 4) |
    ((playerLightFade ? 1 : 0) << 5);
  report[state + 44] = Math.round(rgb[0] || 0) & 0xFF;
  report[state + 45] = Math.round(rgb[1] || 0) & 0xFF;
  report[state + 46] = Math.round(rgb[2] || 0) & 0xFF;
}

/**
 * Populate a DualSense USB 0x02 output report payload buffer (excluding the leading 0x02 report ID).
 */
export function writeUsbStatePayload(payload, stateOptions = {}) {
  payload.fill(0);
  writeStatePayload(payload, 0, { ...stateOptions, transport: 'usb' });
}

/**
 * Populate a DualSense 0x32 state report buffer (142 bytes including report ID).
 */
export function writeStateReport(report, sequenceByte, stateOptions = {}) {
  report[0] = STATE_REPORT_ID;
  report[1] = sequenceByte;
  report[2] = 0x90;
  report[3] = 0x3F;
  writeStatePayload(report, 4, stateOptions);
  fillSonyCrc(report);
}

/**
 * Fill the HD haptic waveform TLV block inside a 0x36 (1-frame, 32 pairs at [78..141])
 * or 0x39 (2-frame, 64 pairs at [12..139]) audio report buffer.
 */
export function fillHapticBlocks(report, pcmFrame, { enabled = true, gain = 50, framesPerPacket = 2, inputFrames = 0 } = {}) {
  const isSingle = framesPerPacket === 1;
  const blockHeader = isSingle ? 76 : 10;
  const blockData = isSingle ? 78 : 12;
  const totalHapticPairs = isSingle ? 32 : 64;
  const blockEnd = blockData + totalHapticPairs * 2;
  const activeTag = isSingle ? 0x92 : (enabled ? 0xD2 : 0xD0);
  const silentTag = isSingle ? 0x92 : 0xD0;

  if (!pcmFrame) {
    report[blockHeader] = silentTag;
    report[blockHeader + 1] = 64;
    report.fill(0, blockData, blockEnd);
    return { totalEnergy: 0, totalEnergyL: 0, totalEnergyR: 0 };
  }

  const totalInputFrames = inputFrames > 0 ? Math.min(inputFrames, pcmFrame.length / 2) : (pcmFrame.length / 2);
  const windowSize = totalInputFrames / totalHapticPairs;
  const scale = 4.0 * (gain / 100);

  report[blockHeader] = activeTag;
  report[blockHeader + 1] = 64;

  let totalEnergyL = 0;
  let totalEnergyR = 0;
  for (let i = 0; i < totalHapticPairs; i++) {
    const windowStart = Math.floor(i * windowSize);
    const windowEnd = Math.min(Math.floor((i + 1) * windowSize), totalInputFrames);

    let peakLeft = 0;
    let peakRight = 0;
    for (let f = windowStart; f < windowEnd; f++) {
      const lVal = pcmFrame[f * 2];
      const rVal = pcmFrame[f * 2 + 1];
      if (Math.abs(lVal) > Math.abs(peakLeft)) peakLeft = lVal;
      if (Math.abs(rVal) > Math.abs(peakRight)) peakRight = rVal;
    }

    peakLeft *= scale;
    peakRight *= scale;

    if (Math.abs(peakLeft) < 0.005) peakLeft = 0;
    if (Math.abs(peakRight) < 0.005) peakRight = 0;
    peakLeft = Math.max(-1.0, Math.min(1.0, peakLeft));
    peakRight = Math.max(-1.0, Math.min(1.0, peakRight));

    totalEnergyL += peakLeft * peakLeft;
    totalEnergyR += peakRight * peakRight;
    if (enabled) {
      report[blockData + i * 2] = Math.round(peakLeft * 127.0) & 0xFF;
      report[blockData + i * 2 + 1] = Math.round(peakRight * 127.0) & 0xFF;
    } else {
      report[blockData + i * 2] = 0x00;
      report[blockData + i * 2 + 1] = 0x00;
    }
  }

  const totalEnergy = totalEnergyL + totalEnergyR;

  if (totalEnergy < 0.0001) {
    report[blockHeader] = silentTag;
    report[blockHeader + 1] = 64;
    report.fill(0, blockData, blockEnd);
  }

  return { totalEnergy, totalEnergyL, totalEnergyR };
}

/**
 * Populate a 0x36 (1-frame combined with SetStateData) or 0x39 (2-frame) audio + haptics report buffer
 * (sequence, packet counter, and CRC stamped at send time).
 */
export function writeAudioReport(report, {
  encodedA,
  encodedB,
  hapticPcm,
  hapticsEnabled = true,
  hapticGain = 50,
  target = 'speaker',
  framesPerPacket = 2,
  inputFrames = 0,
  volume = 80,
  rgb = [0, 0, 0],
  playerLights = [0, 0, 0, 0, 0],
  muteLight = 0,
}) {
  report.fill(0);

  const isSingle = framesPerPacket === 1;
  report[0] = isSingle ? SINGLE_AUDIO_REPORT_ID : AUDIO_REPORT_ID;
  report[2] = 0x91;
  report[3] = isSingle ? 0x07 : 0x06;
  report[4] = isSingle ? 0xFE : 0x7E;
  report[5] = 64;
  report[6] = 64;
  report[7] = 64;
  report[8] = 64;
  if (isSingle) {
    report[9] = 64;
    // SetStateData (0x90, 2+63 bytes) at [11..75]
    report[11] = 0x90;
    report[12] = 0x3F;
    writeStatePayload(report, 13, { volume, target, rgb, playerLights, muteLight });
  }

  const energy = fillHapticBlocks(report, hapticPcm, {
    enabled: hapticsEnabled,
    gain: hapticGain,
    framesPerPacket,
    inputFrames,
  });

  const audioPacketType = target === 'headset' ? 0x16 : 0x13;
  if (isSingle) {
    // 0x91(7) [4..10] -> 0x90(63) [11..75] -> 0x92(64) [76..141] -> 1-frame audio TLV at byte 142
    report[142] = audioPacketType | 0x80;
    report[143] = encodedA.length;
    report.set(encodedA, 144);
  } else {
    report[140] = audioPacketType | 0xC0;
    report[141] = encodedA.length;
    report.set(encodedA, 142);
    if (encodedB) {
      report.set(encodedB, 342);
    }
  }

  return energy;
}
