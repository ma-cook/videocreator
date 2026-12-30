import React, { useRef, useState } from 'react';
import { useGenerationStore } from '../stores/generationStore.js';

/**
 * PromptPanel — description, reference image, duration, and submit.
 *
 * On submit it calls useGenerationStore.submit(prompt, imagePath, durationSeconds),
 * which resolves provider/model from settingsStore and crosses IPC via
 * window.api.generationSubmit (electron/preload.js -> ipcHandlers.js).
 *
 * Image picker: the preload bridge exposes no native-dialog channel, so a
 * plain <input type="file"> is used. In Electron (sandbox: false) the chosen
 * File carries the absolute local path in `file.path`, which is exactly the
 * `imagePath` the main process expects. In a standalone browser build there
 * is no path — the file is read as a data: URL instead, which the provider
 * services also accept.
 *
 * Readout constants mirror src/main/services/ffmpegService.js:
 *   - fixed 32 fps output
 *   - ~3MB per 5 seconds size budget (600,000 bytes/second => ~4.8 Mbps)
 */

const MIN_DURATION_SECONDS = 3;
const MAX_DURATION_SECONDS = 20;
const DEFAULT_DURATION_SECONDS = 5;

const FPS = 32;
const TARGET_BYTES_PER_SECOND = 600000;

/** Human-readable byte size, e.g. '3.0 MB'. */
function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = {
  panel: {
    background: '#1a1c26',
    border: '1px solid #2b2e3d',
    borderRadius: '10px',
    padding: '24px',
    display: 'flex',
    flexDirection: 'column',
    gap: '18px'
  },
  title: { fontSize: '16px', fontWeight: 600, margin: 0, color: '#e6e6f0' },
  field: { display: 'flex', flexDirection: 'column', gap: '6px' },
  label: {
    fontSize: '12px',
    fontWeight: 600,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
    color: '#9a9ab0'
  },
  textarea: {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: '96px',
    resize: 'vertical',
    background: '#12131a',
    color: '#e6e6f0',
    border: '1px solid #33364a',
    borderRadius: '6px',
    padding: '10px 12px',
    fontSize: '14px',
    fontFamily: 'inherit',
    outline: 'none'
  },
  fileRow: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
  fileInput: { color: '#9a9ab0', fontSize: '13px' },
  fileButton: {
    background: '#12131a',
    color: '#e6e6f0',
    border: '1px solid #33364a',
    borderRadius: '6px',
    padding: '8px 14px',
    fontSize: '13px',
    cursor: 'pointer'
  },
  fileName: {
    fontSize: '13px',
    color: '#8fd4a3',
    fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace"
  },
  clearButton: {
    background: 'none',
    border: 'none',
    color: '#ff8484',
    fontSize: '12px',
    cursor: 'pointer',
    padding: 0,
    textDecoration: 'underline'
  },
  sliderRow: { display: 'flex', alignItems: 'center', gap: '14px' },
  slider: { flex: 1, accentColor: '#4f6ef7', cursor: 'pointer' },
  durationValue: {
    minWidth: '52px',
    textAlign: 'right',
    fontSize: '14px',
    fontWeight: 600,
    color: '#e6e6f0',
    fontVariantNumeric: 'tabular-nums'
  },
  readout: {
    fontSize: '12.5px',
    color: '#77788e',
    fontVariantNumeric: 'tabular-nums'
  },
  submitRow: { display: 'flex', alignItems: 'center', gap: '14px', marginTop: '4px' },
  submitButton: {
    background: '#4f6ef7',
    color: '#ffffff',
    border: 'none',
    borderRadius: '6px',
    padding: '10px 24px',
    fontSize: '14px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  submitButtonDisabled: {
    opacity: 0.5,
    cursor: 'not-allowed'
  },
  status: { fontSize: '13px' },
  statusOk: { color: '#8fd4a3' },
  statusError: { color: '#ff8484' }
};

/**
 * Prompt panel: description textarea + image picker + duration slider +
 * budget readout + submit button.
 * @returns {JSX.Element}
 */
export default function PromptPanel() {
  const submit = useGenerationStore((s) => s.submit);

  const [prompt, setPrompt] = useState('');
  const [imagePath, setImagePath] = useState('');
  const [imageLabel, setImageLabel] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(DEFAULT_DURATION_SECONDS);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState(null); // {kind: 'ok'|'error', text: string}
  const fileInputRef = useRef(null);

  const hasImage = imagePath.length > 0;

  const handlePromptChange = (e) => {
    setPrompt(e.target.value);
  };

  /**
   * Resolve the picked image into an `imagePath` string:
   * Electron -> absolute path from file.path; browser -> data: URL.
   * @param {ChangeEvent<HTMLInputElement>} e
   */
  const handleFileChange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) {
      return;
    }
    if (typeof file.path === 'string' && file.path.length > 0) {
      setImagePath(file.path);
      setImageLabel(file.path);
      setStatus(null);
      return;
    }
    // Standalone browser build: no filesystem path — fall back to a data: URL.
    const reader = new FileReader();
    reader.onload = () => {
      setImagePath(typeof reader.result === 'string' ? reader.result : '');
      setImageLabel(file.name);
    };
    reader.onerror = () => {
      setStatus({ kind: 'error', text: `Could not read image: ${file.name}` });
      setImagePath('');
      setImageLabel('');
    };
    reader.readAsDataURL(file);
  };

  const handleClearImage = () => {
    setImagePath('');
    setImageLabel('');
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleSliderChange = (e) => {
    setDurationSeconds(Number(e.target.value));
  };

  const handleSubmit = async () => {
    if (submitting) {
      return;
    }
    if (prompt.trim().length === 0) {
      setStatus({ kind: 'error', text: 'Describe the video you want before submitting.' });
      return;
    }
    setStatus(null);
    setSubmitting(true);
    try {
      const job = await submit(prompt, hasImage ? imagePath : undefined, durationSeconds);
      if (job) {
        setStatus({ kind: 'ok', text: `Submitted job ${job.jobId}.` });
      } else {
        // No window.api (browser build): store logged a warning and no-op'd.
        setStatus({ kind: 'error', text: 'Generation backend unavailable (no IPC bridge).' });
      }
    } catch (err) {
      setStatus({
        kind: 'error',
        text: `Submission failed: ${(err && err.message) || String(err)}`
      });
    } finally {
      setSubmitting(false);
    }
  };

  // Budget readout — mirrors ffmpegService: ~3MB per 5s at 32fps.
  const budgetBytes = TARGET_BYTES_PER_SECOND * durationSeconds;
  const totalMbps = ((TARGET_BYTES_PER_SECOND * 8) / 1000).toFixed(1);

  return (
    <section className="prompt-panel" style={styles.panel} aria-label="Generate video">
      <h2 style={styles.title}>Generate a video</h2>

      <div className="prompt-field" style={styles.field}>
        <label htmlFor="prompt-description" style={styles.label}>
          Description
        </label>
        <textarea
          id="prompt-description"
          style={styles.textarea}
          value={prompt}
          onChange={handlePromptChange}
          placeholder="Describe the motion and scene, e.g. 'a slow cinematic pan across a misty forest at dawn'"
        />
      </div>

      <div className="prompt-field" style={styles.field}>
        <span style={styles.label}>Reference image</span>
        <div className="prompt-file-row" style={styles.fileRow}>
          <button
            type="button"
            style={styles.fileButton}
            onClick={() => fileInputRef.current && fileInputRef.current.click()}
          >
            Choose image…
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleFileChange}
            aria-label="Pick a reference image"
          />
          {hasImage ? (
            <>
              <span className="prompt-file-name" style={styles.fileName}>
                {imageLabel}
              </span>
              <button type="button" style={styles.clearButton} onClick={handleClearImage}>
                remove
              </button>
            </>
          ) : (
            <span style={{ fontSize: '12.5px', color: '#77788e' }}>No image selected</span>
          )}
        </div>
      </div>

      <div className="prompt-field" style={styles.field}>
        <label htmlFor="prompt-duration" style={styles.label}>
          Duration
        </label>
        <div className="prompt-slider-row" style={styles.sliderRow}>
          <input
            id="prompt-duration"
            type="range"
            min={MIN_DURATION_SECONDS}
            max={MAX_DURATION_SECONDS}
            step={1}
            value={durationSeconds}
            onChange={handleSliderChange}
            style={styles.slider}
          />
          <span className="prompt-duration-value" style={styles.durationValue}>
            {durationSeconds}s
          </span>
        </div>
        <p className="prompt-readout" style={styles.readout}>
          {FPS} fps · ~{formatMegabytes(budgetBytes)} / {durationSeconds}s · ~{totalMbps} Mbps
          encode budget
        </p>
      </div>

      <div className="prompt-submit-row" style={styles.submitRow}>
        <button
          type="button"
          style={{
            ...styles.submitButton,
            ...(submitting ? styles.submitButtonDisabled : null)
          }}
          onClick={handleSubmit}
          disabled={submitting}
        >
          {submitting ? 'Submitting…' : 'Generate'}
        </button>
        {status && (
          <span
            className={`prompt-status ${status.kind === 'ok' ? 'prompt-status-ok' : 'prompt-status-error'}`}
            style={{ ...styles.status, ...(status.kind === 'ok' ? styles.statusOk : styles.statusError) }}
            role="status"
          >
            {status.text}
          </span>
        )}
      </div>
    </section>
  );
}
