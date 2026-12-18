/**
 * BirdNET dedicated Web Worker — owns ORT initialisation, model loading,
 * audio resampling, streaming-window assembly, and inference.
 *
 * The main thread sends PCM chunks and receives inference results.
 * ORT runs DIRECTLY inside this Worker (no nested proxy Worker).
 * The Worker and loaded session survive across recordings.
 *
 * Message protocol:
 *
 * Main → Worker:
 *   {type:'init', ortScriptUrl, wasmPaths, modelUrl, labelsUrl,
 *    offlineDbName, offlineDbVersion, offlineAudioStore, offlineModelKey,
 *    offlineModelExpectedBytes, cacheName}
 *   {type:'start-run', runId, options:{windowSec,strideSec,maxQueueSize,topNPerWindow,captureFirstWindow}}
 *   {type:'feed-pcm', samples:Float32Array, sampleRate, runId, source:'buffer'|'live'}  [Transferable]
 *   {type:'stop-run', runId}
 *   {type:'flush', runId}
 *
 * Worker → Main:
 *   {type:'init-progress', message}
 *   {type:'model-ready', loadInfo}
 *   {type:'model-error', error}
 *   {type:'window-result', topN, windowInfo, runId, diagnostics}
 *   {type:'window-dropped', windowInfo, runId}
 *   {type:'window-error', error, windowInfo, runId}
 *   {type:'first-window-capture', samples:Float32Array, windowInfo, runId,
 *     sourceAccounting:{preModelSamples,preModelChunks,totalSamples}}  [Transferable]
 *   {type:'run-stopped', runId}
 *   {type:'status', message}
 */
"use strict";

// =====================================================================
// Configuration — set by the 'init' message from the main thread
// =====================================================================
let CONFIG = {
  SAMPLE_RATE: 32000,
  CHUNK_LENGTH_SEC: 3,
  TOP_N: 20,
};

// =====================================================================
// State
// =====================================================================
let ortLoaded = false;
let session = null;
let labelRows = [];
let isModelLoaded = false;
let loadInfo = null;

// Per-run streaming state
let currentRunId = null;
let runBuffer = new Float32Array(0);
let runBufferSampleRate = null;
let runQueue = [];
let runProcessing = false;
let runStopped = true;
let runWindowIndex = 0;
let runOptions = {};
let captureFirstWindow = false;

// Per-run diagnostic counters
let diagChunksReceived = 0;      // total PCM chunks received for this run
let diagSamplesReceived = 0;     // total PCM samples received
let diagBufferChunks = 0;        // chunks with source='buffer' (pre-model)
let diagBufferSamples = 0;       // samples with source='buffer'
let diagLiveChunks = 0;          // chunks with source='live'
let diagLiveSamples = 0;         // samples with source='live'
let diagWindowsQueued = 0;       // windows enqueued
let diagWindowsProcessed = 0;    // windows that completed inference
let diagWindowsDropped = 0;      // windows dropped by backpressure
let diagInferenceResults = 0;    // results returned to main thread

// =====================================================================
// CSV label parsing — same logic as birdnet-inference.js
// =====================================================================
function parseCsvLine(line, delimiter) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (char === delimiter && !inQuotes) {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

function parseLabelsCsv(csvText) {
  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length === 0) return [];
  const header = parseCsvLine(lines[0], ";");
  const idxCol = header.indexOf("idx");
  const idCol = header.indexOf("id");
  const sciCol = header.indexOf("sci_name");
  const comCol = header.indexOf("com_name");
  const classCol = header.indexOf("class");
  const orderCol = header.indexOf("order");

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = parseCsvLine(lines[i], ";");
    rows.push({
      rowPosition: rows.length,
      csvIdx: idxCol >= 0 ? parseInt(cols[idxCol], 10) : NaN,
      id: idCol >= 0 ? (cols[idCol] || "").trim() : "",
      sci: sciCol >= 0 ? (cols[sciCol] || "").trim() : "",
      com: comCol >= 0 ? (cols[comCol] || "").trim() : "",
      cls: classCol >= 0 ? (cols[classCol] || "").trim() : "",
      order: orderCol >= 0 ? (cols[orderCol] || "").trim() : "",
    });
  }
  return rows;
}

function verifyLabelOrdering(rows) {
  let mismatches = 0;
  for (let i = 0; i < rows.length; i++) {
    if (!Number.isNaN(rows[i].csvIdx) && rows[i].csvIdx !== i) mismatches++;
  }
  return mismatches;
}

// =====================================================================
// IndexedDB model retrieval — same logic as birdnet-inference.js
// (indexedDB is available in Web Workers)
// =====================================================================
let offlineDbConfig = {};

function getOfflineBirdnetModelBlob() {
  if (typeof indexedDB === "undefined" || typeof Blob === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let db = null;
    let finished = false;
    const finish = (blob, _reason) => {
      if (finished) return;
      finished = true;
      const valid = blob instanceof Blob &&
        blob.size === offlineDbConfig.expectedBytes;
      if (db) db.close();
      resolve(valid ? blob : null);
    };
    const request = indexedDB.open(
      offlineDbConfig.dbName,
      offlineDbConfig.dbVersion
    );
    request.onerror = () => finish(null, "open-error");
    request.onupgradeneeded = () => {
      request.transaction.abort();
      finish(null, "database-upgrade-needed");
    };
    request.onsuccess = () => {
      db = request.result;
      if (!db.objectStoreNames.contains(offlineDbConfig.audioStore)) {
        finish(null, "audio-store-missing");
        return;
      }
      const getRequest = db.transaction(offlineDbConfig.audioStore, "readonly")
        .objectStore(offlineDbConfig.audioStore)
        .get(offlineDbConfig.modelKey);
      getRequest.onsuccess = () => finish(getRequest.result || null, "read-complete");
      getRequest.onerror = () => finish(null, "read-error");
    };
  });
}

// =====================================================================
// Cache Storage helper — same logic as birdnet-inference.js
// (Cache API is available in Web Workers)
// =====================================================================
let cacheName = "birdnet-v3-model-cache-v1";

async function fetchWithCache(url) {
  if (typeof caches === "undefined") {
    return { response: await fetch(url), fromCache: false };
  }
  try {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(url);
    if (cached) {
      return { response: cached, fromCache: true };
    }
    const response = await fetch(url);
    if (response.ok) {
      cache.put(url, response.clone()).catch(() => {});
    }
    return { response, fromCache: false };
  } catch (_err) {
    return { response: await fetch(url), fromCache: false };
  }
}

// =====================================================================
// Lanczos-3 resampler — high-quality audio resampling for Worker context.
// OfflineAudioContext is not available in Web Workers (Exposed=Window
// only), so we implement a Lanczos windowed-sinc resampler that provides
// equivalent anti-aliased conversion quality for BirdNET's 48kHz→32kHz
// (and any other ratio) without OfflineAudioContext.
// =====================================================================
function resampleLanczos3(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  if (!input.length) return new Float32Array(0);

  const ratio = toRate / fromRate;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const output = new Float32Array(outLen);

  const a = 3; // Lanczos-3 (high quality, 6-sample kernel for upsampling)
  // For downsampling, stretch the kernel to include anti-aliasing
  const filterScale = Math.min(1.0, ratio);
  const support = a / filterScale; // kernel half-width in input samples

  for (let i = 0; i < outLen; i++) {
    const center = i / ratio; // position in input
    const lo = Math.max(0, Math.floor(center - support) + 1);
    const hi = Math.min(input.length - 1, Math.floor(center + support));

    let sum = 0;
    let wsum = 0;

    for (let j = lo; j <= hi; j++) {
      const x = (center - j) * filterScale;
      let w;
      if (Math.abs(x) < 1e-7) {
        w = 1.0;
      } else if (Math.abs(x) >= a) {
        continue;
      } else {
        const px = Math.PI * x;
        // Lanczos kernel: sinc(x) * sinc(x/a)
        // = (a * sin(px) * sin(px/a)) / (px * px)
        w = a * Math.sin(px) * Math.sin(px / a) / (px * px);
      }
      sum += input[j] * w;
      wsum += w;
    }
    // Normalise to handle edge samples cleanly and preserve unity gain
    output[i] = wsum !== 0 ? sum / wsum : 0;
  }
  return output;
}

// =====================================================================
// Top-N extraction — same logic as birdnet-inference.js
// =====================================================================
function findPredictionTensor(outputs, labelCount) {
  const entries = Object.entries(outputs);
  const byLabelCount = entries.find(
    ([, t]) => t.dims && t.dims.length === 2 && t.dims[1] === labelCount
  );
  if (byLabelCount) return byLabelCount[1];
  return entries[0][1];
}

function getTopN(confidence, rows, n) {
  n = n || CONFIG.TOP_N;
  const indices = Array.from({ length: rows.length }, (_, i) => i);
  indices.sort((a, b) => confidence[b] - confidence[a]);
  return indices.slice(0, n).map((idx, rank) => ({
    rank: rank + 1,
    idx,
    id: rows[idx].id,
    sci: rows[idx].sci,
    com: rows[idx].com,
    confidence: confidence[idx],
  }));
}

// =====================================================================
// Single-window inference — same logic as BirdNetInference.runSingleWindow
// =====================================================================
async function runSingleWindow(samples32kMono, topN) {
  const chunkSamples = Math.floor(CONFIG.CHUNK_LENGTH_SEC * CONFIG.SAMPLE_RATE);
  const input = new Float32Array(chunkSamples);
  const toCopy = Math.min(chunkSamples, samples32kMono.length);
  if (toCopy > 0) {
    input.set(samples32kMono.subarray(0, toCopy));
  }
  const tensor = new self.ort.Tensor("float32", input, [1, chunkSamples]);
  const results = await session.run({ input: tensor });
  const predTensor = findPredictionTensor(results, labelRows.length);
  const predictions = predTensor.data;

  const confidence = new Float32Array(labelRows.length);
  for (let c = 0; c < labelRows.length; c++) confidence[c] = predictions[c];

  return getTopN(confidence, labelRows, topN || CONFIG.TOP_N);
}

// =====================================================================
// Streaming window assembly + inference queue
// (Same logic as ContinuousBirdNetProcessor but runs inside the Worker)
// =====================================================================
function resetRunState(runId, options) {
  currentRunId = runId;
  runBuffer = new Float32Array(0);
  runBufferSampleRate = null;
  runQueue = [];
  runProcessing = false;
  runStopped = false;
  runWindowIndex = 0;
  runOptions = options || {};
  captureFirstWindow = !!options.captureFirstWindow;

  // Reset diagnostic counters
  diagChunksReceived = 0;
  diagSamplesReceived = 0;
  diagBufferChunks = 0;
  diagBufferSamples = 0;
  diagLiveChunks = 0;
  diagLiveSamples = 0;
  diagWindowsQueued = 0;
  diagWindowsProcessed = 0;
  diagWindowsDropped = 0;
  diagInferenceResults = 0;
}

function feedPcm(samples, sampleRate, runId, source) {
  if (runStopped || runId !== currentRunId) return;
  if (!samples || !samples.length) return;

  // Diagnostic tracking
  diagChunksReceived++;
  diagSamplesReceived += samples.length;
  if (source === 'buffer') {
    diagBufferChunks++;
    diagBufferSamples += samples.length;
  } else {
    diagLiveChunks++;
    diagLiveSamples += samples.length;
  }

  if (runBufferSampleRate === null) {
    runBufferSampleRate = sampleRate;
  } else if (sampleRate !== runBufferSampleRate) {
    console.warn("[birdnet-worker] sample rate changed mid-stream (" +
      runBufferSampleRate + " -> " + sampleRate + "); resetting buffer.");
    runBuffer = new Float32Array(0);
    runBufferSampleRate = sampleRate;
  }

  const merged = new Float32Array(runBuffer.length + samples.length);
  merged.set(runBuffer, 0);
  merged.set(samples, runBuffer.length);
  runBuffer = merged;

  const windowSec = runOptions.windowSec || 3;
  const strideSec = runOptions.strideSec || windowSec;
  const windowSamples = Math.floor(windowSec * runBufferSampleRate);
  const strideSamples = Math.floor(strideSec * runBufferSampleRate);

  while (runBuffer.length >= windowSamples) {
    const windowData = runBuffer.slice(0, windowSamples);
    runBuffer = runBuffer.slice(strideSamples);
    enqueueWindow(windowData, runBufferSampleRate);
  }
}

function enqueueWindow(samples, sampleRate) {
  if (runStopped) return;
  const windowSec = runOptions.windowSec || 3;
  const strideSec = runOptions.strideSec || windowSec;
  const windowInfo = {
    windowIndex: runWindowIndex++,
    sampleRate,
    numSamples: samples.length,
    windowDurationSec: samples.length / sampleRate,
    windowStrideSec: strideSec,
    windowStartSec: (runWindowIndex - 1) * strideSec,
    windowEndSec: (runWindowIndex - 1) * strideSec + windowSec,
    queuedAt: Date.now(),
  };

  diagWindowsQueued++;

  const maxQueueSize = runOptions.maxQueueSize || 2;
  if (runQueue.length >= maxQueueSize) {
    const dropped = runQueue.shift();
    diagWindowsDropped++;
    self.postMessage({
      type: "window-dropped",
      windowInfo: dropped.windowInfo,
      runId: currentRunId,
    });
  }

  runQueue.push({ samples, windowInfo });
  processQueue();
}

async function processQueue() {
  if (runProcessing) return;
  runProcessing = true;
  try {
    while (runQueue.length > 0 && !runStopped) {
      const { samples, windowInfo } = runQueue.shift();
      const inferenceStart = performance.now();
      try {
        // First-window capture diagnostic
        if (windowInfo.windowIndex === 0 && captureFirstWindow) {
          const samplesCopy = new Float32Array(samples);
          self.postMessage({
            type: "first-window-capture",
            samples: samplesCopy,
            windowInfo,
            runId: currentRunId,
            sourceAccounting: {
              preModelSamples: diagBufferSamples,
              preModelChunks: diagBufferChunks,
              totalSamples: samplesCopy.length,
            },
          }, [samplesCopy.buffer]);
          captureFirstWindow = false; // fire once only
        }

        const resampled = resampleLanczos3(samples, windowInfo.sampleRate, CONFIG.SAMPLE_RATE);
        const topN = await runSingleWindow(resampled, runOptions.topNPerWindow || 5);
        diagWindowsProcessed++;
        const inferenceEnd = performance.now();

        if (!runStopped && currentRunId !== null) {
          diagInferenceResults++;
          self.postMessage({
            type: "window-result",
            topN,
            windowInfo,
            runId: currentRunId,
            diagnostics: {
              windowIndex: windowInfo.windowIndex,
              inferenceMs: inferenceEnd - inferenceStart,
              queueDepthBefore: runQueue.length,
              chunksReceivedSoFar: diagChunksReceived,
              samplesReceivedSoFar: diagSamplesReceived,
              windowsProcessedSoFar: diagWindowsProcessed,
              windowsDroppedSoFar: diagWindowsDropped,
            },
          });
        }
      } catch (err) {
        console.error("[birdnet-worker] window inference failed:", err);
        self.postMessage({
          type: "window-error",
          error: err && err.message ? err.message : String(err),
          windowInfo,
          runId: currentRunId,
        });
      }
    }
  } finally {
    runProcessing = false;
  }
}

function flushRun(runId) {
  if (runStopped || runId !== currentRunId) return;
  if (runBuffer.length > 0 && runBufferSampleRate) {
    enqueueWindow(runBuffer, runBufferSampleRate);
    runBuffer = new Float32Array(0);
  }
}

function stopRun(runId) {
  if (runId !== currentRunId) return;
  runStopped = true;
  runQueue = [];
  runBuffer = new Float32Array(0);
  self.postMessage({
    type: "run-stopped",
    runId,
    diagnostics: {
      chunksReceived: diagChunksReceived,
      samplesReceived: diagSamplesReceived,
      bufferChunks: diagBufferChunks,
      bufferSamples: diagBufferSamples,
      liveChunks: diagLiveChunks,
      liveSamples: diagLiveSamples,
      windowsQueued: diagWindowsQueued,
      windowsProcessed: diagWindowsProcessed,
      windowsDropped: diagWindowsDropped,
      inferenceResults: diagInferenceResults,
    },
  });
}

// =====================================================================
// Initialisation — load ORT + model + labels
// =====================================================================
async function init(msg) {
  const tStart = performance.now();
  try {
    // ---- 1. Load ONNX Runtime Web inside this Worker ----
    self.postMessage({ type: "init-progress", message: "Loading ONNX Runtime Web…" });
    const ortUrl = msg.ortScriptUrl || "models/onnxruntime/ort.min.js";
    importScripts(ortUrl);
    if (typeof self.ort === "undefined") {
      throw new Error("ONNX Runtime did not load — self.ort is undefined after importScripts.");
    }
    // Configure WASM paths — do NOT set proxy=true (we ARE the Worker)
    if (self.ort.env && self.ort.env.wasm) {
      self.ort.env.wasm.wasmPaths = msg.wasmPaths ||
        "https://anramb.github.io/BirdGame/models/onnxruntime/";
      // Explicitly disable proxy inside the Worker — ORT runs directly here
      self.ort.env.wasm.proxy = false;
    }
    ortLoaded = true;
    console.log("[birdnet-worker] ORT loaded:", self.ort.env.versions);

    // ---- 2. Store offline DB config ----
    offlineDbConfig = {
      dbName: msg.offlineDbName || "ChirpCoachOffline",
      dbVersion: msg.offlineDbVersion || 1,
      audioStore: msg.offlineAudioStore || "audioFiles",
      modelKey: msg.offlineModelKey ||
        "__birdnet__/acoustic-v3-preview3.1-global-11k-fp16-pruned.onnx",
      expectedBytes: msg.offlineModelExpectedBytes || 71528628,
    };
    cacheName = msg.cacheName || "birdnet-v3-model-cache-v1";

    // ---- 3. Load model data ----
    self.postMessage({ type: "init-progress", message: "Checking for cached BirdNET V3 model…" });
    const modelUrl = msg.modelUrl ||
      "models/BirdNET+_V3.0-preview3.1_Global_11K_FP16_pruned.onnx";
    const labelsUrl = msg.labelsUrl ||
      "models/BirdNET+_V3.0-preview3.1_Global_11K_Labels.csv";

    let modelBuffer;
    let modelFromOffline = false;

    // Try IndexedDB first
    const offlineBlob = await getOfflineBirdnetModelBlob();
    if (offlineBlob) {
      self.postMessage({ type: "init-progress", message: "Loading BirdNET V3 model from offline storage…" });
      console.log("[birdnet-worker] using validated IndexedDB model Blob", { bytes: offlineBlob.size });
      modelBuffer = await offlineBlob.arrayBuffer();
      modelFromOffline = true;
    } else {
      // Fallback to Cache Storage / network
      self.postMessage({ type: "init-progress", message: "Downloading BirdNET V3 model…" });
      const modelResult = await fetchWithCache(modelUrl);
      if (!modelResult.response.ok) {
        throw new Error("BirdNET model fetch failed: HTTP " + modelResult.response.status);
      }
      modelBuffer = await modelResult.response.arrayBuffer();
      console.log("[birdnet-worker] model fetched", {
        bytes: modelBuffer.byteLength,
        fromCache: modelResult.fromCache,
      });
    }

    // ---- 4. Load labels ----
    self.postMessage({ type: "init-progress", message: "Loading BirdNET V3 labels…" });
    const labelsResult = await fetchWithCache(labelsUrl);
    if (!labelsResult.response.ok) {
      throw new Error("BirdNET labels fetch failed: HTTP " + labelsResult.response.status);
    }
    const labelsText = await labelsResult.response.text();
    labelRows = parseLabelsCsv(labelsText);
    if (!labelRows.length) {
      throw new Error("BirdNET labels CSV parsed to zero rows.");
    }
    const mismatches = verifyLabelOrdering(labelRows);
    if (mismatches > 0) {
      console.warn("[birdnet-worker] " + mismatches + " label row(s) have idx mismatch.");
    }
    console.log("[birdnet-worker] labels loaded:", { rows: labelRows.length });

    // ---- 5. Create ONNX inference session ----
    self.postMessage({ type: "init-progress", message: "Initializing ONNX Runtime session…" });
    const sessionStart = performance.now();
    session = await self.ort.InferenceSession.create(
      new Uint8Array(modelBuffer),
      { executionProviders: ["wasm"] }
    );
    const sessionMs = performance.now() - sessionStart;
    console.log("[birdnet-worker] InferenceSession.create() complete", {
      durationMs: sessionMs,
      modelBytes: modelBuffer.byteLength,
    });

    isModelLoaded = true;
    const totalMs = performance.now() - tStart;
    loadInfo = {
      loadMs: totalMs,
      sessionCreateMs: sessionMs,
      labelCount: labelRows.length,
      modelBytes: modelBuffer.byteLength,
      modelFromOffline,
    };

    self.postMessage({ type: "model-ready", loadInfo, labelRows });
    console.log("[birdnet-worker] model ready", loadInfo);
  } catch (err) {
    console.error("[birdnet-worker] init error:", err);
    self.postMessage({
      type: "model-error",
      error: err && err.message ? err.message : String(err),
    });
  }
}

// =====================================================================
// Full-recording inference — for one-shot identify() path.
// Receives already-decoded mono PCM at its native sample rate, resamples,
// runs multi-chunk inference (same aggregation as runInference in
// birdnet-inference.js), and returns topN + meta.
// =====================================================================
async function runFullInference(msg) {
  if (!isModelLoaded) {
    self.postMessage({
      type: "identify-error",
      error: "Model not loaded.",
      requestId: msg.requestId,
    });
    return;
  }
  try {
    const tStart = performance.now();
    const samples = msg.samples;
    const sourceSR = msg.sampleRate;
    const topNCount = (msg.options && msg.options.topN) || CONFIG.TOP_N;

    // Resample to 32kHz
    const resampled = resampleLanczos3(samples, sourceSR, CONFIG.SAMPLE_RATE);

    // Plan chunks
    const chunkSamples = Math.floor(CONFIG.CHUNK_LENGTH_SEC * CONFIG.SAMPLE_RATE);
    const hopSamples = chunkSamples; // no overlap
    const starts = [];
    for (let s = 0; s < resampled.length; s += hopSamples) {
      starts.push(s);
      if (s + chunkSamples >= resampled.length) break;
    }

    // Run inference with max-aggregation across chunks
    const maxConfidence = new Float32Array(labelRows.length).fill(-Infinity);
    for (let i = 0; i < starts.length; i++) {
      const input = new Float32Array(chunkSamples);
      const startSample = starts[i];
      const available = Math.max(0, resampled.length - startSample);
      const toCopy = Math.min(chunkSamples, available);
      if (toCopy > 0) {
        input.set(resampled.subarray(startSample, startSample + toCopy));
      }
      const tensor = new self.ort.Tensor("float32", input, [1, chunkSamples]);
      const results = await session.run({ input: tensor });
      const predTensor = findPredictionTensor(results, labelRows.length);
      const predictions = predTensor.data;
      for (let c = 0; c < labelRows.length; c++) {
        if (predictions[c] > maxConfidence[c]) maxConfidence[c] = predictions[c];
      }
    }
    const durationMs = performance.now() - tStart;
    const topN = getTopN(maxConfidence, labelRows, topNCount);
    const audioDurationSec = samples.length / sourceSR;

    self.postMessage({
      type: "identify-result",
      requestId: msg.requestId,
      topN,
      meta: {
        originalSampleRate: sourceSR,
        originalChannels: 1,
        audioDurationSec,
        targetSampleRate: CONFIG.SAMPLE_RATE,
        chunkLengthSec: CONFIG.CHUNK_LENGTH_SEC,
        overlapSec: 0,
        numChunks: starts.length,
        decodeMs: 0,
        inferenceMs: durationMs,
      },
    });
  } catch (err) {
    self.postMessage({
      type: "identify-error",
      error: err && err.message ? err.message : String(err),
      requestId: msg.requestId,
    });
  }
}

// =====================================================================
// Message handler
// =====================================================================
self.onmessage = function (e) {
  const msg = e.data;
  switch (msg.type) {
    case "init":
      init(msg);
      break;

    case "start-run":
      if (!isModelLoaded) {
        self.postMessage({
          type: "window-error",
          error: "Model not loaded — cannot start run.",
          windowInfo: null,
          runId: msg.runId,
        });
        return;
      }
      resetRunState(msg.runId, msg.options || {});
      break;

    case "feed-pcm":
      if (!isModelLoaded) return;
      feedPcm(msg.samples, msg.sampleRate, msg.runId, msg.source || "live");
      break;

    case "stop-run":
      stopRun(msg.runId);
      break;

    case "flush":
      flushRun(msg.runId);
      break;

    case "run-full-inference":
      runFullInference(msg);
      break;

    default:
      console.warn("[birdnet-worker] unknown message type:", msg.type);
  }
};
