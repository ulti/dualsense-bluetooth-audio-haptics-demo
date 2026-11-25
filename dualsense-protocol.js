/**
 * @fileoverview Pure DualSense Bluetooth WebHID protocol definitions and packet codecs.
 * Zero DOM, WebAudio, or Worker dependencies.
 *
 * Handles:
 * - Sony DualSense Bluetooth constants, device matching, and CRC32 calculation
 * - 0x31 input report parsing:
 *   - Buttons, D-pad, analog sticks, and triggers
 *   - 6-axis IMU motion (gyroscope & accelerometer)
 *   - 2-point touchpad
 *   - Battery/charging power state
 *   - USB & headset/mic plugged state
 * - 0x32 state & 0x39 audio + HD haptics report serialization:
 *   - Speaker/headset volume and output path routing
 *   - RGB lightbar, player indicator LEDs, and mute LED
 *   - HD haptic waveform blocks and Opus audio framing
 */

export const VENDOR_SONY = 0x054C;
export const PRODUCT_SONY_DUALSENSE = 0x0CE6;
export const INPUT_REPORT_ID = 0x31;
export const STATE_REPORT_ID = 0x32;
export const SINGLE_AUDIO_REPORT_ID = 0x36;
export const AUDIO_REPORT_ID = 0x39;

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
  return (
    device.vendorId === VENDOR_SONY &&
    device.productId === PRODUCT_SONY_DUALSENSE &&
    device.collections.length === 1 &&
    device.collections[0].outputReports.some((r) => r.reportId == STATE_REPORT_ID) &&
    device.collections[0].outputReports.some((r) => r.reportId == AUDIO_REPORT_ID)
  );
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
 * Parse a DualSense Bluetooth 0x31 input report DataView.
 */
export function parseInputReport(data) {
  const byte0 = data.getUint8(0);
  const hasHid = (byte0 >> 0) & 0x01;
  const hasMic = (byte0 >> 1) & 0x01;
  const seqNo = (byte0 >> 4) & 0x0F;

  const leftStickX = data.getUint8(1);
  const leftStickY = data.getUint8(2);
  const rightStickX = data.getUint8(3);
  const rightStickY = data.getUint8(4);
  const triggerLeft = data.getUint8(5);
  const triggerRight = data.getUint8(6);

  const byte8 = data.getUint8(8);
  const dpad = (byte8 >> 0) & 0x0F;
  const buttonSquare = (byte8 >> 4) & 0x01;
  const buttonCross = (byte8 >> 5) & 0x01;
  const buttonCircle = (byte8 >> 6) & 0x01;
  const buttonTriangle = (byte8 >> 7) & 0x01;

  const byte9 = data.getUint8(9);
  const buttonL1 = (byte9 >> 0) & 0x01;
  const buttonR1 = (byte9 >> 1) & 0x01;
  const buttonL2 = (byte9 >> 2) & 0x01;
  const buttonR2 = (byte9 >> 3) & 0x01;
  const buttonCreate = (byte9 >> 4) & 0x01;
  const buttonOptions = (byte9 >> 5) & 0x01;
  const buttonL3 = (byte9 >> 6) & 0x01;
  const buttonR3 = (byte9 >> 7) & 0x01;

  const byte10 = data.getUint8(10);
  const buttonHome = (byte10 >> 0) & 0x01;
  const buttonPad = (byte10 >> 1) & 0x01;
  const buttonMute = (byte10 >> 2) & 0x01;
  const buttonLeftFunction = (byte10 >> 4) & 0x01;
  const buttonRightFunction = (byte10 >> 5) & 0x01;
  const buttonLeftPaddle = (byte10 >> 6) & 0x01;
  const buttonRightPaddle = (byte10 >> 7) & 0x01;

  const rawGyroX = data.getInt16(16, true);
  const rawGyroY = data.getInt16(18, true);
  const rawGyroZ = data.getInt16(20, true);
  const rawAccelX = data.getInt16(22, true);
  const rawAccelY = data.getInt16(24, true);
  const rawAccelZ = data.getInt16(26, true);
  const sensorTimestamp = data.getUint32(28, true);

  const motion = {
    timestamp: sensorTimestamp,
    gyro: {
      raw: { x: rawGyroX, y: rawGyroY, z: rawGyroZ },
      deg: {
        x: rawGyroX * GYRO_SCALE_DEG,
        y: rawGyroY * GYRO_SCALE_DEG,
        z: rawGyroZ * GYRO_SCALE_DEG,
      },
      rad: {
        x: rawGyroX * GYRO_SCALE_RAD,
        y: rawGyroY * GYRO_SCALE_RAD,
        z: rawGyroZ * GYRO_SCALE_RAD,
      },
    },
    accel: {
      raw: { x: rawAccelX, y: rawAccelY, z: rawAccelZ },
      g: {
        x: rawAccelX * ACCEL_SCALE_G,
        y: rawAccelY * ACCEL_SCALE_G,
        z: rawAccelZ * ACCEL_SCALE_G,
      },
      mps2: {
        x: rawAccelX * ACCEL_SCALE_MPS2,
        y: rawAccelY * ACCEL_SCALE_MPS2,
        z: rawAccelZ * ACCEL_SCALE_MPS2,
      },
    },
  };

  const byte53 = data.getUint8(53);
  const powerPercent = (byte53 >> 0) & 0x0F;
  const powerState = (byte53 >> 4) & 0x0F;

  const byte54 = data.getUint8(54);
  const pluggedHeadphones = (byte54 >> 0) & 0x01;
  const pluggedMic = (byte54 >> 1) & 0x01;
  const micMuted = (byte54 >> 2) & 0x01;
  const pluggedUsbData = (byte54 >> 3) & 0x01;
  const pluggedUsbPower = (byte54 >> 3) & 0x01;
  const usbPowerOnBt = (byte54 >> 4) & 0x01;

  const dpadUp = dpad == 0 || dpad == 1 || dpad == 7;
  const dpadRight = dpad == 1 || dpad == 2 || dpad == 3;
  const dpadDown = dpad == 3 || dpad == 4 || dpad == 5;
  const dpadLeft = dpad == 5 || dpad == 6 || dpad == 7;

  let batteryPercent = 0;
  if (powerState == 2 || powerPercent == 10) {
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
    touches: [parseTouchPoint(data, 33), parseTouchPoint(data, 37)],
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
      plugged: Boolean(pluggedUsbPower || pluggedUsbData),
    },
    plugged: {
      pluggedHeadphones,
      pluggedMic,
      pluggedUsbData,
      pluggedUsbPower,
      usb: Boolean(pluggedUsbPower || pluggedUsbData || usbPowerOnBt || powerState === 1 || powerState === 2),
      headset: Boolean(pluggedHeadphones || pluggedMic),
    },
    mic: { hasMic, micMuted },
  };
}

function writeStatePayload(report, state, {
  volume = 80,
  target = 'speaker',
  rgb = [0, 0, 0],
  playerLights = [0, 0, 0, 0, 0],
  muteLight = 0,
  playerLightFade = 1,
} = {}) {
  report[state + 0] = 0xF0;
  report[state + 1] = 0xB7;
  report[state + 4] = volume & 0x7F;
  report[state + 5] = volume & 0x7F;
  report[state + 6] = 0x00;
  report[state + 7] = target === 'headset' ? 0x20 : 0x00;
  report[state + 8] = muteLight ? 0x01 : 0x00;
  report[state + 37] = 0x01;
  report[state + 38] = 0x03;
  report[state + 39] = 0x01;
  report[state + 41] = 0x02;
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
 * Fill the two 62-byte HD haptic waveform blocks inside a 0x39 audio report buffer.
 */
export function fillHapticBlocks(report, pcmFrame, { enabled = true, gain = 50, framesPerPacket = 2, inputFrames = 0 } = {}) {
  const isSingle = framesPerPacket === 1;
  const block1Header = isSingle ? 76 : 10;
  const block1Data = isSingle ? 78 : 12;
  const pairsPerBlock = isSingle ? 32 : 31;
  const block1End = block1Data + pairsPerBlock * 2;

  if (!pcmFrame) {
    report[block1Header] = isSingle ? 0x92 : 0xD0;
    report[block1Header + 1] = 64;
    report.fill(0, block1Data, block1End);
    if (!isSingle) {
      report[74] = 0xD0;
      report[75] = 64;
      report.fill(0, 76, 138);
    }
    return { totalEnergy: 0, totalEnergyL: 0, totalEnergyR: 0 };
  }

  const totalInputFrames = inputFrames > 0 ? Math.min(inputFrames, pcmFrame.length / 2) : (pcmFrame.length / 2);
  const totalHapticPairs = isSingle ? 32 : 62;
  const windowSize = totalInputFrames / totalHapticPairs;
  const scale = 4.0 * (gain / 100);

  function populateBlock(blockHeaderOffset, dataHeaderOffset, startIndex, pairCount) {
    report[blockHeaderOffset] = isSingle ? 0x92 : (enabled ? 0xD2 : 0xD0);
    report[blockHeaderOffset + 1] = 64;

    let energyL = 0;
    let energyR = 0;
    for (let i = 0; i < pairCount; i++) {
      const pairIndex = startIndex + i;
      const windowStart = Math.floor(pairIndex * windowSize);
      const windowEnd = Math.min(Math.floor((pairIndex + 1) * windowSize), totalInputFrames);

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

      energyL += peakLeft * peakLeft;
      energyR += peakRight * peakRight;
      if (enabled) {
        report[dataHeaderOffset + i * 2] = Math.round(peakLeft * 127.0) & 0xFF;
        report[dataHeaderOffset + i * 2 + 1] = Math.round(peakRight * 127.0) & 0xFF;
      } else {
        report[dataHeaderOffset + i * 2] = 0x00;
        report[dataHeaderOffset + i * 2 + 1] = 0x00;
      }
    }
    return { energyL, energyR };
  }

  const b1 = populateBlock(block1Header, block1Data, 0, pairsPerBlock);
  const b2 = isSingle ? { energyL: 0, energyR: 0 } : populateBlock(74, 76, 31, 31);
  const totalEnergyL = b1.energyL + b2.energyL;
  const totalEnergyR = b1.energyR + b2.energyR;
  const totalEnergy = totalEnergyL + totalEnergyR;

  if (totalEnergy < 0.0001) {
    report[block1Header] = isSingle ? 0x92 : 0xD0;
    report[block1Header + 1] = 64;
    report.fill(0, block1Data, block1End);
    if (!isSingle) {
      report[74] = 0xD0;
      report[75] = 64;
      report.fill(0, 76, 138);
    }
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
