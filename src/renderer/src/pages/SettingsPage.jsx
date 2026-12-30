import React, { useEffect, useState } from 'react';
import { PROVIDERS, useSettingsStore } from '../stores/settingsStore.js';

/**
 * SettingsPage — provider credentials + model selection.
 *
 * All state lives in useSettingsStore:
 *   - providers/keys/loaded          -> hydrate via loadSettings() (IPC)
 *   - activeProvider                 -> setActiveProvider()
 *   - key input                      -> saveKey(provider, rawKey) — the raw key
 *                                       crosses IPC once; only the masked value
 *                                       ('sk-…abcd') ever comes back.
 *   - model id                       -> setModel() (renderer-side selection,
 *                                       sent with each generation:submit).
 *
 * When a key already exists for the active provider, the stored MASKED value
 * is shown instead of the password field content.
 */

const PROVIDER_LABELS = {
  replicate: 'Replicate',
  falai: 'fal.ai',
  nvidia: 'NVIDIA NIM',
  openrouter: 'OpenRouter'
};

const styles = {
  page: {
    minHeight: '100vh',
    background: '#12131a',
    color: '#e6e6f0',
    fontFamily:
      "'Segoe UI', system-ui, -apple-system, sans-serif",
    padding: '32px 40px',
    boxSizing: 'border-box'
  },
  header: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '16px',
    marginBottom: '8px'
  },
  title: { fontSize: '22px', margin: 0, fontWeight: 600 },
  subtitle: { fontSize: '13px', color: '#9a9ab0', margin: 0 },
  card: {
    maxWidth: '560px',
    marginTop: '20px',
    background: '#1a1c26',
    border: '1px solid #2b2e3d',
    borderRadius: '10px',
    padding: '24px'
  },
  field: { marginBottom: '18px' },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: '#9a9ab0',
    marginBottom: '6px'
  },
  control: {
    width: '100%',
    boxSizing: 'border-box',
    background: '#12131a',
    color: '#e6e6f0',
    border: '1px solid #33364a',
    borderRadius: '6px',
    padding: '9px 12px',
    fontSize: '14px',
    outline: 'none'
  },
  select: { cursor: 'pointer', appearance: 'auto' },
  hint: { fontSize: '12px', color: '#77788e', marginTop: '5px' },
  maskedRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    marginTop: '6px'
  },
  maskedKey: {
    fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace",
    fontSize: '13px',
    color: '#8fd4a3',
    background: '#12131a',
    border: '1px dashed #3a3f56',
    borderRadius: '6px',
    padding: '6px 10px'
  },
  changeKeyLink: {
    background: 'none',
    border: 'none',
    color: '#7aa7ff',
    fontSize: '12px',
    cursor: 'pointer',
    padding: 0,
    textDecoration: 'underline'
  },
  saveRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '14px',
    marginTop: '26px'
  },
  saveButton: {
    background: '#4f6ef7',
    color: '#ffffff',
    border: 'none',
    borderRadius: '6px',
    padding: '10px 22px',
    fontSize: '14px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  saveButtonDisabled: {
    opacity: 0.5,
    cursor: 'not-allowed'
  },
  status: { fontSize: '13px' },
  statusOk: { color: '#8fd4a3' },
  statusError: { color: '#ff8484' },
  note: {
    maxWidth: '560px',
    marginTop: '16px',
    fontSize: '12.5px',
    lineHeight: 1.55,
    color: '#b9a86b',
    background: 'rgba(185, 168, 107, 0.08)',
    border: '1px solid rgba(185, 168, 107, 0.35)',
    borderRadius: '8px',
    padding: '12px 16px'
  },
  errorBanner: {
    maxWidth: '560px',
    marginTop: '12px',
    fontSize: '13px',
    color: '#ff8484',
    background: 'rgba(255, 132, 132, 0.08)',
    border: '1px solid rgba(255, 132, 132, 0.4)',
    borderRadius: '8px',
    padding: '10px 14px'
  }
};

export default function SettingsPage() {
  const providers = useSettingsStore((s) => s.providers);
  const activeProvider = useSettingsStore((s) => s.activeProvider);
  const loaded = useSettingsStore((s) => s.loaded);
  const loadSettings = useSettingsStore((s) => s.loadSettings);
  const setActiveProvider = useSettingsStore((s) => s.setActiveProvider);
  const saveKey = useSettingsStore((s) => s.saveKey);
  const setModel = useSettingsStore((s) => s.setModel);
  const videoModels = useSettingsStore((s) => s.videoModels);
  const fetchVideoModels = useSettingsStore((s) => s.fetchVideoModels);

  const entry = providers[activeProvider] || { hasKey: false, apiKeyMasked: '', model: '' };

  // Local UI state: draft model id, key input, reveal-key-in-password mode.
  const [modelDraft, setModelDraft] = useState(entry.model);
  const [keyDraft, setKeyDraft] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState(null); // {kind: 'ok'|'error', text: string}

  // Hydrate masked settings snapshot from the main process on mount.
  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  // Refresh the video model catalog whenever the active provider changes
  // (also runs on mount for the default provider). An empty catalog means the
  // provider has no known models and the free-text input is used instead.
  useEffect(() => {
    fetchVideoModels(activeProvider);
  }, [activeProvider, fetchVideoModels]);

  // Keep the model draft in sync when the active provider (or its stored
  // model, after a load/save) changes.
  useEffect(() => {
    setModelDraft(entry.model);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProvider, entry.model]);

  // Leaving a provider that has a key drops the key editor back to masked view.
  useEffect(() => {
    setEditingKey(false);
    setKeyDraft('');
  }, [activeProvider]);

  const handleProviderChange = (e) => {
    setActiveProvider(e.target.value);
    setStatus(null);
  };

  const handleModelChange = (e) => {
    setModelDraft(e.target.value);
  };

  // Catalog dropdown selection commits immediately (no blur/Enter needed).
  const handleModelSelect = (e) => {
    setModelDraft(e.target.value);
    setModel(e.target.value);
  };

  const handleModelBlur = () => {
    setModel(modelDraft);
  };

  const handleModelKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      setModel(modelDraft);
      setStatus({ kind: 'ok', text: 'Model id saved for this provider.' });
    }
  };

  const handleSave = async () => {
    setStatus(null);
    // Persist model id first (renderer-side selection state).
    setModel(modelDraft);

    if (!editingKey || keyDraft.trim() === '') {
      // Only the model changed (or the key field was left empty = no change).
      setStatus({ kind: 'ok', text: 'Settings saved.' });
      return;
    }

    setSaving(true);
    try {
      const result = await saveKey(activeProvider, keyDraft);
      if (result && result.hasKey) {
        setStatus({
          kind: 'ok',
          text: `API key saved for ${PROVIDER_LABELS[activeProvider] || activeProvider} (${result.apiKeyMasked}).`
        });
      } else {
        setStatus({ kind: 'ok', text: 'API key cleared.' });
      }
      setKeyDraft('');
      setEditingKey(false);
    } catch (err) {
      setStatus({
        kind: 'error',
        text: `Failed to save API key: ${(err && err.message) || String(err)}`
      });
    } finally {
      setSaving(false);
    }
  };

  const showKeyEditor = editingKey || !entry.hasKey;

  return (
    <div className="settings-page" style={styles.page}>
      <header style={styles.header}>
        <h1 style={styles.title}>Settings</h1>
        <p style={styles.subtitle}>
          Provider credentials and model selection for the generation backend.
        </p>
      </header>

      <div className="settings-card" style={styles.card}>
        <div style={styles.field}>
          <label htmlFor="settings-provider" style={styles.label}>
            Provider
          </label>
          <select
            id="settings-provider"
            value={activeProvider}
            onChange={handleProviderChange}
            style={{ ...styles.control, ...styles.select }}
          >
            {PROVIDERS.map((id) => (
              <option key={id} value={id}>
                {PROVIDER_LABELS[id] || id}
                {providers[id] && providers[id].hasKey ? ' — key saved' : ''}
              </option>
            ))}
          </select>
          <p style={styles.hint}>
            The selected provider and model are sent with every generation request.
          </p>
        </div>

        <div style={styles.field}>
          <label htmlFor="settings-api-key" style={styles.label}>
            API key
          </label>

          {showKeyEditor ? (
            <input
              id="settings-api-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                entry.hasKey
                  ? 'Enter a new key to replace the stored one'
                  : `Paste your ${PROVIDER_LABELS[activeProvider] || activeProvider} API key`
              }
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              style={styles.control}
            />
          ) : (
            <div>
              <div style={styles.maskedRow}>
                <span style={styles.maskedKey}>{entry.apiKeyMasked || '•••• stored'}</span>
                <button
                  type="button"
                  onClick={() => {
                    setEditingKey(true);
                    setStatus(null);
                  }}
                  style={styles.changeKeyLink}
                >
                  Replace key…
                </button>
              </div>
              <p style={styles.hint}>Stored key is masked; the raw key is never shown again.</p>
            </div>
          )}
        </div>

        <div style={styles.field}>
          <label htmlFor="settings-model" style={styles.label}>
            Model id
          </label>
          {videoModels.length > 0 ? (
            <select
              id="settings-model"
              value={modelDraft}
              onChange={handleModelSelect}
              style={{ ...styles.control, ...styles.select }}
            >
              {!videoModels.some((m) => m.id === modelDraft) && (
                <option value={modelDraft}>{modelDraft || '— Select a model —'}</option>
              )}
              {videoModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                  {m.supportsImage ? ' (text+image)' : ''}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="settings-model"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="e.g. wan-video/wan-2.1-t2v"
              value={modelDraft}
              onChange={handleModelChange}
              onBlur={handleModelBlur}
              onKeyDown={handleModelKeyDown}
              style={styles.control}
            />
          )}
          <p style={styles.hint}>
            {videoModels.length > 0
              ? 'Pick a model from the provider catalog — sent with each generation request. "(text+image)" models also accept an input image.'
              : 'Provider-specific model/version identifier — sent with each generation request.'}
          </p>
        </div>

        <div style={styles.saveRow}>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !loaded}
            style={{
              ...styles.saveButton,
              ...(saving || !loaded ? styles.saveButtonDisabled : null)
            }}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          {status && (
            <span
              style={{
                ...styles.status,
                ...(status.kind === 'error' ? styles.statusError : styles.statusOk)
              }}
              role="status"
            >
              {status.text}
            </span>
          )}
        </div>
      </div>

      <div className="settings-note" style={styles.note}>
        <strong>Bring your own keys.</strong> This app ships with no credentials: you supply
        your own API keys for the chosen provider and you pick the model ids yourself —
        including uncensored-capable models, if that is what you want to run. Keys are stored
        locally on this machine by the main process and are never displayed in full.
      </div>

      {!loaded && (
        <div className="settings-load-warning" style={styles.errorBanner}>
          Settings could not be loaded from the main process — saving is disabled until a
          connection is available.
        </div>
      )}
    </div>
  );
}
