'use strict';

/**
 * jobQueueService (Electron main process).
 *
 * Tracks video-generation jobs: an in-memory Map for fast lookup plus a
 * durable history persisted to `<userData>/jobs.json` so finished renders
 * survive an app restart.
 *
 * Job shape:
 *   {
 *     jobId,            // provider job id (prediction id / request id) or a
 *                       // locally generated `job-...` id when not yet submitted
 *     prompt,
 *     imagePath,        // local file path or http(s)/data: URL (may be null)
 *     durationSeconds,  // 3-20
 *     provider,         // 'replicate' | 'falai' | 'nvidia' | 'openrouter'
 *     model,
 *     status,           // 'queued' | 'running' | 'done' | 'error'
 *     outputPath,       // local normalized MP4 (or downloaded source when
 *                       // normalization failed) — never a bare provider URL
 *     error,            // human-readable failure reason when status = 'error'
 *     createdAt         // ISO timestamp
 *   }
 *
 * SECURITY CONTRACT:
 *  - Records are JSON-safe and contain no API keys, so they may cross the IPC
 *    boundary (jobs:list) verbatim.
 *  - The prompt is stored VERBATIM, exactly as submitted by the user.
 *
 * Public API:
 *   enqueueJob(request)  -> job   (upsert; returns the stored record)
 *   listJobs()           -> job[] (newest first)
 *   getJob(jobId)        -> job | undefined
 *   updateJob(jobId, patch) -> job (patch is merged onto the stored record)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const settingsService = require('./settingsService');

/** Canonical status vocabulary (mirrors videoGenerationService.STATUS). */
const STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  DONE: 'done',
  ERROR: 'error'
});

const VALID_STATUSES = Object.freeze([STATUS.QUEUED, STATUS.RUNNING, STATUS.DONE, STATUS.ERROR]);

const MIN_DURATION_SECONDS = 3;
const MAX_DURATION_SECONDS = 20;
const DEFAULT_DURATION_SECONDS = 5;

/** Maximum number of jobs kept in the persisted history (newest win). */
const MAX_PERSISTED_JOBS = 100;

/** Fields a patch / request may set. jobId and createdAt are never patchable. */
const MUTABLE_FIELDS = Object.freeze([
  'prompt',
  'imagePath',
  'durationSeconds',
  'provider',
  'model',
  'status',
  'outputPath',
  'error'
]);

/** @type {Map<string, object>} in-memory jobs, keyed by jobId */
const jobs = new Map();

/** @type {string|null} absolute path of the history file, resolved lazily */
let historyFile = null;

/** @type {boolean} whether the persisted history has been read this session */
let historyLoaded = false;

/**
 * Resolve the history file path. Must run after the app is ready, when
 * app.getPath('userData') is reliably available.
 * @returns {string}
 */
function getHistoryFile() {
  if (!historyFile) {
    if (!app || typeof app.getPath !== 'function') {
      throw new Error('jobQueueService must be used from the Electron main process');
    }
    historyFile = path.join(app.getPath('userData'), 'jobs.json');
  }
  return historyFile;
}

/**
 * Coerce a value into a trimmed string or undefined.
 * @param {*} value
 * @returns {string|undefined}
 */
function asString(value) {
  return typeof value === 'string' ? value.trim() : undefined;
}

/**
 * Clamp a requested duration into the supported 3-20 second window.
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
 * Validate a status value.
 * @param {*} value
 * @returns {string}
 * @throws {TypeError} on an unknown status
 */
function assertStatus(value) {
  if (!VALID_STATUSES.includes(value)) {
    throw new TypeError(
      `Invalid job status ${JSON.stringify(value)}. Valid: ${VALID_STATUSES.join(', ')}`
    );
  }
  return value;
}

/**
 * Pick only the mutable, known fields out of a patch object.
 * @param {*} patch
 * @returns {Record<string, *>}
 */
function pickMutableFields(patch) {
  const picked = {};
  if (!patch || typeof patch !== 'object') {
    return picked;
  }
  for (const field of MUTABLE_FIELDS) {
    if (patch[field] !== undefined) {
      picked[field] = patch[field];
    }
  }
  return picked;
}

/**
 * JSON-safe copy of a job record (callers never hold a reference into the Map).
 * @param {object} job
 * @returns {object}
 */
function cloneJob(job) {
  return JSON.parse(JSON.stringify(job));
}

/**
 * Write the current in-memory jobs to the history file. The newest
 * MAX_PERSISTED_JOBS records win. Persistence failures are surfaced to the
 * caller but never drop the in-memory state.
 * @returns {void}
 */
function persistHistory() {
  const file = getHistoryFile();
  const entries = Array.from(jobs.values())
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, MAX_PERSISTED_JOBS);
  fs.writeFileSync(file, JSON.stringify({ version: 1, jobs: entries }, null, 2), 'utf8');
}

/**
 * Jobs left 'queued'/'running' by a previous session can never resume (the
 * provider context lives in the old process), so mark them as errored on load.
 * @param {object} job
 * @returns {object}
 */
function normalizeStaleJob(job) {
  if (job.status === STATUS.QUEUED || job.status === STATUS.RUNNING) {
    return {
      ...job,
      status: STATUS.ERROR,
      error: job.error || 'App restarted before this job finished; it cannot be resumed.'
    };
  }
  return job;
}

/**
 * Read the persisted history into memory (once per session). A missing or
 * corrupt file yields an empty queue — never a crash.
 * @returns {void}
 */
function loadHistory() {
  if (historyLoaded) {
    return;
  }
  historyLoaded = true;
  let entries = [];
  try {
    const raw = JSON.parse(fs.readFileSync(getHistoryFile(), 'utf8'));
    if (Array.isArray(raw && raw.jobs)) {
      entries = raw.jobs;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // Unreadable/corrupt history: start fresh rather than fail every call.
      console.warn(`[jobQueueService] could not read job history: ${err.message}`);
    }
  }
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && typeof entry.jobId === 'string' && entry.jobId) {
      jobs.set(entry.jobId, normalizeStaleJob(cloneJob(entry)));
    }
  }
}

/**
 * Create (or re-enqueue) a job record. Called before/around
 * videoGenerationService.submitGeneration(): pass the provider's returned
 * jobId in `request` so later pollGeneration(jobId) calls line up with this
 * record; otherwise a local `job-<ts>-<rand>` id is generated.
 *
 * Re-enqueuing an existing jobId merges the new fields into that record
 * (upsert) and keeps the original createdAt.
 *
 * @param {{
 *   jobId?: string,
 *   prompt: string,
 *   imagePath?: string|null,
 *   durationSeconds?: number,
 *   provider?: string,
 *   model?: string,
 *   status?: string,
 *   outputPath?: string,
 *   error?: string
 * }} request
 * @returns {object} the stored job record (copy)
 * @throws {TypeError} on invalid arguments
 */
function enqueueJob(request) {
  if (!request || typeof request !== 'object') {
    throw new TypeError('enqueueJob expects a request object');
  }
  if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
    throw new TypeError('prompt is required and must be a non-empty string');
  }
  loadHistory();

  const explicitJobId = asString(request.jobId);
  const existing = explicitJobId ? jobs.get(explicitJobId) : undefined;

  /** @type {object} */
  const job = existing
    ? cloneJob(existing)
    : {
        jobId: explicitJobId || `job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        prompt: request.prompt,
        imagePath: typeof request.imagePath === 'string' ? request.imagePath : null,
        durationSeconds: clampDuration(request.durationSeconds),
        // Fall back to the configured active provider so the record is always
        // self-describing, even if submission fails immediately afterwards.
        provider: asString(request.provider) || settingsService.getActiveProvider(),
        model: asString(request.model) || '',
        status: STATUS.QUEUED,
        outputPath: undefined,
        error: undefined,
        createdAt: new Date().toISOString()
      };

  Object.assign(job, pickMutableFields(request));
  // Re-apply invariants a raw field in the request could have broken.
  job.durationSeconds = clampDuration(job.durationSeconds);
  if (typeof job.imagePath !== 'string') {
    job.imagePath = null;
  }
  assertStatus(job.status);

  jobs.set(job.jobId, job);
  persistHistory();
  return cloneJob(job);
}

/**
 * All jobs, newest first.
 * @returns {Array<object>}
 */
function listJobs() {
  loadHistory();
  return Array.from(jobs.values())
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(cloneJob);
}

/**
 * One job by id.
 * @param {string} jobId
 * @returns {object|undefined}
 * @throws {TypeError} when jobId is not a non-empty string
 */
function getJob(jobId) {
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new TypeError('getJob expects a jobId string');
  }
  loadHistory();
  const job = jobs.get(jobId);
  return job ? cloneJob(job) : undefined;
}

/**
 * Merge a patch onto a stored job. Only known mutable fields are applied;
 * jobId and createdAt can never be changed. jobId/provider/model are never
 * cleared once set.
 * @param {string} jobId
 * @param {*} patch e.g. {status:'done', outputPath:'/…/out.mp4'}
 * @returns {object} the updated job record (copy)
 * @throws {TypeError} on unknown jobId, invalid patch or invalid status
 */
function updateJob(jobId, patch) {
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new TypeError('updateJob expects a jobId string');
  }
  loadHistory();
  const job = jobs.get(jobId);
  if (!job) {
    throw new TypeError(`Unknown jobId "${jobId}"`);
  }

  const picked = pickMutableFields(patch);
  if ('status' in picked) {
    assertStatus(picked.status);
  }
  if (picked.prompt !== undefined) {
    if (typeof picked.prompt !== 'string' || picked.prompt.trim().length === 0) {
      throw new TypeError('prompt must be a non-empty string');
    }
  }
  if (picked.durationSeconds !== undefined) {
    picked.durationSeconds = clampDuration(picked.durationSeconds);
  }
  if (picked.imagePath !== undefined && typeof picked.imagePath !== 'string') {
    picked.imagePath = null;
  }

  const previous = {
    provider: job.provider,
    model: job.model
  };
  Object.assign(job, picked);
  if (!job.provider) {
    job.provider = previous.provider;
  }
  if (!job.model) {
    job.model = previous.model;
  }

  jobs.set(jobId, job);
  persistHistory();
  return cloneJob(job);
}

module.exports = {
  STATUS,
  enqueueJob,
  listJobs,
  getJob,
  updateJob
};
