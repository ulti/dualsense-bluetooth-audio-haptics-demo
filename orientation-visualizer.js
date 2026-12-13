/**
 * Modular 3D DualSense Orientation Visualizer & Haptic-Resistant IMU Sensor Fusion.
 *
 * Coordinate System (DualSense Right-Handed Frame):
 *   +X : Left (Lateral)
 *   +Y : Grips / Towards User (Longitudinal)
 *   +Z : Touchpad / Face Up (Normal)
 *
 * World Frame matches the controller frame at identity orientation.
 */

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

// Default DualSense HID IMU mapping (Sony DualSense uses Y-up: [X=right, Y=vertical, Z=longitudinal],
// gyro [pitch, yaw, roll] at offsets 16, 18, 20) -> Z-up right-handed frame (+X Left, +Y Grips, +Z Up)
export const DEFAULT_AXIS_MAP = {
  accel: {
    x: { axis: 'x', sign: -1 },
    y: { axis: 'z', sign: 1 },
    z: { axis: 'y', sign: 1 },
  },
  gyro: {
    x: { axis: 'x', sign: -1 },
    y: { axis: 'z', sign: 1 },
    z: { axis: 'y', sign: 1 },
  },
};

function applyAxisMap(vec, map) {
  return {
    x: vec[map.x.axis] * map.x.sign,
    y: vec[map.y.axis] * map.y.sign,
    z: vec[map.z.axis] * map.z.sign,
  };
}

// ============================================================================
// Quaternion & Vector3 Math Helpers
// ============================================================================

function quatIdentity() {
  return { w: 1, x: 0, y: 0, z: 0 };
}

function quatNormalize(q) {
  const len = Math.hypot(q.w, q.x, q.y, q.z);
  if (len < 1e-8) return quatIdentity();
  const inv = 1 / len;
  return { w: q.w * inv, x: q.x * inv, y: q.y * inv, z: q.z * inv };
}

function quatMultiply(a, b) {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

function quatSlerp(a, b, t) {
  let cosHalfTheta = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
  let bw = b.w, bx = b.x, by = b.y, bz = b.z;

  if (cosHalfTheta < 0) {
    cosHalfTheta = -cosHalfTheta;
    bw = -bw; bx = -bx; by = -by; bz = -bz;
  }

  if (cosHalfTheta >= 0.9995) {
    return quatNormalize({
      w: a.w + t * (bw - a.w),
      x: a.x + t * (bx - a.x),
      y: a.y + t * (by - a.y),
      z: a.z + t * (bz - a.z),
    });
  }

  const halfTheta = Math.acos(Math.min(1, cosHalfTheta));
  const sinHalfTheta = Math.sqrt(1 - cosHalfTheta * cosHalfTheta);
  if (sinHalfTheta < 1e-6) {
    return quatNormalize({
      w: 0.5 * (a.w + bw),
      x: 0.5 * (a.x + bx),
      y: 0.5 * (a.y + by),
      z: 0.5 * (a.z + bz),
    });
  }

  const ratioA = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
  const ratioB = Math.sin(t * halfTheta) / sinHalfTheta;
  return {
    w: a.w * ratioA + bw * ratioB,
    x: a.x * ratioA + bx * ratioB,
    y: a.y * ratioA + by * ratioB,
    z: a.z * ratioA + bz * ratioB,
  };
}

function rotateVecByQuat(v, q) {
  const { w, x, y, z } = q;
  const uvx = y * v.z - z * v.y;
  const uvy = z * v.x - x * v.z;
  const uvz = x * v.y - y * v.x;

  const uuvx = y * uvz - z * uvy;
  const uuvy = z * uvx - x * uvz;
  const uuvz = x * uvy - y * uvx;

  return {
    x: v.x + 2 * (w * uvx + uuvx),
    y: v.y + 2 * (w * uvy + uuvy),
    z: v.z + 2 * (w * uvz + uuvz),
  };
}

/**
 * Convert quaternion (body -> world) to intuitive Pitch / Roll / Yaw in degrees.
 *   Pitch: nose up (+) / nose down (-)
 *   Roll : bank right (+) / bank left (-)
 *   Yaw  : counter-clockwise (+) / clockwise (-)
 */
export function quatToEulerDeg(q) {
  const { w, x, y, z } = q;
  // Intrinsic ZYX / aerospace-style extraction adapted to DualSense (+X Left, +Y Grips, +Z Up)
  const sinPitch = 2 * (w * x - y * z);
  const pitch = Math.asin(Math.max(-1, Math.min(1, sinPitch)));
  const roll = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  return {
    pitch: -pitch * RAD_TO_DEG, // positive when nose tilts up
    roll: -roll * RAD_TO_DEG,   // positive when right handle tilts down
    yaw: yaw * RAD_TO_DEG,
  };
}

// ============================================================================
// Haptic-Resistant 6-Axis IMU Orientation Filter (Mahony + Adaptive LPF)
// ============================================================================

export class OrientationFilter {
  /**
   * @param {Object} [options]
   * @param {number} [options.smoothing=0.65] Output SLERP smoothing in [0, 0.95]
   * @param {number} [options.kp=1.6] Proportional accelerometer correction gain
   * @param {number} [options.ki=0] Integral gyro bias correction gain (disabled by default; stationary bias tracker is used instead)
   * @param {number} [options.gyroDeadbandDeg=0.45] Stationary gyro deadband (°/s)
   */
  constructor({
    smoothing = 0.65,
    kp = 1.6,
    ki = 0,
    gyroDeadbandDeg = 0.45,
    axisMap = DEFAULT_AXIS_MAP,
  } = {}) {
    this.smoothing = smoothing;
    this.kp = kp;
    this.ki = ki;
    this.gyroDeadbandRad = gyroDeadbandDeg * DEG_TO_RAD;
    this.axisMap = JSON.parse(JSON.stringify(axisMap));

    this._initState();
  }

  _initState() {
    this.quat = quatIdentity();
    this.displayQuat = quatIdentity();
    this.integralError = { x: 0, y: 0, z: 0 };
    this.filteredAccel = { x: 0, y: 0, z: 1 };
    this.lastAccel = { x: 0, y: 0, z: 1 };
    this.linearAccel = { x: 0, y: 0, z: 0 };
    this.hapticAccel = { x: 0, y: 0, z: 0 };
    this._linAccelLow = { x: 0, y: 0, z: 0 };
    this.worldVelocity = { x: 0, y: 0, z: 0 };
    this._accelMean = { x: 0, y: 0, z: 1 };
    this._accelVar = 0;
    this._stationaryTime = 0;
    this._brakeLockout = { x: 0, y: 0, z: 0 };
    this._brakeSign = { x: 0, y: 0, z: 0 };
    this.lastGyro = { x: 0, y: 0, z: 0 };
    this.gyroBias = { x: 0, y: 0, z: 0 };
    this.hasExplicitGyroBias = false;
    this.hasInitialized = false;
    this.autoRecenter = false;
    this.lastTimestampMs = null;
    this.lastSensorTimestamp = null;
    this.accelTrust = 1;
  }

  setAutoRecenter(active) {
    this.autoRecenter = Boolean(active);
  }

  setGyroBias(bias) {
    this.gyroBias = { x: bias.x || 0, y: bias.y || 0, z: bias.z || 0 };
    this.hasExplicitGyroBias = true;
  }

  setAxisMap(axisMap) {
    this.axisMap = JSON.parse(JSON.stringify(axisMap));
    this.reset();
  }

  getAxisMap() {
    return JSON.parse(JSON.stringify(this.axisMap));
  }

  setConnected(connected) {
    this.isConnected = Boolean(connected);
  }

  setSmoothing(value) {
    this.smoothing = Math.max(0, Math.min(0.95, value));
  }

  reset() {
    this._initState();
  }

  /**
   * Feed a DualSense motion packet (`{ timestamp, gyro: { rad }, accel: { g } }`).
   * @param {Object} motion
   * @param {number} [nowMs=performance.now()]
   */
  update(motion, nowMs = performance.now()) {
    if (!motion || !motion.accel || !motion.gyro) return this.displayQuat;

    const mappedAccel = applyAxisMap(motion.accel.g, this.axisMap.accel);
    const rawGyroNoBias = {
      x: motion.gyro.rad.x - this.gyroBias.x,
      y: motion.gyro.rad.y - this.gyroBias.y,
      z: motion.gyro.rad.z - this.gyroBias.z,
    };
    const mappedGyro = applyAxisMap(rawGyroNoBias, this.axisMap.gyro);

    const axRaw = mappedAccel.x;
    const ayRaw = mappedAccel.y;
    const azRaw = mappedAccel.z;

    let gx = mappedGyro.x;
    let gy = mappedGyro.y;
    let gz = mappedGyro.z;

    this.lastAccel = { x: axRaw, y: ayRaw, z: azRaw };
    this.lastGyro = {
      x: Math.abs(gx) < this.gyroDeadbandRad ? 0 : gx,
      y: Math.abs(gy) < this.gyroDeadbandRad ? 0 : gy,
      z: Math.abs(gz) < this.gyroDeadbandRad ? 0 : gz,
    };

    // Determine dt in seconds from DualSense 3 MHz hardware sensor timestamp when available,
    // falling back to wall-clock delta only if the hardware timestamp is missing or jumped.
    let dt = 0.004;
    if (typeof motion.timestamp === 'number' && this.lastSensorTimestamp !== null) {
      const hwDt = ((motion.timestamp - this.lastSensorTimestamp) >>> 0) / 3_000_000;
      if (hwDt > 0 && hwDt <= 0.1) {
        dt = hwDt;
      }
    } else if (this.lastTimestampMs !== null) {
      const wallDt = (nowMs - this.lastTimestampMs) / 1000;
      if (wallDt > 0 && wallDt <= 0.15) dt = wallDt;
    }
    this.lastSensorTimestamp = typeof motion.timestamp === 'number' ? motion.timestamp : null;
    this.lastTimestampMs = nowMs;

    // On very first sample, snap tilt directly to gravity so controller starts level with reality
    if (!this.hasInitialized) {
      const mag = Math.hypot(axRaw, ayRaw, azRaw);
      if (mag > 0.2) {
        this.filteredAccel = { x: axRaw, y: ayRaw, z: azRaw };
        this._accelMean = { x: axRaw, y: ayRaw, z: azRaw };
        this._accelVar = 0;
        this.quat = this._quatFromAccel(axRaw / mag, ayRaw / mag, azRaw / mag);
        this.displayQuat = { ...this.quat };
        this.hasInitialized = true;
      }
      return this.displayQuat;
    }

    // 1. Lightly low-pass filter accelerometer for haptic spike rejection WITHOUT adding
    //    large phase lag during rotations (smoothing slider only affects displayQuat SLERP).
    const accelTau = 0.008;
    const accelAlpha = 1 - Math.exp(-dt / accelTau);
    this.filteredAccel.x += accelAlpha * (axRaw - this.filteredAccel.x);
    this.filteredAccel.y += accelAlpha * (ayRaw - this.filteredAccel.y);
    this.filteredAccel.z += accelAlpha * (azRaw - this.filteredAccel.z);

    // Track short-window accelerometer variance to detect both haptics and horizontal translation
    const varAlpha = 1 - Math.exp(-dt / 0.035);
    const dmx = axRaw - this._accelMean.x;
    const dmy = ayRaw - this._accelMean.y;
    const dmz = azRaw - this._accelMean.z;
    this._accelMean.x += varAlpha * dmx;
    this._accelMean.y += varAlpha * dmy;
    this._accelMean.z += varAlpha * dmz;
    const sqDev = dmx * dmx + dmy * dmy + dmz * dmz;
    this._accelVar += varAlpha * (sqDev - this._accelVar);
    const accelStd = Math.sqrt(Math.max(0, this._accelVar));

    // Track angular rate magnitude
    const gyroMag = Math.hypot(gx, gy, gz);

    // 2. Compute adaptive accelerometer trust combining:
    //    - magnitude deviation from 1g (rejects vertical accel & haptics)
    //    - gyro rate gate (prevents lagged accel from fighting gyro during rotation)
    //    - accel variance gate (rejects horizontal translation & haptics even when |a| ≈ 1g)
    const rawMag = Math.hypot(axRaw, ayRaw, azRaw);
    const dev = Math.abs(rawMag - 1.0);
    const magTrust = Math.exp(-dev * dev * 25);
    const rotGate = Math.exp(-Math.pow(gyroMag / (20 * DEG_TO_RAD), 2));
    const dynTrust = Math.exp(-Math.pow(accelStd / 0.035, 2));
    this.accelTrust = magTrust * rotGate * dynTrust;

    // Auto-track stationary gyro bias when controller is still and not vibrating
    if (gyroMag < 3.0 * DEG_TO_RAD && dev < 0.06 && accelStd < 0.02) {
      const biasAlpha = 1 - Math.exp(-dt / 1.5);
      this.gyroBias.x += biasAlpha * (motion.gyro.rad.x - this.gyroBias.x);
      this.gyroBias.y += biasAlpha * (motion.gyro.rad.y - this.gyroBias.y);
      this.gyroBias.z += biasAlpha * (motion.gyro.rad.z - this.gyroBias.z);
    }

    // Isotropic small-signal gyro deadband to suppress stationary drift without axis distortion
    if (gyroMag < this.gyroDeadbandRad) {
      gx = 0;
      gy = 0;
      gz = 0;
    }

    // 3. Mahony attitude correction using lightly-filtered accelerometer
    const filtMag = Math.hypot(
      this.filteredAccel.x,
      this.filteredAccel.y,
      this.filteredAccel.z
    );

    if (filtMag > 0.2) {
      const ax = this.filteredAccel.x / filtMag;
      const ay = this.filteredAccel.y / filtMag;
      const az = this.filteredAccel.z / filtMag;

      const { w, x, y, z } = this.quat;
      // Estimated gravity (world +Z) in body frame: q^-1 * (0, 0, 1) * q
      const vx = 2 * (x * z - w * y);
      const vy = 2 * (y * z + w * x);
      const vz = w * w - x * x - y * y + z * z;

      // Cross product error: a_norm x g_est
      const ex = ay * vz - az * vy;
      const ey = az * vx - ax * vz;
      const ez = ax * vy - ay * vx;

      // No floor on effKp so linear acceleration & rotations cannot tilt the gravity reference
      const effKp = this.kp * this.accelTrust;
      const effKi = this.ki * this.accelTrust;

      if (effKi > 0) {
        this.integralError.x += ex * effKi * dt;
        this.integralError.y += ey * effKi * dt;
        this.integralError.z += ez * effKi * dt;
      }

      gx += effKp * ex + this.integralError.x;
      gy += effKp * ey + this.integralError.y;
      gz += effKp * ez + this.integralError.z;
    }

    // 4. Integrate quaternion kinematics: q_dot = 0.5 * q * (0, gx, gy, gz)
    const { w, x, y, z } = this.quat;
    const halfDt = 0.5 * dt;
    this.quat = quatNormalize({
      w: w + (-x * gx - y * gy - z * gz) * halfDt,
      x: x + (w * gx + y * gz - z * gy) * halfDt,
      y: y + (w * gy - x * gz + z * gx) * halfDt,
      z: z + (w * gz + x * gy - y * gx) * halfDt,
    });

    // 4a. Subtract gravity using the newly updated quaternion and estimate world velocity
    {
      const q = this.quat;
      const vx = 2 * (q.x * q.z - q.w * q.y);
      const vy = 2 * (q.y * q.z + q.w * q.x);
      const vz = q.w * q.w - q.x * q.x - q.y * q.y + q.z * q.z;

      const lx = axRaw - vx;
      const ly = ayRaw - vy;
      const lz = azRaw - vz;

      const softDeadband = (val, db) => {
        const a = Math.abs(val);
        return a <= db ? 0 : Math.sign(val) * (a - db);
      };

      this.linearAccel = {
        x: softDeadband(lx, 0.015),
        y: softDeadband(ly, 0.015),
        z: softDeadband(lz, 0.015),
      };

      // High-pass filtered linear accel for visual haptic chassis vibration (avoids braking kick)
      const hpAlpha = 1 - Math.exp(-dt / 0.012);
      this._linAccelLow.x += hpAlpha * (lx - this._linAccelLow.x);
      this._linAccelLow.y += hpAlpha * (ly - this._linAccelLow.y);
      this._linAccelLow.z += hpAlpha * (lz - this._linAccelLow.z);
      this.hapticAccel = {
        x: lx - this._linAccelLow.x,
        y: ly - this._linAccelLow.y,
        z: lz - this._linAccelLow.z,
      };

      // Attenuate velocity integration only during genuinely fast rotations where
      // lever-arm (centripetal/tangential) acceleration becomes significant (>60 deg/s),
      // so normal wrist wobble during handheld translation still moves freely.
      const rotVelTrust = Math.exp(-Math.pow(gyroMag / (90 * DEG_TO_RAD), 2));

      const worldLin = rotateVecByQuat({ x: lx, y: ly, z: lz }, q);
      const wlx = softDeadband(worldLin.x, 0.015) * rotVelTrust;
      const wly = softDeadband(worldLin.y, 0.015) * rotVelTrust;
      const wlz = softDeadband(worldLin.z, 0.015) * rotVelTrust;

      // Variance-based Zero-Velocity Update (ZUPT): a stationary controller has near-zero
      // accel variance, low gyro rate, and small gravity-subtracted linear accel.
      const rawLinMag = Math.hypot(lx, ly, lz);
      const isQuiet = accelStd < 0.025 && gyroMag < 6.0 * DEG_TO_RAD && rawLinMag < 0.045;
      if (isQuiet) {
        this._stationaryTime += dt;
      } else {
        this._stationaryTime = 0;
      }

      const isStationary = this._stationaryTime > 0.045;
      // Preserve velocity during real motion (long tau) so accel & decel integrals cancel
      // cleanly instead of overshooting negative; brake rapidly during ZUPT or fast spins.
      const velDecay = isStationary
        ? Math.exp(-dt / 0.025)
        : rotVelTrust < 0.2
          ? Math.exp(-dt / 0.08)
          : Math.exp(-dt / 8.0);

      const integrateAxis = (axis, accelG) => {
        const prevV = this.worldVelocity[axis];
        if (isStationary) {
          this._brakeLockout[axis] = 0;
          const nextV = prevV * velDecay;
          this.worldVelocity[axis] = Math.abs(nextV) < 0.002 ? 0 : nextV;
          return;
        }

        let aG = accelG;
        if (this._brakeLockout[axis] > 0) {
          this._brakeLockout[axis] = Math.max(0, this._brakeLockout[axis] - dt);
          if (Math.sign(aG) === this._brakeSign[axis] && Math.abs(aG) < 0.12) {
            aG = 0;
          } else if (Math.abs(aG) >= 0.12) {
            this._brakeLockout[axis] = 0;
          }
        }

        const dv = aG * 9.80665 * dt;
        let nextV = prevV * velDecay + dv;

        // Prevent deceleration braking tail from overshooting past zero into backward snap
        if (prevV !== 0 && Math.sign(prevV) === -Math.sign(dv) && Math.sign(nextV) !== Math.sign(prevV)) {
          if (Math.abs(prevV) > 0.02 || Math.abs(dv) > 0.01) {
            this._brakeLockout[axis] = 0.09;
            this._brakeSign[axis] = Math.sign(dv);
          }
          nextV = 0;
        }

        this.worldVelocity[axis] = Math.max(-5, Math.min(5, nextV));
      };

      integrateAxis('x', wlx);
      integrateAxis('y', wly);
      integrateAxis('z', wlz);
    }

    // 4b. Smoothly recenter yaw toward 0 when user is interacting with both sides of the controller
    if (this.autoRecenter) {
      const q = this.quat;
      const yawRad = Math.atan2(
        2 * (q.w * q.z + q.x * q.y),
        1 - 2 * (q.y * q.y + q.z * q.z)
      );
      if (Math.abs(yawRad) > 1e-4) {
        const recenterAlpha = 1 - Math.exp(-dt / 0.55);
        const deltaYaw = -yawRad * recenterAlpha;
        const halfDelta = 0.5 * deltaYaw;
        const qYaw = { w: Math.cos(halfDelta), x: 0, y: 0, z: Math.sin(halfDelta) };
        this.quat = quatNormalize(quatMultiply(qYaw, this.quat));
      }
    }

    // 5. Frame-rate-independent output SLERP smoothing
    if (this.smoothing <= 0.01) {
      this.displayQuat = { ...this.quat };
    } else {
      const slerpTau = 0.01 + this.smoothing * 0.14;
      const slerpAlpha = 1 - Math.exp(-dt / slerpTau);
      this.displayQuat = quatSlerp(this.displayQuat, this.quat, slerpAlpha);
    }

    return this.displayQuat;
  }

  _quatFromAccel(ax, ay, az) {
    // Align body vector (ax, ay, az) with world +Z (0, 0, 1)
    // Dot product with (0, 0, 1) is az; cross product (a x +Z) is (ay, -ax, 0)
    if (az < -0.999) {
      return { w: 0, x: 1, y: 0, z: 0 };
    }
    return quatNormalize({
      w: 1 + az,
      x: ay,
      y: -ax,
      z: 0,
    });
  }
}

// ============================================================================
// 3D DullShark Tessellated-Triangle DualSense Mesh Builder (Zero Dependencies)
// ============================================================================

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function rgbToHex(r, g, b) {
  const toHex = (c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// DullShark logo gradient: ice white-cyan -> electric sky -> vivid violet -> hot pink
const DULLSHARK_PALETTE = [
  [0.00, [224, 242, 254]],
  [0.32, [56, 189, 248]],
  [0.68, [168, 85, 247]],
  [1.00, [236, 72, 153]],
];

function sampleDullSharkRgb(t) {
  const ct = clamp01(t);
  for (let i = 0; i < DULLSHARK_PALETTE.length - 1; i++) {
    const [t0, c0] = DULLSHARK_PALETTE[i];
    const [t1, c1] = DULLSHARK_PALETTE[i + 1];
    if (ct <= t1 || i === DULLSHARK_PALETTE.length - 2) {
      const f = clamp01((ct - t0) / Math.max(1e-6, t1 - t0));
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  return [224, 242, 254];
}

function hash01(a, b, c, seed = 0) {
  const v = Math.sin(a * 41.37 + b * 67.19 + c * 93.71 + seed * 17.83) * 43758.5453;
  return v - Math.floor(v);
}

/**
 * Compute colorful DullShark triangular-mosaic tile color for a triangle centroid.
 * Mirrors the triangular-pixel logo's cyan -> violet -> pink ramp and alternating ▲/▼ facet contrast.
 */
function dullSharkMosaicColor(x, y, z, { mode = 'mosaic', up = true, seed = 0 } = {}) {
  const h1 = hash01(x, y, z, seed);
  const h2 = hash01(y, z, x, seed + 13);

  // Diagonal DullShark ramp from top-left (+X, -Y) ice-cyan -> violet -> bottom-right (-X, +Y) hot pink
  const baseT = clamp01((0.92 - x) / 1.84 + (y + 0.08) * 0.14);
  const tileT = clamp01(baseT + (h1 - 0.5) * 0.22);
  const [pr, pg, pb] = sampleDullSharkRgb(tileT);

  const dirShade = up ? 1.07 : 0.87;
  const micro = (h2 - 0.5) * 0.14;

  if (mode === 'darkMosaic') {
    const tint = 0.17;
    const shade = (up ? 1.08 : 0.90) + micro * 0.8;
    return rgbToHex(
      (16 * (1 - tint) + pr * tint) * shade,
      (22 * (1 - tint) + pg * tint) * shade,
      (40 * (1 - tint) + pb * tint) * shade
    );
  }
  if (mode === 'touchpadMosaic') {
    const tint = 0.14;
    const shade = (up ? 1.06 : 0.88) + micro * 0.7;
    return rgbToHex(
      (12 * (1 - tint) + pr * tint) * shade,
      (17 * (1 - tint) + pg * tint) * shade,
      (34 * (1 - tint) + pb * tint) * shade
    );
  }

  // 'mosaic': rich vibrant DullShark colorful triangular tiles
  const shade = dirShade + micro;
  return rgbToHex(pr * shade, pg * shade, pb * shade);
}

function orientTriangleOutward(p0, p1, p2, refCenter) {
  const e1x = p1.x - p0.x, e1y = p1.y - p0.y, e1z = p1.z - p0.z;
  const e2x = p2.x - p0.x, e2y = p2.y - p0.y, e2z = p2.z - p0.z;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const cx = (p0.x + p1.x + p2.x) / 3 - refCenter.x;
  const cy = (p0.y + p1.y + p2.y) / 3 - refCenter.y;
  const cz = (p0.z + p1.z + p2.z) / 3 - refCenter.z;
  return (nx * cx + ny * cy + nz * cz) < 0 ? [p0, p2, p1] : [p0, p1, p2];
}

function orientTriangleAlongZ(p0, p1, p2, signZ) {
  const e1x = p1.x - p0.x, e1y = p1.y - p0.y;
  const e2x = p2.x - p0.x, e2y = p2.y - p0.y;
  const nz = e1x * e2y - e1y * e2x;
  return nz * signZ < 0 ? [p0, p2, p1] : [p0, p1, p2];
}

function makeTriFace(p0, p1, p2, colorOrFn, { refCenter = null, signZ = 0, unlit = false, mosaic = false, barys = null, up = true, seed = 0, colorPt = null } = {}) {
  let pts = [p0, p1, p2];
  let outBarys = barys;
  const swap12 = () => {
    pts = [pts[0], pts[2], pts[1]];
    if (outBarys) outBarys = [outBarys[0], outBarys[2], outBarys[1]];
  };
  if (refCenter) {
    const oriented = orientTriangleOutward(p0, p1, p2, refCenter);
    if (oriented[1] !== p1) swap12();
  } else if (signZ !== 0) {
    const oriented = orientTriangleAlongZ(p0, p1, p2, signZ);
    if (oriented[1] !== p1) swap12();
  }
  const cx = colorPt ? colorPt.x : (pts[0].x + pts[1].x + pts[2].x) / 3;
  const cy = colorPt ? colorPt.y : (pts[0].y + pts[1].y + pts[2].y) / 3;
  const cz = colorPt ? colorPt.z : (pts[0].z + pts[1].z + pts[2].z) / 3;
  const color = typeof colorOrFn === 'function' ? colorOrFn(cx, cy, cz, { up, seed }) : colorOrFn;
  return { pts, color, unlit, mosaic, barys: outBarys };
}

/**
 * Split a CCW triangle along the zero-contour of `sdFn(x, y)` (<= 0 inside, > 0 outside),
 * linearly interpolating the parent triangle's barycentric coordinates so internal cut
 * diagonals never create spurious mosaic crease lines.
 */
function splitTriangleBySdf(pts, barys, sdFn) {
  const [p0, p1, p2] = pts;
  const [b0, b1, b2] = barys;
  const d = [sdFn(p0.x, p0.y), sdFn(p1.x, p1.y), sdFn(p2.x, p2.y)];
  const insideIdx = [];
  const outsideIdx = [];
  for (let i = 0; i < 3; i++) {
    if (d[i] <= 0) insideIdx.push(i);
    else outsideIdx.push(i);
  }
  if (insideIdx.length === 3) return { inside: [{ pts, barys }], outside: [] };
  if (insideIdx.length === 0) return { inside: [], outside: [{ pts, barys }] };

  const lerpPt = (a, b, t) => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  });
  const lerpBary = (a, b, t) => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
  const triArea2 = (a, b, c) => Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
  const pushValid = (arr, triPts, triBarys) => {
    if (triArea2(triPts[0], triPts[1], triPts[2]) > 1e-7) {
      arr.push({ pts: triPts, barys: triBarys });
    }
  };

  const inside = [];
  const outside = [];

  if (insideIdx.length === 1) {
    const i0 = insideIdx[0];
    const i1 = (i0 + 1) % 3;
    const i2 = (i0 + 2) % 3;
    const t1 = clamp01(d[i0] / (d[i0] - d[i1]));
    const t2 = clamp01(d[i0] / (d[i0] - d[i2]));
    const m1 = lerpPt(pts[i0], pts[i1], t1);
    const m2 = lerpPt(pts[i0], pts[i2], t2);
    const bm1 = lerpBary(barys[i0], barys[i1], t1);
    const bm2 = lerpBary(barys[i0], barys[i2], t2);

    pushValid(inside, [pts[i0], m1, m2], [barys[i0], bm1, bm2]);
    pushValid(outside, [m1, pts[i1], pts[i2]], [bm1, barys[i1], barys[i2]]);
    pushValid(outside, [m1, pts[i2], m2], [bm1, barys[i2], bm2]);
  } else {
    const o0 = outsideIdx[0];
    const i1 = (o0 + 1) % 3;
    const i2 = (o0 + 2) % 3;
    const t1 = clamp01(d[o0] / (d[o0] - d[i1]));
    const t2 = clamp01(d[o0] / (d[o0] - d[i2]));
    const m1 = lerpPt(pts[o0], pts[i1], t1);
    const m2 = lerpPt(pts[o0], pts[i2], t2);
    const bm1 = lerpBary(barys[o0], barys[i1], t1);
    const bm2 = lerpBary(barys[o0], barys[i2], t2);

    pushValid(outside, [pts[o0], m1, m2], [barys[o0], bm1, bm2]);
    pushValid(inside, [m1, pts[i1], pts[i2]], [bm1, barys[i1], barys[i2]]);
    pushValid(inside, [m1, pts[i2], m2], [bm1, barys[i2], bm2]);
  }

  return { inside, outside };
}

function transformPoint(lx, ly, lz, cx, cy, cz, rotX = 0, rotY = 0, rotZ = 0) {
  const cxR = Math.cos(rotX), sxR = Math.sin(rotX);
  const cyR = Math.cos(rotY), syR = Math.sin(rotY);
  const czR = Math.cos(rotZ), szR = Math.sin(rotZ);
  const y1 = ly * cxR - lz * sxR;
  const z1 = ly * sxR + lz * cxR;
  const x2 = lx * cyR + z1 * syR;
  const z2 = -lx * syR + z1 * cyR;
  const x3 = x2 * czR - y1 * szR;
  const y3 = x2 * szR + y1 * czR;
  return { x: x3 + cx, y: y3 + cy, z: z2 + cz };
}

function createBoxFaces(cx, cy, cz, sx, sy, sz, color, rotX = 0, rotY = 0, rotZ = 0, unlit = false) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const localVerts = [
    { x: -hx, y: -hy, z: -hz },
    { x:  hx, y: -hy, z: -hz },
    { x:  hx, y:  hy, z: -hz },
    { x: -hx, y:  hy, z: -hz },
    { x: -hx, y: -hy, z:  hz },
    { x:  hx, y: -hy, z:  hz },
    { x:  hx, y:  hy, z:  hz },
    { x: -hx, y:  hy, z:  hz },
  ];
  const verts = localVerts.map((v) => transformPoint(v.x, v.y, v.z, cx, cy, cz, rotX, rotY, rotZ));
  const indices = [
    [4, 5, 6, 7],
    [3, 2, 1, 0],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
  ];
  return indices.map((quad) => ({
    pts: quad.map((i) => verts[i]),
    color,
    unlit,
    mosaic: false,
  }));
}

function createCylinderFaces(cx, cy, cz, radiusTop, radiusBot, height, segments, color, rotX = 0, rotY = 0, rotZ = 0, unlit = false) {
  const hz = height * 0.5;
  const topRing = [];
  const botRing = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    topRing.push(transformPoint(cos * radiusTop, sin * radiusTop, hz, cx, cy, cz, rotX, rotY, rotZ));
    botRing.push(transformPoint(cos * radiusBot, sin * radiusBot, -hz, cx, cy, cz, rotX, rotY, rotZ));
  }
  const faces = [];
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    faces.push({
      pts: [botRing[i], botRing[next], topRing[next], topRing[i]],
      color,
      unlit,
      mosaic: false,
    });
  }
  faces.push({ pts: [...topRing], color, unlit, mosaic: false });
  faces.push({ pts: [...botRing].reverse(), color, unlit, mosaic: false });
  return faces;
}

function createRoundedSlabFaces(cx, cy, cz, rx, ry, height, bevel, segments, color, rotX = 0, rotY = 0, rotZ = 0, superExp = 1.0, mosaic = false) {
  const hz = height * 0.5;
  const b = Math.min(bevel, hz * 0.85, rx * 0.45, ry * 0.45);
  const ringDefs = [
    { z: -hz, scaleX: rx - b, scaleY: ry - b },
    { z: -hz + b * 0.7, scaleX: rx, scaleY: ry },
    { z: hz - b * 0.7, scaleX: rx, scaleY: ry },
    { z: hz, scaleX: rx - b, scaleY: ry - b },
  ];

  const rings = ringDefs.map((rd) => {
    const pts = [];
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const sx = Math.sign(ca) * Math.pow(Math.abs(ca), superExp);
      const sy = Math.sign(sa) * Math.pow(Math.abs(sa), superExp);
      pts.push(transformPoint(sx * rd.scaleX, sy * rd.scaleY, rd.z, cx, cy, cz, rotX, rotY, rotZ));
    }
    return pts;
  });

  const faces = [];
  let seed = 0;
  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r], r1 = rings[r + 1];
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      if (typeof color === 'function') {
        faces.push(makeTriFace(r0[i], r0[next], r1[next], color, { mosaic, up: (r + i) % 2 === 0, seed: seed++ }));
        faces.push(makeTriFace(r0[i], r1[next], r1[i], color, { mosaic, up: (r + i) % 2 !== 0, seed: seed++ }));
      } else {
        faces.push({ pts: [r0[i], r0[next], r1[next], r1[i]], color, unlit: false, mosaic });
      }
    }
  }
  const topCenter = transformPoint(0, 0, hz, cx, cy, cz, rotX, rotY, rotZ);
  const botCenter = transformPoint(0, 0, -hz, cx, cy, cz, rotX, rotY, rotZ);
  const topRing = rings[rings.length - 1];
  const botRing = rings[0];
  if (typeof color === 'function') {
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      faces.push(makeTriFace(topCenter, topRing[i], topRing[next], color, { mosaic, up: i % 2 === 0, seed: seed++ }));
      faces.push(makeTriFace(botCenter, botRing[next], botRing[i], color, { mosaic, up: i % 2 !== 0, seed: seed++ }));
    }
  } else {
    faces.push({ pts: [...topRing], color, unlit: false, mosaic });
    faces.push({ pts: [...botRing].reverse(), color, unlit: false, mosaic });
  }
  return faces;
}

// --- Smooth 2D DualSense Silhouette SDF for Seamless Equilateral-Triangle Tessellation ---

function sdRoundedBox2D(x, y, cx, cy, hx, hy, r) {
  const qx = Math.abs(x - cx) - (hx - r);
  const qy = Math.abs(y - cy) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sminPoly(a, b, k) {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

function sdDualSenseBody(x, y) {
  const dBridge = sdRoundedBox2D(x, y, 0, -0.067, 0.66, 0.362, 0.14);
  const dLobes = Math.hypot(Math.abs(x) - 0.62, y + 0.067) - 0.320;
  return sminPoly(dBridge, dLobes, 0.11);
}

function sdDualSenseCollar(x, y) {
  // Smooth circular arcs wrapping around both thumbsticks (±0.30, 0.175) blended into central V-panel
  const dSticks = Math.hypot(Math.abs(x) - 0.30, y - 0.175) - 0.168;
  const dCenter = sdRoundedBox2D(x, y, 0, 0.165, 0.34, 0.155, 0.11);
  return sminPoly(dSticks, dCenter, 0.08);
}

function sdTouchpadTrapezoid(x, y) {
  // Centered at (0, -0.14), aligned to 4 equilateral rows (y = -0.2855..+0.0055)
  // Left/right slanted edges match lightbarL/lightbarR exact angle (0.155 rad) so zero color pokes out
  const ly = y + 0.14;
  const hd = 0.146;
  const halfW = 0.295 - ly * Math.tan(0.155);
  const dx = Math.abs(x) - halfW;
  const dy = Math.abs(ly) - hd;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
}

/**
 * Tessellate a smooth 2D SDF region into pure, undistorted equilateral triangles on a shared
 * global 60° lattice `(originX, originY, sideLen)` — zero stretched/sliver boundary triangles.
 * Perimeter edges are cleanly sealed down to `rimBotZ` (or `heightBotZ`) so every shell is watertight.
 */
function buildEquilateralTessellatedShell({
  sdFn,
  xMin,
  xMax,
  yMin,
  yMax,
  sideLen,
  originX = 0,
  originY = 0,
  topZ,
  topRimZ = topZ,
  botZ = null,
  botRimZ = null,
  wallBotZ = null,
  colorTopFn,
  colorTopMaskSdFn = null,
  colorTopMaskedFn = null,
  colorBotFn = null,
  colorWallFn = null,
  mosaicTop = true,
  mosaicBot = true,
  mosaicWall = false,
  collectTopTris = null,
}) {
  const h = sideLen * Math.sqrt(3) * 0.5;
  const jMin = Math.floor((yMin - originY) / h) - 1;
  const jMax = Math.ceil((yMax - originY) / h) + 1;
  const iMin = Math.floor((xMin - originX) / sideLen) - 1;
  const iMax = Math.ceil((xMax - originX) / sideLen) + 1;
  const rows = jMax - jMin + 1;
  const cols = iMax - iMin + 1;

  // Exact undistorted global equilateral lattice vertices
  const grid = Array.from({ length: rows }, (_, rIdx) => {
    const j = jMin + rIdx;
    const y = originY + j * h;
    const xOff = (j & 1) !== 0 ? 0.5 * sideLen : 0;
    return Array.from({ length: cols }, (_, cIdx) => {
      const i = iMin + cIdx;
      const x = originX + i * sideLen + xOff;
      return { key: `${i},${j}`, x, y };
    });
  });

  // Collect all pure equilateral triangles whose centroid falls inside sdFn <= 0
  let tris = [];

  const tryAddTri = (v0, v1, v2, up) => {
    const cx = (v0.x + v1.x + v2.x) / 3;
    const cy = (v0.y + v1.y + v2.y) / 3;
    if (sdFn(cx, cy) > 0) return;

    // Ensure CCW in XY so (+Z) normal points up and perimeter half-edges run CCW around the shape
    const crossZ = (v1.x - v0.x) * (v2.y - v0.y) - (v1.y - v0.y) * (v2.x - v0.x);
    const ordered = crossZ >= 0 ? [v0, v1, v2] : [v0, v2, v1];
    tris.push({ verts: ordered, cx, cy, up });
  };

  for (let rIdx = 0; rIdx < rows - 1; rIdx++) {
    const j = jMin + rIdx;
    const even = (j & 1) === 0;
    for (let cIdx = 0; cIdx < cols - 1; cIdx++) {
      if (even) {
        tryAddTri(grid[rIdx][cIdx], grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx], true);
        tryAddTri(grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx + 1], grid[rIdx + 1][cIdx], false);
      } else {
        tryAddTri(grid[rIdx][cIdx], grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx + 1], true);
        tryAddTri(grid[rIdx][cIdx], grid[rIdx + 1][cIdx + 1], grid[rIdx + 1][cIdx], false);
      }
    }
  }

  // Eliminate ugly top/bottom sawteeth: iteratively prune any orphan triangle (degree 0) or
  // sticking-out horizontal tooth (degree 1 whose sole shared edge is horizontal)
  const buildUndirectedEdgeMap = (triList) => {
    const map = new Map();
    for (let idx = 0; idx < triList.length; idx++) {
      const vs = triList[idx].verts;
      for (let e = 0; e < 3; e++) {
        const a = vs[e];
        const b = vs[(e + 1) % 3];
        const ek = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
        let list = map.get(ek);
        if (!list) {
          list = [];
          map.set(ek, list);
        }
        list.push({ idx, a, b });
      }
    }
    return map;
  };

  for (let pass = 0; pass < 4; pass++) {
    const edgeMap = buildUndirectedEdgeMap(tris);
    let removedAny = false;
    const kept = [];
    for (let idx = 0; idx < tris.length; idx++) {
      const vs = tris[idx].verts;
      let sharedCount = 0;
      let onlySharedIsHorizontal = false;
      for (let e = 0; e < 3; e++) {
        const a = vs[e];
        const b = vs[(e + 1) % 3];
        const ek = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
        const adj = edgeMap.get(ek);
        if (adj && adj.length > 1) {
          sharedCount++;
          onlySharedIsHorizontal = Math.abs(a.y - b.y) < 1e-4;
        }
      }
      if (sharedCount === 0 || (sharedCount === 1 && onlySharedIsHorizontal)) {
        removedAny = true;
      } else {
        kept.push(tris[idx]);
      }
    }
    tris = kept;
    if (!removedAny) break;
  }

  // Compute exact outer boundary half-edges from the cleaned triangle set
  const halfEdges = new Map();
  for (const tri of tris) {
    const ordered = tri.verts;
    for (let e = 0; e < 3; e++) {
      const a = ordered[e];
      const b = ordered[(e + 1) % 3];
      const revKey = `${b.key}|${a.key}`;
      if (halfEdges.has(revKey)) {
        halfEdges.delete(revKey);
      } else {
        halfEdges.set(`${a.key}|${b.key}`, [a, b]);
      }
    }
  }

  // Identify boundary vertices so the body shell can bevel gently to its perimeter rim
  const perimeterVerts = new Set();
  for (const [a, b] of halfEdges.values()) {
    perimeterVerts.add(a.key);
    perimeterVerts.add(b.key);
  }

  const getTopZ = (v) => (perimeterVerts.has(v.key) ? topRimZ : topZ);
  const getBotZ = (v) => (perimeterVerts.has(v.key) ? (botRimZ !== null ? botRimZ : botZ) : botZ);

  const faces = [];
  let seed = 0;
  const UNIT_BARY = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (const tri of tris) {
    const [v0, v1, v2] = tri.verts;
    const s = seed++;
    const p0 = { x: v0.x, y: v0.y, z: getTopZ(v0) };
    const p1 = { x: v1.x, y: v1.y, z: getTopZ(v1) };
    const p2 = { x: v2.x, y: v2.y, z: getTopZ(v2) };
    const colorPt = { x: tri.cx, y: tri.cy, z: topZ };

    if (colorTopMaskSdFn && colorTopMaskedFn) {
      // Split boundary triangles cleanly along the mask curve while preserving parent equilateral barycentrics
      const { inside, outside } = splitTriangleBySdf([p0, p1, p2], UNIT_BARY, colorTopMaskSdFn);
      for (const sub of inside) {
        faces.push(
          makeTriFace(sub.pts[0], sub.pts[1], sub.pts[2], colorTopMaskedFn, {
            signZ: 1,
            mosaic: mosaicTop,
            barys: mosaicTop ? sub.barys : null,
            up: tri.up,
            seed: s,
            colorPt,
          })
        );
      }
      for (const sub of outside) {
        faces.push(
          makeTriFace(sub.pts[0], sub.pts[1], sub.pts[2], colorTopFn, {
            signZ: 1,
            mosaic: mosaicTop,
            barys: mosaicTop ? sub.barys : null,
            up: tri.up,
            seed: s,
            colorPt,
          })
        );
      }
    } else {
      const topFace = makeTriFace(p0, p1, p2, colorTopFn, { signZ: 1, mosaic: mosaicTop, up: tri.up, seed: s, colorPt });
      faces.push(topFace);

      if (collectTopTris) {
        collectTopTris.push({
          cx: tri.cx,
          cy: tri.cy,
          subTris: [
            {
              pts: topFace.pts.map((p) => ({ x: p.x, y: p.y, z: p.z + 0.0028 })),
              barys: UNIT_BARY,
            },
          ],
        });
      }
    }

    if (botZ !== null && colorBotFn) {
      const b0 = { x: v0.x, y: v0.y, z: getBotZ(v0) };
      const b1 = { x: v1.x, y: v1.y, z: getBotZ(v1) };
      const b2 = { x: v2.x, y: v2.y, z: getBotZ(v2) };
      faces.push(makeTriFace(b0, b1, b2, colorBotFn, { signZ: -1, mosaic: mosaicBot, up: !tri.up, seed: s + 997 }));
    }
  }

  // Seal perimeter edges cleanly so top/bottom (or top/deck) form a watertight solid
  const sealBotZ = botRimZ !== null ? botRimZ : (wallBotZ !== null ? wallBotZ : botZ);
  if (sealBotZ !== null) {
    const wallFn = colorWallFn || colorBotFn || colorTopFn;
    for (const [a, b] of halfEdges.values()) {
      const aTop = { x: a.x, y: a.y, z: topRimZ };
      const bTop = { x: b.x, y: b.y, z: topRimZ };
      const aBot = { x: a.x, y: a.y, z: sealBotZ };
      const bBot = { x: b.x, y: b.y, z: sealBotZ };
      const s = seed++;
      faces.push(makeTriFace(aBot, bBot, bTop, wallFn, { mosaic: mosaicWall, up: true, seed: s }));
      faces.push(makeTriFace(aBot, bTop, aTop, wallFn, { mosaic: mosaicWall, up: false, seed: s + 1 }));
    }
  }

  return faces;
}

/**
 * Sweep an ergonomic curved grip paced by local equilateral altitude along arc length so every
 * staggered triangle wrapping around the handle stays equilateral and consistent in size.
 */
function buildStaggeredTriangularTube(controlSections, segments, colorFn, mosaic = true) {
  const lerp = (a, b, t) => a + (b - a) * t;
  // Dense polyline along control sections for accurate arc-length parameterization
  const dense = [];
  const samplesPerSpan = 16;
  for (let i = 0; i < controlSections.length - 1; i++) {
    const a = controlSections[i];
    const b = controlSections[i + 1];
    for (let k = 0; k < samplesPerSpan; k++) {
      const t = k / samplesPerSpan;
      dense.push({
        cx: lerp(a.cx, b.cx, t),
        cy: lerp(a.cy, b.cy, t),
        cz: lerp(a.cz, b.cz, t),
        rx: lerp(a.rx, b.rx, t),
        ry: lerp(a.ry, b.ry, t),
        rotX: lerp(a.rotX, b.rotX, t),
        rotZ: lerp(a.rotZ, b.rotZ, t),
      });
    }
  }
  dense.push(controlSections[controlSections.length - 1]);

  const cumLen = [0];
  for (let i = 1; i < dense.length; i++) {
    const p0 = dense[i - 1];
    const p1 = dense[i];
    cumLen.push(cumLen[i - 1] + Math.hypot(p1.cx - p0.cx, p1.cy - p0.cy, p1.cz - p0.cz));
  }
  const totalLen = cumLen[cumLen.length - 1];

  const sampleAtArc = (sTarget) => {
    const s = Math.max(0, Math.min(totalLen, sTarget));
    let idx = 0;
    while (idx < cumLen.length - 2 && cumLen[idx + 1] < s) idx++;
    const span = Math.max(1e-6, cumLen[idx + 1] - cumLen[idx]);
    const t = (s - cumLen[idx]) / span;
    const a = dense[idx];
    const b = dense[idx + 1];
    return {
      cx: lerp(a.cx, b.cx, t),
      cy: lerp(a.cy, b.cy, t),
      cz: lerp(a.cz, b.cz, t),
      rx: lerp(a.rx, b.rx, t),
      ry: lerp(a.ry, b.ry, t),
      rotX: lerp(a.rotX, b.rotX, t),
      rotZ: lerp(a.rotZ, b.rotZ, t),
    };
  };

  // March along the handle using local equilateral triangle altitude ds = edgeW * sqrt(3)/2
  const sections = [];
  let s = 0;
  while (s < totalLen - 0.02) {
    const sec = sampleAtArc(s);
    sections.push(sec);
    const rAvg = 0.5 * (sec.rx + sec.ry);
    const edgeW = (2 * Math.PI * rAvg) / segments;
    const step = Math.max(0.055, edgeW * Math.sqrt(3) * 0.5);
    s += step;
  }
  sections.push(sampleAtArc(totalLen));

  // Twist odd rings by half a segment so ring-to-ring faces form pure staggered ▲/▼ equilateral triangles
  const rings = sections.map((sec, rIdx) => {
    const twist = (rIdx & 1) * (Math.PI / segments);
    const pts = [];
    for (let i = 0; i < segments; i++) {
      const a = twist + (i / segments) * Math.PI * 2;
      pts.push(
        transformPoint(Math.cos(a) * sec.rx, Math.sin(a) * sec.ry, 0, sec.cx, sec.cy, sec.cz, sec.rotX || 0, 0, sec.rotZ || 0)
      );
    }
    return pts;
  });

  const faces = [];
  let seed = 0;
  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r];
    const r1 = rings[r + 1];
    const even = (r & 1) === 0;
    const refCenter = {
      x: 0.5 * (sections[r].cx + sections[r + 1].cx),
      y: 0.5 * (sections[r].cy + sections[r + 1].cy),
      z: 0.5 * (sections[r].cz + sections[r + 1].cz),
    };
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      if (even) {
        faces.push(makeTriFace(r0[i], r0[next], r1[i], colorFn, { refCenter, mosaic, up: true, seed: seed++ }));
        faces.push(makeTriFace(r0[next], r1[next], r1[i], colorFn, { refCenter, mosaic, up: false, seed: seed++ }));
      } else {
        faces.push(makeTriFace(r0[i], r1[next], r1[i], colorFn, { refCenter, mosaic, up: true, seed: seed++ }));
        faces.push(makeTriFace(r0[i], r0[next], r1[next], colorFn, { refCenter, mosaic, up: false, seed: seed++ }));
      }
    }
  }

  // Clean faceted end cap at grip tip
  const lastRing = rings[rings.length - 1];
  const lastSec = sections[sections.length - 1];
  const prevSec = sections[Math.max(0, sections.length - 2)];
  const tipDirX = lastSec.cx - prevSec.cx;
  const tipDirY = lastSec.cy - prevSec.cy;
  const tipDirZ = lastSec.cz - prevSec.cz;
  const tipLen = Math.hypot(tipDirX, tipDirY, tipDirZ) || 1;
  const tipPush = Math.max(0.03, 0.45 * (lastSec.rx + lastSec.ry));
  const tipCenter = {
    x: lastSec.cx + (tipDirX / tipLen) * tipPush,
    y: lastSec.cy + (tipDirY / tipLen) * tipPush,
    z: lastSec.cz + (tipDirZ / tipLen) * tipPush,
  };
  const innerRef = { x: prevSec.cx, y: prevSec.cy, z: prevSec.cz };
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    faces.push(makeTriFace(tipCenter, lastRing[i], lastRing[next], colorFn, {
      refCenter: innerRef,
      mosaic,
      up: i % 2 === 0,
      seed: seed++,
    }));
  }

  return faces;
}

function ensureCCW2D(poly2D) {
  let area2 = 0;
  const n = poly2D.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = poly2D[i];
    const [x1, y1] = poly2D[(i + 1) % n];
    area2 += x0 * y1 - x1 * y0;
  }
  return area2 < 0 ? [...poly2D].reverse() : poly2D;
}

/**
 * Extrude a 2D polygon into a crisp beveled prism with distinct side/bezel and top cap colors.
 * Scales around the polygon's own centroid so off-center arrows bevel symmetrically.
 */
function buildBeveledPolyPrism(
  cx,
  cy,
  cz,
  poly2D,
  height,
  topScale,
  sideColor,
  topColor,
  { rotX = 0, rotY = 0, rotZ = 0, peakZ = 0, unlitTop = false, mosaicTop = false } = {}
) {
  const ccw = ensureCCW2D(poly2D);
  const n = ccw.length;
  let polyCx = 0;
  let polyCy = 0;
  for (let i = 0; i < n; i++) {
    polyCx += ccw[i][0];
    polyCy += ccw[i][1];
  }
  polyCx /= n;
  polyCy /= n;

  const hz = height * 0.5;
  const botRing = ccw.map(([px, py]) =>
    transformPoint(px, py, -hz, cx, cy, cz, rotX, rotY, rotZ)
  );
  const topRing = ccw.map(([px, py]) =>
    transformPoint(
      polyCx + (px - polyCx) * topScale,
      polyCy + (py - polyCy) * topScale,
      hz,
      cx,
      cy,
      cz,
      rotX,
      rotY,
      rotZ
    )
  );
  const topCenter = transformPoint(polyCx, polyCy, hz + peakZ, cx, cy, cz, rotX, rotY, rotZ);
  const botCenter = transformPoint(polyCx, polyCy, -hz, cx, cy, cz, rotX, rotY, rotZ);

  const faces = [];
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    faces.push(makeTriFace(botRing[i], botRing[next], topRing[next], sideColor));
    faces.push(makeTriFace(botRing[i], topRing[next], topRing[i], sideColor));
  }
  if (n === 3 && peakZ === 0) {
    // Keep triangular button caps as a single crisp equilateral triangle (no internal 3-way split)
    faces.push(makeTriFace(topRing[0], topRing[1], topRing[2], topColor, { unlit: unlitTop, mosaic: mosaicTop }));
    faces.push(makeTriFace(botRing[0], botRing[2], botRing[1], sideColor));
  } else {
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      faces.push(makeTriFace(topCenter, topRing[i], topRing[next], topColor, { unlit: unlitTop, mosaic: mosaicTop }));
      faces.push(makeTriFace(botCenter, botRing[next], botRing[i], sideColor));
    }
  }
  return faces;
}

function equilateralTri2D(sideLen, angleRad = -Math.PI / 2, cx = 0, cy = 0) {
  const r = sideLen / Math.sqrt(3);
  return [0, 1, 2].map((i) => {
    const a = angleRad + (i * Math.PI * 2) / 3;
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  });
}

function pointInTriangle2D(px, py, p0, p1, p2) {
  const d1 = (px - p1.x) * (p0.y - p1.y) - (p0.x - p1.x) * (py - p1.y);
  const d2 = (px - p2.x) * (p1.y - p2.y) - (p1.x - p2.x) * (py - p2.y);
  const d3 = (px - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (py - p0.y);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * Build a crisp 6-sided hexagonal thumbstick cap whose top dish is formed by 6 radial
 * equilateral triangles with barycentric mosaic seams.
 */
function buildHexThumbstick({ collar, sideA, sideB, rimA, rimB, dishA, dishB }) {
  const faces = [];
  // 6-sided faceted base dome & brighter metallic hexagonal stem
  faces.push(...createCylinderFaces(0, 0, 0.020, 0.098, 0.114, 0.032, 6, '#141c32'));
  faces.push(...createCylinderFaces(0, 0, 0.056, 0.044, 0.050, 0.078, 6, '#475569'));
  // Glowing hexagonal accent collar ring just below the cap
  faces.push(...createCylinderFaces(0, 0, 0.091, 0.116, 0.102, 0.013, 6, collar, 0, 0, 0, true));

  // Bright beveled hexagonal cap whose 6-triangle top dish matches MOSAIC_SIDE_LEN (~0.086)
  const rBot = 0.096;
  const rOuter = 0.108;
  const rInner = 0.088;
  const zBot = 0.095;
  const zMid = 0.114;
  const zRim = 0.125;
  const zDish = 0.117;

  const ringPts = (r, z) =>
    Array.from({ length: 6 }, (_, i) => {
      const a = (i / 6) * Math.PI * 2;
      return { x: Math.cos(a) * r, y: Math.sin(a) * r, z };
    });

  const botRing = ringPts(rBot, zBot);
  const midRing = ringPts(rOuter, zMid);
  const rimRing = ringPts(rInner, zRim);
  const centerDish = { x: 0, y: 0, z: zDish };
  const centerBot = { x: 0, y: 0, z: zBot };

  for (let i = 0; i < 6; i++) {
    const next = (i + 1) % 6;
    const sideCol = i % 2 === 0 ? sideA : sideB;
    const rimCol = i % 2 === 0 ? rimA : rimB;
    const dishCol = i % 2 === 0 ? dishA : dishB;

    // Lower outer hex wall & clean chamfered hex bezel (no sliver seam lines)
    faces.push(makeTriFace(botRing[i], botRing[next], midRing[next], sideCol));
    faces.push(makeTriFace(botRing[i], midRing[next], midRing[i], sideCol));
    faces.push(makeTriFace(midRing[i], midRing[next], rimRing[next], rimCol));
    faces.push(makeTriFace(midRing[i], rimRing[next], rimRing[i], rimCol));
    // 6 equilateral triangles forming the hexagonal thumb dish
    faces.push(makeTriFace(centerDish, rimRing[i], rimRing[next], dishCol, { mosaic: true }));
    // Underside cap closure
    faces.push(makeTriFace(centerBot, botRing[next], botRing[i], '#1e293b'));
  }

  return faces;
}

function buildDualSenseParts() {
  // Coordinates in controller body frame (+X Left, +Y Grips, +Z Up)
  const mosaicTopColor = (x, y, z, opts) => dullSharkMosaicColor(x, y, z, { mode: 'mosaic', ...opts });
  const mosaicDarkColor = (x, y, z, opts) => dullSharkMosaicColor(x, y, z, { mode: 'darkMosaic', ...opts });
  const touchpadMosaicColor = (x, y, z, opts) => dullSharkMosaicColor(x, y, z, { mode: 'touchpadMosaic', ...opts });

  // Shared global equilateral-triangle lattice for body, V-collar, and touchpad:
  // row height h = 0.084 * sqrt(3)/2 ≈ 0.07275 so:
  //   body spans exact rows j = -4..-4+10 (y = -0.431..+0.297)
  //   touchpad spans exact rows j = -2..+2 (y = -0.286..+0.006)
  //   V-collar spans exact rows j = +2..+6 (y = +0.006..+0.297)
  const MOSAIC_SIDE_LEN = 0.084;
  const LATTICE_ORIGIN_X = 0.0;
  const LATTICE_ORIGIN_Y = -0.14;

  // 1. Sleek DualSense central body + shoulder lobes built from pure equilateral triangles,
  //    splitting triangles cleanly along the smooth rounded black V-collar & touchpad cutout
  //    so the black area under the sticks is smoothly rounded and zero color pokes out near the touchpad.
  const sdBodyDarkZone = (x, y) => Math.min(sdDualSenseCollar(x, y), sdTouchpadTrapezoid(x, y) - 0.012);

  const bodyShell = buildEquilateralTessellatedShell({
    sdFn: sdDualSenseBody,
    xMin: -0.96,
    xMax: 0.96,
    yMin: -0.45,
    yMax: 0.34,
    sideLen: MOSAIC_SIDE_LEN,
    originX: LATTICE_ORIGIN_X,
    originY: LATTICE_ORIGIN_Y,
    topZ: 0.154,
    topRimZ: 0.088,
    botZ: -0.112,
    botRimZ: -0.022,
    colorTopFn: mosaicTopColor,
    colorTopMaskSdFn: sdBodyDarkZone,
    colorTopMaskedFn: mosaicDarkColor,
    colorBotFn: mosaicDarkColor,
    colorWallFn: mosaicDarkColor,
    mosaicTop: true,
    mosaicBot: true,
    mosaicWall: false,
  });

  // 2. Ergonomic curved DualSense grips paced by arc-length equilateral altitude (consistent ~0.09 triangles)
  const buildGrip = (sideSign) =>
    buildStaggeredTriangularTube(
      [
        { cx: sideSign * 0.66, cy: -0.02, cz:  0.030, rx: 0.195, ry: 0.162, rotX: 0.88, rotZ: -sideSign * 0.18 },
        { cx: sideSign * 0.72, cy:  0.16, cz: -0.040, rx: 0.175, ry: 0.148, rotX: 1.02, rotZ: -sideSign * 0.24 },
        { cx: sideSign * 0.77, cy:  0.36, cz: -0.130, rx: 0.152, ry: 0.132, rotX: 1.12, rotZ: -sideSign * 0.28 },
        { cx: sideSign * 0.82, cy:  0.55, cz: -0.218, rx: 0.130, ry: 0.116, rotX: 1.18, rotZ: -sideSign * 0.30 },
        { cx: sideSign * 0.85, cy:  0.70, cz: -0.290, rx: 0.106, ry: 0.096, rotX: 1.22, rotZ: -sideSign * 0.30 },
      ],
      10,
      mosaicTopColor,
      true
    );

  // Dark inner grip stealth trim (matching equilateral arc-length triangles)
  const buildInnerGripTrim = (sideSign) =>
    buildStaggeredTriangularTube(
      [
        { cx: sideSign * 0.56, cy: 0.06, cz:  0.00, rx: 0.118, ry: 0.100, rotX: 0.95, rotZ: -sideSign * 0.20 },
        { cx: sideSign * 0.64, cy: 0.28, cz: -0.10, rx: 0.108, ry: 0.094, rotX: 1.10, rotZ: -sideSign * 0.26 },
        { cx: sideSign * 0.71, cy: 0.52, cz: -0.21, rx: 0.090, ry: 0.080, rotX: 1.18, rotZ: -sideSign * 0.29 },
        { cx: sideSign * 0.75, cy: 0.64, cz: -0.26, rx: 0.072, ry: 0.066, rotX: 1.20, rotZ: -sideSign * 0.30 },
      ],
      8,
      mosaicDarkColor,
      true
    );

  // Exact equilateral button triangles matching the global ~0.084 triangle scale
  const BTN_TRI_SIDE = 0.084;
  const triBtnPoly = equilateralTri2D(BTN_TRI_SIDE, -Math.PI / 2);     // ▲ Up
  const crossBtnPoly = equilateralTri2D(BTN_TRI_SIDE, Math.PI / 2);    // ▼ Down
  const squareBtnPoly = equilateralTri2D(BTN_TRI_SIDE, 0);             // ◀ Left (+X)
  const circleBtnPoly = equilateralTri2D(BTN_TRI_SIDE, Math.PI);       // ▶ Right (-X)
  const psTriPoly = equilateralTri2D(0.082, -Math.PI / 2);             // ▲ Up
  const createTriPoly = equilateralTri2D(0.064, 0);                    // ◀ Left (+X)
  const optionsTriPoly = equilateralTri2D(0.064, Math.PI);             // ▶ Right (-X)
  const scalePoly2D = (poly, s) => poly.map(([x, y]) => [x * s, y * s]);

  // High-contrast dark obsidian sockets recessed onto the shell under the D-pad & face buttons
  const dpadSocketPoly = Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const r = 0.142;
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const buttonSockets = [
    ...buildBeveledPolyPrism(0.62, -0.06, 0.157, dpadSocketPoly, 0.012, 0.92, '#080d1a', '#0c1324'),
    ...buildBeveledPolyPrism(-0.62, -0.16, 0.157, scalePoly2D(triBtnPoly, 1.22), 0.012, 0.90, '#080d1a', '#0c1324'),
    ...buildBeveledPolyPrism(-0.62,  0.04, 0.157, scalePoly2D(crossBtnPoly, 1.22), 0.012, 0.90, '#080d1a', '#0c1324'),
    ...buildBeveledPolyPrism(-0.52, -0.06, 0.157, scalePoly2D(squareBtnPoly, 1.22), 0.012, 0.90, '#080d1a', '#0c1324'),
    ...buildBeveledPolyPrism(-0.72, -0.06, 0.157, scalePoly2D(circleBtnPoly, 1.22), 0.012, 0.90, '#080d1a', '#0c1324'),
    ...buildBeveledPolyPrism( 0.39, -0.21, 0.156, scalePoly2D(createTriPoly, 1.26), 0.010, 0.90, '#080d1a', '#0c1324', { rotZ: 0.22 }),
    ...buildBeveledPolyPrism(-0.39, -0.21, 0.156, scalePoly2D(optionsTriPoly, 1.26), 0.010, 0.90, '#080d1a', '#0c1324', { rotZ: -0.22 }),
  ];

  const chassis = [
    ...bodyShell,
    ...buildGrip(1),
    ...buildGrip(-1),
    ...buildInnerGripTrim(1),
    ...buildInnerGripTrim(-1),
    ...buttonSockets,
    // Subtle dark speaker grille bar below touchpad
    ...createBoxFaces(0, 0.10, 0.160, 0.18, 0.026, 0.01, '#1e293b'),
    // USB-C Port bezel on nose (-Y)
    ...createBoxFaces(0, -0.422, 0.03, 0.11, 0.012, 0.038, '#0f172a'),
    // 3.5mm Headset Jack port ring on user-facing edge (+Y)
    ...createCylinderFaces(0, 0.305, 0.02, 0.032, 0.032, 0.02, 10, '#0f172a', Math.PI / 2, 0, 0),
  ];

  // 4. Sleek dark obsidian crystal touchpad aligned 1:1 with the body's equilateral triangle lattice,
  //    with side-edge triangles cleanly clipped flush to the exact trapezoid along lightbarL/lightbarR
  const touchpadTopTris = [];
  const touchpadFaces = (() => {
    const h = MOSAIC_SIDE_LEN * Math.sqrt(3) * 0.5;
    const jMin = -2;
    const jMax = 2; // 4 exact full rows: y = -0.2855 .. +0.0055
    const iMin = -5;
    const iMax = 5;
    const rows = jMax - jMin + 1;
    const cols = iMax - iMin + 1;
    const grid = Array.from({ length: rows }, (_, rIdx) => {
      const j = jMin + rIdx;
      const y = LATTICE_ORIGIN_Y + j * h;
      const xOff = (j & 1) !== 0 ? 0.5 * MOSAIC_SIDE_LEN : 0;
      return Array.from({ length: cols }, (_, cIdx) => {
        const i = iMin + cIdx;
        return { x: LATTICE_ORIGIN_X + i * MOSAIC_SIDE_LEN + xOff, y, z: 0.188 };
      });
    });

    const UNIT_BARY = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    const faces = [];
    let seed = 0;

    const addClippedTouchpadTri = (v0, v1, v2, up) => {
      const crossZ = (v1.x - v0.x) * (v2.y - v0.y) - (v1.y - v0.y) * (v2.x - v0.x);
      const ordered = crossZ >= 0 ? [v0, v1, v2] : [v0, v2, v1];
      const { inside } = splitTriangleBySdf(ordered, UNIT_BARY, sdTouchpadTrapezoid);
      if (inside.length === 0) return;

      const s = seed++;
      const parentCx = (ordered[0].x + ordered[1].x + ordered[2].x) / 3;
      const parentCy = (ordered[0].y + ordered[1].y + ordered[2].y) / 3;
      const colorPt = { x: parentCx, y: parentCy, z: 0.188 };
      const subTris = [];

      let areaSum = 0;
      let cxSum = 0;
      let cySum = 0;
      for (const sub of inside) {
        const face = makeTriFace(sub.pts[0], sub.pts[1], sub.pts[2], touchpadMosaicColor, {
          signZ: 1,
          mosaic: true,
          barys: sub.barys,
          up,
          seed: s,
          colorPt,
        });
        faces.push(face);
        subTris.push({
          pts: face.pts.map((p) => ({ x: p.x, y: p.y, z: p.z + 0.0028 })),
          barys: sub.barys,
        });
        const a2 = Math.abs(
          (face.pts[1].x - face.pts[0].x) * (face.pts[2].y - face.pts[0].y) -
          (face.pts[1].y - face.pts[0].y) * (face.pts[2].x - face.pts[0].x)
        );
        areaSum += a2;
        cxSum += ((face.pts[0].x + face.pts[1].x + face.pts[2].x) / 3) * a2;
        cySum += ((face.pts[0].y + face.pts[1].y + face.pts[2].y) / 3) * a2;
      }

      touchpadTopTris.push({
        cx: areaSum > 1e-8 ? cxSum / areaSum : parentCx,
        cy: areaSum > 1e-8 ? cySum / areaSum : parentCy,
        subTris,
      });
    };

    for (let rIdx = 0; rIdx < rows - 1; rIdx++) {
      const j = jMin + rIdx;
      const even = (j & 1) === 0;
      for (let cIdx = 0; cIdx < cols - 1; cIdx++) {
        if (even) {
          addClippedTouchpadTri(grid[rIdx][cIdx], grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx], true);
          addClippedTouchpadTri(grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx + 1], grid[rIdx + 1][cIdx], false);
        } else {
          addClippedTouchpadTri(grid[rIdx][cIdx], grid[rIdx][cIdx + 1], grid[rIdx + 1][cIdx + 1], true);
          addClippedTouchpadTri(grid[rIdx][cIdx], grid[rIdx + 1][cIdx + 1], grid[rIdx + 1][cIdx], false);
        }
      }
    }

    // Seal the 4 clean straight trapezoid perimeter walls down into the controller deck
    const yTop = LATTICE_ORIGIN_Y + jMin * h;
    const yBot = LATTICE_ORIGIN_Y + jMax * h;
    const hwTop = 0.295 - (yTop + 0.14) * Math.tan(0.155);
    const hwBot = 0.295 - (yBot + 0.14) * Math.tan(0.155);
    const corners = [
      { x:  hwTop, y: yTop },
      { x:  hwBot, y: yBot },
      { x: -hwBot, y: yBot },
      { x: -hwTop, y: yTop },
    ];
    for (let k = 0; k < 4; k++) {
      const a = corners[k];
      const b = corners[(k + 1) % 4];
      const aTop = { x: a.x, y: a.y, z: 0.188 };
      const bTop = { x: b.x, y: b.y, z: 0.188 };
      const aBot = { x: a.x, y: a.y, z: 0.148 };
      const bBot = { x: b.x, y: b.y, z: 0.148 };
      faces.push(makeTriFace(aBot, bBot, bTop, '#0d1426'));
      faces.push(makeTriFace(aBot, bTop, aTop, '#0d1426'));
    }

    return faces;
  })();

  // High-contrast equilateral triangular button: dark beveled base + crisp flat luminous equilateral cap
  const buildTriButton = (cx, cy, cz, poly, capColor, { rotZ = 0, height = 0.026 } = {}) => [
    ...buildBeveledPolyPrism(cx, cy, cz, poly, height, 0.88, '#0f172a', '#162038', { rotZ }),
    ...buildBeveledPolyPrism(
      cx,
      cy,
      cz + height * 0.5 + 0.0025,
      scalePoly2D(poly, 0.80),
      0.006,
      0.92,
      capColor,
      capColor,
      { rotZ, peakZ: 0, unlitTop: true }
    ),
  ];

  // 4-way equilateral triangle D-pad rocker (same ~0.084 equilateral triangle scale, bright over dark bezel)
  const DPAD_OFFSET = 0.072;
  const DPAD_SIDE = 0.082;
  const buildDpadTriArm = (cx, cy, angleRad) => {
    const outerTri = equilateralTri2D(DPAD_SIDE, angleRad, cx, cy);
    const capTri = equilateralTri2D(DPAD_SIDE * 0.78, angleRad, cx, cy);
    return [
      ...buildBeveledPolyPrism(0, 0, 0.001, outerTri, 0.020, 0.88, '#0d1528', '#17233f'),
      ...buildBeveledPolyPrism(0, 0, 0.013, capTri, 0.005, 0.92, '#bae6fd', '#f0f9ff', {
        peakZ: 0,
        unlitTop: true,
      }),
    ];
  };

  const dpadUpFaces = buildDpadTriArm(0, -DPAD_OFFSET, -Math.PI / 2);
  const dpadDownFaces = buildDpadTriArm(0, DPAD_OFFSET, Math.PI / 2);
  const dpadLeftFaces = buildDpadTriArm(DPAD_OFFSET, 0, 0);
  const dpadRightFaces = buildDpadTriArm(-DPAD_OFFSET, 0, Math.PI);
  const dpadCenterFaces = [
    ...buildBeveledPolyPrism(0, 0, -0.002, [[0, -0.026], [-0.026, 0], [0, 0.026], [0.026, 0]], 0.016, 0.80, '#0b1222', '#1d2b4a'),
  ];

  return {
    parts: {
      chassis,
      lightbarL: createBoxFaces(0.295, -0.14, 0.170, 0.024, 0.31, 0.036, '#1e293b', 0, 0, 0.155),
      lightbarR: createBoxFaces(-0.295, -0.14, 0.170, 0.024, 0.31, 0.036, '#1e293b', 0, 0, -0.155),
      playerLed0: createBoxFaces(0.20, 0.016, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
      playerLed1: createBoxFaces(0.10, 0.016, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
      playerLed2: createBoxFaces(0.0, 0.016, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
      playerLed3: createBoxFaces(-0.10, 0.016, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
      playerLed4: createBoxFaces(-0.20, 0.016, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
      muteLed: createBoxFaces(0, 0.255, 0.172, 0.068, 0.018, 0.014, '#1e293b'),
      touchpad: touchpadFaces,
      psBtn: buildTriButton(0, 0.18, 0.171, psTriPoly, '#f0f9ff', { height: 0.020 }),
      createBtn: buildTriButton(0.39, -0.21, 0.165, createTriPoly, '#f0f9ff', { rotZ: 0.22, height: 0.020 }),
      optionsBtn: buildTriButton(-0.39, -0.21, 0.165, optionsTriPoly, '#f0f9ff', { rotZ: -0.22, height: 0.020 }),

      // High-contrast equilateral triangular face buttons (dark sockets + luminous complementary jewel caps)
      tri: buildTriButton(-0.62, -0.16, 0.168, triBtnPoly, '#34f5a8'),
      cross: buildTriButton(-0.62,  0.04, 0.168, crossBtnPoly, '#38e4ff'),
      square: buildTriButton(-0.52, -0.06, 0.168, squareBtnPoly, '#f1f5ff'),
      circle: buildTriButton(-0.72, -0.06, 0.168, circleBtnPoly, '#ff7b54'),

      // Equilateral 4-way D-pad rocker (4 matching equilateral directional triangles over dark recessed socket)
      dpadCenter: dpadCenterFaces,
      dpadUp: dpadUpFaces,
      dpadDown: dpadDownFaces,
      dpadLeft: dpadLeftFaces,
      dpadRight: dpadRightFaces,

      // Sleek matte obsidian bumpers L1 / R1 (no tiny sliver mosaic lines)
      l1: createRoundedSlabFaces(0.58, -0.39, 0.065, 0.16, 0.045, 0.068, 0.02, 12, '#162038', 0, 0, -0.08, 1.0, false),
      r1: createRoundedSlabFaces(-0.58, -0.39, 0.065, 0.16, 0.045, 0.068, 0.02, 12, '#162038', 0, 0, 0.08, 1.0, false),

      // Sleek matte obsidian triggers L2 / R2 (hinged at 0,0,0)
      l2: createRoundedSlabFaces(0, -0.02, -0.055, 0.135, 0.065, 0.11, 0.025, 12, '#11192e', 0, 0, 0, 1.0, false),
      r2: createRoundedSlabFaces(0, -0.02, -0.055, 0.135, 0.065, 0.11, 0.025, 12, '#11192e', 0, 0, 0, 1.0, false),

      // Bright hexagonal faceted thumbsticks L / R (icy cyan left, luminous hot-pink right)
      lStick: buildHexThumbstick({
        collar: '#38bdf8',
        sideA: '#38bdf8',
        sideB: '#0ea5e9',
        rimA: '#e0f2fe',
        rimB: '#bae6fd',
        dishA: '#7dd3fc',
        dishB: '#38bdf8',
      }),
      rStick: buildHexThumbstick({
        collar: '#ec4899',
        sideA: '#ec4899',
        sideB: '#db2777',
        rimA: '#fce7f3',
        rimB: '#fbcfe8',
        dishA: '#f9a8d4',
        dishB: '#f472b6',
      }),

      // Plugged-in USB-C connector + cable extending from nose (-Y)
      usbPlug: [
        ...createBoxFaces(0, -0.445, 0.03, 0.11, 0.04, 0.045, '#94a3b8'),
        ...createBoxFaces(0, -0.525, 0.03, 0.13, 0.13, 0.06, '#1e293b'),
        ...createCylinderFaces(0, -0.715, 0.03, 0.025, 0.028, 0.28, 6, '#475569', Math.PI / 2, 0, 0),
      ],

      // Plugged-in 3.5mm jack + cable extending from bottom (+Y)
      headsetPlug: [
        ...createCylinderFaces(0, 0.325, 0.02, 0.024, 0.024, 0.025, 6, '#f59e0b', Math.PI / 2, 0, 0),
        ...createCylinderFaces(0, 0.395, 0.02, 0.042, 0.038, 0.12, 6, '#1e293b', Math.PI / 2, 0, 0),
        ...createCylinderFaces(0, 0.545, 0.02, 0.018, 0.020, 0.18, 6, '#334155', Math.PI / 2, 0, 0),
      ],
    },
    touchpadTopTris,
  };
}

// ============================================================================
// WebGL 3D Renderer & Public Visualizer Class (Hardware Depth Buffer)
// ============================================================================

function parseHexColorNorm(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function mat4Perspective(fovyRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovyRad * 0.5);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4LookAt(eye, target, up) {
  let zx = eye.x - target.x, zy = eye.y - target.y, zz = eye.z - target.z;
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up.y * zz - up.z * zy;
  let xy = up.z * zx - up.x * zz;
  let xz = up.x * zy - up.y * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye.x + xy * eye.y + xz * eye.z),
    -(yx * eye.x + yy * eye.y + yz * eye.z),
    -(zx * eye.x + zy * eye.y + zz * eye.z),
    1,
  ]);
}

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function quatToMat4(q) {
  const { w, x, y, z } = q;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;

  return new Float32Array([
    1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy), 0,
    2 * (xy - wz), 1 - 2 * (xx + zz), 2 * (yz + wx), 0,
    2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (xx + yy), 0,
    0, 0, 0, 1,
  ]);
}

const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

function mat4Translate(x, y, z) {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    x, y, z, 1,
  ]);
}

function mat4RotateX(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return new Float32Array([
    1, 0, 0, 0,
    0, c, s, 0,
    0, -s, c, 0,
    0, 0, 0, 1,
  ]);
}

function mat4RotateY(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return new Float32Array([
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    0, 0, 0, 1,
  ]);
}

function mat4Scale(sx, sy, sz) {
  return new Float32Array([
    sx, 0, 0, 0,
    0, sy, 0, 0,
    0, 0, sz, 0,
    0, 0, 0, 1,
  ]);
}

function buildRingBuffer(halfWidth, segments = 40) {
  // Unit-radius annulus in XY plane (radius 1.0 +/- halfWidth)
  const rIn = Math.max(0.05, 1.0 - halfWidth);
  const rOut = 1.0 + halfWidth;
  const data = [];
  const pushV = (x, y) => data.push(x, y, 0, 0, 0, 1, 1, 1, 1, 1.0, 1, 1, 1);
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    pushV(c0 * rIn, s0 * rIn);
    pushV(c0 * rOut, s0 * rOut);
    pushV(c1 * rOut, s1 * rOut);
    pushV(c0 * rIn, s0 * rIn);
    pushV(c1 * rOut, s1 * rOut);
    pushV(c1 * rIn, s1 * rIn);
  }
  return new Float32Array(data);
}

function buildDualSenseTriangleBuffer(faces) {
  // Stride: 13 floats -> pos(3), normal(3), color(3), unlit(1), bary(3)
  const data = [];
  const BARY = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (const face of faces) {
    const pts = face.pts;
    if (pts.length < 3) continue;

    const e1x = pts[1].x - pts[0].x, e1y = pts[1].y - pts[0].y, e1z = pts[1].z - pts[0].z;
    const e2x = pts[2].x - pts[0].x, e2y = pts[2].y - pts[0].y, e2z = pts[2].z - pts[0].z;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;

    const [r, g, b] = parseHexColorNorm(face.color);
    const unlit = face.unlit ? 1.0 : 0.0;
    const useMosaicEdge = Boolean(face.mosaic);
    const customBarys = face.barys && pts.length === 3 ? face.barys : null;

    for (let i = 1; i < pts.length - 1; i++) {
      const tri = [pts[0], pts[i], pts[i + 1]];
      for (let v = 0; v < 3; v++) {
        const p = tri[v];
        const bCoord = customBarys ? customBarys[v] : (useMosaicEdge ? BARY[v] : [1, 1, 1]);
        data.push(p.x, p.y, p.z, nx, ny, nz, r, g, b, unlit, bCoord[0], bCoord[1], bCoord[2]);
      }
    }
  }
  return new Float32Array(data);
}

function buildFloorLineBuffer() {
  const floorZ = -0.68;
  const radius = 1.45;
  const steps = 48;
  const data = [];

  const pushPt = (x, y, z, r, g, b) => {
    data.push(x, y, z, 0, 0, 1, r, g, b, 1.0, 1, 1, 1);
  };

  for (let i = 0; i < steps; i++) {
    const a0 = (i / steps) * Math.PI * 2;
    const a1 = ((i + 1) / steps) * Math.PI * 2;
    pushPt(Math.cos(a0) * radius, Math.sin(a0) * radius, floorZ, 0.14, 0.34, 0.48);
    pushPt(Math.cos(a1) * radius, Math.sin(a1) * radius, floorZ, 0.14, 0.34, 0.48);
  }

  pushPt(-radius, 0, floorZ, 0.18, 0.22, 0.32);
  pushPt(radius, 0, floorZ, 0.18, 0.22, 0.32);
  pushPt(0, -radius, floorZ, 0.18, 0.22, 0.32);
  pushPt(0, radius, floorZ, 0.18, 0.22, 0.32);

  return new Float32Array(data);
}

function compileShader(gl, type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(`WebGL shader error: ${err}`);
  }
  return s;
}

export class DualSenseOrientationVisualizer {
  /**
   * @param {Object} options
   * @param {HTMLCanvasElement} options.canvas
   * @param {HTMLCanvasElement | null} [options.bgCanvas=null]
   * @param {HTMLCanvasElement | null} [options.hudCanvas=null]
   * @param {number} [options.smoothing=0.65]
   * @param {Function | null} [options.onOrientationChange] Optional callback({ pitch, roll, yaw, accelTrust })
   * @param {import('./perf-hud.js').PerfHud | null} [options.perfHud=null]
   */
  constructor({ canvas, bgCanvas = null, hudCanvas = null, smoothing = 0.65, onOrientationChange = null, perfHud = null }) {
    if (!canvas) throw new Error('DualSenseOrientationVisualizer requires a canvas element');
    this.canvas = canvas;
    this.bgCanvas = bgCanvas;
    this.bgCtx = bgCanvas ? bgCanvas.getContext('2d') : null;
    this.hudCanvas = hudCanvas;
    this.hudCtx = hudCanvas ? hudCanvas.getContext('2d') : null;
    this.filter = new OrientationFilter({ smoothing });
    this.onOrientationChange = onOrientationChange;
    this.perfHud = perfHud;

    const gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true });
    if (!gl) throw new Error('WebGL not supported in this browser');
    this.gl = gl;

    this._initGL();

    this.camPos = { x: 0, y: 2.18, z: 1.28 };
    this.camTarget = { x: 0, y: 0, z: 0 };
    this.viewMatrix = mat4LookAt(this.camPos, this.camTarget, { x: 0, y: 0, z: 1 });

    this.inputState = {
      buttons: {},
      axes: {
        leftStickX: 128,
        leftStickY: 128,
        rightStickX: 128,
        rightStickY: 128,
        triggerLeft: 0,
        triggerRight: 0,
      },
      touches: [],
      plugged: { usb: false, headset: false },
    };

    this.lightsState = {
      rgb: [0, 0, 0],
      playerLights: [0, 0, 0, 0, 0],
      muteLight: 0,
    };

    this.feedbackState = {
      soundLevel: 0,
      soundLeft: 0,
      soundRight: 0,
      audioTarget: 'speaker',
      hapticLeft: 0,
      hapticRight: 0,
    };

    const histLen = 128;
    this.intensityBuffers = {
      audioLeft: new Float32Array(histLen),
      audioRight: new Float32Array(histLen),
      hapticLeft: new Float32Array(histLen),
      hapticRight: new Float32Array(histLen),
    };
    this._bgScrollPhase = 0;
    this._bgColOffset = 0;
    this._bgPending = {
      audioLeft: 0,
      audioRight: 0,
      hapticLeft: 0,
      hapticRight: 0,
    };
    this.gyroPhases = { x: 0, y: 0, z: 0 };
    this._dotOffset = { x: 0, y: 0, z: 0 };
    this._lastFrameTime = null;

    this.isRunning = false;
    this.isConnected = false;
    this.rafId = null;
    this._lastEulerEmit = 0;

    this._renderFrame = this._renderFrame.bind(this);
    this.start();
  }

  _initGL() {
    const gl = this.gl;
    const vsSrc = `
      attribute vec3 aPos;
      attribute vec3 aNormal;
      attribute vec3 aColor;
      attribute float aUnlit;
      attribute vec3 aBary;
      uniform mat4 uProjView;
      uniform mat4 uModel;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vUnlit;
      varying vec3 vBary;
      void main() {
        gl_Position = uProjView * uModel * vec4(aPos, 1.0);
        gl_PointSize = 1.0;
        vNormal = mat3(uModel) * aNormal;
        vColor = aColor;
        vUnlit = aUnlit;
        vBary = aBary;
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform vec3 uLightDir;
      uniform float uHighlight;
      uniform vec4 uColorOverride;
      uniform float uAlpha;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vUnlit;
      varying vec3 vBary;
      void main() {
        vec3 N = normalize(vNormal);
        vec3 L = normalize(uLightDir);
        vec3 V = normalize(vec3(0.0, 0.86, 0.51));
        vec3 H = normalize(L + V);
        float diff = max(dot(N, L), 0.0);
        float rimDiff = max(dot(N, normalize(vec3(-0.65, -0.40, -0.64))), 0.0);
        float spec = pow(max(dot(N, H), 0.0), 22.0) * 0.22;
        float shade = mix(0.36 + 0.64 * diff + 0.14 * rimDiff, 1.0, vUnlit);
        vec3 baseCol = vColor * shade + vec3(0.84, 0.93, 1.0) * spec * (1.0 - vUnlit);
        vec3 hiCol = vec3(0.38, 0.86, 1.0);
        vec3 col = mix(baseCol, hiCol, uHighlight * 0.62);
        col = mix(col, uColorOverride.rgb, uColorOverride.a);
        // Subtle soft crease between tessellated triangular mosaic tiles
        float edgeDist = min(vBary.x, min(vBary.y, vBary.z));
        float seam = smoothstep(0.008, 0.038, edgeDist);
        col = mix(col * 0.72, col, seam);
        gl_FragColor = vec4(col, uAlpha);
      }
    `;

    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    this.program = prog;

    this.loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aNormal: gl.getAttribLocation(prog, 'aNormal'),
      aColor: gl.getAttribLocation(prog, 'aColor'),
      aUnlit: gl.getAttribLocation(prog, 'aUnlit'),
      aBary: gl.getAttribLocation(prog, 'aBary'),
      uProjView: gl.getUniformLocation(prog, 'uProjView'),
      uModel: gl.getUniformLocation(prog, 'uModel'),
      uLightDir: gl.getUniformLocation(prog, 'uLightDir'),
      uHighlight: gl.getUniformLocation(prog, 'uHighlight'),
      uColorOverride: gl.getUniformLocation(prog, 'uColorOverride'),
      uAlpha: gl.getUniformLocation(prog, 'uAlpha'),
    };

    const createBuf = (arr) => {
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      return { buf, count: arr.length / 13 };
    };

    // Sparse 5x3x3 = 45-dot 3D grid for relative motion visualization
    this._dotGridSpacing = 1.35;
    const dotVerts = [];
    for (let ix = -2; ix <= 2; ix++) {
      for (let iy = -1; iy <= 1; iy++) {
        for (let iz = -1; iz <= 1; iz++) {
          dotVerts.push(
            ix * this._dotGridSpacing,
            iy * this._dotGridSpacing,
            iz * this._dotGridSpacing,
            0, 0, 1,
            0.52, 0.55, 0.62,
            1.0,
            1, 1, 1
          );
        }
      }
    }
    this._dotGridBuf = createBuf(new Float32Array(dotVerts));

    const { parts, touchpadTopTris } = buildDualSenseParts();
    this.partBufs = {};
    for (const [key, faces] of Object.entries(parts)) {
      this.partBufs[key] = createBuf(buildDualSenseTriangleBuffer(faces));
    }
    // Pre-build VBOs for each touchpad mosaic tile (including cleanly clipped trapezoid edge tiles)
    this.touchpadTris = touchpadTopTris.map((tile) => ({
      cx: tile.cx,
      cy: tile.cy,
      subTris: tile.subTris,
      buf: createBuf(
        buildDualSenseTriangleBuffer(
          tile.subTris.map((st) => ({
            pts: st.pts,
            barys: st.barys,
            color: '#ffffff',
            unlit: true,
            mosaic: true,
          }))
        )
      ),
    }));
    this.floorBuf = createBuf(buildFloorLineBuffer());
    this.ringBufs = {
      thin: createBuf(buildRingBuffer(0.03)),
      med: createBuf(buildRingBuffer(0.065)),
      bold: createBuf(buildRingBuffer(0.11)),
    };
  }

  _bindBuffer(bufObj) {
    const gl = this.gl;
    const stride = 13 * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, bufObj.buf);
    gl.enableVertexAttribArray(this.loc.aPos);
    gl.vertexAttribPointer(this.loc.aPos, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(this.loc.aNormal);
    gl.vertexAttribPointer(this.loc.aNormal, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(this.loc.aColor);
    gl.vertexAttribPointer(this.loc.aColor, 3, gl.FLOAT, false, stride, 6 * 4);
    gl.enableVertexAttribArray(this.loc.aUnlit);
    gl.vertexAttribPointer(this.loc.aUnlit, 1, gl.FLOAT, false, stride, 9 * 4);
    gl.enableVertexAttribArray(this.loc.aBary);
    gl.vertexAttribPointer(this.loc.aBary, 3, gl.FLOAT, false, stride, 10 * 4);
  }

  updateMotion(motion, motionBatch = null) {
    if (Array.isArray(motionBatch) && motionBatch.length > 0) {
      for (let i = 0; i < motionBatch.length; i++) {
        this.filter.update(motionBatch[i]);
      }
    } else {
      this.filter.update(motion);
    }
  }

  updateInput({ axes, buttons, touches, plugged } = {}) {
    if (axes) this.inputState.axes = axes;
    if (buttons) this.inputState.buttons = buttons;
    if (touches) this.inputState.touches = touches;
    if (plugged) this.inputState.plugged = plugged;

    const a = this.inputState.axes || {};
    const b = this.inputState.buttons || {};
    const leftActive = Boolean(
      b.dpadUp || b.dpadDown || b.dpadLeft || b.dpadRight ||
      b.buttonL1 || b.buttonL2 || b.buttonL3 || b.buttonCreate ||
      b.buttonLeftPaddle || b.buttonLeftFunction ||
      (a.triggerLeft || 0) > 15 ||
      Math.hypot((a.leftStickX ?? 128) - 128, (a.leftStickY ?? 128) - 128) > 18
    );
    const rightActive = Boolean(
      b.buttonSquare || b.buttonCross || b.buttonCircle || b.buttonTriangle ||
      b.buttonR1 || b.buttonR2 || b.buttonR3 || b.buttonOptions ||
      b.buttonRightPaddle || b.buttonRightFunction ||
      (a.triggerRight || 0) > 15 ||
      Math.hypot((a.rightStickX ?? 128) - 128, (a.rightStickY ?? 128) - 128) > 18
    );
    this.filter.setAutoRecenter(leftActive && rightActive);
  }

  updateLights({ rgb, playerLights, muteLight } = {}) {
    if (rgb) this.lightsState.rgb = rgb;
    if (playerLights) this.lightsState.playerLights = playerLights;
    if (typeof muteLight === 'number') this.lightsState.muteLight = muteLight;
  }

  updateFeedback({ soundLevel, soundLeft, soundRight, audioTarget, hapticLeft, hapticRight } = {}) {
    if (typeof soundLevel === 'number') this.feedbackState.soundLevel = soundLevel;
    if (typeof soundLeft === 'number') {
      this.feedbackState.soundLeft = soundLeft;
    } else if (typeof soundLevel === 'number') {
      this.feedbackState.soundLeft = soundLevel;
    }
    if (typeof soundRight === 'number') {
      this.feedbackState.soundRight = soundRight;
    } else if (typeof soundLevel === 'number') {
      this.feedbackState.soundRight = soundLevel;
    }
    if (audioTarget) this.feedbackState.audioTarget = audioTarget;
    if (typeof hapticLeft === 'number') this.feedbackState.hapticLeft = hapticLeft;
    if (typeof hapticRight === 'number') this.feedbackState.hapticRight = hapticRight;
  }

  setConnected(connected) {
    this.isConnected = Boolean(connected);
  }

  setSmoothing(value) {
    this.filter.setSmoothing(value);
  }

  setAxisMap(axisMap, gyroBias = null) {
    this.filter.setAxisMap(axisMap);
    if (gyroBias) {
      this.filter.setGyroBias(gyroBias);
    }
  }

  getAxisMap() {
    return this.filter.getAxisMap();
  }

  reset() {
    this.filter.reset();
    this.inputState = {
      buttons: {},
      axes: {
        leftStickX: 128,
        leftStickY: 128,
        rightStickX: 128,
        rightStickY: 128,
        triggerLeft: 0,
        triggerRight: 0,
      },
      touches: [],
      plugged: { usb: false, headset: false },
    };
    this.lightsState = {
      rgb: [0, 0, 0],
      playerLights: [0, 0, 0, 0, 0],
      muteLight: 0,
    };
    this.feedbackState = {
      soundLevel: 0,
      soundLeft: 0,
      soundRight: 0,
      audioTarget: 'speaker',
      hapticLeft: 0,
      hapticRight: 0,
    };

    const histLen = 128;
    this.intensityBuffers = {
      audioLeft: new Float32Array(histLen),
      audioRight: new Float32Array(histLen),
      hapticLeft: new Float32Array(histLen),
      hapticRight: new Float32Array(histLen),
    };
    this._bgScrollPhase = 0;
    this._bgColOffset = 0;
    this._bgPending = {
      audioLeft: 0,
      audioRight: 0,
      hapticLeft: 0,
      hapticRight: 0,
    };
    this.gyroPhases = { x: 0, y: 0, z: 0 };
    this._dotOffset = { x: 0, y: 0, z: 0 };
    this._lastFrameTime = null;
    if (this.onOrientationChange) {
      this.onOrientationChange({ pitch: 0, roll: 0, yaw: 0, accelTrust: 1 });
    }
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.rafId = requestAnimationFrame(this._renderFrame);
  }

  destroy() {
    this.isRunning = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _renderFrame(now) {
    if (!this.isRunning) return;

    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      this._lastFrameTime = now;
      this.rafId = requestAnimationFrame(this._renderFrame);
      return;
    }
    const perfOn = Boolean(this.perfHud && this.perfHud.enabled);
    const frameStart = perfOn ? performance.now() : 0;
    const width = Math.max(1, Math.floor(rect.width * dpr));
    const height = Math.max(1, Math.floor(rect.height * dpr));

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    const gl = this.gl;
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.program);

    const aspect = width / height;
    const proj = mat4Perspective(44 * DEG_TO_RAD, aspect, 0.1, 20.0);
    const projView = mat4Multiply(proj, this.viewMatrix);

    gl.uniformMatrix4fv(this.loc.uProjView, false, projView);
    gl.uniform3f(this.loc.uLightDir, 0.35, 0.55, 0.76);

    const dtSec = this._lastFrameTime !== null
      ? Math.min(0.1, Math.max(0.001, (now - this._lastFrameTime) / 1000))
      : 0.016;
    this._lastFrameTime = now;

    const q = this.filter.displayQuat;
    const ha = this.filter.hapticAccel;
    const clampVib = (v) => Math.max(-0.08, Math.min(0.08, v * 0.06));
    const modelMat = mat4Multiply(
      quatToMat4(q),
      mat4Translate(clampVib(ha.x), clampVib(ha.y), clampVib(ha.z))
    );
    const vibDecay = Math.exp(-dtSec / 0.035);
    ha.x *= vibDecay;
    ha.y *= vibDecay;
    ha.z *= vibDecay;

    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.uniform1f(this.loc.uAlpha, 1.0);
    gl.uniform1f(this.loc.uHighlight, 0.0);
    gl.uniform4f(this.loc.uColorOverride, 0, 0, 0, 0);

    // 0. Sparse 3D gray single-pixel dot grid illustrating relative controller motion
    if (this._dotGridBuf) {
      const v = this.filter.worldVelocity;
      const spacing = this._dotGridSpacing;
      const half = spacing * 0.5;
      const wrap = (val) => (((val + half) % spacing) + spacing) % spacing - half;
      this._dotOffset.x = wrap(this._dotOffset.x - v.x * dtSec * 8.0);
      this._dotOffset.y = wrap(this._dotOffset.y - v.y * dtSec * 8.0);
      this._dotOffset.z = wrap(this._dotOffset.z - v.z * dtSec * 8.0);

      gl.uniformMatrix4fv(
        this.loc.uModel,
        false,
        mat4Translate(this._dotOffset.x, this._dotOffset.y, this._dotOffset.z)
      );
      gl.uniform4f(this.loc.uColorOverride, 0.52, 0.55, 0.62, 1.0);
      this._bindBuffer(this._dotGridBuf);
      gl.drawArrays(gl.POINTS, 0, this._dotGridBuf.count);
      gl.uniform4f(this.loc.uColorOverride, 0, 0, 0, 0);
    }

    // 1. DualSense static chassis
    const drawPart = (key, localMat = IDENTITY_MAT4, highlight = 0.0, override = null) => {
      const buf = this.partBufs[key];
      if (!buf) return;
      gl.uniform1f(this.loc.uHighlight, highlight);
      if (override) {
        gl.uniform4f(this.loc.uColorOverride, override[0], override[1], override[2], override[3]);
      } else {
        gl.uniform4f(this.loc.uColorOverride, 0, 0, 0, 0);
      }
      gl.uniformMatrix4fv(
        this.loc.uModel,
        false,
        localMat === IDENTITY_MAT4 ? modelMat : mat4Multiply(modelMat, localMat)
      );
      this._bindBuffer(buf);
      gl.drawArrays(gl.TRIANGLES, 0, buf.count);
    };

    drawPart('chassis');

    const btns = this.inputState.buttons || {};
    const axes = this.inputState.axes || {};
    const lights = this.lightsState;

    // LEDs: Touchpad RGB Lightbar, 5 Player Indicator LEDs, Mute LED
    const [lr, lg, lb] = lights.rgb;
    const ledLit = lr > 2 || lg > 2 || lb > 2;
    const lightbarOverride = ledLit ? [lr / 255, lg / 255, lb / 255, 1.0] : [0.06, 0.09, 0.16, 1.0];
    drawPart('lightbarL', IDENTITY_MAT4, 0, lightbarOverride);
    drawPart('lightbarR', IDENTITY_MAT4, 0, lightbarOverride);

    const padClickMat = btns.buttonPad ? mat4Translate(0, 0, -0.014) : IDENTITY_MAT4;
    for (let i = 0; i < 5; i++) {
      const on = Boolean(lights.playerLights[i]);
      drawPart(`playerLed${i}`, padClickMat, 0, on ? [0.95, 0.98, 1.0, 1.0] : [0.08, 0.11, 0.18, 1.0]);
    }

    const muteOn = Boolean(lights.muteLight);
    const mutePressed = Boolean(btns.buttonMute);
    const muteMat = mutePressed ? mat4Translate(0, 0, -0.006) : IDENTITY_MAT4;
    const muteOverride = mutePressed
      ? [0.22, 0.74, 0.97, 1.0]
      : muteOn
        ? [0.96, 0.62, 0.04, 1.0]
        : [0.12, 0.16, 0.24, 1.0];
    drawPart('muteLed', muteMat, 0, muteOverride);

    // Top-surface digital buttons (depress along -Z & highlight when pressed)
    const drawBtn = (key, pressed, dz = -0.018, dy = 0) => {
      const mat = pressed ? mat4Translate(0, dy, dz) : IDENTITY_MAT4;
      drawPart(key, mat, pressed ? 1.0 : 0.0);
    };

    drawBtn('touchpad', Boolean(btns.buttonPad), -0.014);
    drawBtn('psBtn', Boolean(btns.buttonHome), -0.012);
    drawBtn('createBtn', Boolean(btns.buttonCreate), -0.010);
    drawBtn('optionsBtn', Boolean(btns.buttonOptions), -0.010);
    drawBtn('tri', Boolean(btns.buttonTriangle));
    drawBtn('cross', Boolean(btns.buttonCross));
    drawBtn('square', Boolean(btns.buttonSquare));
    drawBtn('circle', Boolean(btns.buttonCircle));

    // D-pad rocker tilt (pivots around center, including diagonals)
    const dUp = Boolean(btns.dpadUp);
    const dDown = Boolean(btns.dpadDown);
    const dLeft = Boolean(btns.dpadLeft);
    const dRight = Boolean(btns.dpadRight);
    const anyDpad = dUp || dDown || dLeft || dRight;
    const tiltAngle = 0.09;
    const dpadRotX = ((dUp ? 1 : 0) - (dDown ? 1 : 0)) * tiltAngle;
    const dpadRotY = ((dLeft ? 1 : 0) - (dRight ? 1 : 0)) * tiltAngle;
    const dpadMat = mat4Multiply(
      mat4Translate(0.62, -0.06, 0.178 - (anyDpad ? 0.002 : 0)),
      mat4Multiply(mat4RotateY(dpadRotY), mat4RotateX(dpadRotX))
    );
    drawPart('dpadCenter', dpadMat, anyDpad ? 0.3 : 0.0);
    drawPart('dpadUp', dpadMat, dUp ? 1.0 : 0.0);
    drawPart('dpadDown', dpadMat, dDown ? 1.0 : 0.0);
    drawPart('dpadLeft', dpadMat, dLeft ? 1.0 : 0.0);
    drawPart('dpadRight', dpadMat, dRight ? 1.0 : 0.0);

    // Bumpers L1 / R1 (depress inward +Y and slightly -Z)
    drawBtn('l1', Boolean(btns.buttonL1), -0.016, 0.024);
    drawBtn('r1', Boolean(btns.buttonR1), -0.016, 0.024);

    // Analog Triggers L2 / R2 (pivot inward proportionally to 0..255)
    const l2Pull = Math.max(0, Math.min(1, (axes.triggerLeft || 0) / 255));
    const r2Pull = Math.max(0, Math.min(1, (axes.triggerRight || 0) / 255));
    drawPart(
      'l2',
      mat4Multiply(mat4Translate(0.58, -0.40, -0.01), mat4RotateX(0.35 + l2Pull * 0.65)),
      l2Pull * 0.7
    );
    drawPart(
      'r2',
      mat4Multiply(mat4Translate(-0.58, -0.40, -0.01), mat4RotateX(0.35 + r2Pull * 0.65)),
      r2Pull * 0.7
    );

    // Analog Thumbsticks + L3 / R3 click
    const drawStick = (key, sx, rawX, rawY, clicked) => {
      const nx = ((rawX ?? 128) - 128) / 128;
      const ny = ((rawY ?? 128) - 128) / 128;
      const tiltMat = mat4Multiply(mat4RotateY(-nx * 0.36), mat4RotateX(-ny * 0.36));
      const baseMat = mat4Translate(sx, 0.18, 0.155 - (clicked ? 0.022 : 0));
      drawPart(key, mat4Multiply(baseMat, tiltMat), clicked ? 0.8 : 0.0);
    };
    drawStick('lStick', 0.30, axes.leftStickX, axes.leftStickY, Boolean(btns.buttonL3));
    drawStick('rStick', -0.30, axes.rightStickX, axes.rightStickY, Boolean(btns.buttonR3));

    // Touchpad multi-touch contacts (1920 x 1080): illuminate the exact/nearest triangle on the touchpad
    const touches = this.inputState.touches || [];
    if (this.touchpadTris && this.touchpadTris.length > 0) {
      const litTris = new Map();
      const touchColors = [
        [0.22, 0.78, 0.99, 1.0], // touch 0: electric cyan
        [0.95, 0.32, 0.65, 1.0], // touch 1: hot pink
      ];
      for (let i = 0; i < Math.min(2, touches.length); i++) {
        const t = touches[i];
        if (!t || !t.active) continue;
        const lx = (0.5 - Math.max(0, Math.min(1919, t.x)) / 1919) * 0.56;
        const ly = -0.14 + (Math.max(0, Math.min(1079, t.y)) / 1079 - 0.5) * 0.285;

        let chosen = null;
        for (const tile of this.touchpadTris) {
          for (const st of tile.subTris) {
            if (pointInTriangle2D(lx, ly, st.pts[0], st.pts[1], st.pts[2])) {
              chosen = tile;
              break;
            }
          }
          if (chosen) break;
        }
        if (!chosen) {
          let bestDistSq = Infinity;
          for (const tri of this.touchpadTris) {
            const dx = tri.cx - lx;
            const dy = tri.cy - ly;
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              chosen = tri;
            }
          }
        }
        if (chosen) {
          if (litTris.has(chosen)) {
            litTris.set(chosen, [0.80, 0.58, 1.0, 1.0]); // both touches on same tile: bright violet
          } else {
            litTris.set(chosen, touchColors[i]);
          }
        }
      }

      if (litTris.size > 0) {
        const touchMat = padClickMat === IDENTITY_MAT4 ? modelMat : mat4Multiply(modelMat, padClickMat);
        gl.uniformMatrix4fv(this.loc.uModel, false, touchMat);
        gl.uniform1f(this.loc.uHighlight, 0.0);
        for (const [tri, col] of litTris.entries()) {
          gl.uniform4f(this.loc.uColorOverride, col[0], col[1], col[2], col[3]);
          this._bindBuffer(tri.buf);
          gl.drawArrays(gl.TRIANGLES, 0, tri.buf.count);
        }
        gl.uniform4f(this.loc.uColorOverride, 0, 0, 0, 0);
      }
    }

    // Plugged-in USB-C & 3.5mm headset connectors
    const plugged = this.inputState.plugged || {};
    if (plugged.usb) drawPart('usbPlug');
    if (plugged.headset) drawPart('headsetPlug');

    // 3. 2D screen-space concentric sound & haptic vibration waves (always on top)
    const fb = this.feedbackState;
    if (fb.soundLevel > 0.02 || fb.hapticLeft > 0.02 || fb.hapticRight > 0.02) {
      const mvp = mat4Multiply(projView, modelMat);
      const projectToNdc = (cx, cy, cz) => {
        const w = mvp[3] * cx + mvp[7] * cy + mvp[11] * cz + mvp[15];
        if (w <= 0.1) return null;
        return {
          x: (mvp[0] * cx + mvp[4] * cy + mvp[8] * cz + mvp[12]) / w,
          y: (mvp[1] * cx + mvp[5] * cy + mvp[9] * cz + mvp[13]) / w,
        };
      };

      const drawWaves2D = (cx, cy, cz, intensity, color, maxRadiusNdc, speed, minTier = 'thin') => {
        if (intensity <= 0.02) return;
        const center = projectToNdc(cx, cy, cz);
        if (!center) return;

        const tier = intensity > 0.66 ? 'bold' : intensity > 0.33 ? 'med' : minTier;
        const ringBuf = this.ringBufs[tier];
        this._bindBuffer(ringBuf);
        gl.uniform1f(this.loc.uHighlight, 0.0);
        gl.uniform4f(this.loc.uColorOverride, color[0], color[1], color[2], 1.0);

        for (let i = 0; i < 3; i++) {
          const phase = ((now * 0.001 * speed) + i / 3) % 1.0;
          const radius = 0.025 + phase * maxRadiusNdc;
          const alpha = Math.min(1.0, (1.0 - phase) * (0.65 + 0.35 * Math.min(1, intensity)));
          const mat = mat4Multiply(
            mat4Translate(center.x, center.y, 0),
            mat4Scale(radius / aspect, radius, 1)
          );
          gl.uniformMatrix4fv(this.loc.uModel, false, mat);
          gl.uniform1f(this.loc.uAlpha, alpha);
          gl.drawArrays(gl.TRIANGLES, 0, ringBuf.count);
        }
      };

      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.uniformMatrix4fv(this.loc.uProjView, false, IDENTITY_MAT4);

      // Sound waves: controller speaker OR end of 3.5mm headset jack (DullShark cyan)
      if (fb.soundLevel > 0.02) {
        if (fb.audioTarget === 'headset') {
          drawWaves2D(0, 0.63, 0.02, fb.soundLevel, [0.22, 0.78, 0.98], 0.16, 1.35, 'thin');
        } else {
          drawWaves2D(0, 0.11, 0.19, fb.soundLevel, [0.22, 0.78, 0.98], 0.20, 1.35, 'thin');
        }
      }

      // Handle vibration waves (DullShark hot pink)
      drawWaves2D(0.78, 0.44, -0.16, fb.hapticLeft, [0.95, 0.34, 0.66], 0.22, 1.6);
      drawWaves2D(-0.78, 0.44, -0.16, fb.hapticRight, [0.95, 0.34, 0.66], 0.22, 1.6);

      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
    }

    if (this.onOrientationChange && now - this._lastEulerEmit > 50) {
      this._lastEulerEmit = now;
      const euler = quatToEulerDeg(q);
      this.onOrientationChange({
        ...euler,
        accelTrust: this.filter.accelTrust,
      });
    }

    this._pushIntensitySample(dtSec);
    if (perfOn) {
      const bgStart = performance.now();
      this._renderBackground(rect, dpr);
      this.perfHud.record('orientation.bg', performance.now() - bgStart);
      const hudStart = performance.now();
      this._renderHudDiagrams(rect, dpr, q, dtSec);
      this.perfHud.record('orientation.hud', performance.now() - hudStart);
      this.perfHud.record('orientation.render', performance.now() - frameStart);
    } else {
      this._renderBackground(rect, dpr);
      this._renderHudDiagrams(rect, dpr, q, dtSec);
    }

    this.rafId = requestAnimationFrame(this._renderFrame);
  }

  _pushIntensitySample(dtSec) {
    const fb = this.feedbackState;
    const aL = Math.max(0, Math.min(1, fb.soundLeft || 0));
    const aR = Math.max(0, Math.min(1, fb.soundRight || 0));
    const hL = Math.max(0, Math.min(1, fb.hapticLeft || 0));
    const hR = Math.max(0, Math.min(1, fb.hapticRight || 0));

    // Peak-hold within each triangle column interval so fast beats/ticks are never missed
    const p = this._bgPending;
    if (aL > p.audioLeft) p.audioLeft = aL;
    if (aR > p.audioRight) p.audioRight = aR;
    if (hL > p.hapticLeft) p.hapticLeft = hL;
    if (hR > p.hapticRight) p.hapticRight = hR;

    // Advance whole equilateral columns smoothly outward so each triangle keeps its height & parity (zero flicker)
    const colsPerSec = 11.5;
    this._bgScrollPhase += dtSec * colsPerSec;

    const pushHead = (buf, val) => {
      buf.copyWithin(1, 0, buf.length - 1);
      buf[0] = val;
    };

    let steps = 0;
    while (this._bgScrollPhase >= 1 && steps < 4) {
      this._bgScrollPhase -= 1;
      this._bgColOffset += 1;
      pushHead(this.intensityBuffers.audioLeft, p.audioLeft);
      pushHead(this.intensityBuffers.audioRight, p.audioRight);
      pushHead(this.intensityBuffers.hapticLeft, p.hapticLeft);
      pushHead(this.intensityBuffers.hapticRight, p.hapticRight);
      p.audioLeft = aL;
      p.audioRight = aR;
      p.hapticLeft = hL;
      p.hapticRight = hR;
      steps++;
    }
    if (this._bgScrollPhase >= 1) {
      this._bgScrollPhase %= 1;
    }
  }

  _renderBackground(rect, dpr) {
    if (!this.bgCanvas || !this.bgCtx) return;
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const pw = Math.max(1, Math.floor(rect.width * dpr));
    const ph = Math.max(1, Math.floor(rect.height * dpr));
    if (this.bgCanvas.width !== pw || this.bgCanvas.height !== ph) {
      this.bgCanvas.width = pw;
      this.bgCanvas.height = ph;
    }

    const ctx = this.bgCtx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0c0e18';
    ctx.fillRect(0, 0, w, h);

    const cx = w * 0.5;
    const cy = h * 0.5;
    const halfH = h * 0.5;
    const maxAmp = Math.max(1, halfH - 4);

    // Unified equilateral triangle lattice mirrored cleanly across horizontal midline `cy`
    // and scrolling symmetrically outward from center `cx` so every triangle keeps constant shape/parity.
    const rowH = Math.max(9, Math.min(12.5, halfH / 7.5));
    const halfW = rowH / Math.sqrt(3);
    const numRows = Math.ceil(halfH / rowH);
    const maxCol = Math.min(this.intensityBuffers.audioLeft.length - 1, Math.ceil(cx / halfW) + 2);
    const shrink = 0.87;
    const phase = this._bgScrollPhase;
    const colOffset = this._bgColOffset;

    const audioPalette = [
      'rgba(56, 189, 248, 0.28)',
      'rgba(56, 189, 248, 0.18)',
      'rgba(125, 211, 252, 0.72)',
      'rgba(56, 189, 248, 0.56)',
    ];
    const hapticPalette = [
      'rgba(236, 72, 153, 0.28)',
      'rgba(236, 72, 153, 0.18)',
      'rgba(249, 168, 212, 0.72)',
      'rgba(236, 72, 153, 0.56)',
    ];

    const drawSide = (dirX, clipX, clipW, audioBuf, hapticBuf) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX, 0, clipW, h);
      ctx.clip();

      const drawWave = (buf, dirY, palette) => {
        const buckets = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];

        for (let j = 0; j <= maxCol; j++) {
          const ampPx = buf[j] * maxAmp;
          if (ampPx <= 1.2) continue;

          const xM = cx + dirX * (j - 1 + phase) * halfW;
          const xL = xM - halfW;
          const xR = xM + halfW;
          if (xR < clipX || xL > clipX + clipW) continue;

          const colId = colOffset - j;
          for (let r = 0; r < numRows; r++) {
            const pointOutward = ((r + colId) & 1) === 0;
            const distY = (r + (pointOutward ? 1 / 3 : 2 / 3)) * rowH;
            if (distY > ampPx) break;

            const yNear = cy + dirY * r * rowH;
            const yFar = cy + dirY * (r + 1) * rowH;

            let p0x, p0y, p1x, p1y, p2x, p2y;
            if (pointOutward) {
              p0x = xL; p0y = yNear;
              p1x = xR; p1y = yNear;
              p2x = xM; p2y = yFar;
            } else {
              p0x = xL; p0y = yFar;
              p1x = xR; p1y = yFar;
              p2x = xM; p2y = yNear;
            }

            const tcx = (p0x + p1x + p2x) / 3;
            const tcy = (p0y + p1y + p2y) / 3;
            const isCrest = (ampPx - distY) < rowH * 0.92;
            const bucketIdx = (isCrest ? 2 : 0) + (pointOutward ? 0 : 1);
            const path = buckets[bucketIdx];
            path.moveTo(tcx + (p0x - tcx) * shrink, tcy + (p0y - tcy) * shrink);
            path.lineTo(tcx + (p1x - tcx) * shrink, tcy + (p1y - tcy) * shrink);
            path.lineTo(tcx + (p2x - tcx) * shrink, tcy + (p2y - tcy) * shrink);
            path.closePath();
          }
        }

        for (let b = 0; b < 4; b++) {
          ctx.fillStyle = palette[b];
          ctx.fill(buckets[b]);
        }
      };

      // Audio in top half (cyan upward), Haptics in bottom half (pink downward)
      drawWave(audioBuf, -1, audioPalette);
      drawWave(hapticBuf, 1, hapticPalette);

      ctx.restore();
    };

    drawSide(-1, 0, cx, this.intensityBuffers.audioLeft, this.intensityBuffers.hapticLeft);
    drawSide(1, cx, w - cx, this.intensityBuffers.audioRight, this.intensityBuffers.hapticRight);

    // Horizontal center baseline separating top audio & bottom haptics waves
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, cy);
    ctx.lineTo(w, cy);
    ctx.stroke();

    ctx.restore();
  }

  _renderHudDiagrams(rect, dpr, q, dtSec) {
    if (!this.hudCanvas || !this.hudCtx) return;
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const pw = Math.max(1, Math.floor(rect.width * dpr));
    const ph = Math.max(1, Math.floor(rect.height * dpr));
    if (this.hudCanvas.width !== pw || this.hudCanvas.height !== ph) {
      this.hudCanvas.width = pw;
      this.hudCanvas.height = ph;
    }

    const ctx = this.hudCtx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    // Camera basis matching mat4LookAt(camPos, camTarget, {0,0,1})
    const fx = this.camTarget.x - this.camPos.x;
    const fy = this.camTarget.y - this.camPos.y;
    const fz = this.camTarget.z - this.camPos.z;
    const fLen = Math.hypot(fx, fy, fz) || 1;
    const fwd = { x: fx / fLen, y: fy / fLen, z: fz / fLen };
    // right = normalize(fwd x up(0,0,1)) = (fwd.y, -fwd.x, 0)
    const rx = fwd.y, ry = -fwd.x, rz = 0;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    const camRight = { x: rx / rLen, y: ry / rLen, z: rz / rLen };
    // up = right x fwd
    const camUp = {
      x: camRight.y * fwd.z - camRight.z * fwd.y,
      y: camRight.z * fwd.x - camRight.x * fwd.z,
      z: camRight.x * fwd.y - camRight.y * fwd.x,
    };

    const project = (localVec, cx, cy, scale) => {
      const world = rotateVecByQuat(localVec, q);
      const px = world.x * camRight.x + world.y * camRight.y + world.z * camRight.z;
      const py = world.x * camUp.x + world.y * camUp.y + world.z * camUp.z;
      const pz = -(world.x * fwd.x + world.y * fwd.y + world.z * fwd.z);
      return { x: cx + px * scale, y: cy - py * scale, depth: pz };
    };

    // --- Top-Left: Accelerometer 3-Axis Vector Diagram ---
    const accelCx = 36;
    const accelCy = 36;
    const accelScale = 16;
    const accel = this.filter.lastAccel;

    // Negate proper acceleration so the vectors point in the direction of gravity (down at rest)
    const clampG = (v) => Math.max(-1.8, Math.min(1.8, -v));
    const accelAxes = [
      { vec: { x: clampG(accel.x), y: 0, z: 0 }, color: '#ef4444' },
      { vec: { x: 0, y: clampG(accel.y), z: 0 }, color: '#22c55e' },
      { vec: { x: 0, y: 0, z: clampG(accel.z) }, color: '#3b82f6' },
    ];

    ctx.lineWidth = 1;
    for (const ax of accelAxes) {
      const tip = project(ax.vec, accelCx, accelCy, accelScale);
      ctx.strokeStyle = ax.color;
      ctx.beginPath();
      ctx.moveTo(accelCx, accelCy);
      ctx.lineTo(tip.x, tip.y);
      ctx.stroke();
    }

    // --- Top-Right: Gyroscope 3-Ring Dot Diagram ---
    const gyroCx = w - 36;
    const gyroCy = 36;
    const gyroRadius = 18;
    const gyro = this.filter.lastGyro;

    const speedScale = 1.6;
    this.gyroPhases.x += gyro.x * dtSec * speedScale;
    this.gyroPhases.y += gyro.y * dtSec * speedScale;
    this.gyroPhases.z += gyro.z * dtSec * speedScale;

    const lerpChannel = (a, b, t) => Math.round(a + (b - a) * t);
    const mixNeutralColor = (rgb, t) => {
      const r = lerpChannel(148, rgb[0], t);
      const g = lerpChannel(163, rgb[1], t);
      const b = lerpChannel(184, rgb[2], t);
      return `rgba(${r}, ${g}, ${b}, ${0.55 + 0.45 * t})`;
    };

    const numDots = 12;
    const gyroRings = [
      {
        rate: gyro.x,
        phase: this.gyroPhases.x,
        rgb: [239, 68, 68],
        pt: (a) => ({ x: 0, y: Math.cos(a), z: Math.sin(a) }),
      },
      {
        rate: gyro.y,
        phase: this.gyroPhases.y,
        rgb: [34, 197, 94],
        pt: (a) => ({ x: Math.sin(a), y: 0, z: Math.cos(a) }),
      },
      {
        rate: gyro.z,
        phase: this.gyroPhases.z,
        rgb: [59, 130, 246],
        pt: (a) => ({ x: Math.cos(a), y: Math.sin(a), z: 0 }),
      },
    ];

    const dotsToDraw = [];
    for (const ring of gyroRings) {
      const intensity = Math.min(1, Math.abs(ring.rate) / 3.0);
      const size = 1 + intensity * 2.5;
      const color = mixNeutralColor(ring.rgb, intensity);
      for (let i = 0; i < numDots; i++) {
        const angle = (i / numDots) * Math.PI * 2 + ring.phase;
        const p = project(ring.pt(angle), gyroCx, gyroCy, gyroRadius);
        dotsToDraw.push({ x: p.x, y: p.y, depth: p.depth, size, color });
      }
    }

    dotsToDraw.sort((a, b) => a.depth - b.depth);
    for (const d of dotsToDraw) {
      ctx.fillStyle = d.color;
      const half = d.size * 0.5;
      ctx.fillRect(Math.round(d.x - half), Math.round(d.y - half), Math.max(1, Math.round(d.size)), Math.max(1, Math.round(d.size)));
    }

    // Disconnected overlay icon in center when controller is not connected
    if (!this.isConnected) {
      const ix = w * 0.5;
      const iy = h * 0.5;
      ctx.save();
      ctx.fillStyle = 'rgba(12, 14, 24, 0.72)';
      ctx.beginPath();
      ctx.arc(ix, iy, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Unplugged plug silhouette + diagonal slash
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)';
      ctx.lineWidth = 1.8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      // Plug body
      ctx.strokeRect(ix - 6, iy - 4, 12, 9);
      // Prongs
      ctx.beginPath();
      ctx.moveTo(ix - 3, iy - 4);
      ctx.lineTo(ix - 3, iy - 10);
      ctx.moveTo(ix + 3, iy - 4);
      ctx.lineTo(ix + 3, iy - 10);
      // Cord stub
      ctx.moveTo(ix, iy + 5);
      ctx.lineTo(ix, iy + 11);
      ctx.stroke();

      // Red diagonal slash
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(ix - 12, iy + 12);
      ctx.lineTo(ix + 12, iy - 12);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }
}

// ============================================================================
// 4-Step Guided IMU Axis & Sign Mapper
// ============================================================================

function dominantAxis(vec, exclude = new Set()) {
  let bestAxis = null;
  let bestAbs = -1;
  for (const axis of ['x', 'y', 'z']) {
    if (exclude.has(axis)) continue;
    const val = Math.abs(vec[axis]);
    if (val > bestAbs) {
      bestAbs = val;
      bestAxis = axis;
    }
  }
  return { axis: bestAxis, val: vec[bestAxis], abs: bestAbs };
}

export class SensorMapper {
  constructor() {
    this.reset();
  }

  reset() {
    this.recording = false;
    this.step = 'idle'; // 'flat' | 'rightDown' | 'noseDown' | 'yawCCW' | 'done'
    this.samples = [];
    this.flatAccel = null;
    this.gyroBias = { x: 0, y: 0, z: 0 };
    this.accelMap = {};
    this.gyroMap = {};
  }

  startStep(stepName) {
    this.step = stepName;
    this.samples = [];
    this.recording = true;
  }

  addSample(motion) {
    if (!this.recording || !motion || !motion.accel || !motion.gyro) return;
    this.samples.push({
      ax: motion.accel.g.x,
      ay: motion.accel.g.y,
      az: motion.accel.g.z,
      gx: motion.gyro.rad.x,
      gy: motion.gyro.rad.y,
      gz: motion.gyro.rad.z,
    });
  }

  finishStep() {
    this.recording = false;
    if (this.samples.length === 0) {
      return { ok: false, error: 'No IMU samples received. Make sure controller is connected.' };
    }

    const n = this.samples.length;
    if (this.step === 'flat') {
      const avg = { x: 0, y: 0, z: 0 };
      const gAvg = { x: 0, y: 0, z: 0 };
      for (const s of this.samples) {
        avg.x += s.ax; avg.y += s.ay; avg.z += s.az;
        gAvg.x += s.gx; gAvg.y += s.gy; gAvg.z += s.gz;
      }
      avg.x /= n; avg.y /= n; avg.z /= n;
      gAvg.x /= n; gAvg.y /= n; gAvg.z /= n;
      this.flatAccel = avg;
      this.gyroBias = gAvg;

      const dom = dominantAxis(avg);
      this.accelMap.z = { axis: dom.axis, sign: dom.val >= 0 ? 1 : -1 };
      return { ok: true, step: 'flat' };
    }

    // For motion steps, use the last 25% of samples for end-pose accel,
    // and sum of bias-subtracted gyro samples for rotation direction
    const tailStart = Math.floor(n * 0.75);
    const endAccel = { x: 0, y: 0, z: 0 };
    const tailCount = n - tailStart;
    for (let i = tailStart; i < n; i++) {
      endAccel.x += this.samples[i].ax;
      endAccel.y += this.samples[i].ay;
      endAccel.z += this.samples[i].az;
    }
    endAccel.x /= tailCount;
    endAccel.y /= tailCount;
    endAccel.z /= tailCount;

    const gyroSum = { x: 0, y: 0, z: 0 };
    for (const s of this.samples) {
      gyroSum.x += s.gx - this.gyroBias.x;
      gyroSum.y += s.gy - this.gyroBias.y;
      gyroSum.z += s.gz - this.gyroBias.z;
    }

    if (this.step === 'rightDown') {
      const delta = {
        x: endAccel.x - this.flatAccel.x,
        y: endAccel.y - this.flatAccel.y,
        z: endAccel.z - this.flatAccel.z,
      };
      const usedA = new Set([this.accelMap.z.axis]);
      const domA = dominantAxis(delta, usedA);
      // Tilting right handle down should produce +X accel
      this.accelMap.x = { axis: domA.axis, sign: domA.val >= 0 ? 1 : -1 };

      const domG = dominantAxis(gyroSum);
      // Tilting right handle down is negative rotation around +Y (grips)
      this.gyroMap.y = { axis: domG.axis, sign: domG.val <= 0 ? 1 : -1 };
      return { ok: true, step: 'rightDown' };
    }

    if (this.step === 'noseDown') {
      const delta = {
        x: endAccel.x - this.flatAccel.x,
        y: endAccel.y - this.flatAccel.y,
        z: endAccel.z - this.flatAccel.z,
      };
      const usedA = new Set([this.accelMap.z.axis, this.accelMap.x.axis]);
      const domA = dominantAxis(delta, usedA);
      // Tilting nose down should produce +Y accel
      this.accelMap.y = { axis: domA.axis, sign: domA.val >= 0 ? 1 : -1 };

      const usedG = new Set([this.gyroMap.y.axis]);
      const domG = dominantAxis(gyroSum, usedG);
      // Tilting nose down is positive rotation around +X (left)
      this.gyroMap.x = { axis: domG.axis, sign: domG.val >= 0 ? 1 : -1 };
      return { ok: true, step: 'noseDown' };
    }

    if (this.step === 'yawCCW') {
      const usedG = new Set([this.gyroMap.x.axis, this.gyroMap.y.axis]);
      const domG = dominantAxis(gyroSum, usedG);
      // Rotating CCW (looking from above) is positive rotation around +Z (up)
      this.gyroMap.z = { axis: domG.axis, sign: domG.val >= 0 ? 1 : -1 };
      this.step = 'done';
      return {
        ok: true,
        step: 'yawCCW',
        gyroBias: { ...this.gyroBias },
        axisMap: {
          accel: { ...this.accelMap },
          gyro: { ...this.gyroMap },
        },
      };
    }

    return { ok: false, error: 'Unknown step' };
  }
}
