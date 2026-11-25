import React, { useEffect, useState } from 'react';
import { Meander } from './Welcome.jsx';
import { BRAND } from './brand.js';

const SHOWN_KEY = 'edith.splashShown';
const TAGLINE = 'Even Dead I\u2019m The Hero';
// The intro plays for at least MIN_MS, waits for the app to be ready, and
// never holds the window longer than MAX_MS. EXIT_MS matches the CSS fade.
const MIN_MS = 1900;
const MAX_MS = 4500;
const EXIT_MS = 450;

// Plays once per window: a renderer reload (crash recovery) skips it.
function firstLaunch() {
  try {
    if (sessionStorage.getItem(SHOWN_KEY)) return false;
    sessionStorage.setItem(SHOWN_KEY, '1');
  } catch { /* storage unavailable: play it */ }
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
function useSplashPhase(ready, skipped) {
  const [show] = useState(firstLaunch);
  const minPassed = useElapsed(MIN_MS);
  const capPassed = useElapsed(MAX_MS);
  const leaving = show && (skipped || capPassed || (minPassed && ready));
  const [gone, setGone] = useState(!show);
  useEffect(() => {
    if (!leaving) return undefined;
    const timer = setTimeout(() => setGone(true), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (gone) return 'gone';
  return leaving ? 'leaving' : 'playing';
}

// A launch splash over the app shell. It is decorative (the app beneath stays
// in the accessibility tree) and any click or key skips it. onGone runs once
// it has faded out (at once when it does not play).
export function Splash({ ready, onGone }) {
  const [skipped, setSkipped] = useState(false);
  const phase = useSplashPhase(ready, skipped);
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
      <h1 className="splash-word">
        {[...BRAND].map((letter, index) => <span key={index} style={{ '--i': index }}>{letter}</span>)}
      </h1>
      <div className="splash-band"><Meander id="splash-meander" /></div>
      <p className="splash-tagline">{TAGLINE}</p>
    </div>
  </div>;
}
