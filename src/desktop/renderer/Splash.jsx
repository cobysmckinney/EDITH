import React, { useEffect, useMemo, useState } from 'react';
import { BRAND } from './brand.js';
import { LogoMark } from './Logo.jsx';
import { readStoredText, writeStoredText } from './stored-flag.js';
import { lineOrVersion } from '../../update/version-scheme.js';

// Per window (sessionStorage): the intro has been shown in this window.
const SHOWN_KEY = 'wingman.splashShown';
// The release whose intro this computer has played in full: its line
// ("27.2") for a calendar version, so a nightly or a fix does not play it
// again; the whole version before 27 (lineOrVersion).
// A copy that played it before 27.1 saved it as edith.introVersion, which
// readStoredText falls back to.
const INTRO_KEY = 'wingman.introVersion';
// The first launch of a release (after an install or an update) plays the
// intro for at least MIN_MS. Later launches leave as soon as the app is
// ready, after BRIEF_MS at the earliest so the splash does not flicker. Either
// way it waits for the app and never holds the window longer than MAX_MS.
// EXIT_MS matches the CSS fade.
const MIN_MS = 1900;
const BRIEF_MS = 400;
const MAX_MS = 4500;
const EXIT_MS = 450;

const introPlayed = version => Boolean(version) && readStoredText(INTRO_KEY) === lineOrVersion(version);
// Storage unavailable: it plays in full again.
const recordIntro = version => writeStoredText(INTRO_KEY, lineOrVersion(version));

// Plays once per window: a renderer reload (crash recovery) skips it.
// Storage unavailable: play it.
function firstLaunch() {
  const storage = globalThis.sessionStorage;
  if (readStoredText(SHOWN_KEY, null, storage)) return false;
  writeStoredText(SHOWN_KEY, '1', storage);
  return true;
}

function useElapsed(ms) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDone(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return done;
}

// Decides the splash phase: 'playing' until the intro has run and the app is
// ready (or the cap passes, or the user skips), then 'leaving', then 'gone'.
// version: the installed release, once known (undefined until then, when the
// intro counts as not played yet).
function useSplashPhase(ready, skipped, version) {
  const [show] = useState(firstLaunch);
  const minPassed = useElapsed(MIN_MS);
  const briefPassed = useElapsed(BRIEF_MS);
  const capPassed = useElapsed(MAX_MS);
  // Read once per version: recording the intro below must not shorten it.
  const repeat = useMemo(() => introPlayed(version), [version]);
  const leaving = show && (skipped || capPassed || (ready && (minPassed || (repeat && briefPassed))));
  useEffect(() => { if (leaving && version && !repeat) recordIntro(version); }, [leaving, version]);
  const [gone, setGone] = useState(!show);
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = setTimeout(() => setGone(true), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (gone) return 'gone';
  return leaving ? 'leaving' : 'playing';
}

// A launch splash over the app shell: the mark settles in over a soft
// gradient glow and the name surfaces beneath it, then it all fades into
// the app. It is decorative (the app beneath stays
// in the accessibility tree) and any click or key skips it. onGone runs once
// it has faded out (at once when it does not play).
export function Splash({ ready, version, onGone }) {
  const [skipped, setSkipped] = useState(false);
  const phase = useSplashPhase(ready, skipped, version);
  useEffect(() => { if (phase === 'gone') onGone?.(); }, [phase]);
  useEffect(() => {
    if (phase !== 'playing') return undefined;
    const skip = () => setSkipped(true);
    window.addEventListener('keydown', skip, { once: true });
    return () => window.removeEventListener('keydown', skip);
  }, [phase]);
  if (phase === 'gone') return null;
  return <div className={`splash${phase === 'leaving' ? ' splash-leaving' : ''}`} aria-hidden="true" onPointerDown={() => setSkipped(true)}>
    <div className="splash-mark">
      <div className="splash-logo"><LogoMark size={88} small={false} /></div>
      <h1 className="splash-word">{BRAND}</h1>
    </div>
  </div>;
}
