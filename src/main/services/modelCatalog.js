'use strict';

/**
 * modelCatalog (Electron main process).
 *
 * Static catalog of video-generation models per provider. The renderer asks
 * for this list via the 'models:list' IPC channel (Settings page model
 * dropdown) and the main process uses it to know which models can accept a
 * reference image.
 *
 * Provider ids MUST match SUPPORTED_PROVIDERS in
 * src/main/services/settingsService.js: 'replicate', 'falai', 'nvidia',
 * 'openrouter'. ('nvidia' is wired into the settings service by its own
 * task; openrouter is an LLM gateway, not a video backend, so its list is
 * intentionally empty and the Settings page falls back to a free-text input.)
 *
 * Each VideoModel is:
 *   { id: string,          // model id sent to the provider API
 *     label: string,       // human-readable name shown in the UI
 *     supportsImage: bool  // true when the model accepts an image + prompt
 *   }
 */

/** @typedef {{id: string, label: string, supportsImage: boolean}} VideoModel */

/** @type {Record<string, VideoModel[]>} */
const PROVIDER_MODEL_CATALOG = Object.freeze({
  replicate: Object.freeze([
    Object.freeze({
      id: 'wan-video/wan-2.1-t2v',
      label: 'WAN 2.1 Text-to-Video',
      supportsImage: false
    }),
    Object.freeze({
      id: 'wan-video/wan-2.1-i2v',
      label: 'WAN 2.1 Image-to-Video',
      supportsImage: true
    }),
    Object.freeze({
      id: 'minimax/video-01',
      label: 'MiniMax Video-01',
      supportsImage: true
    })
  ]),
  falai: Object.freeze([
    Object.freeze({
      id: 'fal-ai/ltx-video',
      label: 'LTX Video',
      supportsImage: true
    }),
    Object.freeze({
      id: 'fal-ai/kling-video/v1.6/text-to-video',
      label: 'Kling 1.6 Text-to-Video',
      supportsImage: false
    }),
    Object.freeze({
      id: 'fal-ai/kling-video/v1.6/pro/image-to-video',
      label: 'Kling 1.6 Pro Image-to-Video',
      supportsImage: true
    })
  ]),
  nvidia: Object.freeze([
    Object.freeze({
      id: 'nvidia/veo-3.1',
      label: 'Veo 3.1 (NVIDIA NIM)',
      supportsImage: true
    }),
    Object.freeze({
      id: 'nvidia/flux.1-kontext',
      label: 'FLUX.1 Kontext (NVIDIA NIM)',
      supportsImage: false
    }),
    Object.freeze({
      id: 'wan-2.2-t2v',
      label: 'WAN 2.2 Text-to-Video (NVIDIA NIM)',
      supportsImage: false
    })
  ]),
  openrouter: Object.freeze([])
});

/**
 * Return the video models offered by one provider.
 * @param {string} providerId one of the PROVIDER_MODEL_CATALOG keys
 * @returns {VideoModel[]} the provider's models (empty array for openrouter)
 * @throws {TypeError} when providerId is not a known provider id
 */
function listModelsForProvider(providerId) {
  const models = PROVIDER_MODEL_CATALOG[providerId];
  if (!Array.isArray(models)) {
    throw new TypeError(`Unknown provider "${providerId}".`);
  }
  return models;
}

module.exports = { PROVIDER_MODEL_CATALOG, listModelsForProvider };
