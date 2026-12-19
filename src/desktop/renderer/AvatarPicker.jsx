import React, { useEffect, useState } from 'react';
import { BotAvatar } from './BotAvatar.jsx';
import { COLORS, SHAPES, EXPRESSIONS } from './bot-appearance.js';
import { randomLook } from './bot-editor.js';
import { Icon, IconButton } from './Icons.jsx';

const HOLD_MS = [1450, 3300, 4150, 2800, 2200];

// Shared by the editor and the full-size preview. Only Play all needs a
// clock. The bot doing real work gets its expression from its live status.
export function AvatarPicker({ look, onChange, name, onExpand }) {
  const [pose, setPose] = useState(2);
  const [playing, setPlaying] = useState(false);
  const [state] = EXPRESSIONS[pose];
  const preview = index => { setPlaying(false); setPose(index); };
  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      if (pose + 1 === EXPRESSIONS.length) setPlaying(false);
      else setPose(pose + 1);
    }, HOLD_MS[pose]);
    return () => clearTimeout(timer);
  }, [playing, pose]);
  const { shape, color } = look;
  const large = !onExpand;
  const avatar = <BotAvatar look={look} size={large ? 180 : 102} state={state} />;
  return <div className={large ? 'avatar-picker expanded' : 'avatar-picker'}>
    <div className="avatar-preview">
      {large ? avatar : <>
        <button type="button" className="preview-button" onClick={onExpand} title="Preview expressions" aria-label="Preview expressions">{avatar}</button>
        <select value={pose} aria-label="Preview activity" onChange={event => preview(Number(event.target.value))}>
          {EXPRESSIONS.map(([id, title], index) => <option key={id} value={index}>{title}</option>)}
        </select>
      </>}
    </div>
    <div className="avatar-options">
      {large && <div className="bot-section-head">
        <h2>{name || 'Your bot'}</h2>
        <button type="button" className="outline-button small-button" onClick={() => { if (!playing) setPose(0); setPlaying(!playing); }}>
          <Icon name={playing ? 'stop' : 'play'} size={15} />{playing ? 'Stop preview' : 'Play all'}
        </button>
      </div>}
      <div className="bot-section-head"><strong>Shape</strong>
        <IconButton icon="dice" label="Pick a random look" onClick={() => onChange(randomLook(look))} /></div>
      <div className="avatar-shapes" role="group" aria-label="Shape">
        {SHAPES.map(([label], index) => <button type="button" key={label} title={label} aria-label={label} aria-pressed={shape === index}
          onClick={() => onChange({ shape: index, color })}><BotAvatar size={34} look={{ shape: index, color }} /></button>)}
      </div>
      <strong>Color</strong>
      <div className="avatar-colors" role="group" aria-label="Color">
        {COLORS.map(([label, fill], index) => <button type="button" key={label} title={label} aria-label={label} aria-pressed={color === index}
          onClick={() => onChange({ shape, color: index })} style={{ backgroundColor: fill }} />)}
      </div>
    </div>
    {large && <div className="avatar-expressions" role="group" aria-label="Preview activity">
      {EXPRESSIONS.map(([id, label], index) => <button type="button" key={id} aria-pressed={state === id} onClick={() => preview(index)}>
        <BotAvatar size={56} look={look} state={id} /><span>{label}</span>
      </button>)}
    </div>}
  </div>;
}

export function AvatarEditor({ name, initial, onSave, onCancel, children }) {
  const [look, setLook] = useState(initial);
  return <section className="avatar-editor" aria-label="Bot appearance">
    <AvatarPicker name={name} look={look} onChange={setLook} />
    {children}
    <div className="editor-actions">
      <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
      <button type="button" className="primary-button" onClick={() => onSave(look)}>Use this look</button>
    </div>
  </section>;
}
