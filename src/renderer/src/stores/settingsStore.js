import { create } from 'zustand';

/**
 * settingsStore — renderer-side mirror of the Electron main-process settings.
 *
 * Backing IPC (electron/preload.js -> src/main/ipcHandlers.js):
 *   window.api.settingsGet()           -> settingsService.loadSettings()
 *   window.api.settingsSetKey(p, k)    -> settingsService.setProviderKey(p, k)
 *   window.api.modelsList(provider)    -> model catalog [{id,label,supportsImage}]
 *
 * SECURITY CONTRACT (mirrors settingsService): raw API keys never reach the
 * renderer. `keys` and `providers[*].apiKeyMasked` hold MASKED values only
 * (e.g. 'sk-...abcd'). The raw key passed to saveKey() is sent straight over
 * IPC and discarded here; only the masked result is stored.
 *
 * Provider/model SELECTION (activeProvider, model) is renderer-side state:
 * the current preload bridge exposes no 'settings:set' channel, so the chosen
 * provider + model are sent explicitly with each generation:submit request
 * (see generationStore.submit). Keys are the only settings persisted by this
 * store.
 *
 * Placeholder-safe: when window.api is missing (e.g. `vite` dev server opened
 * standalone in a browser), every IPC-backed action is a no-op that logs a
 * console.warn so the app still builds and renders.
 */

/**
 * Provider ids supported by settingsService in the main process.
 * MUST match SUPPORTED_PROVIDERS in src/main/services/settingsService.js —
 * these ids drive the Settings page dropdown, the default providers map, and
 * the `provider` value sent with every generation:submit.
 */
export const PROVIDERS = Object.freeze(['replicate', 'falai', 'nvidia', 'openrouter']);

const DEFAULT_ACTIVE_PROVIDER = 'replicate';

/** @returns {object|undefined} the contextBridge api, when running in Electron */
function getApi() {
  return typeof window !== 'undefined' ? window.api : undefined;
}

function warnNoApi(action) {
  console.warn(
    `[settingsStore] window.api is unavailable — ${action} is a no-op (standalone browser build).`
  );
}

/** Empty per-provider entry used before the first loadSettings(). */
function emptyProviderEntry() {
  return { hasKey: false, apiKeyMasked: '', model: '' };
}

/** Full {id -> entry} map so lookups never hit undefined. */
function defaultProviders() {
  const providers = {};
  for (const id of PROVIDERS) {
    providers[id] = emptyProviderEntry();
  }
  return providers;
}

/**
 * Coerce an IPC settings document into a complete providers map.
 * @param {*} raw the `providers` field of the settings:get response
 * @returns {Record<string, {hasKey: boolean, apiKeyMasked: string, model: string}>}
 */
function normalizeProviders(raw) {
  const providers = defaultProviders();
  if (!raw || typeof raw !== 'object') {
    return providers;
  }
  for (const id of Object.keys(providers)) {
    const entry = raw[id];
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    providers[id] = {
      hasKey: Boolean(entry.hasKey),
      apiKeyMasked: typeof entry.apiKeyMasked === 'string' ? entry.apiKeyMasked : '',
      model: typeof entry.model === 'string' ? entry.model : ''
    };
  }
  return providers;
}

/**
 * Coerce a models:list response into a safe [{id,label,supportsImage}] array.
 * Unknown/blank ids are dropped; label falls back to the id.
 * @param {*} raw the models:list response
 * @returns {Array<{id: string, label: string, supportsImage: boolean}>}
 */
function normalizeVideoModels(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  const models = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) {
      continue;
    }
    models.push({
      id: entry.id,
      label: typeof entry.label === 'string' && entry.label ? entry.label : entry.id,
      supportsImage: Boolean(entry.supportsImage)
    });
  }
  return models;
}

/**
 * Derive the masked-keys map ({id: apiKeyMasked}) from a providers map.
 * @param {Record<string, {apiKeyMasked: string}>} providers
 * @returns {Record<string, string>}
 */
function extractMaskedKeys(providers) {
  const keys = {};
  for (const id of Object.keys(providers)) {
    keys[id] = providers[id].apiKeyMasked || '';
  }
  return keys;
}

export const useSettingsStore = create((set, get) => ({
  /** Record<providerId, {hasKey, apiKeyMasked, model}> */
  providers: defaultProviders(),

  /** Currently selected provider id (one of PROVIDERS). */
  activeProvider: DEFAULT_ACTIVE_PROVIDER,

  /** Masked API keys, Record<providerId, 'sk-...abcd' | ''>. Never raw keys. */
  keys: {},

  /** Model id of the active provider (convenience mirror of providers[activeProvider].model). */
  model: '',

  /** Video model catalog for the active provider: [{id, label, supportsImage}]. Empty when the provider exposes no catalog (e.g. openrouter). */
  videoModels: [],

  /** True once loadSettings() has completed successfully. */
  loaded: false,

  /**
   * Load the masked settings snapshot from the main process.
   * @returns {Promise<object|null>} the raw settings:get response, or null on failure
   */
  loadSettings: async () => {
    const api = getApi();
    if (!api || typeof api.settingsGet !== 'function') {
      warnNoApi('loadSettings()');
      return null;
    }
    try {
      const settings = await api.settingsGet();
      const providers = normalizeProviders(settings && settings.providers);
      const activeProvider = providers[settings && settings.activeProvider]
        ? settings.activeProvider
        : DEFAULT_ACTIVE_PROVIDER;
      set({
        loaded: true,
        providers,
        activeProvider,
        keys: extractMaskedKeys(providers),
        model: providers[activeProvider].model || ''
      });
      return settings;
    } catch (err) {
      console.error('[settingsStore] loadSettings() failed:', err);
      return null;
    }
  },

  /**
   * Select the active provider (renderer-side selection; persisted with the
   * next generation:submit). Switching providers swaps `model` to that
   * provider's saved model id.
   * @param {string} provider one of PROVIDERS
   */
  setActiveProvider: (provider) => {
    const { providers } = get();
    if (!providers[provider]) {
      console.warn(
        `[settingsStore] ignoring unknown provider ${JSON.stringify(provider)}; ` +
          `supported: ${PROVIDERS.join(', ')}`
      );
      return;
    }
    set({
      activeProvider: provider,
      model: providers[provider].model || ''
    });
  },

  /**
   * Save (or clear, with ''/null) the API key for one provider. The raw key
   * crosses IPC once and is never stored in renderer state.
   * @param {string} provider one of PROVIDERS
   * @param {string|null} key raw API key ('' or null clears the stored key)
   * @returns {Promise<{provider: string, hasKey: boolean, apiKeyMasked: string}|null>}
   * @throws re-throws the IPC error so the caller can surface it in the UI
   */
  saveKey: async (provider, key) => {
    const api = getApi();
    if (!api || typeof api.settingsSetKey !== 'function') {
      warnNoApi(`saveKey(${JSON.stringify(provider)}, …)`);
      return null;
    }
    const result = await api.settingsSetKey(provider, key);
    const { providers } = get();
    const existing = providers[result.provider] || emptyProviderEntry();
    const updated = {
      ...providers,
      [result.provider]: {
        ...existing,
        hasKey: Boolean(result.hasKey),
        apiKeyMasked: typeof result.apiKeyMasked === 'string' ? result.apiKeyMasked : ''
      }
    };
    set({
      providers: updated,
      keys: extractMaskedKeys(updated)
    });
    return result;
  },

  /**
   * Set the model id for the ACTIVE provider (renderer-side selection; sent
   * with the next generation:submit — there is no settings:set IPC channel).
   * @param {string} model
   */
  setModel: (model) => {
    const { activeProvider, providers } = get();
    const trimmed = typeof model === 'string' ? model.trim() : '';
    set({
      model: trimmed,
      providers: {
        ...providers,
        [activeProvider]: { ...providers[activeProvider], model: trimmed }
      }
    });
  },

  /**
   * Fetch the video model catalog for one provider via the models:list IPC
   * channel and store it in `videoModels`. An empty array means the provider
   * exposes no catalog (e.g. openrouter) and the caller should fall back to a
   * free-text model input.
   * @param {string} provider one of PROVIDERS
   * @returns {Promise<Array<{id: string, label: string, supportsImage: boolean}>>}
   */
  fetchVideoModels: async (provider) => {
    const api = getApi();
    if (!api || typeof api.modelsList !== 'function') {
      warnNoApi(`modelsList(${JSON.stringify(provider)})`);
      set({ videoModels: [] });
      return [];
    }
    try {
      const models = normalizeVideoModels(await api.modelsList(provider));
      set({ videoModels: models });
      return models;
    } catch (err) {
      console.error('[settingsStore] fetchVideoModels() failed:', err);
      set({ videoModels: [] });
      return [];
    }
  }
}));
