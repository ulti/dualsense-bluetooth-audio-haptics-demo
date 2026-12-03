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
// 3D DualSense Mesh Builder (Pure Geometry, Zero External Dependencies)
// ============================================================================

function createBoxFaces(cx, cy, cz, sx, sy, sz, color, rotX = 0, rotY = 0, rotZ = 0) {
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

  const cxR = Math.cos(rotX), sxR = Math.sin(rotX);
  const cyR = Math.cos(rotY), syR = Math.sin(rotY);
  const czR = Math.cos(rotZ), szR = Math.sin(rotZ);

  const verts = localVerts.map((v) => {
    // Rotate X
    let y1 = v.y * cxR - v.z * sxR;
    let z1 = v.y * sxR + v.z * cxR;
    let x1 = v.x;
    // Rotate Y
    let x2 = x1 * cyR + z1 * syR;
    let z2 = -x1 * syR + z1 * cyR;
    let y2 = y1;
    // Rotate Z
    let x3 = x2 * czR - y2 * szR;
    let y3 = x2 * szR + y2 * czR;
    let z3 = z2;
    return { x: x3 + cx, y: y3 + cy, z: z3 + cz };
  });

  // Outward-facing CCW triangles/quads
  const indices = [
    [4, 5, 6, 7], // +Z (top)
    [3, 2, 1, 0], // -Z (bottom)
    [0, 1, 5, 4], // -Y (front / USB nose)
    [2, 3, 7, 6], // +Y (back / grips side)
    [1, 2, 6, 5], // +X (left)
    [3, 0, 4, 7], // -X (right)
  ];

  return indices.map((quad) => ({
    pts: quad.map((i) => verts[i]),
    color,
  }));
}

function createCylinderFaces(cx, cy, cz, radiusTop, radiusBot, height, segments, color, rotX = 0, rotY = 0, rotZ = 0) {
  const hz = height * 0.5;
  const cxR = Math.cos(rotX), sxR = Math.sin(rotX);
  const cyR = Math.cos(rotY), syR = Math.sin(rotY);
  const czR = Math.cos(rotZ), szR = Math.sin(rotZ);

  const transform = (lx, ly, lz) => {
    const y1 = ly * cxR - lz * sxR;
    const z1 = ly * sxR + lz * cxR;
    const x2 = lx * cyR + z1 * syR;
    const z2 = -lx * syR + z1 * cyR;
    const x3 = x2 * czR - y1 * szR;
    const y3 = x2 * szR + y1 * czR;
    return { x: x3 + cx, y: y3 + cy, z: z2 + cz };
  };

  const topRing = [];
  const botRing = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    topRing.push(transform(cos * radiusTop, sin * radiusTop, hz));
    botRing.push(transform(cos * radiusBot, sin * radiusBot, -hz));
  }

  const faces = [];
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    faces.push({
      pts: [botRing[i], botRing[next], topRing[next], topRing[i]],
      color,
    });
  }
  faces.push({ pts: [...topRing], color });
  faces.push({ pts: [...botRing].reverse(), color });
  return faces;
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

function createRoundedSlabFaces(cx, cy, cz, rx, ry, height, bevel, segments, color, rotX = 0, rotY = 0, rotZ = 0, superExp = 1.0) {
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
  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r], r1 = rings[r + 1];
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      faces.push({ pts: [r0[i], r0[next], r1[next], r1[i]], color });
    }
  }
  faces.push({ pts: [...rings[rings.length - 1]], color });
  faces.push({ pts: [...rings[0]].reverse(), color });
  return faces;
}

function createSweptTubeFaces(sections, segments, color, capStart = true, capEnd = true) {
  const rings = sections.map((s) => {
    const pts = [];
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const lx = Math.cos(a) * s.rx;
      const ly = Math.sin(a) * (s.ry ?? s.rx);
      pts.push(transformPoint(lx, ly, 0, s.cx, s.cy, s.cz, s.rotX || 0, s.rotY || 0, s.rotZ || 0));
    }
    return pts;
  });

  const faces = [];
  for (let r = 0; r < rings.length - 1; r++) {
    const r0 = rings[r], r1 = rings[r + 1];
    for (let i = 0; i < segments; i++) {
      const next = (i + 1) % segments;
      faces.push({ pts: [r0[i], r0[next], r1[next], r1[i]], color });
    }
  }
  if (capStart) faces.push({ pts: [...rings[0]].reverse(), color });
  if (capEnd) faces.push({ pts: [...rings[rings.length - 1]], color });
  return faces;
}

function createTrapezoidFaces(cx, cy, cz, topW, botW, depth, height, color) {
  const hz = height * 0.5;
  const hd = depth * 0.5;
  const ht = topW * 0.5;
  const hb = botW * 0.5;
  const v = [
    { x: cx - ht, y: cy - hd, z: cz - hz },
    { x: cx + ht, y: cy - hd, z: cz - hz },
    { x: cx + hb, y: cy + hd, z: cz - hz },
    { x: cx - hb, y: cy + hd, z: cz - hz },
    { x: cx - ht, y: cy - hd, z: cz + hz },
    { x: cx + ht, y: cy - hd, z: cz + hz },
    { x: cx + hb, y: cy + hd, z: cz + hz },
    { x: cx - hb, y: cy + hd, z: cz + hz },
  ];
  const indices = [
    [4, 5, 6, 7],
    [3, 2, 1, 0],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [1, 2, 6, 5],
    [3, 0, 4, 7],
  ];
  return indices.map((q) => ({ pts: q.map((i) => v[i]), color }));
}

function buildDualSenseParts() {
  // Coordinates in controller body frame (+X Left, +Y Grips, +Z Up)
  const buildGrip = (sideSign) => {
    const sections = [
      { cx: sideSign * 0.66, cy: -0.02, cz: 0.03, rx: 0.21, ry: 0.17, rotX: 0.88, rotZ: -sideSign * 0.18 },
      { cx: sideSign * 0.72, cy: 0.16, cz: -0.04, rx: 0.185, ry: 0.155, rotX: 1.02, rotZ: -sideSign * 0.24 },
      { cx: sideSign * 0.77, cy: 0.36, cz: -0.13, rx: 0.155, ry: 0.135, rotX: 1.12, rotZ: -sideSign * 0.28 },
      { cx: sideSign * 0.82, cy: 0.56, cz: -0.22, rx: 0.125, ry: 0.115, rotX: 1.18, rotZ: -sideSign * 0.30 },
      { cx: sideSign * 0.85, cy: 0.70, cz: -0.29, rx: 0.088, ry: 0.082, rotX: 1.22, rotZ: -sideSign * 0.30 },
      { cx: sideSign * 0.86, cy: 0.75, cz: -0.315, rx: 0.042, ry: 0.040, rotX: 1.22, rotZ: -sideSign * 0.30 },
    ];
    return createSweptTubeFaces(sections, 14, '#e2e8f0');
  };

  const buildInnerGripTrim = (sideSign) => {
    const sections = [
      { cx: sideSign * 0.56, cy: 0.06, cz: 0.00, rx: 0.12, ry: 0.10, rotX: 0.95, rotZ: -sideSign * 0.20 },
      { cx: sideSign * 0.64, cy: 0.28, cz: -0.10, rx: 0.11, ry: 0.095, rotX: 1.10, rotZ: -sideSign * 0.26 },
      { cx: sideSign * 0.71, cy: 0.52, cz: -0.21, rx: 0.085, ry: 0.075, rotX: 1.18, rotZ: -sideSign * 0.29 },
      { cx: sideSign * 0.75, cy: 0.64, cz: -0.26, rx: 0.045, ry: 0.042, rotX: 1.20, rotZ: -sideSign * 0.30 },
    ];
    return createSweptTubeFaces(sections, 10, '#1e293b');
  };

  const chassis = [
    // Upper white central bridge & contoured lower dark charcoal underbelly
    ...createRoundedSlabFaces(0, -0.07, 0.045, 0.68, 0.36, 0.22, 0.07, 18, '#e2e8f0', 0, 0, 0, 0.78),
    ...createRoundedSlabFaces(0, -0.05, -0.065, 0.62, 0.33, 0.14, 0.05, 16, '#1e293b', 0, 0, 0, 0.78),
    // Left & Right rounded shoulder lobes (where D-pad and face buttons sit)
    ...createRoundedSlabFaces(0.62, -0.06, 0.04, 0.31, 0.31, 0.23, 0.075, 18, '#e2e8f0'),
    ...createRoundedSlabFaces(-0.62, -0.06, 0.04, 0.31, 0.31, 0.23, 0.075, 18, '#e2e8f0'),
    // Under-lobe dark charcoal shell
    ...createRoundedSlabFaces(0.60, -0.04, -0.065, 0.27, 0.27, 0.13, 0.05, 14, '#1e293b'),
    ...createRoundedSlabFaces(-0.60, -0.04, -0.065, 0.27, 0.27, 0.13, 0.05, 14, '#1e293b'),
    // Sculpted, curved, tapered DualSense grips & inner dark trim
    ...buildGrip(1),
    ...buildGrip(-1),
    ...buildInnerGripTrim(1),
    ...buildInnerGripTrim(-1),
    // Iconic DualSense black V-collar around thumbsticks & PS button
    ...createRoundedSlabFaces(0, 0.17, 0.135, 0.44, 0.15, 0.055, 0.02, 16, '#0f172a', 0, 0, 0, 0.8),
    ...createRoundedSlabFaces(0.32, 0.14, 0.135, 0.17, 0.14, 0.055, 0.02, 14, '#0f172a'),
    ...createRoundedSlabFaces(-0.32, 0.14, 0.135, 0.17, 0.14, 0.055, 0.02, 14, '#0f172a'),
    // Subtle dark speaker grille bar below touchpad
    ...createBoxFaces(0, 0.10, 0.165, 0.18, 0.026, 0.01, '#1e293b'),
    // USB-C Port bezel on nose (-Y)
    ...createBoxFaces(0, -0.422, 0.03, 0.11, 0.012, 0.038, '#0f172a'),
    // 3.5mm Headset Jack port ring on user-facing edge (+Y)
    ...createCylinderFaces(0, 0.31, 0.02, 0.032, 0.032, 0.02, 10, '#0f172a', Math.PI / 2, 0, 0),
  ];

  // Dynamic parts (each built in position except hinged triggers, sticks & D-pad rocker built at local pivot 0,0,0)
  return {
    chassis,
    lightbarL: createBoxFaces(0.295, -0.14, 0.168, 0.024, 0.31, 0.036, '#1e293b', 0, 0, 0.155),
    lightbarR: createBoxFaces(-0.295, -0.14, 0.168, 0.024, 0.31, 0.036, '#1e293b', 0, 0, -0.155),
    playerLed0: createBoxFaces(0.20, 0.03, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
    playerLed1: createBoxFaces(0.10, 0.03, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
    playerLed2: createBoxFaces(0.0, 0.03, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
    playerLed3: createBoxFaces(-0.10, 0.03, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
    playerLed4: createBoxFaces(-0.20, 0.03, 0.191, 0.044, 0.012, 0.008, '#1e293b'),
    muteLed: createBoxFaces(0, 0.255, 0.172, 0.068, 0.018, 0.014, '#1e293b'),
    touchpad: createTrapezoidFaces(0, -0.14, 0.168, 0.62, 0.52, 0.32, 0.04, '#0f172a'),
    psBtn: createCylinderFaces(0, 0.18, 0.172, 0.046, 0.046, 0.022, 12, '#64748b'),
    createBtn: createCylinderFaces(0.39, -0.21, 0.162, 0.024, 0.024, 0.024, 8, '#cbd5e1', 0, 0, 0.25),
    optionsBtn: createCylinderFaces(-0.39, -0.21, 0.162, 0.024, 0.024, 0.024, 8, '#cbd5e1', 0, 0, -0.25),

    // Face buttons
    tri: createCylinderFaces(-0.62, -0.16, 0.168, 0.042, 0.042, 0.032, 12, '#34d399'),
    cross: createCylinderFaces(-0.62, 0.04, 0.168, 0.042, 0.042, 0.032, 12, '#60a5fa'),
    square: createCylinderFaces(-0.52, -0.06, 0.168, 0.042, 0.042, 0.032, 12, '#c084fc'),
    circle: createCylinderFaces(-0.72, -0.06, 0.168, 0.042, 0.042, 0.032, 12, '#f87171'),

    // D-pad rocker (centered at 0,0,0 so the whole cross tilts together)
    dpadCenter: createBoxFaces(0, 0, 0, 0.072, 0.072, 0.026, '#cbd5e1'),
    dpadUp: createBoxFaces(0, -0.072, 0, 0.070, 0.072, 0.026, '#e2e8f0'),
    dpadDown: createBoxFaces(0, 0.072, 0, 0.070, 0.072, 0.026, '#e2e8f0'),
    dpadLeft: createBoxFaces(0.072, 0, 0, 0.072, 0.070, 0.026, '#e2e8f0'),
    dpadRight: createBoxFaces(-0.072, 0, 0, 0.072, 0.070, 0.026, '#e2e8f0'),

    // Bumpers L1 / R1 (curved slabs)
    l1: createRoundedSlabFaces(0.58, -0.39, 0.065, 0.16, 0.045, 0.068, 0.02, 12, '#1e293b', 0, 0, -0.08),
    r1: createRoundedSlabFaces(-0.58, -0.39, 0.065, 0.16, 0.045, 0.068, 0.02, 12, '#1e293b', 0, 0, 0.08),

    // Triggers L2 / R2 (contoured slabs centered below hinge at 0, -0.02, -0.055)
    l2: createRoundedSlabFaces(0, -0.02, -0.055, 0.135, 0.065, 0.11, 0.025, 12, '#0f172a'),
    r2: createRoundedSlabFaces(0, -0.02, -0.055, 0.135, 0.065, 0.11, 0.025, 12, '#0f172a'),

    // Thumbsticks (base at 0,0,0, stem + contoured cap extending along +Z)
    lStick: [
      ...createCylinderFaces(0, 0, 0.02, 0.095, 0.11, 0.03, 12, '#1e293b'),
      ...createCylinderFaces(0, 0, 0.055, 0.042, 0.048, 0.08, 10, '#334155'),
      ...createCylinderFaces(0, 0, 0.108, 0.118, 0.106, 0.038, 14, '#111827'),
    ],
    rStick: [
      ...createCylinderFaces(0, 0, 0.02, 0.095, 0.11, 0.03, 12, '#1e293b'),
      ...createCylinderFaces(0, 0, 0.055, 0.042, 0.048, 0.08, 10, '#334155'),
      ...createCylinderFaces(0, 0, 0.108, 0.118, 0.106, 0.038, 14, '#111827'),
    ],

    // Touchpad contact pucks (centered at 0,0,0)
    touch0: createCylinderFaces(0, 0, 0.008, 0.032, 0.036, 0.016, 12, '#38bdf8'),
    touch1: createCylinderFaces(0, 0, 0.008, 0.032, 0.036, 0.016, 12, '#f472b6'),

    // Plugged-in USB-C connector + cable extending from nose (-Y)
    usbPlug: [
      ...createBoxFaces(0, -0.445, 0.03, 0.11, 0.04, 0.045, '#94a3b8'),
      ...createBoxFaces(0, -0.525, 0.03, 0.13, 0.13, 0.06, '#1e293b'),
      ...createCylinderFaces(0, -0.715, 0.03, 0.025, 0.028, 0.28, 8, '#475569', Math.PI / 2, 0, 0),
    ],

    // Plugged-in 3.5mm jack + cable extending from bottom (+Y)
    headsetPlug: [
      ...createCylinderFaces(0, 0.325, 0.02, 0.024, 0.024, 0.025, 10, '#f59e0b', Math.PI / 2, 0, 0),
      ...createCylinderFaces(0, 0.395, 0.02, 0.042, 0.038, 0.12, 10, '#1e293b', Math.PI / 2, 0, 0),
      ...createCylinderFaces(0, 0.545, 0.02, 0.018, 0.020, 0.18, 8, '#334155', Math.PI / 2, 0, 0),
    ],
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
  const pushV = (x, y) => data.push(x, y, 0, 0, 0, 1, 1, 1, 1, 1.0);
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
  // Stride: 10 floats -> pos(3), normal(3), color(3), unlit(1)
  const data = [];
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
    const unlit = face.color === '#38bdf8' ? 1.0 : 0.0;

    for (let i = 1; i < pts.length - 1; i++) {
      const tri = [pts[0], pts[i], pts[i + 1]];
      for (const p of tri) {
        data.push(p.x, p.y, p.z, nx, ny, nz, r, g, b, unlit);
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
    data.push(x, y, z, 0, 0, 1, r, g, b, 1.0);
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
   * @param {number} [options.smoothing=0.65]
   * @param {Function} [options.onOrientationChange] Optional callback({ pitch, roll, yaw, accelTrust })
   */
  constructor({ canvas, bgCanvas = null, hudCanvas = null, smoothing = 0.65, onOrientationChange = null }) {
    if (!canvas) throw new Error('DualSenseOrientationVisualizer requires a canvas element');
    this.canvas = canvas;
    this.bgCanvas = bgCanvas;
    this.bgCtx = bgCanvas ? bgCanvas.getContext('2d') : null;
    this.hudCanvas = hudCanvas;
    this.hudCtx = hudCanvas ? hudCanvas.getContext('2d') : null;
    this.filter = new OrientationFilter({ smoothing });
    this.onOrientationChange = onOrientationChange;

    const gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true });
    if (!gl) throw new Error('WebGL not supported in this browser');
    this.gl = gl;

    this._initGL();

    this.camPos = { x: 0, y: 3.15, z: 1.85 };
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

    const histLen = 160;
    this.intensityBuffers = {
      audioLeft: new Float32Array(histLen),
      audioRight: new Float32Array(histLen),
      hapticLeft: new Float32Array(histLen),
      hapticRight: new Float32Array(histLen),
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
      uniform mat4 uProjView;
      uniform mat4 uModel;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vUnlit;
      void main() {
        gl_Position = uProjView * uModel * vec4(aPos, 1.0);
        gl_PointSize = 1.0;
        vNormal = mat3(uModel) * aNormal;
        vColor = aColor;
        vUnlit = aUnlit;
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
      void main() {
        float diff = max(dot(normalize(vNormal), normalize(uLightDir)), 0.0);
        float shade = mix(0.36 + 0.64 * diff, 1.0, vUnlit);
        vec3 baseCol = vColor * shade;
        vec3 hiCol = vec3(0.22, 0.74, 0.97);
        vec3 col = mix(baseCol, hiCol, uHighlight * 0.55);
        col = mix(col, uColorOverride.rgb, uColorOverride.a);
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
      return { buf, count: arr.length / 10 };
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
            1.0
          );
        }
      }
    }
    this._dotGridBuf = createBuf(new Float32Array(dotVerts));

    const parts = buildDualSenseParts();
    this.partBufs = {};
    for (const [key, faces] of Object.entries(parts)) {
      this.partBufs[key] = createBuf(buildDualSenseTriangleBuffer(faces));
    }
    this.floorBuf = createBuf(buildFloorLineBuffer());
    this.ringBufs = {
      thin: createBuf(buildRingBuffer(0.03)),
      med: createBuf(buildRingBuffer(0.065)),
      bold: createBuf(buildRingBuffer(0.11)),
    };
  }

  _bindBuffer(bufObj) {
    const gl = this.gl;
    const stride = 10 * 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, bufObj.buf);
    gl.enableVertexAttribArray(this.loc.aPos);
    gl.vertexAttribPointer(this.loc.aPos, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(this.loc.aNormal);
    gl.vertexAttribPointer(this.loc.aNormal, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(this.loc.aColor);
    gl.vertexAttribPointer(this.loc.aColor, 3, gl.FLOAT, false, stride, 6 * 4);
    gl.enableVertexAttribArray(this.loc.aUnlit);
    gl.vertexAttribPointer(this.loc.aUnlit, 1, gl.FLOAT, false, stride, 9 * 4);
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

    const histLen = 160;
    this.intensityBuffers = {
      audioLeft: new Float32Array(histLen),
      audioRight: new Float32Array(histLen),
      hapticLeft: new Float32Array(histLen),
      hapticRight: new Float32Array(histLen),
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

    // Touchpad multi-touch contacts (1920 x 1080 mapped onto touchpad slab)
    const touches = this.inputState.touches || [];
    const padZ = 0.19 - (btns.buttonPad ? 0.014 : 0);
    for (let i = 0; i < Math.min(2, touches.length); i++) {
      const t = touches[i];
      if (!t || !t.active) continue;
      const lx = (0.5 - Math.max(0, Math.min(1919, t.x)) / 1919) * 0.52;
      const ly = -0.12 + (Math.max(0, Math.min(1079, t.y)) / 1079 - 0.5) * 0.28;
      drawPart(`touch${i}`, mat4Translate(lx, ly, padZ), 0.35);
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

      // Sound waves: controller speaker OR end of 3.5mm headset jack
      if (fb.soundLevel > 0.02) {
        if (fb.audioTarget === 'headset') {
          drawWaves2D(0, 0.63, 0.02, fb.soundLevel, [0.45, 0.88, 1.0], 0.16, 1.35, 'thin');
        } else {
          drawWaves2D(0, 0.11, 0.19, fb.soundLevel, [0.45, 0.88, 1.0], 0.20, 1.35, 'thin');
        }
      }

      // Handle vibration waves (thicker/bolder for stronger intensity)
      drawWaves2D(0.78, 0.44, -0.16, fb.hapticLeft, [1.0, 0.72, 0.35], 0.22, 1.6);
      drawWaves2D(-0.78, 0.44, -0.16, fb.hapticRight, [1.0, 0.72, 0.35], 0.22, 1.6);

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

    this._pushIntensitySample();
    this._renderBackground(rect, dpr);
    this._renderHudDiagrams(rect, dpr, q, dtSec);

    this.rafId = requestAnimationFrame(this._renderFrame);
  }

  _pushIntensitySample() {
    const pushBuf = (buf, val) => {
      buf.copyWithin(0, 1);
      buf[buf.length - 1] = Math.max(0, Math.min(1, val || 0));
    };
    const fb = this.feedbackState;
    pushBuf(this.intensityBuffers.audioLeft, fb.soundLeft);
    pushBuf(this.intensityBuffers.audioRight, fb.soundRight);
    pushBuf(this.intensityBuffers.hapticLeft, fb.hapticLeft);
    pushBuf(this.intensityBuffers.hapticRight, fb.hapticRight);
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

    // Quadrant divider crosshairs
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, h);
    ctx.moveTo(0, cy);
    ctx.lineTo(w, cy);
    ctx.stroke();

    const drawQuadrant = (buf, dirX, dirY, strokeCol, fillCol) => {
      const n = buf.length;
      const maxAmp = (h * 0.5) - 6;
      const outerX = cx + dirX * cx;
      ctx.beginPath();
      ctx.moveTo(outerX, cy);
      for (let i = 0; i < n; i++) {
        // Newest sample at buf[n - 1] sits at center (cx); older samples scroll outward
        const age = n - 1 - i;
        const x = cx + dirX * (age / (n - 1)) * cx;
        const y = cy + dirY * buf[i] * maxAmp;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(cx, cy);
      ctx.closePath();
      ctx.fillStyle = fillCol;
      ctx.fill();

      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const age = n - 1 - i;
        const x = cx + dirX * (age / (n - 1)) * cx;
        const y = cy + dirY * buf[i] * maxAmp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    };

    // Audio in top quadrants (upward from center), Haptics in bottom quadrants (downward from center)
    // Left channels scroll left (-1), Right channels scroll right (+1)
    drawQuadrant(this.intensityBuffers.audioLeft, -1, -1, 'rgba(56, 189, 248, 0.75)', 'rgba(56, 189, 248, 0.18)');
    drawQuadrant(this.intensityBuffers.audioRight, 1, -1, 'rgba(56, 189, 248, 0.75)', 'rgba(56, 189, 248, 0.18)');
    drawQuadrant(this.intensityBuffers.hapticLeft, -1, 1, 'rgba(236, 72, 153, 0.75)', 'rgba(236, 72, 153, 0.18)');
    drawQuadrant(this.intensityBuffers.hapticRight, 1, 1, 'rgba(236, 72, 153, 0.75)', 'rgba(236, 72, 153, 0.18)');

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
