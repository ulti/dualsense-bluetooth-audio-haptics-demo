if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
}
if (typeof globalThis.document === 'undefined' && typeof OffscreenCanvas !== 'undefined') {
  globalThis.document = {
    createElement: (tag) => (tag === 'canvas' ? new OffscreenCanvas(1, 1) : {}),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    currentScript: null,
  };
}

let beatDetector = null;
let detectorReadyPromise = null;
let modeSwitchQueue = Promise.resolve();

self.onmessage = async (e) => {
  const { action } = e.data;

  if (action === 'init') {
    const { sampleRate, enabled, mode, liveZeroModelUrl } = e.data;
    detectorReadyPromise = import('./beat-detector.js')
      .then(({ BeatDetector }) => {
        beatDetector = new BeatDetector({
          sampleRate,
          enabled: enabled ?? true,
          mode: mode || 'live-zero',
          liveZeroModelUrl,
          onDrumOnset: (event) => {
            self.postMessage({ type: 'drum-onset', event });
          },
          onBeatTick: (event) => {
            self.postMessage({ type: 'beat-tick', event });
          },
          onStatus: (status) => {
            self.postMessage({ type: 'beat-status', status });
          },
        });
      })
      .catch((err) => {
        console.error('[beat-worker] Failed to initialize BeatDetector:', err);
        detectorReadyPromise = null;
      });
    await detectorReadyPromise;
    return;
  }

  if (action === 'process-audio') {
    try {
      if (beatDetector) {
        const { samples, currentTime } = e.data;
        beatDetector.processAudio(samples, currentTime);
      }
    } catch (err) {
      console.error('[beat-worker] processAudio error:', err);
    } finally {
      self.postMessage({ type: 'audio-ack' });
    }
    return;
  }

  if (action === 'reset') {
    if (beatDetector) {
      beatDetector.reset();
    }
    return;
  }

  if (action === 'set-enabled') {
    if (detectorReadyPromise) {
      try { await detectorReadyPromise; } catch {}
    }
    if (beatDetector && typeof e.data.enabled === 'boolean') {
      beatDetector.enabled = e.data.enabled;
      if (!e.data.enabled) beatDetector.reset();
    }
    return;
  }

  if (action === 'set-mode') {
    const targetMode = e.data.mode;
    modeSwitchQueue = modeSwitchQueue
      .then(async () => {
        if (detectorReadyPromise) {
          try { await detectorReadyPromise; } catch {}
        }
        if (beatDetector && targetMode) {
          await beatDetector.setMode(targetMode);
        }
      })
      .catch((err) => {
        console.error('[beat-worker] setMode error:', err);
      });
    await modeSwitchQueue;
  }
};
