import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Button, SettingsGroup, useLoader } from './ui.jsx';
import { whatsNewLines, whatsNewTitle } from './whats-new-view.js';
import { fullTour, latestNews } from './tour-steps.js';
import { automaticUpdates, updateStatus, progressPercent, progressText, releaseDetails, releaseName } from './updates-view.js';
import { displayVersion } from '../../update/version-scheme.js';

const api = window.orion;

const day = iso => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const time = iso => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const shortCommit = commit => (commit ? commit.slice(0, 7) : '');
const CHANNELS = [
  ['stable', 'Stable', 'Tested releases. Recommended for everyday work.'],
  ['beta', 'Beta', 'Try new features early. Some may still change.'],
];

// A bar while a release downloads; without a known size it only moves.
function ProgressMeter({ progress }) {
  const percent = progressPercent(progress);
  return <div className="update-meter">
    <div className={`update-meter-track${percent === null ? ' indeterminate' : ''}`} role="progressbar" aria-label="Update download"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      <span style={percent === null ? undefined : { width: `${percent}%` }} />
    </div>
    <small className="update-progress inline-row subtext">{progressText(progress)}</small>
  </div>;
}

// The top of the tab: where Orion stands now, and the one thing to do next.
function StatusCard({ view, working, onCheck, onRestart, onRetry, onInstall, restarting }) {
  const status = updateStatus(view);
  const { current } = view;
  const notes = status.notes;
  const channel = current.channel ?? (view.channel && `Tracks ${view.channel}`);
  const detail = status.state === 'current' ? view.nodeNotice : status.detail;
  return <section id="settings-updates" className={`update-hero tone-${status.tone}`} data-state={status.state} aria-labelledby="settings-updates-title">
    <div className="update-hero-main">
      <span className="update-hero-icon" aria-hidden="true">
        {status.state === 'checking' ? <span className="spinner" /> : <Icon name={status.icon} size={20} />}
      </span>
      <div className="update-hero-copy">
        <h3 id="settings-updates-title">{status.state === 'unchecked' ? 'No check yet' : status.title}</h3>
        <p className="update-hero-running wrap-row subtext"><span>Running: {releaseName(current)}</span>
          {channel && <span className="tag">{channel}</span>}
        </p>
        {detail && <p className={status.state === 'error' ? 'form-error update-hero-detail subtext' : 'update-hero-detail subtext'}
          role={status.state === 'error' ? 'alert' : undefined}>{detail}</p>}
      </div>
      <div className="update-hero-action vstack">
        {status.state === 'ready'
          ? <Button variant="primary" icon="reload" onClick={onRestart} disabled={working}> {restarting ? 'Restarting…' : 'Restart to update'}</Button>
          : status.state === 'fallback'
          ? <Button variant="primary" icon="reload" onClick={onRetry} disabled={working}> {restarting ? 'Restarting…' : 'Try again'}</Button>
          : ['needs-admin', 'installing'].includes(status.state)
          ? <Button variant="primary" icon="shield" onClick={onInstall} disabled={working}> {view.phase === 'installing' ? 'Installing…' : 'Install update'}</Button>
          : <Button small onClick={onCheck} disabled={working}>
            {view.phase === 'checking' ? 'Checking…' : view.phase === 'updating' ? 'Updating…' : <><Icon name="reload" size={14} /> Check now</>}</Button>}
        {view.checkedAt && <small>Checked {time(view.checkedAt)}</small>}
      </div>
    </div>
    {['downloading', 'installing', 'updating'].includes(status.state) && <ProgressMeter progress={view.progress} />}
    {notes && <div className="update-notes-block">
      <strong>What's new in Orion {notes.version}</strong>
      <p className="update-notes subtext">{notes.text}</p>
    </div>}
    {status.state === 'ready' && <small className="update-hero-foot caption">Wait for running tasks to finish. Orion will reopen your bot with its current draft.</small>}
  </section>;
}

// Stable or beta. Each keeps its own release on disk, so switching back
// does not download again.
function ChannelChoice({ view, disabled, onChoose }) {
  return <SettingsGroup id="settings-update-channel" title="Release channel"
    description="Orion keeps both versions on this computer so you can switch back.">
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

// Where Orion is installed under Program Files: whether Windows installs
// updates by itself (the Orion Update task), and turning that on once.
function AutomaticUpdates({ view, working, onTurnOn }) {
  const automatic = automaticUpdates(view);
  if (!automatic) return null;
  return <SettingsGroup id="settings-update-automatic" title="Automatic updates" description={automatic.detail}>
    {automatic.state === 'missing' && <div className="tour-row">
      <Button small icon="shield" onClick={onTurnOn} disabled={working}> {view.progress?.phase === 'turning-on' ? 'Turning on…' : 'Turn on automatic updates'}</Button>
    </div>}
  </SettingsGroup>;
}

// Where releases come from, and how the last one went.
function UpdateDetails({ view }) {
  const { current, last } = view;
  return <SettingsGroup id="settings-update-details" title="How updates work"
    description={view.blocker || 'Orion checks every few hours and downloads updates in the background. It verifies the release signature and each file before installing.'}>
    <dl className="update-facts">
      <div><dt>Build</dt><dd><code>{releaseDetails(current, view.channel)}</code>{current.checkout && ' (git checkout)'}</dd></div>
      {current.releasedAt && <div><dt>Released</dt><dd>{day(current.releasedAt)}</dd></div>}
      <div><dt>Release server</dt><dd><code>{view.server}</code></dd></div>
      <div><dt>Last checked</dt><dd>{view.checkedAt ? `${day(view.checkedAt)}, ${time(view.checkedAt)}` : 'Not yet since Orion started'}</dd></div>
      {last && <div><dt>Last update</dt><dd>{last.ok
        ? <>{last.version ? `Orion ${displayVersion(last.version)}` : 'A release'} {last.to && <code>{shortCommit(last.to)}</code>} downloaded {day(last.at)}</>
        : <span className="form-error" role="alert">Did not install: {last.error}</span>}</dd></div>}
    </dl>
  </SettingsGroup>;
}

// The notes of the release running now, as its update carried them
// (tour.status().notes): where the What's new card's "All release notes" goes.
function RunningNotes({ version, target }) {
  const { data, error } = useLoader(api.tour.status);
  const requested = target?.anchor === 'release-notes';
  const [full, setFull] = useState(requested);
  useEffect(() => { if (requested) setFull(true); }, [target]);
  const notes = typeof data?.notes === 'string' ? data.notes.trim() : '';
  if (!notes && !requested) return null;
  const lines = notes.length > 360 ? whatsNewLines(notes, 3) : [];
  const action = lines.length > 0 && <Button small aria-expanded={full} aria-controls="release-copy" onClick={() => setFull(value => !value)}>
    {full ? 'Highlights' : 'Full notes'}</Button>;
  return <SettingsGroup id="settings-release-notes" title={whatsNewTitle(version)} action={action}>
    {action && !full
      ? <ul id="release-copy" className="update-highlights subtext">{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
      : <p id="release-copy" className="update-notes subtext update-notes-running">
        {notes || error || (data ? 'This build has no release notes.' : 'Loading release notes…')}
      </p>}
  </SettingsGroup>;
}

// Replays the feature tour, or what the newest release added.
function TourButtons({ version, onStart }) {
  const news = latestNews(version);
  return <SettingsGroup id="settings-tour" title="Tour and feature guide">
    <div className="tour-row">
      <Button small className="tour-replay" icon="play" onClick={() => onStart(fullTour())}> Take the tour</Button>
      {news && <Button small className="tour-news" icon="help" onClick={() => onStart(news)}> {news.steps[0].title}</Button>}
    </div>
  </SettingsGroup>;
}

// Use the same progress and pending action as the sidebar and boot notice.
export function UpdatesSettings({ target, view, load, onStartTour, working, restarting, check, choose, install, turnOn, restart, retry }) {
  const { error, reload } = useLoader(load);
  if (!view) return error
    ? <div className="wrap-row"><span role="alert" className="form-error">{error}</span><Button onClick={reload}>Try again</Button></div>
    : <p className="page-note">Loading updates…</p>;
  return <>
    <StatusCard view={view} working={working} onCheck={check} onRestart={restart} onRetry={retry} onInstall={install} restarting={restarting} />
    <AutomaticUpdates view={view} working={working} onTurnOn={turnOn} />
    {!view.blocker && <ChannelChoice view={view} disabled={working} onChoose={choose} />}
    <RunningNotes version={view.current.version} target={target} />
    <UpdateDetails view={view} />
    {onStartTour && <TourButtons version={view.current.version} onStart={onStartTour} />}
  </>;
}
