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

/**
 * Download an optional model (single or multi-part) with live progress and save it to Cache Storage.
 * @param {string} modelId
 * @param {{ onProgress?: (info: { loaded: number, total: number, percent: number }) => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<ArrayBuffer>}
 */
export async function downloadAndCacheModel(modelId, opts = {}) {
  const info = OPTIONAL_F0_MODELS[modelId];
  if (!info) throw new Error(`Unknown optional model: ${modelId}`);

  const { onProgress, signal } = opts;
  const totalExpected = info.sizeBytes;
  const chunks = [];
  let loaded = 0;

  for (const url of info.urls) {
    const res = await fetch(url, { signal });
    if (!res.ok) {
      throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          loaded += value.byteLength;
          if (onProgress) {
            onProgress({
              loaded,
              total: Math.max(totalExpected, loaded),
              percent: Math.min(100, (loaded / Math.max(totalExpected, loaded)) * 100),
            });
          }
        }
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      chunks.push(buf);
      loaded += buf.byteLength;
      if (onProgress) {
        onProgress({
          loaded,
          total: Math.max(totalExpected, loaded),
          percent: Math.min(100, (loaded / Math.max(totalExpected, loaded)) * 100),
        });
      }
    }
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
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
