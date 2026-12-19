import React, { createContext, memo, useContext, useMemo, useState } from 'react';
import { botLook, facePaint, MAIN_BOT } from './bot-appearance.js';
import { faceShape } from './bot-shape.js';
import { readStoredText, writeStoredText } from './stored-flag.js';
import { useChange, useStoredFlag } from './ui.jsx';

const LOOKS_KEY = 'orion.botLooks';
const Profiles = createContext({ lookFor: botLook, animate: true });
export const useBotProfiles = () => useContext(Profiles);
export const SpeakingBot = createContext(MAIN_BOT);

// Keep the distinguishing suffix visible even when the name is truncated.
export function BotBadge({ bot }) {
  if (bot.id === MAIN_BOT) return <span className="main-label">Main</span>;
  return bot.qualifiedName ? <span className="main-label" title={`@${bot.handle}`}>~{bot.id}</span> : null;
}

export function BotOwner({ bot }) {
  if (!bot.qualifiedName) return <span className="truncate" title={bot.handle && `@${bot.handle}`}>{bot.name}</span>;
  return <span className="bot-owner inline-row" title={bot.qualifiedName}>
    <span className="truncate">{bot.name}</span> <BotBadge bot={bot} />
  </span>;
}

function readLooks() {
  try {
    const looks = JSON.parse(readStoredText(LOOKS_KEY));
    if (looks && typeof looks === 'object' && !Array.isArray(looks)) return looks;
  } catch { /* use the built-in looks */ }
  return {};
}

// Local display preferences only. A profile change updates the sidebar,
// header and already rendered replies together, even without storage.
export function BotProfiles({ children }) {
  const [looks, setLooks] = useState(readLooks);
  const [animate, setAnimate] = useStoredFlag('orion.animateBots', true);
  useChange(looks, next => writeStoredText(LOOKS_KEY, JSON.stringify(next)));
  const profiles = useMemo(() => {
    const saved = new Map(Object.entries(looks).map(([id, look]) => [id, botLook(id, look)]));
    return {
      animate, setAnimate,
      lookFor: (id = MAIN_BOT) => saved.get(id) ?? botLook(id),
      saveLook(id, look) {
        // A bot can finish saving after a different profile was edited.
        setLooks(current => {
          const next = { ...current };
          if (look) next[id] = botLook(id, look);
          else delete next[id];
          return next;
        });
      },
    };
  }, [looks, animate]);
  return <Profiles.Provider value={profiles}>{children}</Profiles.Provider>;
}

// One silhouette and two strokes. The outer group leans and the inner group
// looks around the face's own origin. Old replies stay still.
export const BotAvatar = memo(function BotAvatar({ id, look, size = 40, state = 'still' }) {
  const { lookFor, animate } = useBotProfiles();
  const speaker = useContext(SpeakingBot);
  const { shape, color } = look ?? lookFor(id ?? speaker);
  const face = useMemo(() => faceShape(shape), [shape]);
  const { base, path, tilt, gaze, x, y } = face;
  const { fill, eyes, edge } = facePaint(color);
  return <svg className={`bot-avatar face-${state}${animate || state === 'still' ? '' : ' face-still'}`} aria-hidden="true"
    width={size} height={size} viewBox="0 0 64 64" fill="none" style={{ '--blink': `-${.32 + base * .67}s` }}>
    <g className="sway"><g transform={`rotate(${tilt} 32 32)`}>
      <path d={path} fill={fill} stroke={edge ? 'var(--line-strong)' : undefined} vectorEffect="non-scaling-stroke" />
      <g transform={`translate(${x} ${y}) rotate(${gaze}) scale(${face.eyes})`} stroke={eyes} strokeLinecap="round">
        <g className="turn-eyes"><g className="glance">
          {state === 'done'
            ? <path strokeWidth="5.25" d="M-11 1.75 Q-7 -6 -2.7 1.75 M3.5 1.25 Q7.25 -6.6 11.25 1.25" />
            : <g className="lids"><path strokeWidth="7.1" d="M-6.8 -4.15 Q-6.4 -.5 -6.7 4.25" /><path strokeWidth="6.6" d="M7.25 -4.5 Q7.95 -.4 7.65 3.9" /></g>}
        </g></g>
      </g>
    </g></g>
  </svg>;
});
