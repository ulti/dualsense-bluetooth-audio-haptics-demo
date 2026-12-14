/**
 * On-demand browser model downloader & Cache Storage manager for large optional F0 models.
 * Supports single-file models (FCPE) and multi-part chunked models (RMVPE) with live
 * byte progress, AbortSignal cancellation, and persistent local caching.
 */

const CACHE_NAME = 'dualsense-optional-models-v1';

export const OPTIONAL_F0_MODELS = {
  fcpe: {
    id: 'fcpe',
    name: 'FCPE',
    sizeBytes: 21742062,
    sizeLabel: '20.7 MB',
    license: 'MIT (CNChTu/FCPE)',
    description:
      'Fast Context-based Pitch Estimation (Conformer). High-accuracy vocal and instrument pitch tracking with fast real-time inference on both GPU and CPU.',
    urls: ['./model/fcpe.onnx'],
    cacheKey: 'https://local-model-cache.invalid/fcpe/v1/fcpe.onnx',
    preferWebGpu: true,
  },
  rmvpe: {
    id: 'rmvpe',
    name: 'RMVPE',
    sizeBytes: 90855794,
    sizeLabel: '86.6 MB',
    license: 'Apache-2.0 (Dream-High/RMVPE) + MIT weights (RVC)',
    description:
      'Robust Model for Vocal Pitch Estimation in Polyphonic Music. Trained specifically to isolate lead vocal and melody pitch inside dense full-band mixes. Uses WebGPU when available (falls back to CPU WASM).',
    urls: [
      './model/rmvpe.onnx.part0',
      './model/rmvpe.onnx.part1',
      './model/rmvpe.onnx.part2',
    ],
    cacheKey: 'https://local-model-cache.invalid/rmvpe/v1/rmvpe.onnx',
    preferWebGpu: true,
  },
};
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hasCacheStorage() {
  return typeof caches !== 'undefined' && typeof caches.open === 'function';
}

/**
 * Check whether an optional model is already downloaded in local browser Cache Storage.
 * @param {string} modelId
 * @returns {Promise<boolean>}
 */
export async function isModelCached(modelId) {
  const info = OPTIONAL_F0_MODELS[modelId];
  if (!info || !hasCacheStorage()) return false;
  try {
    const cache = await caches.open(CACHE_NAME);
    const match = await cache.match(info.cacheKey);
    return Boolean(match);
  } catch {
    return false;
  }
}

/**
 * Read a previously cached optional model as an ArrayBuffer (or null if not cached).
 * @param {string} modelId
 * @returns {Promise<ArrayBuffer | null>}
 */
export async function getCachedModelBuffer(modelId) {
  const info = OPTIONAL_F0_MODELS[modelId];
  if (!info || !hasCacheStorage()) return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const match = await cache.match(info.cacheKey);
    if (!match) return null;
    return await match.arrayBuffer();
  } catch {
    return null;
  }
}

/** @type {Map<string, { promise: Promise<ArrayBuffer>, listeners: Set<(info: { loaded: number, total: number, percent: number }) => void> }>} */
const inFlightDownloads = new Map();

/**
 * Download an optional model (single or multi-part) with live progress and save it to Cache Storage.
 * Deduplicates concurrent downloads of the same modelId and validates against HTML/truncated responses.
 * @param {string} modelId
 * @param {{ onProgress?: (info: { loaded: number, total: number, percent: number }) => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<ArrayBuffer>}
 */
export async function downloadAndCacheModel(modelId, opts = {}) {
  const info = OPTIONAL_F0_MODELS[modelId];
  if (!info) throw new Error(`Unknown optional model: ${modelId}`);

  const { onProgress, signal } = opts;

  const existing = inFlightDownloads.get(modelId);
  if (existing) {
    if (onProgress) existing.listeners.add(onProgress);
    try {
      return await existing.promise;
    } finally {
      if (onProgress) existing.listeners.delete(onProgress);
    }
  }

  const listeners = new Set();
  if (onProgress) listeners.add(onProgress);
  const emitProgress = (payload) => {
    for (const cb of listeners) {
      try { cb(payload); } catch {}
    }
  };

  const downloadPromise = (async () => {
    const totalExpected = info.sizeBytes;
    const chunks = [];
    let loaded = 0;

    for (const url of info.urls) {
      const res = await fetch(url, { signal });
      if (!res.ok) {
        throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html') || contentType.includes('text/plain') || contentType.includes('application/json')) {
        throw new Error(`Unexpected response content-type "${contentType}" for ${url}`);
      }
      const declaredLenHeader = res.headers.get('content-length');
      const declaredLen = declaredLenHeader ? Number(declaredLenHeader) : NaN;
      let partLoaded = 0;

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        let completed = false;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              completed = true;
              break;
            }
            if (value && value.byteLength > 0) {
              chunks.push(value);
              partLoaded += value.byteLength;
              loaded += value.byteLength;
              emitProgress({
                loaded,
                total: Math.max(totalExpected, loaded),
                percent: Math.min(100, (loaded / Math.max(totalExpected, loaded)) * 100),
              });
            }
          }
        } finally {
          if (!completed) {
            try { await reader.cancel(); } catch {}
          }
          try { reader.releaseLock(); } catch {}
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        chunks.push(buf);
        partLoaded = buf.byteLength;
        loaded += buf.byteLength;
        emitProgress({
          loaded,
          total: Math.max(totalExpected, loaded),
          percent: Math.min(100, (loaded / Math.max(totalExpected, loaded)) * 100),
        });
      }

      if (partLoaded <= 0 || (Number.isFinite(declaredLen) && declaredLen > 0 && partLoaded < declaredLen)) {
        throw new Error(`Truncated model payload for ${url} (${partLoaded} bytes)`);
      }
    }

    if (signal?.aborted) {
      throw new DOMException('Model download aborted', 'AbortError');
    }
    if (loaded <= 0 || (totalExpected > 0 && loaded < Math.floor(totalExpected * 0.9))) {
      throw new Error(`Incomplete model download for ${modelId} (${loaded} / ${totalExpected} bytes)`);
    }

    const combined = new Uint8Array(loaded);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      combined.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    // Release chunk references before Cache Storage write to halve peak RAM (~86 MB for RMVPE)
    chunks.length = 0;

    if (signal?.aborted) {
      throw new DOMException('Model download aborted', 'AbortError');
    }

    if (hasCacheStorage()) {
      try {
        const cache = await caches.open(CACHE_NAME);
        const response = new Response(combined.buffer, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(combined.byteLength),
          },
        });
        await cache.put(info.cacheKey, response);
      } catch (err) {
        console.warn(`[ModelCache] Failed to cache ${modelId} in Cache Storage:`, err);
      }
    }

    return combined.buffer;
  })();

  inFlightDownloads.set(modelId, { promise: downloadPromise, listeners });
  try {
    return await downloadPromise;
  } finally {
    inFlightDownloads.delete(modelId);
  }
}

/**
 * Remove a cached optional model from browser Cache Storage.
 * @param {string} modelId
 */
export async function clearCachedModel(modelId) {
  const info = OPTIONAL_F0_MODELS[modelId];
  if (!info || !hasCacheStorage()) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(info.cacheKey);
  } catch {}
}
