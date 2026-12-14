const WINDOW_SIZE = 120;
const RENDER_INTERVAL_MS = 200;

/**
 * Lightweight, zero-cost-when-off performance HUD for real-time bottleneck diagnosis.
 * Tracks rAF FPS/frame time, Long Animation Frames (LoAF), subsystem durations,
 * AudioContext latency, and JS heap usage (when exposed by Chromium).
 */
export class PerfHud {
  constructor({ toggleBtn = null } = {}) {
    this.enabled = false;
    this.toggleBtn = toggleBtn;
    this._metrics = new Map();
    this._rafId = null;
    this._lastRafTime = 0;
    this._lastRenderTime = 0;
    this._loafCount = 0;
    this._worstLoafMs = 0;
    this._loafObserver = null;
    this._audioContextGetter = null;
    this._queueDepthGetter = null;

    this._el = this._createOverlay();
    this._bodyEl = this._el.querySelector('.perf-hud-body');
    this._summaryEl = this._el.querySelector('.perf-hud-summary');

    if (this.toggleBtn) {
      this.toggleBtn.addEventListener('click', () => this.toggle());
    }
  }

  /**
   * Register optional getters for AudioContext latency and worker queue depths.
   * @param {{ getAudioContext?: () => AudioContext | null, getQueueDepths?: () => Record<string, number> }} hooks
   */
  setHooks({ getAudioContext, getQueueDepths } = {}) {
    if (getAudioContext) this._audioContextGetter = getAudioContext;
    if (getQueueDepths) this._queueDepthGetter = getQueueDepths;
  }

  toggle() {
    this.setEnabled(!this.enabled);
  }

  setEnabled(next) {
    if (this.enabled === next) return;
    this.enabled = next;
    this._el.hidden = !next;

    if (this.toggleBtn) {
      this.toggleBtn.classList.toggle('is-active', next);
      this.toggleBtn.setAttribute('aria-pressed', String(next));
    }

    if (next) {
      this.reset();
      this._startObservers();
      this._lastRafTime = performance.now();
      this._lastRenderTime = 0;
      const tick = (now) => {
        if (!this.enabled) return;
        const dt = now - this._lastRafTime;
        this._lastRafTime = now;
        if (dt > 0 && dt < 1000) {
          this.record('raf.frame', dt);
        }
        if (now - this._lastRenderTime >= RENDER_INTERVAL_MS) {
          this._lastRenderTime = now;
          this._render();
        }
        this._rafId = requestAnimationFrame(tick);
      };
      this._rafId = requestAnimationFrame(tick);
    } else {
      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
      this._stopObservers();
      this._clearUserTimingMeasures();
    }
  }

  _clearUserTimingMeasures() {
    if (typeof performance === 'undefined' || typeof performance.clearMeasures !== 'function') return;
    for (const name of this._metrics.keys()) {
      try {
        performance.clearMeasures(`perf:${name}`);
      } catch {
        // Ignore browser-specific User Timing restrictions
      }
    }
  }

  reset() {
    this._clearUserTimingMeasures();
    this._metrics.clear();
    this._loafCount = 0;
    this._worstLoafMs = 0;
    if (this.enabled) this._render();
  }

  /**
   * Measure a synchronous callback and record its duration under `name`.
   * Zero-allocation no-op when the HUD is disabled.
   * @template T
   * @param {string} name
   * @param {() => T} fn
   * @returns {T}
   */
  measure(name, fn) {
    if (!this.enabled) return fn();
    const start = performance.now();
    try {
      return fn();
    } finally {
      const duration = performance.now() - start;
      this.record(name, duration);
      const measureName = `perf:${name}`;
      try {
        performance.measure(measureName, { start, duration });
        performance.clearMeasures(measureName);
      } catch {
        // Ignore if User Timing API rejects options in older browsers
      }
    }
  }

  /**
   * Record a duration sample (in ms) for a named subsystem.
   * @param {string} name
   * @param {number} durationMs
   */
  record(name, durationMs) {
    if (!this.enabled) return;
    let bucket = this._metrics.get(name);
    if (!bucket) {
      bucket = {
        samples: new Float64Array(WINDOW_SIZE),
        index: 0,
        count: 0,
        totalCalls: 0,
        max: 0,
        lastCallTime: performance.now(),
        rateStartTime: performance.now(),
        rateCalls: 0,
        hz: 0,
      };
      this._metrics.set(name, bucket);
    }

    bucket.samples[bucket.index] = durationMs;
    bucket.index = (bucket.index + 1) % WINDOW_SIZE;
    if (bucket.count < WINDOW_SIZE) bucket.count++;
    bucket.totalCalls++;
    if (durationMs > bucket.max) bucket.max = durationMs;

    const now = performance.now();
    bucket.lastCallTime = now;
    bucket.rateCalls++;
    const rateElapsed = now - bucket.rateStartTime;
    if (rateElapsed >= 1000) {
      bucket.hz = (bucket.rateCalls * 1000) / rateElapsed;
      bucket.rateStartTime = now;
      bucket.rateCalls = 0;
    }
  }

  _startObservers() {
    if (typeof PerformanceObserver === 'undefined') return;
    const supported = PerformanceObserver.supportedEntryTypes || [];
    const entryType = supported.includes('long-animation-frame')
      ? 'long-animation-frame'
      : supported.includes('longtask')
        ? 'longtask'
        : null;
    if (!entryType) return;

    try {
      this._loafObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this._loafCount++;
          if (entry.duration > this._worstLoafMs) {
            this._worstLoafMs = entry.duration;
          }
        }
      });
      this._loafObserver.observe({ type: entryType, buffered: false });
    } catch {
      this._loafObserver = null;
    }
  }

  _stopObservers() {
    if (this._loafObserver) {
      this._loafObserver.disconnect();
      this._loafObserver = null;
    }
  }

  _getStats(bucket) {
    const n = bucket.count;
    if (n === 0) return { avg: 0, p95: 0, max: 0 };
    const arr = Array.from(bucket.samples.subarray(0, n));
    let sum = 0;
    for (let i = 0; i < n; i++) sum += arr[i];
    arr.sort((a, b) => a - b);
    const p95 = arr[Math.min(n - 1, Math.floor(n * 0.95))];
    return { avg: sum / n, p95, max: bucket.max };
  }

  _severityClass(ms, isFrameDelta = false) {
    if (isFrameDelta) {
      if (ms > 20) return 'perf-bad';
      if (ms > 17.5) return 'perf-warn';
      return 'perf-ok';
    }
    if (ms >= 8) return 'perf-bad';
    if (ms >= 3) return 'perf-warn';
    return 'perf-ok';
  }

  _render() {
    const rafBucket = this._metrics.get('raf.frame');
    const rafStats = rafBucket ? this._getStats(rafBucket) : { avg: 0, p95: 0, max: 0 };
    const fps = rafStats.avg > 0 ? 1000 / rafStats.avg : 0;

    const summaryParts = [
      `<span class="${this._severityClass(rafStats.avg, true)}">${fps.toFixed(0)} FPS (${rafStats.avg.toFixed(1)} ms)</span>`,
      `<span>Stalls &gt;50ms: <b class="${this._loafCount > 0 ? 'perf-warn' : 'perf-ok'}">${this._loafCount}</b>${this._worstLoafMs > 0 ? ` (max ${this._worstLoafMs.toFixed(0)}ms)` : ''}</span>`,
    ];

    const audioCtx = this._audioContextGetter ? this._audioContextGetter() : null;
    if (audioCtx && audioCtx.state === 'running') {
      const baseMs = (audioCtx.baseLatency || 0) * 1000;
      const outMs = (audioCtx.outputLatency || 0) * 1000;
      summaryParts.push(`<span>Audio lat: ${(baseMs + outMs).toFixed(1)}ms</span>`);
    }

    const mem = /** @type {any} */ (performance).memory;
    if (mem && mem.usedJSHeapSize) {
      const mb = mem.usedJSHeapSize / (1024 * 1024);
      summaryParts.push(`<span>Heap: ${mb.toFixed(1)} MB</span>`);
    }

    this._summaryEl.innerHTML = summaryParts.join('');

    const rows = [];
    const now = performance.now();
    for (const [name, bucket] of this._metrics.entries()) {
      if (name === 'raf.frame') continue;
      const s = this._getStats(bucket);
      const stale = now - bucket.lastCallTime > 2000;
      const hzLabel = bucket.hz > 0 ? `${bucket.hz.toFixed(0)}/s` : `${bucket.count}`;
      rows.push({
        name,
        avg: s.avg,
        p95: s.p95,
        max: s.max,
        hzLabel,
        stale,
      });
    }

    rows.sort((a, b) => b.p95 - a.p95);

    let html = `
      <table class="perf-hud-table">
        <thead>
          <tr>
            <th>Subsystem</th>
            <th>Avg</th>
            <th>P95</th>
            <th>Max</th>
            <th>Rate</th>
          </tr>
        </thead>
        <tbody>
    `;

    if (rows.length === 0) {
      html += `<tr><td colspan="5" class="perf-muted">Waiting for activity…</td></tr>`;
    } else {
      for (const r of rows) {
        html += `
          <tr class="${r.stale ? 'perf-stale' : ''}">
            <td class="perf-name">${r.name}</td>
            <td class="${this._severityClass(r.avg)}">${r.avg.toFixed(2)}</td>
            <td class="${this._severityClass(r.p95)}">${r.p95.toFixed(2)}</td>
            <td class="${this._severityClass(r.max)}">${r.max.toFixed(2)}</td>
            <td class="perf-muted">${r.hzLabel}</td>
          </tr>
        `;
      }
    }

    html += `</tbody></table>`;

    const queues = this._queueDepthGetter ? this._queueDepthGetter() : null;
    if (queues) {
      const qBadges = Object.entries(queues)
        .map(([k, v]) => `<span class="perf-q-item ${v >= 6 ? 'perf-bad' : v >= 3 ? 'perf-warn' : ''}">${k}: <b>${v}</b></span>`)
        .join('');
      html += `<div class="perf-hud-queues"><span class="perf-muted">Worker queue:</span> ${qBadges}</div>`;
    }

    this._bodyEl.innerHTML = html;
  }

  _createOverlay() {
    const el = document.createElement('aside');
    el.id = 'perf-hud';
    el.className = 'perf-hud';
    el.hidden = true;
    el.setAttribute('aria-label', 'Performance HUD');
    el.innerHTML = `
      <div class="perf-hud-header">
        <span class="perf-hud-title">⚡ Perf HUD <small>(ms)</small></span>
        <div class="perf-hud-actions">
          <button type="button" class="perf-hud-btn" data-action="reset" title="Reset peak/min counters">Reset</button>
          <button type="button" class="perf-hud-btn" data-action="close" title="Close Perf HUD">✕</button>
        </div>
      </div>
      <div class="perf-hud-summary"></div>
      <div class="perf-hud-body"></div>
    `;

    el.querySelector('[data-action="reset"]').addEventListener('click', () => this.reset());
    el.querySelector('[data-action="close"]').addEventListener('click', () => this.setEnabled(false));

    document.body.appendChild(el);
    return el;
  }
}
