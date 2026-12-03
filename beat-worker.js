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

self.onmessage = async (e) => {
  const { action } = e.data;

  if (action === 'init') {
    const { sampleRate, enabled, mode, tcnModelUrl, logmelModelUrl } = e.data;
    detectorReadyPromise = import('./beat-detector.js').then(({ BeatDetector }) => {
      beatDetector = new BeatDetector({
        sampleRate,
        enabled: enabled ?? true,
        mode: mode || 'superflux',
        tcnModelUrl,
        logmelModelUrl,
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
    });
    await detectorReadyPromise;
    return;
  }

  if (action === 'process-audio') {
    if (beatDetector) {
      const { samples, currentTime } = e.data;
      beatDetector.processAudio(samples, currentTime);
    }
    self.postMessage({ type: 'audio-ack' });
    return;
  }

  if (action === 'reset') {
    if (beatDetector) {
      beatDetector.reset();
    }
    return;
  }

  if (action === 'set-enabled') {
    if (detectorReadyPromise) await detectorReadyPromise;
    if (beatDetector && typeof e.data.enabled === 'boolean') {
      beatDetector.enabled = e.data.enabled;
      if (!e.data.enabled) beatDetector.reset();
    }
    return;
  }

  if (action === 'set-mode') {
    if (detectorReadyPromise) await detectorReadyPromise;
    if (beatDetector && e.data.mode) {
      await beatDetector.setMode(e.data.mode);
    }
  }
};
