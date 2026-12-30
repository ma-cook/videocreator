'use strict';

/**
 * settingsService (Electron main process).
 *
 * Persists user settings to `<userData>/settings.json` via electron-store.
 *
 * SECURITY CONTRACT:
 *  - Provider API keys are stored on disk and are NEVER logged and NEVER
 *    returned raw to the renderer. Every value that crosses the IPC boundary
 *    is masked (e.g. 'sk-...abcd').
 *  - Raw keys are only readable inside the main process via getProviderKey() /
 *    getProviderConfig(), for signing provider API requests.
 *  - saveSettings() refuses to persist raw keys; keys must go through
 *    setProviderKey().
 *
 * Supported providers: replicate, falai, nvidia, openrouter.
 */

const { app } = require('electron');
const Store = require('electron-store');

/** Provider ids supported by the app (validated on every write). */
const SUPPORTED_PROVIDERS = Object.freeze(['replicate', 'falai', 'nvidia', 'openrouter']);

const DEFAULT_ACTIVE_PROVIDER = 'replicate';

/** Shape of a single provider entry on disk. */
const DEFAULT_PROVIDER_ENTRY = Object.freeze({ apiKey: '', model: '' });

/** Full default settings document written on first run. */
const DEFAULT_SETTINGS = Object.freeze({
  activeProvider: DEFAULT_ACTIVE_PROVIDER,
  providers: Object.freeze({
    replicate: DEFAULT_PROVIDER_ENTRY,
    falai: DEFAULT_PROVIDER_ENTRY,
    nvidia: DEFAULT_PROVIDER_ENTRY,
    openrouter: DEFAULT_PROVIDER_ENTRY
  })
});

/**
 * electron-store keeps a live in-memory copy of the document, so hand it a
 * fresh deep clone (never our frozen defaults) to avoid any aliasing between
 * DEFAULT_SETTINGS and the store's mutable state.
 */
function freshDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

/** @type {import('electron-store') | null} */
let storeInstance = null;

/**
 * Lazily create the store on first use (after the app is ready, when
 * app.getPath('userData') is reliably available).
 */
function getStore() {
  if (storeInstance) {
    return storeInstance;
  }
  if (!app || typeof app.getPath !== 'function') {
    throw new Error('settingsService must be used from the Electron main process');
  }
  storeInstance = new Store({
    name: 'settings',
    cwd: app.getPath('userData'),
    defaults: freshDefaults(),
    clearInvalidConfig: true
  });
  return storeInstance;
}

/**
 * Coerce whatever is on disk into a safe {apiKey, model} entry.
 * @param {*} raw
 * @returns {{apiKey: string, model: string}}
 */
function normalizeProviderConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  return {
    apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey : '',
    model: typeof cfg.model === 'string' ? cfg.model : ''
  };
}

/**
 * @param {*} value
 * @returns {string} a supported provider id (falls back to the default)
 */
function normalizeActiveProvider(value) {
  return SUPPORTED_PROVIDERS.includes(value) ? value : DEFAULT_ACTIVE_PROVIDER;
}

/**
 * @param {*} provider
 * @returns {string} the validated provider id
 * @throws {TypeError} when the provider is not supported
 */
function assertProvider(provider) {
  if (typeof provider !== 'string' || !SUPPORTED_PROVIDERS.includes(provider)) {
    throw new TypeError(
      `Unsupported provider: ${JSON.stringify(provider)}. Supported: ${SUPPORTED_PROVIDERS.join(', ')}`
    );
  }
  return provider;
}

/**
 * Mask a raw API key for display, e.g. 'sk-...abcd'.
 * Short keys are masked entirely; empty keys mask to ''.
 * @param {string} key
 * @returns {string}
 */
function maskKey(key) {
  if (!key) {
    return '';
  }
  if (key.length <= 8) {
    return '••••••••';
  }
  return `${key.slice(0, 3)}...${key.slice(-4)}`;
}

/**
 * JSON-safe, renderer-safe snapshot of the settings (masked keys only).
 * This is what IPC 'settings:get' returns to the renderer.
 * @returns {{
 *   activeProvider: string,
 *   providers: Record<string, {hasKey: boolean, apiKeyMasked: string, model: string}>
 * }}
 */
function buildPublicSettings() {
  const store = getStore();
  const rawProviders = store.get('providers');

  /** @type {Record<string, {hasKey: boolean, apiKeyMasked: string, model: string}>} */
  const providers = {};
  for (const id of SUPPORTED_PROVIDERS) {
    const cfg = normalizeProviderConfig(rawProviders ? rawProviders[id] : undefined);
    providers[id] = {
      hasKey: Boolean(cfg.apiKey),
      apiKeyMasked: maskKey(cfg.apiKey),
      model: cfg.model
    };
  }

  return {
    activeProvider: normalizeActiveProvider(store.get('activeProvider')),
    providers
  };
}

/**
 * Load settings for display: active provider plus per-provider masked key,
 * key-presence flag, and model id. Never contains a raw key.
 * @returns {{
 *   activeProvider: string,
 *   providers: Record<string, {hasKey: boolean, apiKeyMasked: string, model: string}>
 * }}
 */
function loadSettings() {
  return buildPublicSettings();
}

/**
 * Persist non-secret settings changes (active provider and/or model ids).
 * Raw API keys are rejected here on purpose — use setProviderKey().
 * @param {*} settings partial settings, e.g. {activeProvider, model} or
 *   {providers: {replicate: {model}}}
 * @returns {object} the updated public (masked) settings snapshot
 * @throws {TypeError} on unsupported providers or an apiKey in the payload
 */
function saveSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('saveSettings expects a plain settings object');
  }
  const store = getStore();

  if (settings.activeProvider !== undefined) {
    store.set('activeProvider', assertProvider(settings.activeProvider));
  }

  // Convenience: a bare `model` applies to the (possibly just-changed) active provider.
  if (typeof settings.model === 'string') {
    store.set(`providers.${getActiveProvider()}.model`, settings.model.trim());
  }

  if (settings.providers && typeof settings.providers === 'object') {
    for (const id of Object.keys(settings.providers)) {
      assertProvider(id);
      const patch = settings.providers[id];
      if (!patch || typeof patch !== 'object') {
        continue;
      }
      if (patch.apiKey !== undefined) {
        throw new TypeError(
          'API keys must be saved via setProviderKey(provider, key), not saveSettings()'
        );
      }
      if (typeof patch.model === 'string') {
        store.set(`providers.${id}.model`, patch.model.trim());
      }
    }
  }

  return buildPublicSettings();
}

/**
 * Store (or clear, with an empty string) the API key for one provider.
 * The key is written straight to disk; it is never logged. The return value
 * contains only the masked key and a presence flag.
 * @param {string} provider one of SUPPORTED_PROVIDERS
 * @param {string|null=} key raw API key ('' or null clears it)
 * @returns {{provider: string, hasKey: boolean, apiKeyMasked: string}}
 * @throws {TypeError} on unsupported provider or non-string key
 */
function setProviderKey(provider, key) {
  const id = assertProvider(provider);
  if (key !== undefined && key !== null && typeof key !== 'string') {
    throw new TypeError('API key must be a string (or null/undefined to clear)');
  }
  const normalized = typeof key === 'string' ? key.trim() : '';

  getStore().set(`providers.${id}.apiKey`, normalized);

  return {
    provider: id,
    hasKey: Boolean(normalized),
    apiKeyMasked: maskKey(normalized)
  };
}

/**
 * @returns {string} the active provider id ('replicate' | 'falai' | 'openrouter')
 */
function getActiveProvider() {
  return normalizeActiveProvider(getStore().get('activeProvider'));
}

/**
 * MAIN PROCESS ONLY — never send this over IPC.
 * Raw API key for a provider, used to sign provider API requests.
 * @param {string} provider
 * @returns {string} the raw key ('' when unset)
 * @throws {TypeError} on unsupported provider
 */
function getProviderKey(provider) {
  const id = assertProvider(provider);
  return normalizeProviderConfig(getStore().get(`providers.${id}`)).apiKey;
}

/**
 * MAIN PROCESS ONLY — never send this over IPC.
 * Raw {apiKey, model} entry for a provider.
 * @param {string} provider
 * @returns {{apiKey: string, model: string}}
 * @throws {TypeError} on unsupported provider
 */
function getProviderConfig(provider) {
  const id = assertProvider(provider);
  return normalizeProviderConfig(getStore().get(`providers.${id}`));
}

module.exports = {
  SUPPORTED_PROVIDERS,
  loadSettings,
  saveSettings,
  setProviderKey,
  getActiveProvider,
  getProviderKey,
  getProviderConfig
};
