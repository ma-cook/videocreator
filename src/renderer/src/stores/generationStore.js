import { create } from 'zustand';
import { useSettingsStore } from './settingsStore';

/**
 * generationStore — renderer-side state for video-generation jobs.
 *
 * Backing IPC (electron/preload.js -> src/main/ipcHandlers.js):
 *   window.api.generationSubmit(request) -> jobQueueService.enqueueJob(...)
 *   window.api.generationPoll(jobId)     -> videoGenerationService.pollGeneration(jobId)
 *   window.api.jobsList()                -> jobQueueService.listJobs()
 *
 * Job shape (see jobQueueService):
 *   { jobId, prompt, imagePath, durationSeconds, provider, model,
 *     status: 'queued'|'running'|'done'|'error', outputPath, error, createdAt }
 *
 * NOTES
 *  - Provider + model are attached from settingsStore at submit time and sent
 *    explicitly in the request (the bridge has no 'settings:set' channel).
 *  - If the provider call fails, the main process still records the failed
 *    attempt durably (status 'error') before re-throwing; submit() catches,
 *    refreshes the list so that record shows up, then re-throws.
 *  - Placeholder-safe: when window.api is missing (standalone browser build
 *    via `vite`), every action is a no-op that logs console.warn.
 */

/** Canonical status vocabulary (mirrors jobQueueService.STATUS). */
export const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  DONE: 'done',
  ERROR: 'error'
});

const MIN_DURATION_SECONDS = 3;
const MAX_DURATION_SECONDS = 20;
const DEFAULT_DURATION_SECONDS = 5;

/** @returns {object|undefined} the contextBridge api, when running in Electron */
function getApi() {
  return typeof window !== 'undefined' ? window.api : undefined;
}

function warnNoApi(action) {
  console.warn(
    `[generationStore] window.api is unavailable — ${action} is a no-op (standalone browser build).`
  );
}

/** Clamp a requested duration into the supported 3-20 second window. */
function clampDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return DEFAULT_DURATION_SECONDS;
  }
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, Math.round(n)));
}

/** Coerce a jobs:list / IPC response into an array of job objects. */
function normalizeJobs(raw) {
  return Array.isArray(raw) ? raw.filter((job) => job && typeof job === 'object') : [];
}

/**
 * Merge one job record into a jobs array: replace the entry with the same
 * jobId, else prepend (list is kept newest-first).
 * @param {object[]} jobs current jobs
 * @param {object} job incoming record
 * @returns {object[]}
 */
function upsertJob(jobs, job) {
  if (!job || typeof job !== 'object' || !job.jobId) {
    return jobs;
  }
  const index = jobs.findIndex((existing) => existing && existing.jobId === job.jobId);
  if (index === -1) {
    return [job, ...jobs];
  }
  const next = jobs.slice();
  next[index] = { ...next[index], ...job };
  return next;
}

export const useGenerationStore = create((set, get) => ({
  /** Job records, newest first (mirrors jobQueueService.listJobs()). */
  jobs: [],

  /**
   * Submit a new image-to-video generation.
   * @param {string} prompt free-text description (stored verbatim)
   * @param {string|undefined} imagePath local file path or http(s)/data: URL
   * @param {number} durationSeconds requested clip length, clamped to 3-20
   * @returns {Promise<object|null>} the stored job record, or null when
   *   window.api is missing
   * @throws re-throws the IPC error after refreshing the job list (the failed
   *   attempt is recorded durably by the main process)
   */
  submit: async (prompt, imagePath, durationSeconds) => {
    const api = getApi();
    if (!api || typeof api.generationSubmit !== 'function') {
      warnNoApi('submit()');
      return null;
    }

    // Resolve provider/model selection from settingsStore (sent explicitly —
    // the main process uses the same fallback order when they are omitted).
    const settings = useSettingsStore.getState();

    try {
      const job = await api.generationSubmit({
        prompt,
        imagePath: typeof imagePath === 'string' && imagePath.length > 0 ? imagePath : undefined,
        durationSeconds: clampDuration(durationSeconds),
        provider: settings.activeProvider,
        model: settings.model
      });
      set({ jobs: upsertJob(get().jobs, job) });
      return job;
    } catch (err) {
      console.error('[generationStore] submit() failed:', err);
      // The failed attempt was recorded durably (status 'error') in the main
      // process — pull the list so it becomes visible before re-throwing.
      try {
        const jobs = await api.jobsList();
        set({ jobs: normalizeJobs(jobs) });
      } catch (refreshErr) {
        console.error('[generationStore] refresh after submit failure failed:', refreshErr);
      }
      throw err;
    }
  },

  /**
   * Poll one job: refresh its status from the provider and merge the updated
   * record into the list.
   * @param {string} jobId the provider job id returned by submit()
   * @returns {Promise<object|null>} the updated job record, or null when
   *   window.api is missing
   * @throws re-throws the IPC error
   */
  poll: async (jobId) => {
    const api = getApi();
    if (!api || typeof api.generationPoll !== 'function') {
      warnNoApi(`poll(${JSON.stringify(jobId)})`);
      return null;
    }
    const job = await api.generationPoll(jobId);
    set({ jobs: upsertJob(get().jobs, job) });
    return job;
  },

  /**
   * Refresh the whole job list from the durable history.
   * @returns {Promise<object[]|null>} the jobs (newest first), or null when
   *   window.api is missing
   * @throws re-throws the IPC error
   */
  refresh: async () => {
    const api = getApi();
    if (!api || typeof api.jobsList !== 'function') {
      warnNoApi('refresh()');
      return null;
    }
    const jobs = await api.jobsList();
    const normalized = normalizeJobs(jobs);
    set({ jobs: normalized });
    return normalized;
  }
}));
