import React, { useEffect, useRef, useState } from 'react';
import PromptPanel from '../components/PromptPanel.jsx';
import VideoPreview from '../components/VideoPreview.jsx';
import JobList from '../components/JobList.jsx';
import { useGenerationStore } from '../stores/generationStore.js';

/**
 * StudioPage — the main workspace: prompt/submission panel, live preview of a
 * finished render, and the job history list.
 *
 * Wiring:
 *   - <PromptPanel> submits via useGenerationStore.submit().
 *   - <JobList> lists every job (newest first) with per-job Poll + Refresh;
 *     clicking a row selects it.
 *   - <VideoPreview> plays the selected job's normalized MP4. A just-submitted
 *     job is auto-selected so its "working…" state is visible immediately.
 *
 * Selection state is local to this page (not persisted).
 */

const styles = {
  page: {
    minHeight: '100%',
    background: '#12131a',
    color: '#e6e6f0',
    fontFamily: "'Segoe UI', system-ui, -apple-system, sans-serif",
    padding: '24px 32px',
    boxSizing: 'border-box'
  },
  header: { display: 'flex', alignItems: 'baseline', gap: '16px', marginBottom: '20px' },
  title: { fontSize: '22px', margin: 0, fontWeight: 600 },
  subtitle: { fontSize: '13px', color: '#9a9ab0', margin: 0 },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'minmax(320px, 460px) minmax(0, 1fr)',
    gap: '20px',
    alignItems: 'start'
  },
  leftColumn: {
    display: 'flex',
    flexDirection: 'column',
    gap: '20px',
    minWidth: 0
  }
};

export default function StudioPage() {
  const jobs = useGenerationStore((s) => s.jobs);

  const [selectedJobId, setSelectedJobId] = useState(null);
  const lastSeenJobIdRef = useRef(null);

  // Auto-select the newest job whenever a new one appears (initial load shows
  // the most recent history entry; after a submit, the fresh job is shown).
  useEffect(() => {
    const newest = jobs.length > 0 ? jobs[0] : null;
    if (newest && newest.jobId !== lastSeenJobIdRef.current) {
      lastSeenJobIdRef.current = newest.jobId;
      setSelectedJobId(newest.jobId);
    }
  }, [jobs]);

  const selectedJob =
    jobs.find((job) => job && job.jobId === selectedJobId) || null;

  const handleSelectJob = (job) => {
    if (job && job.jobId) {
      setSelectedJobId(job.jobId);
    }
  };

  return (
    <div className="studio-page" style={styles.page}>
      <header className="studio-header" style={styles.header}>
        <h1 style={styles.title}>Studio</h1>
        <p style={styles.subtitle}>
          Image-to-video generation — describe a clip, pick a reference image,
          and track renders.
        </p>
      </header>

      <div className="studio-grid" style={styles.grid}>
        <div className="studio-left" style={styles.leftColumn}>
          <PromptPanel />
          <JobList onSelect={handleSelectJob} selectedJobId={selectedJobId} />
        </div>

        <VideoPreview job={selectedJob} />
      </div>
    </div>
  );
}
