import React from 'react';

/**
 * VideoPreview — plays the normalized MP4 of a finished job and offers a
 * download link.
 *
 * The job's `outputPath` is an absolute local path written by the main process
 * (ffmpegService -> jobQueueService.outputPath). A <video> element cannot use
 * a bare filesystem path, so it is converted to a `file:///` URL here. Media
 * loads when the renderer itself runs from a file:// origin (the packaged
 * app); under the Vite dev server (http://localhost:5173) Chromium blocks
 * cross-origin file:// media, and the player shows a readable hint instead of
 * failing silently.
 *
 * Props:
 *   job        — the job record to preview (status 'done' with outputPath)
 *   busy       — optional; when true a lightweight "working" hint is shown
 */

const styles = {
  panel: {
    background: '#1a1c26',
    border: '1px solid #2b2e3d',
    borderRadius: '10px',
    padding: '24px',
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    minHeight: '280px'
  },
  title: { fontSize: '16px', fontWeight: 600, margin: 0, color: '#e6e6f0' },
  placeholder: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: '1px dashed #33364a',
    borderRadius: '8px',
    color: '#77788e',
    fontSize: '13.5px',
    padding: '24px',
    textAlign: 'center',
    lineHeight: 1.6
  },
  video: {
    width: '100%',
    background: '#000000',
    borderRadius: '8px',
    maxHeight: '420px'
  },
  meta: { fontSize: '12.5px', color: '#77788e', margin: 0 },
  downloadRow: { display: 'flex', alignItems: 'center', gap: '14px' },
  downloadLink: {
    display: 'inline-block',
    background: '#2a3f2f',
    color: '#8fd4a3',
    border: '1px solid #3a5c42',
    borderRadius: '6px',
    padding: '8px 18px',
    fontSize: '13.5px',
    fontWeight: 600,
    textDecoration: 'none',
    cursor: 'pointer'
  },
  warn: {
    fontSize: '12px',
    color: '#b9a86b',
    lineHeight: 1.5
  }
};

/**
 * Convert an absolute local filesystem path into a file:// URL usable as
 * media src. Percent-encodes spaces and special characters; already-URL
 * values (http(s):/file:/data:) are returned untouched.
 * @param {string} outputPath
 * @returns {string}
 */
function toMediaUrl(outputPath) {
  if (typeof outputPath !== 'string' || outputPath.length === 0) {
    return '';
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(outputPath)) {
    return outputPath;
  }
  // Normalize windows backslashes, then percent-encode each path segment.
  const normalized = outputPath.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/**
 * Preview pane for one job's rendered video.
 * @param {{job?: object|null, busy?: boolean}} props
 * @returns {JSX.Element}
 */
export default function VideoPreview({ job, busy = false }) {
  const isDone = Boolean(job && job.status === 'done' && job.outputPath);
  const mediaUrl = isDone ? toMediaUrl(job.outputPath) : '';
  const fileName = isDone
    ? String(job.outputPath).replace(/\\/g, '/').split('/').pop()
    : '';

  let body;
  if (isDone) {
    body = (
      <>
        <video
          className="video-preview-player"
          style={styles.video}
          src={mediaUrl}
          controls
          // key forces a clean reload when switching between finished jobs.
          key={mediaUrl}
        >
          Your browser cannot play this video format.
        </video>
        <p className="video-preview-meta" style={styles.meta}>
          {fileName} · job {job.jobId}
          {Number.isFinite(Number(job.durationSeconds))
            ? ` · ${job.durationSeconds}s`
            : ''}
        </p>
        <div className="video-preview-download-row" style={styles.downloadRow}>
          <a
            className="video-preview-download"
            style={styles.downloadLink}
            href={mediaUrl}
            download={fileName}
          >
            Download MP4
          </a>
        </div>
        <p className="video-preview-warn" style={styles.warn}>
          If playback fails under the Vite dev server, this is Chromium blocking
          file:// media from an http:// origin — it plays normally in the
          packaged (file://) app.
        </p>
      </>
    );
  } else if (busy) {
    body = (
      <div className="video-preview-placeholder" style={styles.placeholder}>
        Working on it — the clip appears here when the job finishes.
      </div>
    );
  } else if (job) {
    body = (
      <div className="video-preview-placeholder" style={styles.placeholder}>
        {job.status === 'error'
          ? `This job failed: ${job.error || 'unknown error'}`
          : 'This job has not finished rendering yet. Use Poll to check its status.'}
      </div>
    );
  } else {
    body = (
      <div className="video-preview-placeholder" style={styles.placeholder}>
        No job selected. Submit a generation or pick one from the job list.
      </div>
    );
  }

  return (
    <section className="video-preview" style={styles.panel} aria-label="Video preview">
      <h2 style={styles.title}>Preview</h2>
      {body}
    </section>
  );
}
