import React, { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup } from './ui.jsx';
import { fullTour, latestNews } from './tour-steps.js';

const api = window.edith;
const POLL_MS = 500;

const day = iso => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const releaseLabel = release => `${release.version}${release.commit ? ` (${release.commit.slice(0, 7)})` : ''}${release.releasedAt ? `, ${day(release.releasedAt)}` : ''}`;
const megabytes = bytes => `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;

const PHASES = {
  downloading: 'Downloading changed files',
  'downloading dependencies': 'Downloading dependencies',
  'unpacking dependencies': 'Unpacking dependencies…',
  'installing dependencies': 'Installing dependencies with npm…',
  'downloading runtime': 'Downloading the desktop runtime',
  unpacking: 'Unpacking…',
};

function progressText(progress) {
  const label = PHASES[progress?.phase] ?? 'Preparing…';
  if (!progress?.total) return label.endsWith('…') ? label : `${label}…`;
  const percent = Math.min(100, Math.floor((progress.received / progress.total) * 100));
  return `${label}… ${percent}% of ${megabytes(progress.total)}`;
}

function LastUpdate({ last }) {
  if (!last) return null;
  return last.ok
    ? <p className="page-note">Last update: {last.version ? `EDITH ${last.version} ` : ''}({last.to?.slice(0, 7)}) downloaded on {day(last.at)}.</p>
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

// Stable or beta. Each keeps its own release on disk, so switching back
// does not download again.
function ChannelChoice({ view, disabled, onChoose }) {
  return <div className="channel-choice" role="radiogroup" aria-label="Release channel">
    {[['stable', 'Stable', 'Tested releases.'], ['beta', 'Beta', 'New features first; may have rough edges.']].map(([value, label, hint]) =>
      <label key={value} className={`channel-option${view.channel === value ? ' selected' : ''}`}>
        <input type="radio" name="update-channel" value={value} checked={view.channel === value} disabled={disabled}
          onChange={() => onChoose(value)} />
        <span><strong>{label}</strong> <small>{hint}</small></span>
      </label>)}
  </div>;
}

// Settings, Updates: the installed release, the channel, and background
// downloads that are ready after a restart.
export function UpdatesSettings({ onError, onStartTour }) {
  const [view, setView] = useState(null);
  const refresh = useCallback(() => api.updates.status().then(setView, onError), [onError]);
  useEffect(() => { refresh(); }, [refresh]);
  const working = view && ['checking', 'downloading'].includes(view.phase);
  useEffect(() => {
    if (!working) return undefined;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [working, refresh]);
  if (!view) return null;
  const check = () => { setView({ ...view, phase: 'checking', error: '' }); api.updates.check().then(setView, onError); };
  const choose = channel => { setView({ ...view, channel, phase: 'checking', error: '' }); api.updates.setChannel(channel).then(setView, error => { onError(error); refresh(); }); };
  const restart = () => api.updates.restart().catch(onError);
  const { current, latest, ready } = view;

  return <SettingsGroup id="settings-updates" title="Updates"
    description={<>Running: EDITH {releaseLabel(current)}{current.checkout ? ' (git checkout)' : ''}. EDITH checks {view.server} every few hours and
      downloads newer releases in the background, installing only those signed by the EDITH release key.</>}>
    {!view.blocker && <ChannelChoice view={view} disabled={working} onChoose={choose} />}
    <div className="update-row">
      <button type="button" className="outline-button small-button" onClick={check} disabled={working}>
        {view.phase === 'checking' ? <><span className="spinner" /> Checking…</> : <><Icon name="arrow" size={14} /> Check now</>}
      </button>
      {latest && !view.available && !ready && view.phase === 'idle' && <span className="tag tag-sage">Up to date</span>}
      {view.checkedAt && <small className="page-note">Last checked {new Date(view.checkedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</small>}
    </div>
    {view.phase === 'downloading' && <p className="update-progress"><span className="spinner" /> {progressText(view.progress)}</p>}
    {ready && <div className="update-available" role="status">
      <div>
        <strong>EDITH {releaseLabel(ready)} is ready</strong>
        {latest?.commit === ready.commit && latest.notes && <p className="update-notes">{latest.notes}</p>}
        <small>Restarting opens it at once. Chats that are working keep going and open in the new window when they finish.</small>
      </div>
      <button type="button" className="primary-button small-button" onClick={restart}>Restart to update</button>
    </div>}
    {view.blocker && latest && view.available && <p className="page-note update-blocked">EDITH {releaseLabel(latest)} is available. {view.blocker}</p>}
    {view.phase === 'error' && <p className="form-error" role="alert">{view.error}</p>}
    <LastUpdate last={view.last} />
    {onStartTour && <TourButtons version={current.version} onStart={onStartTour} />}
  </SettingsGroup>;
}
