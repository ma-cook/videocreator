'use strict';

/**
 * videoGenerationService (Electron main process).
 *
 * Submits text+image -> video generation jobs to a remote provider and polls
 * them until completion. Three adapters are implemented:
 *
 *  - Replicate: POST https://api.replicate.com/v1/predictions
 *      Auth:      `Authorization: Token <key>`
 *      Model id:  from settings (version hash or `owner/name`), passed either
 *                 as `version` (hash) or `model` (`owner/name`).
 *      Image:     local files are inlined as base64 data URIs (Replicate
 *                 accepts data URIs for image inputs); http(s)/data: URLs are
 *                 passed through untouched.
 *
 *  - fal.ai:    fal.run queue API
 *      Submit:    POST https://queue.fal.run/<model-id>
 *      Poll:      GET  https://queue.fal.run/<model-id>/requests/<request_id>/status
 *      Response:  GET  https://queue.fal.run/<model-id>/requests/<request_id>
 *      Auth:      `Authorization: Key <key>`
 *
 *  - NVIDIA NIM: POST https://ai.api.nvidia.com/v1/genai/nvidia/<model>
 *      Auth:      `Authorization: Bearer <key>`
 *      Body:      {prompt, duration, fps: 32, mode: 'inference'} plus
 *                 {image: <data-uri>} for image-to-video requests; the frame
 *                 rate is fixed at 32 (NVIDIA_FPS constant below).
 *      Poll:      GET https://ai.api.nvidia.com/v1/genai/nvidia/<model>
 *                 (or the responseUrl captured at submit time). A response
 *                 without a job id is treated as a synchronous result.
 *
 *  (openrouter is text-only in this build — videoGenerationService rejects it;
 *   see the settingsService provider list.)
 *
 * PROMPT POLICY: the user's prompt is forwarded to the provider VERBATIM.
 * This service never filters, trims into a rewrite, or "safety-wraps" the
 * prompt — model choice is the user's responsibility (see Settings page).
 *
 * Public API:
 *   submitGeneration({prompt, imagePath, durationSeconds, provider, model})
 *       -> { jobId, status, ... }   (status: queued|running|done|error)
 *   pollGeneration(jobId)
 *       -> { jobId, status, output?, error? }
 *
 * Keys are read through settingsService.getProviderKey() and never logged.
 */

const fs = require('fs');
const settingsService = require('./settingsService');

const REPLICATE_API_BASE = 'https://api.replicate.com/v1';
const FAL_QUEUE_BASE = 'https://queue.fal.run';
const NVIDIA_API_BASE = 'https://ai.api.nvidia.com/v1/genai';

/** NVIDIA NIM video generation endpoints expect a fixed frame rate. */
const NVIDIA_FPS = 32;

/** Canonical status vocabulary shared with the job queue. */
const STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  DONE: 'done',
  ERROR: 'error'
});

const MIN_DURATION_SECONDS = 3;
const MAX_DURATION_SECONDS = 20;
const DEFAULT_DURATION_SECONDS = 5;

const REQUEST_TIMEOUT_MS = 30 * 1000;

/**
 * In-memory context for jobs submitted by this process, keyed by provider
 * job id. Polling needs provider + model (fal reconstructs URLs from them);
 * the durable job record lives in the job queue, not here.
 * @type {Map<string, {provider: string, model: string, statusUrl?: string, responseUrl?: string}>}
 */
const pendingJobs = new Map();

/**
 * Clamp a requested duration into the supported 3-20 second window.
 * Non-numeric / out-of-range input falls back to the nearest valid value.
 * @param {*} value
 * @returns {number}
 */
function clampDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return DEFAULT_DURATION_SECONDS;
  }
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, Math.round(n)));
}

/**
 * Perform a JSON HTTP request and parse the response.
 * @param {string} url
 * @param {import('http').RequestOptions & {body?: string}} options
 * @returns {Promise<{status: number, ok: boolean, body: any, text: string}>}
 */
async function requestJson(url, options) {
  const { body, ...rest } = options;
  const response = await fetch(url, {
    ...rest,
    headers: { 'Content-Type': 'application/json', ...(rest.headers || {}) },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, ok: response.ok, body: parsed, text };
}

/**
 * Fail with a readable error when the provider answered non-2xx.
 * @returns {{status: number, body: any}} never throws on 2xx
 */
function assertOk(result, provider, what) {
  if (!result.ok) {
    const snippet = (result.text || '').slice(0, 300);
    throw new Error(
      `${provider} ${what} failed (HTTP ${result.status}): ${snippet || 'no response body'}`
    );
  }
  return result;
}

/**
 * Resolve the model id for a request: the explicit argument wins, otherwise
 * fall back to the model stored for that provider in settings.
 * @returns {string}
 */
function resolveModel(provider, model) {
  const explicit = typeof model === 'string' ? model.trim() : '';
  const stored = provider ? settingsService.getProviderConfig(provider).model : '';
  const id = explicit || stored;
  if (!id) {
    throw new Error(
      `No model configured for provider "${provider}". Set a model id on the Settings page.`
    );
  }
  return id;
}

/**
 * Turn imagePath into something providers accept: http(s)/data: URLs pass
 * through; a local file is inlined as a base64 data URI.
 * @param {string} imagePath
 * @returns {string} url or data URI
 */
function toImageUrl(imagePath) {
  if (/^(https?:|data:)/i.test(imagePath)) {
    return imagePath;
  }
  let buffer;
  try {
    buffer = fs.readFileSync(imagePath);
  } catch (err) {
    throw new Error(`Cannot read image file "${imagePath}": ${err.message}`);
  }
  const ext = (imagePath.split('.').pop() || 'png').toLowerCase();
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  return `data:image/${mime};base64,${buffer.toString('base64')}`;
}

/**
 * Map a provider-native status string onto the canonical vocabulary.
 * Replicate and fal.ai have documented vocabularies; NVIDIA NIM responses are
 * mapped through the same generic branch (ok/completed -> done, error/failed
 * -> error, everything else -> running).
 * @param {string} raw
 * @param {'replicate'|'falai'|'nvidia'} provider ('nvidia' maps through the
 *        generic branch below)
 * @returns {string} queued|running|done|error
 */
function normalizeStatus(raw, provider) {
  const s = String(raw || '').toLowerCase();
  if (provider === 'replicate') {
    if (s === 'starting') return STATUS.QUEUED;
    if (s === 'processing') return STATUS.RUNNING;
    if (s === 'succeeded') return STATUS.DONE;
    if (s === 'failed' || s === 'canceled') return STATUS.ERROR;
    return STATUS.RUNNING;
  }
  // fal.ai queue statuses; the same branch covers NVIDIA NIM statuses.
  if (s === 'in_queue') return STATUS.QUEUED;
  if (s === 'in_progress') return STATUS.RUNNING;
  if (s === 'completed' || s === 'ok') return STATUS.DONE;
  if (s === 'error' || s === 'failed') return STATUS.ERROR;
  return STATUS.RUNNING;
}

/**
 * Extract a single output URL from a provider payload.
 * @param {*} output
 * @returns {string|undefined}
 */
function extractOutput(output) {
  if (typeof output === 'string' && output) return output;
  if (Array.isArray(output)) {
    const first = output.find((item) => typeof item === 'string' && item);
    return first || undefined;
  }
  return undefined;
}

/**
 * Replicate error message lives at payload.error.
 * @returns {string|undefined}
 */
function extractError(payload) {
  if (payload && typeof payload.error === 'string' && payload.error) {
    return payload.error;
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * Replicate adapter
 * ------------------------------------------------------------------ */

/**
 * @param {{prompt: string, imagePath?: string, durationSeconds: number, model: string}} req
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function submitReplicate(req) {
  const key = settingsService.getProviderKey('replicate');
  if (!key) {
    throw new Error('No Replicate API key configured. Add one on the Settings page.');
  }

  // Replicate accepts a version hash via `version`; `owner/name` via `model`.
  const isVersionHash = /^[0-9a-f]{40}$/i.test(req.model);
  /** @type {Record<string, *>} */
  const payload = isVersionHash
    ? { version: req.model, input: {} }
    : { model: req.model, input: {} };

  // Prompt is passed through VERBATIM — never filtered or rewritten.
  payload.input.prompt = req.prompt;
  payload.input.duration = req.durationSeconds;
  if (req.imagePath) {
    payload.input.image = toImageUrl(req.imagePath);
  }

  const result = assertOk(
    await requestJson(`${REPLICATE_API_BASE}/predictions`, {
      method: 'POST',
      headers: { Authorization: `Token ${key}` },
      body: JSON.stringify(payload)
    }),
    'replicate',
    'submit'
  );

  const prediction = result.body || {};
  if (!prediction.id) {
    throw new Error('Replicate submit response did not include a prediction id.');
  }
  return {
    jobId: prediction.id,
    status: normalizeStatus(prediction.status, 'replicate'),
    output: extractOutput(prediction.output),
    error: extractError(prediction)
  };
}

/**
 * @param {string} jobId prediction id
 * @param {{model?: string}} ctx
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function pollReplicate(jobId, ctx) {
  const key = settingsService.getProviderKey('replicate');
  const result = assertOk(
    await requestJson(`${REPLICATE_API_BASE}/predictions/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: { Authorization: `Token ${key}` }
    }),
    'replicate',
    'poll'
  );
  const prediction = result.body || {};
  void ctx; // Replicate URLs are derived from the prediction id alone.
  return {
    jobId,
    status: normalizeStatus(prediction.status, 'replicate'),
    output: extractOutput(prediction.output),
    error: extractError(prediction)
  };
}

/* ------------------------------------------------------------------ *
 * fal.ai adapter (queue API)
 * ------------------------------------------------------------------ */

/**
 * @param {{prompt: string, imagePath?: string, durationSeconds: number, model: string}} req
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function submitFal(req) {
  const key = settingsService.getProviderKey('falai');
  if (!key) {
    throw new Error('No fal.ai API key configured. Add one on the Settings page.');
  }

  /** @type {Record<string, *>} */
  const input = {
    // Prompt is passed through VERBATIM — never filtered or rewritten.
    prompt: req.prompt,
    duration: req.durationSeconds
  };
  if (req.imagePath) {
    input.image_url = toImageUrl(req.imagePath);
  }

  const result = assertOk(
    await requestJson(`${FAL_QUEUE_BASE}/${req.model}`, {
      method: 'POST',
      headers: { Authorization: `Key ${key}` },
      body: JSON.stringify(input)
    }),
    'falai',
    'submit'
  );

  const body = result.body || {};
  if (body.request_id) {
    return {
      jobId: body.request_id,
      status: normalizeStatus(body.status, 'falai'),
      output: extractOutput(body.output || body.video && body.video.url),
      error: extractError(body)
    };
  }
  // Synchronous fallback: some endpoints answer with the result directly.
  const syncOutput = extractOutput(body.output || body.video && body.video.url);
  if (syncOutput) {
    return {
      jobId: `falsync-${Date.now()}`,
      status: STATUS.DONE,
      output: syncOutput,
      error: undefined
    };
  }
  throw new Error('fal.ai submit response contained neither request_id nor output.');
}

/**
 * @param {string} jobId request_id
 * @param {{model: string, statusUrl?: string, responseUrl?: string}} ctx
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function pollFal(jobId, ctx) {
  const key = settingsService.getProviderKey('falai');
  const model = ctx.model;
  const statusUrl = ctx.statusUrl || `${FAL_QUEUE_BASE}/${model}/requests/${encodeURIComponent(jobId)}/status`;
  const responseUrl = ctx.responseUrl || `${FAL_QUEUE_BASE}/${model}/requests/${encodeURIComponent(jobId)}`;

  const result = assertOk(
    await requestJson(statusUrl, {
      method: 'GET',
      headers: { Authorization: `Key ${key}` }
    }),
    'falai',
    'poll'
  );
  const body = result.body || {};
  const status = normalizeStatus(body.status, 'falai');

  if (status !== STATUS.DONE) {
    return { jobId, status, error: extractError(body) };
  }

  // Completed: fetch the queued response for the actual output URL.
  const finalResult = await requestJson(responseUrl, {
    method: 'GET',
    headers: { Authorization: `Key ${key}` }
  });
  const finalBody = finalResult.ok ? finalResult.body || {} : {};
  return {
    jobId,
    status,
    output: extractOutput(finalBody.output || finalBody.video && finalBody.video.url),
    error: extractError(finalBody) || (finalResult.ok ? undefined : `HTTP ${finalResult.status} fetching fal.ai result`)
  };
}

/* ------------------------------------------------------------------ *
 * NVIDIA NIM adapter (ai.api.nvidia.com)
 * ------------------------------------------------------------------ */

/**
 * @param {{prompt: string, imagePath?: string, durationSeconds: number, model: string}} req
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function submitNvidia(req) {
  const key = settingsService.getProviderKey('nvidia');
  if (!key) {
    throw new Error('No NVIDIA API key configured. Add one on the Settings page.');
  }

  /** @type {Record<string, *>} */
  const payload = {
    // Prompt is passed through VERBATIM — never filtered or rewritten.
    prompt: req.prompt,
    duration: req.durationSeconds,
    fps: NVIDIA_FPS,
    mode: 'inference'
  };
  if (req.imagePath) {
    payload.image = toImageUrl(req.imagePath);
  }

  const result = assertOk(
    await requestJson(`${NVIDIA_API_BASE}/nvidia/${req.model}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    }),
    'nvidia',
    'submit'
  );

  const body = result.body || {};
  if (body.id) {
    return {
      jobId: body.id,
      status: normalizeStatus(body.status, 'nvidia'),
      output: extractOutput(body.output || body.video && body.video.url),
      error: extractError(body)
    };
  }
  // No job id: the NIM endpoint answered synchronously with the result.
  return {
    jobId: `nvsync-${Date.now()}`,
    status: STATUS.DONE,
    output: extractOutput(body.output || body.video && body.video.url),
    error: extractError(body)
  };
}

/**
 * @param {string} jobId request id
 * @param {{model: string, responseUrl?: string}} ctx
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 */
async function pollNvidia(jobId, ctx) {
  const key = settingsService.getProviderKey('nvidia');
  const url = ctx.responseUrl || `${NVIDIA_API_BASE}/nvidia/${ctx.model}`;

  const result = assertOk(
    await requestJson(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` }
    }),
    'nvidia',
    'poll'
  );
  const body = result.body || {};
  const status = normalizeStatus(body.status, 'nvidia');

  if (status !== STATUS.DONE) {
    return { jobId, status, error: extractError(body) };
  }

  return {
    jobId,
    status,
    output: extractOutput(body.output || body.video && body.video.url),
    error: extractError(body)
  };
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

/**
 * Submit a generation request to the given provider.
 * @param {{
 *   prompt: string,
 *   imagePath?: string|null,
 *   durationSeconds?: number,
 *   provider?: string,
 *   model?: string
 * }} request
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 * @throws {TypeError} on invalid arguments; Error on provider/HTTP failures
 */
async function submitGeneration(request) {
  if (!request || typeof request !== 'object') {
    throw new TypeError('submitGeneration expects a request object');
  }
  if (typeof request.prompt !== 'string' || request.prompt.length === 0) {
    throw new TypeError('prompt is required and must be a non-empty string');
  }

  const provider = request.provider
    ? request.provider
    : settingsService.getActiveProvider();

  const imagePath =
    typeof request.imagePath === 'string' && request.imagePath.length > 0
      ? request.imagePath
      : undefined;

  const durationSeconds = clampDuration(request.durationSeconds);
  const model = resolveModel(provider, request.model);

  /** @type {{prompt: string, imagePath?: string, durationSeconds: number, model: string}} */
  const normalized = { prompt: request.prompt, imagePath, durationSeconds, model };

  let result;
  if (provider === 'replicate') {
    result = await submitReplicate(normalized);
  } else if (provider === 'falai') {
    result = await submitFal(normalized);
  } else if (provider === 'nvidia') {
    result = await submitNvidia(normalized);
  } else {
    throw new Error(
      `Provider "${provider}" does not support direct video generation in this build. ` +
        'Use replicate, falai or nvidia (openrouter is text-only).'
    );
  }

  if (result.status !== STATUS.DONE) {
    pendingJobs.set(result.jobId, {
      provider,
      model,
      statusUrl: undefined,
      responseUrl: undefined
    });
  }
  return result;
}

/**
 * Poll a previously submitted job.
 * @param {string} jobId
 * @returns {Promise<{jobId: string, status: string, output?: string, error?: string}>}
 * @throws {TypeError} when jobId is missing; Error for unknown jobs / HTTP failures
 */
async function pollGeneration(jobId) {
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new TypeError('pollGeneration expects a jobId string');
  }

  // Synchronous fal responses are already final — nothing to poll.
  if (jobId.startsWith('falsync-')) {
    throw new Error(`Job ${jobId} is already complete; re-read it from the job list instead.`);
  }

  // Synchronous NVIDIA NIM responses are already final — nothing to poll.
  if (jobId.startsWith('nvsync-')) {
    throw new Error(`Job ${jobId} is already complete; re-read it from the job list instead.`);
  }

  const ctx = pendingJobs.get(jobId);
  if (!ctx) {
    throw new Error(
      `Unknown jobId "${jobId}" — the app was likely restarted since submission. ` +
        'Re-open the job from the persisted job history or submit a new job.'
    );
  }

  if (ctx.provider === 'replicate') {
    return pollReplicate(jobId, ctx);
  }
  if (ctx.provider === 'nvidia') {
    return pollNvidia(jobId, ctx);
  }
  return pollFal(jobId, ctx);
}

module.exports = {
  submitGeneration,
  pollGeneration,
  clampDuration,
  STATUS,
  MIN_DURATION_SECONDS,
  MAX_DURATION_SECONDS
};
