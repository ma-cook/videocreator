'use strict';

/**
 * ipcHandlers (Electron main process).
 *
 * Registers every ipcMain.handle channel the renderer can invoke through the
 * contextBridge (electron/preload.js). One place owns the channel names, the
 * argument shapes, and the serialization boundary.
 *
 * Channel -> implementation:
 *   'settings:get'        -> settingsService.loadSettings()
 *   'settings:set-key'    -> settingsService.setProviderKey(provider, key)
 *   'generation:submit'   -> jobQueueService.enqueueJob + videoGenerationService.submitGeneration
 *   'generation:poll'     -> videoGenerationService.pollGeneration(jobId)
 *   'jobs:list'           -> jobQueueService.listJobs()
 *   'models:list'         -> modelCatalog.listModelsForProvider(provider)
 *
 * Finished provider outputs are downloaded and ffmpeg-normalized into a local
 * MP4 (see ffmpegService) before the job record is persisted; on any failure
 * the provider URL / downloaded source is kept so the result is never lost.
 *
 * SECURITY CONTRACT:
 *  - This module runs only in the main process. Every value returned across
 *    the IPC boundary is JSON-safe: settings are returned masked (no raw API
 *    keys) and job records contain no secrets.
 *  - Errors thrown by the services are serialized by Electron into an
 *    Error with `message` only; renderer code reads `err.message`.
 */

const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const settingsService = require('./services/settingsService');
const jobQueueService = require('./services/jobQueueService');
const videoGenerationService = require('./services/videoGenerationService');
const ffmpegService = require('./services/ffmpegService');

/** @type {boolean} guard so registerIpcHandlers() is idempotent */
let registered = false;

/**
 * Normalize the payload the renderer sends to 'settings:set-key'.
 * Accepts ({provider, key}) — the shape preload.js passes through.
 * @param {*} payload
 * @returns {{provider: string, key: string|null}}
 */
function parseSetKeyPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const provider = typeof body.provider === 'string' ? body.provider : undefined;
  let key = body.key;
  if (key === undefined) {
    key = null; // missing key clears the stored key
  }
  if (key !== null && typeof key !== 'string') {
    throw new TypeError('settings:set-key expects a string key (or null to clear)');
  }
  return { provider, key };
}

/**
 * Normalize the payload the renderer sends to 'generation:submit'.
 * Accepts ({prompt, imagePath, durationSeconds, provider?, model?}).
 * @param {*} payload
 * @returns {{prompt: *, imagePath: (string|undefined), durationSeconds: *, provider: *, model: *}}
 */
function parseSubmitPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  return {
    prompt: body.prompt,
    imagePath: typeof body.imagePath === 'string' && body.imagePath.length > 0
      ? body.imagePath
      : undefined,
    durationSeconds: body.durationSeconds,
    provider: body.provider,
    model: body.model
  };
}

/** Directory (under userData) holding downloaded sources + normalized MP4s. */
const VIDEOS_DIRNAME = 'videos';

/** Longest single provider-output download before the fetch is aborted. */
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * @param {*} value
 * @returns {boolean} true when value is an http(s) URL string
 */
function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * File extension for a downloaded provider video, derived from its
 * content-type header ('.bin' when unknown — never guessed from the URL).
 * @param {string|undefined} contentType
 * @returns {string}
 */
function extensionForContentType(contentType) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'video/mp4' || mime === 'video/x-m4v') {
    return '.mp4';
  }
  if (mime === 'video/webm') {
    return '.webm';
  }
  if (mime === 'video/quicktime') {
    return '.mov';
  }
  return '.bin';
}

/**
 * Download a provider-produced video URL into <userData>/videos/, next to the
 * normalized renders. The file persists as a playback fallback when the
 * subsequent ffmpeg normalization fails.
 * @param {string} url
 * @param {string} jobId used only for a stable filename
 * @returns {Promise<string>} absolute local path of the downloaded source
 */
async function downloadProviderVideo(url, jobId) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`video download failed (HTTP ${response.status})`);
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType && !/^(video\/|application\/octet-stream)/i.test(contentType)) {
    throw new Error(`provider returned "${contentType}" instead of a video`);
  }
  const safeId = String(jobId || 'job').replace(/[^\w.-]+/g, '_');
  const dir = path.join(app.getPath('userData'), VIDEOS_DIRNAME);
  await fs.promises.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${safeId}-source${extensionForContentType(contentType)}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  await fs.promises.writeFile(target, buffer);
  return target;
}

/**
 * Convert a provider output URL into a local, ffmpeg-normalized MP4 and return
 * the outputPath to persist. Non-URL outputs pass through untouched; when the
 * download or encode fails the original value (or the downloaded source file)
 * is returned instead, so the provider's result is never lost to the renderer.
 * @param {{jobId: string, output?: string}|null} result provider submit/poll result
 * @param {number} [durationSeconds] requested clip length (falls back to the
 *   ffmpegService default of 5s when unknown)
 * @returns {Promise<string|undefined>} outputPath for the durable job record
 */
async function normalizeProviderOutput(result, durationSeconds) {
  const output = result ? result.output : undefined;
  if (!isHttpUrl(output)) {
    return output;
  }
  let sourceFile = null;
  try {
    sourceFile = await downloadProviderVideo(output, result.jobId);
    const normalizedPath = await ffmpegService.normalizeVideo(
      sourceFile,
      path.join(app.getPath('userData'), VIDEOS_DIRNAME),
      { durationSeconds }
    );
    await fs.promises.rm(sourceFile, { force: true });
    return normalizedPath;
  } catch (err) {
    console.error(
      `[ipcHandlers] normalization failed for job ${result.jobId}; keeping ` +
        `${sourceFile || output} (${err && err.message ? err.message : err})`
    );
    return sourceFile || output;
  }
}

/**
 * 'generation:submit'.
 *
 * Order of operations (per jobQueueService's contract): submit to the provider
 * FIRST so the durable job record can be enqueued under the provider's real
 * job id — that is the id the renderer later passes to 'generation:poll', and
 * videoGenerationService.pollGeneration() resolves it against that same id.
 *
 * A failure is still recorded durably (status 'error') so the job history
 * shows what happened; the error is then re-thrown to the renderer.
 *
 * @param {*} event unused ipc event
 * @param {*} payload {prompt, imagePath?, durationSeconds?, provider?, model?}
 * @returns {Promise<object>} the stored job record
 */
async function handleGenerationSubmit(_event, payload) {
  const request = parseSubmitPayload(payload);

  // Resolved inside the try; left undefined if resolution itself fails
  // (enqueueJob's asString() fallbacks accept undefined for both).
  let provider;
  let model;

  try {
    // Resolve provider/model exactly as videoGenerationService would, so the
    // durable record is self-describing even when the renderer omitted them.
    provider = request.provider || settingsService.getActiveProvider();
    model = request.model || settingsService.getProviderConfig(provider).model;

    /** @type {{prompt: *, imagePath: (string|undefined), durationSeconds: *, provider: string, model: string}} */
    const normalized = { ...request, provider, model };

    const submission = await videoGenerationService.submitGeneration(normalized);

    // Synchronous providers deliver the video URL here — normalize it exactly
    // like the poll path so outputPath is always a local playable file.
    const outputPath = await normalizeProviderOutput(submission, request.durationSeconds);

    return jobQueueService.enqueueJob({
      jobId: submission.jobId,
      prompt: request.prompt,
      imagePath: request.imagePath !== undefined ? request.imagePath : null,
      durationSeconds: request.durationSeconds,
      provider,
      model,
      status: submission.status,
      outputPath,
      error: submission.error
    });
  } catch (err) {
    // Record the failed attempt durably (under a local job-… id, since the
    // provider never returned one) so the job history shows what happened.
    jobQueueService.enqueueJob({
      prompt: request.prompt,
      imagePath: request.imagePath,
      durationSeconds: request.durationSeconds,
      provider,
      model,
      status: jobQueueService.STATUS.ERROR,
      error: err && err.message ? err.message : String(err)
    });
    throw err;
  }
}

/**
 * 'generation:poll'. Refreshes one job's status from the provider and merges
 * the result into the durable record so jobs:list reflects it.
 * @param {*} event unused ipc event
 * @param {*} jobId
 * @returns {Promise<object>} the updated job record
 */
async function handleGenerationPoll(_event, jobId) {
  const result = await videoGenerationService.pollGeneration(jobId);

  const existing = jobQueueService.getJob(jobId);
  if (!existing) {
    // Provider answered but no durable record exists (e.g. the history file
    // was cleared or the record predates persistence). enqueueJob requires a
    // prompt, so record a placeholder instead of letting the poll fail.
    try {
      return jobQueueService.enqueueJob({
        jobId,
        prompt: '(recovered from provider — original request was not recorded)',
        status: result.status,
        outputPath: await normalizeProviderOutput(result),
        error: result.error
      });
    } catch (enqueueErr) {
      // Bookkeeping must never lose the poll result to the renderer.
      console.error('[ipcHandlers] could not persist recovered job:', enqueueErr);
      return result;
    }
  }

  return jobQueueService.updateJob(jobId, {
    status: result.status,
    outputPath: await normalizeProviderOutput(result, existing.durationSeconds),
    error: result.error
  });
}

/**
 * Register every IPC channel. Safe to call more than once (second call is a
 * no-op). Called from electron/main.js inside app.whenReady().
 * @returns {void}
 * @throws {Error} when any channel is already registered by other code
 */
function registerIpcHandlers() {
  if (registered) {
    return;
  }

  ipcMain.handle('settings:get', () => settingsService.loadSettings());

  ipcMain.handle('settings:set-key', (_event, payload) => {
    const { provider, key } = parseSetKeyPayload(payload);
    return settingsService.setProviderKey(provider, key);
  });

  ipcMain.handle('generation:submit', handleGenerationSubmit);

  ipcMain.handle('generation:poll', handleGenerationPoll);

  ipcMain.handle('jobs:list', () => jobQueueService.listJobs());

  // 'models:list'. Payload is optional ({provider}); null/undefined (or an
  // empty/non-string provider) falls back to the active provider. Unknown
  // providers make listModelsForProvider throw a TypeError, which is
  // deliberately left to bubble so Electron serializes it to the renderer
  // (err.message) per the SECURITY CONTRACT.
  ipcMain.handle('models:list', (_event, payload) => {
    const body = payload && typeof payload === 'object' ? payload : {};
    const provider = typeof body.provider === 'string' && body.provider.length > 0
      ? body.provider
      : settingsService.getActiveProvider();
    return require('./services/modelCatalog').listModelsForProvider(provider);
  });

  registered = true;
}

module.exports = { registerIpcHandlers };
