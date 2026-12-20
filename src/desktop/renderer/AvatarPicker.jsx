import React, { useEffect, useState } from 'react';
import { Button } from './ui.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { AvatarCustomizer, PreviewActivity } from './AvatarCustomizer.jsx';
import { COLORS, SHAPES, EXPRESSIONS } from './bot-appearance.js';
import { randomLook } from './bot-editor.js';
import { Icon, IconButton } from './Icons.jsx';

const HOLD_MS = [2300, 3300, 4150, 2800, 2200];

const SHAPE_NAMES = SHAPES.map(({ name }) => [name]);

// One Tab stop for the presets and one for the customizer. Arrows follow
// the visible grid, including its last cell, without opening a dialog.
function Palette({ part, look, onChange, onCustomize }) {
  const shapes = part === 'shape';
  const choices = shapes ? SHAPE_NAMES : COLORS;
  const value = look[part], custom = !Number.isInteger(value);
  const choose = index => onChange({ ...look, [part]: index });
  const navigate = event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const buttons = event.currentTarget.children;
    const index = Array.prototype.indexOf.call(buttons, event.target);
    const row = shapes ? 4 : 8;
    const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -row, ArrowDown: row, Home: -index, End: choices.length - index }[event.key];
    if (index < 0 || !Number.isInteger(offset)) return;
    event.preventDefault();
    const next = (index + offset + buttons.length) % buttons.length;
    buttons[next].focus();
    if (next < choices.length) choose(next);
  };
  const label = 'Custom ' + part;
  return <div className={shapes ? 'avatar-shapes' : 'avatar-colors'} role="group" aria-label={shapes ? 'Shape' : 'Color'}
    aria-description="Use arrow keys to choose a preset." onKeyDown={navigate}>
    {choices.map(([name, fill], index) => <button type="button" key={name} title={name} aria-label={name}
      aria-pressed={value === index} tabIndex={(custom ? 0 : value) === index ? 0 : -1}
      onClick={() => choose(index)} style={fill ? { backgroundColor: fill } : undefined}>
      {shapes && <BotAvatar size={34} look={{ ...look, shape: index }} />}
    </button>)}
    <button type="button" className={'custom-' + part} aria-haspopup="dialog" aria-label={label} aria-pressed={custom}
      title={!shapes && custom ? label + ' ' + value.toUpperCase() : label} onClick={() => onCustomize(part)}>
      {shapes ? <>
        {custom && <BotAvatar size={34} look={look} />}
        <Icon name="sliders" size={19} />
      </> : custom && <span style={{ backgroundColor: value }} />}
    </button>
  </div>;
}

// Shared by the editor and the full-size preview. Only Play all needs a
// clock. The bot doing real work gets its expression from its live status.
export function AvatarPicker({ look, onChange, name, onExpand }) {
  const [pose, setPose] = useState(2);
  const [replay, setReplay] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [part, setPart] = useState(null);
  const customize = next => { setPlaying(false); setPart(next); };
  const close = () => setPart(null);
  const [state] = EXPRESSIONS[pose];
  const preview = (index, playAll = false) => {
    setPlaying(playAll);
    if (index === pose) setReplay(value => value + 1);
    setPose(index);
  };
  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      if (pose + 1 === EXPRESSIONS.length) setPlaying(false);
      else setPose(pose + 1);
    }, HOLD_MS[pose]);
    return () => clearTimeout(timer);
  }, [playing, pose]);
  const large = !onExpand;
  const avatar = <BotAvatar key={replay} look={look} size={large ? 180 : 102} state={state} />;
  return <div className={large ? 'avatar-picker expanded' : 'avatar-picker'}>
    <div className="avatar-preview vstack">
      {large ? avatar : <>
        <button type="button" className="preview-button" onClick={onExpand} title="Preview expressions" aria-label="Preview expressions">{avatar}</button>
        <PreviewActivity pose={pose} onChange={preview} />
      </>}
    </div>
    <div className="avatar-options">
      {large && <div className="bot-section-head">
        <h2>{name || 'Your bot'}</h2>
        <Button small onClick={() => playing ? setPlaying(false) : preview(0, true)}>
          <Icon name={playing ? 'stop' : 'play'} size={15} />{playing ? 'Stop preview' : 'Play all'}
        </Button>
      </div>}
      <div className="bot-section-head"><strong>Shape</strong>
        <IconButton icon="dice" label="Pick a random look" onClick={() => onChange(randomLook(look))} /></div>
      <Palette part="shape" look={look} onChange={onChange} onCustomize={customize} />
      <strong>Color</strong>
      <Palette part="color" look={look} onChange={onChange} onCustomize={customize} />
    </div>
    {part && <AvatarCustomizer part={part} look={look} initialPose={pose} onCancel={close} onUse={next => { onChange(next); close(); }} />}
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
      <Button variant="text" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" onClick={() => onSave(look)}>Use this look</Button>
    </div>
  </section>;
}
