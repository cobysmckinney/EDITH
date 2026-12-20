import React, { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { botLook, facePaint, MAIN_BOT } from './bot-appearance.js';
import { faceShape } from './bot-shape.js';
import { localBotPreferences, mirrorBotPreferences, missingBotPreferences } from './bot-preferences.js';
import { useLatest } from './ui.jsx';

const EMPTY_LOOKS = {};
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

// The same ordered writer and optimistic preview as the theme control.
// Wait for a real settings read before migrating legacy window storage.
export function BotProfiles({ preferences, saved, onPreferences, children }) {
  const [local] = useState(localBotPreferences);
  const migrated = useRef(false);
  useEffect(() => {
    if (!saved) return;
    if (!migrated.current) {
      migrated.current = true;
      const changes = missingBotPreferences(preferences, local);
      if (Object.keys(changes).length) onPreferences(changes);
    }
    mirrorBotPreferences(saved);
  }, [saved]);
  const looks = preferences.botLooks ?? local.botLooks ?? EMPTY_LOOKS;
  const animate = preferences.animateBots ?? local.animateBots ?? true;
  const latest = useLatest(looks);
  const profiles = useMemo(() => {
    const chosen = new Map(Object.entries(looks).map(([id, look]) => [id, botLook(id, look)]));
    return {
      animate, setAnimate: value => onPreferences({ animateBots: value }),
      lookFor: (id = MAIN_BOT) => chosen.get(id) ?? botLook(id),
      saveLook(id, look) {
        // Two profile completions may land before the next render.
        const next = { ...latest.current };
        if (look) next[id] = botLook(id, look);
        else delete next[id];
        latest.current = next;
        return onPreferences({ botLooks: next });
      },
    };
  }, [looks, animate, onPreferences]);
  return <Profiles.Provider value={profiles}>{children}</Profiles.Provider>;
}

// Keep gaze, blinks and individual eye gestures in the face's local
// coordinates so they follow custom shapes. Old replies stay still.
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
            ? <>
              <path strokeWidth="5.25" d="M-11 1.75 Q-7 -6 -2.7 1.75 M3.5 1.25 Q7.25 -6.6 11.25 1.25" />
              <path className="cheeks" opacity=".55" strokeWidth="3" d="M-14 6h3 M11 6h3" />
            </>
            : <g className="lids">
              <path className="eye-left" strokeWidth="7.1" d="M-6.8 -4.15 Q-6.4 -.5 -6.7 4.25" />
              <path className="eye-right" strokeWidth="6.6" d="M7.25 -4.5 Q7.95 -.4 7.65 3.9" />
            </g>}
        </g></g>
      </g>
    </g></g>
  </svg>;
});
