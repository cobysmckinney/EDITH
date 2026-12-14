import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsGroup, useLoader } from './ui.jsx';
import { whatsNewTitle } from './whats-new-view.js';
import { fullTour, latestNews } from './tour-steps.js';
import { automaticUpdates, updateStatus, progressPercent, progressText, releaseDetails, releaseName } from './updates-view.js';
import { displayVersion } from '../../update/version-scheme.js';

const api = window.wingman;

const day = iso => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const time = iso => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const shortCommit = commit => (commit ? commit.slice(0, 7) : '');
const CHANNELS = [
  ['stable', 'Stable', 'Tested releases. Recommended for everyday work.'],
  ['beta', 'Beta', 'New features first; may have rough edges.'],
];

// A bar while a release downloads; without a known size it only moves.
function ProgressMeter({ progress }) {
  const percent = progressPercent(progress);
  return <div className="update-meter">
    <div className={`update-meter-track${percent === null ? ' indeterminate' : ''}`} role="progressbar" aria-label="Update download"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      <span style={percent === null ? undefined : { width: `${percent}%` }} />
    </div>
    <small className="update-progress">{progressText(progress)}</small>
  </div>;
}

// The top of the tab: where Wingman stands now, and the one thing to do next.
function StatusCard({ view, working, onCheck, onRestart, onRetry, onInstall, restarting }) {
  const status = updateStatus(view);
  const { current } = view;
  const notes = status.notes;
  return <section id="settings-updates" className={`update-hero tone-${status.tone}`} data-state={status.state} aria-labelledby="settings-updates-title">
    <div className="update-hero-main">
      <span className="update-hero-icon" aria-hidden="true">
        {status.state === 'checking' ? <span className="spinner" /> : <Icon name={status.icon} size={20} />}
      </span>
      <div className="update-hero-copy">
        <h3 id="settings-updates-title">{status.title}</h3>
        <p className="update-hero-running"><span>Running: {releaseName(current)}</span>
          {releaseDetails(current, view.channel) && <code className="update-hero-details">{releaseDetails(current, view.channel)}</code>}
          {current.releasedAt && <span>Released {day(current.releasedAt)}</span>}
          {current.checkout && <span className="tag">git checkout</span>}
        </p>
        {status.detail && <p className={status.state === 'error' ? 'form-error update-hero-detail' : 'update-hero-detail'}
          role={status.state === 'error' ? 'alert' : undefined}>{status.detail}</p>}
      </div>
      <div className="update-hero-action">
        {status.state === 'ready'
          ? <button type="button" className="primary-button" onClick={onRestart} disabled={restarting}>
            <Icon name="reload" size={14} /> {restarting ? 'Restarting…' : 'Restart to update'}</button>
          : status.state === 'fallback'
          ? <button type="button" className="primary-button" onClick={onRetry} disabled={restarting}>
            <Icon name="reload" size={14} /> {restarting ? 'Restarting…' : 'Try again'}</button>
          : ['needs-admin', 'installing'].includes(status.state)
          ? <button type="button" className="primary-button" onClick={onInstall} disabled={working}>
            <Icon name="shield" size={14} /> {view.phase === 'installing' ? 'Installing…' : 'Install update'}</button>
          : <button type="button" className="outline-button small-button" onClick={onCheck} disabled={working}>
            {view.phase === 'checking' ? 'Checking…' : view.phase === 'updating' ? 'Updating…' : <><Icon name="reload" size={14} /> Check now</>}</button>}
        {view.checkedAt && <small>Checked {time(view.checkedAt)}</small>}
      </div>
    </div>
    {['downloading', 'installing', 'updating'].includes(status.state) && <ProgressMeter progress={view.progress} />}
    {notes && <div className="update-notes-block">
      <strong>What's new in Wingman {notes.version}</strong>
      <p className="update-notes">{notes.text}</p>
    </div>}
    {status.state === 'ready' && <small className="update-hero-foot">Chats that are working keep going and open in the new window when they finish.</small>}
  </section>;
}

// Stable or beta. Each keeps its own release on disk, so switching back
// does not download again.
function ChannelChoice({ view, disabled, onChoose }) {
  return <SettingsGroup id="settings-update-channel" title="Release channel"
    description="Each channel keeps its own release on this computer, so switching back does not download it again.">
    <div className="channel-choice" role="radiogroup" aria-label="Release channel">
      {CHANNELS.map(([value, label, hint]) =>
        <label key={value} className={`channel-option${view.channel === value ? ' selected' : ''}${disabled ? ' disabled' : ''}`}>
          <input type="radio" name="update-channel" value={value} checked={view.channel === value} disabled={disabled}
            onChange={() => onChoose(value)} />
          <span className="channel-radio" aria-hidden="true" />
          <span className="channel-copy"><strong>{label}</strong><small>{hint}</small></span>
        </label>)}
    </div>
  </SettingsGroup>;
}

// Where Wingman is installed under Program Files: whether Windows installs
// updates by itself (the Wingman Update task), and turning that on once.
function AutomaticUpdates({ view, working, onTurnOn }) {
  const automatic = automaticUpdates(view);
  if (!automatic) return null;
  return <SettingsGroup id="settings-update-automatic" title="Automatic updates" description={automatic.detail}>
    {automatic.state === 'missing' && <div className="tour-row">
      <button type="button" className="outline-button small-button" onClick={onTurnOn} disabled={working}>
        <Icon name="shield" size={14} /> {view.progress?.phase === 'turning-on' ? 'Turning on…' : 'Turn on automatic updates'}</button>
    </div>}
  </SettingsGroup>;
}

// Where releases come from, and how the last one went.
function UpdateDetails({ view }) {
  const { last } = view;
  return <SettingsGroup id="settings-update-details" title="How updates work"
    description="Wingman checks every few hours and downloads newer releases in the background. Only releases signed by the Wingman release key are installed, and every file is checked against the signed list before it is used.">
    <dl className="update-facts">
      <div><dt>Release server</dt><dd><code>{view.server}</code></dd></div>
      <div><dt>Last checked</dt><dd>{view.checkedAt ? `${day(view.checkedAt)}, ${time(view.checkedAt)}` : 'Not yet since Wingman started'}</dd></div>
      {last && <div><dt>Last update</dt><dd>{last.ok
        ? <>{last.version ? `Wingman ${displayVersion(last.version)}` : 'A release'} {last.to && <code>{shortCommit(last.to)}</code>} downloaded {day(last.at)}</>
        : <span className="form-error" role="alert">Did not install: {last.error}</span>}</dd></div>}
    </dl>
  </SettingsGroup>;
}

// The notes of the release running now, as its update carried them
// (tour.status().notes): where the What's new card's "All release notes" goes.
function RunningNotes({ version }) {
  const { data } = useLoader(api.tour.status);
  const notes = typeof data?.notes === 'string' ? data.notes.trim() : '';
  if (!notes) return null;
  return <SettingsGroup id="settings-release-notes" title={whatsNewTitle(version)}>
    <p className="update-notes update-notes-running">{notes}</p>
  </SettingsGroup>;
}

// Replays the feature tour, or what the newest release added.
function TourButtons({ version, onStart }) {
  const news = latestNews(version);
  return <SettingsGroup id="settings-tour" title="Tour" description="A short walk through Wingman, or what this release added.">
    <div className="tour-row">
      <button type="button" className="outline-button small-button tour-replay" onClick={() => onStart(fullTour())}><Icon name="play" size={14} /> Take the tour</button>
      {news && <button type="button" className="outline-button small-button tour-news" onClick={() => onStart(news)}><Icon name="help" size={14} /> {news.steps[0].title}</button>}
    </div>
  </SettingsGroup>;
}

// Settings, Updates: the installed release, the channel, and background
// downloads that are ready after a restart.
// status: the app's update view (store.updateStatus, kept current by main's
// update-status events); onStatus(view) hands it a view a request returned.
export function UpdatesSettings({ status, onStatus, onError, onStartTour, onBeforeRestart }) {
  // What a click changed, shown until the next view arrives.
  const [pending, setPending] = useState(null);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => setPending(null), [status]);
  useEffect(() => { if (!status) api.updates.status().then(onStatus, onError); }, []);
  const view = status && pending ? { ...status, ...pending } : status;
  if (!view) return <p className="page-note">Loading updates…</p>;
  const working = ['checking', 'downloading', 'installing', 'updating'].includes(view.phase);
  const failed = error => { setPending(null); onError(error); };
  const check = () => { setPending({ phase: 'checking', error: '' }); api.updates.check().then(onStatus, failed); };
  const choose = channel => { setPending({ channel, phase: 'checking', error: '' }); api.updates.setChannel(channel).then(onStatus, failed); };
  const install = () => { setPending({ phase: 'installing', error: '', progress: { phase: 'installing' } }); api.updates.install().then(onStatus, failed); };
  const turnOn = () => { setPending({ phase: 'installing', error: '', progress: { phase: 'turning-on' } }); api.updates.turnOnAutomatic().then(onStatus, failed); };
  // onBeforeRestart: what the next window brings back (restart-restore.js),
  // handed to main with the restart.
  const beforeRestart = () => { try { return onBeforeRestart?.() ?? null; } catch { return null; } };
  const restart = () => { setRestarting(true); api.updates.restart(beforeRestart()).catch(error => { setRestarting(false); onError(error); }); };
  const retry = () => { setRestarting(true); api.updates.retry(beforeRestart()).catch(error => { setRestarting(false); onError(error); }); };

  return <>
    <StatusCard view={view} working={working} onCheck={check} onRestart={restart} onRetry={retry} onInstall={install} restarting={restarting} />
    <AutomaticUpdates view={view} working={working} onTurnOn={turnOn} />
    {!view.blocker && <ChannelChoice view={view} disabled={working} onChoose={choose} />}
    <RunningNotes version={view.current.version} />
    <UpdateDetails view={view} />
    {onStartTour && <TourButtons version={view.current.version} onStart={onStartTour} />}
  </>;
}
