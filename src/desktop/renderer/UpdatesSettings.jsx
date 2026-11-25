import React, { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { fullTour, latestNews } from './tour-steps.js';

const api = window.edith;
const POLL_MS = 500;

const day = iso => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const releaseLabel = release => `${release.version}${release.commit ? ` (${release.commit.slice(0, 7)})` : ''}${release.releasedAt ? `, ${day(release.releasedAt)}` : ''}`;

function progressText(progress) {
  if (!progress) return 'Preparing…';
  if (progress.phase === 'downloading') {
    const percent = progress.total ? Math.floor((progress.received / progress.total) * 100) : 0;
    return `Downloading… ${percent}% of ${(progress.total / 1_000_000).toFixed(0)} MB`;
  }
  if (progress.phase === 'unpacking') return 'Verifying and unpacking…';
  if (progress.phase === 'installing dependencies') return 'Installing updated dependencies…';
  return 'Restarting EDITH…';
}

function LastUpdate({ last }) {
  if (!last) return null;
  return last.ok
    ? <p className="page-note">Last update: installed {last.to?.slice(0, 7)} on {day(last.at)}.</p>
    : <p className="form-error" role="alert">The last update did not install: {last.error}</p>;
}

// Replays the feature tour, or what the newest release added.
function TourButtons({ version, onStart }) {
  const news = latestNews(version);
  return <div className="tour-row">
    <button type="button" className="outline-button small-button tour-replay" onClick={() => onStart(fullTour())}>Take the tour</button>
    {news && <button type="button" className="outline-button small-button tour-news" onClick={() => onStart(news)}>{news.steps[0].title}</button>}
  </div>;
}

// Settings, Updates: the installed release, a check against the release
// server, and installing a newer release (EDITH restarts).
export function UpdatesSettings({ onError, onStartTour }) {
  const [view, setView] = useState(null);
  const refresh = useCallback(() => api.updates.status().then(setView, onError), [onError]);
  useEffect(() => { refresh(); }, [refresh]);
  const working = view && ['checking', 'installing', 'restarting'].includes(view.phase);
  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [working, refresh]);
  if (!view) return null;
  const check = () => { setView({ ...view, phase: 'checking', error: '' }); api.updates.check().then(setView, onError); };
  const install = () => { setView({ ...view, phase: 'installing', progress: null }); api.updates.install().then(setView, error => { onError(error); refresh(); }); };
  const { current, latest } = view;

  return <section id="settings-updates" className="settings-section" aria-labelledby="settings-updates-title">
    <h2 id="settings-updates-title">Updates</h2>
    <p>Installed: EDITH {releaseLabel(current)}{current.checkout ? ' (git checkout)' : ''}. Releases come from {view.server} and are installed only if signed by the EDITH release key.</p>
    <div className="update-row">
      <button type="button" className="outline-button small-button" onClick={check} disabled={working}>
        {view.phase === 'checking' ? <><span className="spinner" /> Checking…</> : <><Icon name="arrow" size={14} /> Check for updates</>}
      </button>
      {latest && !view.available && view.phase === 'idle' && <span className="tag tag-sage">Up to date</span>}
    </div>
    {latest && view.available && <div className="update-available" role="status">
      <div>
        <strong>EDITH {releaseLabel(latest)} is available</strong>
        {latest.notes && <p>{latest.notes}</p>}
        <small>{(latest.size / 1_000_000).toFixed(0)} MB download. EDITH closes, installs it and opens again; your chats, settings and memory are kept.</small>
      </div>
      {view.phase === 'installing' || view.phase === 'restarting'
        ? <p className="update-progress"><span className="spinner" /> {progressText(view.progress)}</p>
        : view.blocker
          ? <p className="page-note">{view.blocker}</p>
          : <button type="button" className="primary-button small-button" onClick={install} disabled={working}>Update and restart</button>}
    </div>}
    {view.phase === 'error' && <p className="form-error" role="alert">{view.error}</p>}
    <LastUpdate last={view.last} />
    {onStartTour && <TourButtons version={current.version} onStart={onStartTour} />}
  </section>;
}
