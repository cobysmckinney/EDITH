import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup } from './ui.jsx';
import { fullTour, latestNews } from './tour-steps.js';
import { byteLabel } from './text-format.js';

const api = window.edith;

const day = iso => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const releaseLabel = release => `${release.version}${release.commit ? ` (${release.commit.slice(0, 7)})` : ''}${release.releasedAt ? `, ${day(release.releasedAt)}` : ''}`;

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
  return `${label}… ${percent}% of ${byteLabel(progress.total)}`;
}

function LastUpdate({ last }) {
  if (!last) return null;
  return last.ok
    ? <p className="page-note">Last update: {last.version ? `Wingman ${last.version} ` : ''}({last.to?.slice(0, 7)}) downloaded on {day(last.at)}.</p>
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
// status: the app's update view (store.updateStatus, kept current by main's
// update-status events); onStatus(view) hands it a view a request returned.
export function UpdatesSettings({ status, onStatus, onError, onStartTour }) {
  // What a click changed, shown until the next view arrives.
  const [pending, setPending] = useState(null);
  useEffect(() => setPending(null), [status]);
  useEffect(() => { if (!status) api.updates.status().then(onStatus, onError); }, []);
  const view = status && pending ? { ...status, ...pending } : status;
  const working = view && ['checking', 'downloading'].includes(view.phase);
  if (!view) return null;
  const failed = error => { setPending(null); onError(error); };
  const check = () => { setPending({ phase: 'checking', error: '' }); api.updates.check().then(onStatus, failed); };
  const choose = channel => { setPending({ channel, phase: 'checking', error: '' }); api.updates.setChannel(channel).then(onStatus, failed); };
  const restart = () => api.updates.restart().catch(onError);
  const { current, latest, ready } = view;

  return <SettingsGroup id="settings-updates" title="Updates"
    description={<>Running: Wingman {releaseLabel(current)}{current.checkout ? ' (git checkout)' : ''}. Wingman checks {view.server} every few hours and
      downloads newer releases in the background, installing only those signed by the Wingman release key.</>}>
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
        <strong>Wingman {releaseLabel(ready)} is ready</strong>
        {latest?.commit === ready.commit && latest.notes && <p className="update-notes">{latest.notes}</p>}
        <small>Restarting opens it at once. Chats that are working keep going and open in the new window when they finish.</small>
      </div>
      <button type="button" className="primary-button small-button" onClick={restart}>Restart to update</button>
    </div>}
    {view.blocker && latest && view.available && <p className="page-note update-blocked">Wingman {releaseLabel(latest)} is available. {view.blocker}</p>}
    {view.phase === 'error' && <p className="form-error" role="alert">{view.error}</p>}
    <LastUpdate last={view.last} />
    {onStartTour && <TourButtons version={current.version} onStart={onStartTour} />}
  </SettingsGroup>;
}
