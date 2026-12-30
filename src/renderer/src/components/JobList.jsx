import React, { useEffect, useState } from 'react';
import { JOB_STATUS, useGenerationStore } from '../stores/generationStore.js';

/**
 * JobList — status list of generation jobs with per-job Poll and a global
 * Refresh control.
 *
 * Data comes from useGenerationStore (window.api.jobsList / generationPoll);
 * this component only reads `jobs` and calls `poll(jobId)` / `refresh()`.
 *
 * Props:
 *   onSelect(job)  — called when a job row is clicked (StudioPage uses it to
 *                    drive <VideoPreview job={...}>)
 *   selectedJobId  — jobId highlighted as selected (optional)
 */

const STATUS_LABELS = {
  [JOB_STATUS.QUEUED]: 'Queued',
  [JOB_STATUS.RUNNING]: 'Running',
  [JOB_STATUS.DONE]: 'Done',
  [JOB_STATUS.ERROR]: 'Error'
};

const STATUS_COLORS = {
  [JOB_STATUS.QUEUED]: '#b9a86b',
  [JOB_STATUS.RUNNING]: '#7aa7ff',
  [JOB_STATUS.DONE]: '#8fd4a3',
  [JOB_STATUS.ERROR]: '#ff8484'
};

const styles = {
  panel: {
    background: '#1a1c26',
    border: '1px solid #2b2e3d',
    borderRadius: '10px',
    padding: '24px',
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
    minWidth: 0
  },
  header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
  title: { fontSize: '16px', fontWeight: 600, margin: 0, color: '#e6e6f0' },
  refreshButton: {
    background: '#12131a',
    color: '#e6e6f0',
    border: '1px solid #33364a',
    borderRadius: '6px',
    padding: '7px 14px',
    fontSize: '13px',
    cursor: 'pointer'
  },
  empty: {
    border: '1px dashed #33364a',
    borderRadius: '8px',
    padding: '20px',
    textAlign: 'center',
    color: '#77788e',
    fontSize: '13px'
  },
  errorBanner: {
    fontSize: '12.5px',
    color: '#ff8484',
    background: 'rgba(255, 132, 132, 0.08)',
    border: '1px solid rgba(255, 132, 132, 0.4)',
    borderRadius: '6px',
    padding: '8px 12px'
  },
  list: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    maxHeight: '420px',
    overflowY: 'auto'
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    width: '100%',
    boxSizing: 'border-box',
    textAlign: 'left',
    background: '#12131a',
    border: '1px solid #2b2e3d',
    borderRadius: '8px',
    padding: '10px 12px',
    cursor: 'pointer',
    color: '#e6e6f0'
  },
  itemSelected: {
    borderColor: '#4f6ef7',
    boxShadow: '0 0 0 1px #4f6ef7 inset'
  },
  prompt: {
    flex: 1,
    minWidth: 0,
    margin: 0,
    fontSize: '13.5px',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis'
  },
  meta: { fontSize: '11.5px', color: '#77788e', flexShrink: 0 },
  statusBadge: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    flexShrink: 0
  },
  pollButton: {
    flexShrink: 0,
    background: '#12131a',
    color: '#7aa7ff',
    border: '1px solid #33364a',
    borderRadius: '6px',
    padding: '4px 10px',
    fontSize: '12px',
    cursor: 'pointer'
  },
  pollButtonDisabled: {
    opacity: 0.45,
    cursor: 'default'
  }
};

/**
 * One-line summary of a job's parameters.
 * @param {object} job
 * @returns {string}
 */
function jobMeta(job) {
  const parts = [];
  if (job.provider) {
    parts.push(job.provider);
  }
  if (Number.isFinite(Number(job.durationSeconds))) {
    parts.push(`${job.durationSeconds}s`);
  }
  return parts.join(' · ');
}

/**
 * @param {{onSelect?: (job: object) => void, selectedJobId?: string|null}} props
 * @returns {JSX.Element}
 */
export default function JobList({ onSelect, selectedJobId = null }) {
  const jobs = useGenerationStore((s) => s.jobs);
  const poll = useGenerationStore((s) => s.poll);
  const refresh = useGenerationStore((s) => s.refresh);

  const [refreshing, setRefreshing] = useState(false);
  const [pollingId, setPollingId] = useState(null);
  const [error, setError] = useState(null);

  // Initial load + refresh when the window regains focus (jobs change in the
  // main process while the app runs; focus is a cheap moment to re-sync).
  useEffect(() => {
    refresh().catch((err) =>
      console.error('[JobList] initial refresh failed:', err)
    );
    const onFocus = () => {
      refresh().catch(() => {});
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const handleRefresh = async () => {
    if (refreshing) {
      return;
    }
    setError(null);
    setRefreshing(true);
    try {
      await refresh();
    } catch (err) {
      setError(`Refresh failed: ${(err && err.message) || String(err)}`);
    } finally {
      setRefreshing(false);
    }
  };

  const handlePoll = async (event, jobId) => {
    event.stopPropagation(); // don't also select the row
    if (pollingId) {
      return;
    }
    setError(null);
    setPollingId(jobId);
    try {
      await poll(jobId);
    } catch (err) {
      setError(`Poll failed for ${jobId}: ${(err && err.message) || String(err)}`);
    } finally {
      setPollingId(null);
    }
  };

  return (
    <section className="job-list" style={styles.panel} aria-label="Generation jobs">
      <div className="job-list-header" style={styles.header}>
        <h2 style={styles.title}>Jobs</h2>
        <button
          type="button"
          className="job-list-refresh"
          style={styles.refreshButton}
          onClick={handleRefresh}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <p className="job-list-error" style={styles.errorBanner} role="alert">
          {error}
        </p>
      )}

      {jobs.length === 0 ? (
        <div className="job-list-empty" style={styles.empty}>
          No jobs yet. Describe a clip in the panel above and press Generate.
        </div>
        ) : (
        <ul className="job-list-items" style={styles.list}>
          {jobs.map((job) => {
            const pollable = job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.RUNNING;
            const isPolling = pollingId === job.jobId;
            return (
              <li key={job.jobId}>
                <div
                  className={`job-list-item ${selectedJobId === job.jobId ? 'job-list-item-selected' : ''}`}
                  style={{
                    ...styles.item,
                    ...(selectedJobId === job.jobId ? styles.itemSelected : null)
                  }}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect && onSelect(job)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect && onSelect(job);
                    }
                  }}
                >
                  <span
                    className={`job-list-status job-list-status-${job.status}`}
                    style={{ ...styles.statusBadge, color: STATUS_COLORS[job.status] || '#77788e' }}
                  >
                    {STATUS_LABELS[job.status] || job.status}
                  </span>
                  <p style={styles.prompt}>{job.prompt || '(no prompt)'}</p>
                  <span style={styles.meta}>{jobMeta(job)}</span>
                  {pollable && (
                    <button
                      type="button"
                      className="job-list-poll"
                      style={{
                        ...styles.pollButton,
                        ...(isPolling ? styles.pollButtonDisabled : null)
                      }}
                      onClick={(e) => handlePoll(e, job.jobId)}
                      disabled={isPolling}
                    >
                      {isPolling ? '…' : 'Poll'}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
