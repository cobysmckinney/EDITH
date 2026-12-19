import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { BotAvatar } from './BotAvatar.jsx';
import { EditorDialog } from './EditorForm.jsx';
import { Button, Field } from './ui.jsx';
import { colorHex, EXPRESSIONS } from './bot-appearance.js';
import { SHAPES, SHAPE_CONTROLS, shapeSettings } from './bot-shape.js';
import { fromHex, readHex, toHex, wheelKey, wheelPick } from './color-wheel.js';

export function PreviewActivity({ pose, onChange }) {
  return <select value={pose} aria-label="Preview activity" onChange={event => onChange(Number(event.target.value))}>
    {EXPRESSIONS.map(([id, title], index) => <option key={id} value={index}>{title}</option>)}
  </select>;
}

function Slider({ label, value, onChange, min = 0, max = 100, unit = '%', style }) {
  return <label className="look-slider">
    <span className="spread">{label}<span aria-hidden="true">{value}{unit}</span></span>
    <input type="range" aria-label={label} min={min} max={max} value={value} aria-valuetext={value + unit}
      style={{ '--percent': (value - min) * 100 / (max - min) + '%', ...style }}
      onChange={event => onChange(event.target.valueAsNumber)} />
  </label>;
}

function ShapeControls({ shape, onChange }) {
  return <>
    <Field label="Base shape">
      <select value={shape.base} onChange={event => onChange(shapeSettings(Number(event.target.value)))}>
        {SHAPES.map(({ name }, index) => <option key={name} value={index}>{name}</option>)}
      </select>
    </Field>
    {SHAPE_CONTROLS.map(([key, label, min, max]) => <Slider key={key} label={label} min={min} max={max}
      unit={key === 'tilt' ? '°' : '%'} value={shape[key]} onChange={value => onChange({ ...shape, [key]: value })} />)}
  </>;
}

const wheelKeys = 'Left and right change hue. Up and down change saturation. Hold Shift for larger steps.';

function ColorWheel({ color, onChange }) {
  const { hue, saturation, value } = color;
  const degrees = Math.round(hue) % 360;
  const position = hue * Math.PI / 180;
  const pick = event => {
    const { left, top, width } = event.currentTarget.getBoundingClientRect();
    onChange(wheelPick(color, (event.clientX - left) * 2 / width - 1, (event.clientY - top) * 2 / width - 1));
  };
  return <>
    <div className="color-wheel" tabIndex={0} role="slider" aria-label="Color wheel" aria-description={wheelKeys}
      aria-valuemin={0} aria-valuemax={359} aria-valuenow={degrees}
      aria-valuetext={`Hue ${degrees}°, saturation ${Math.round(saturation * 100)}%`}
      onKeyDown={event => {
        const next = wheelKey(color, event.key, event.shiftKey ? 10 : 1);
        if (next) { event.preventDefault(); onChange(next); }
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pick(event);
      }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pick(event); }}>
      <span style={{ backgroundColor: toHex(color), left: 50 + 50 * Math.sin(position) * saturation + '%',
        top: 50 - 50 * Math.cos(position) * saturation + '%' }} />
    </div>
    <span className="wheel-keys caption" aria-hidden="true">← → Hue · ↑ ↓ Saturation</span>
    <Slider label="Brightness" value={Math.round(value * 100)} onChange={percent => onChange({ ...color, value: percent / 100 })}
      style={{ '--bright': toHex({ ...color, value: 1 }) }} />
  </>;
}

// The customizer has its own draft. Closing it leaves the larger profile
// untouched. Its text input lives outside the profile's submit form.
export function AvatarCustomizer({ part, look, initialPose, onUse, onCancel }) {
  const shaping = part === 'shape';
  const title = 'Custom ' + part;
  const [pose, setPose] = useState(initialPose);
  const [shape, setShape] = useState(() => shapeSettings(look.shape));
  const [color, setColor] = useState(() => fromHex(colorHex(look.color)));
  const [typed, setTyped] = useState(null);
  const hex = toHex(color);
  const invalid = typed !== null && !readHex(typed);
  const draft = { ...look, [part]: shaping ? shape : hex };
  const change = next => { setColor(next); setTyped(null); };
  const reset = () => shaping ? setShape(shapeSettings(shape.base)) : change(fromHex(colorHex(look.color)));
  const apply = () => onUse(draft);
  return createPortal(<EditorDialog className="look-dialog" label={title} onCancel={onCancel}>
    <h2>{title}</h2>
    <div className="look-grid">
      <div className="look-controls">
        {shaping ? <ShapeControls shape={shape} onChange={setShape} /> : <ColorWheel color={color} onChange={change} />}
      </div>
      <div className="look-sample">
        <div className="avatar-preview vstack">
          <BotAvatar look={draft} size={156} state={EXPRESSIONS[pose][0]} />
          <PreviewActivity pose={pose} onChange={setPose} />
        </div>
        {!shaping && <Field label="Hex color">
          <input className="hex-input" spellCheck={false} autoComplete="off" maxLength={24} value={typed ?? hex.toUpperCase()}
            aria-invalid={invalid} aria-describedby={invalid ? 'hex-problem' : undefined}
            onChange={event => {
              const text = event.target.value, next = readHex(text);
              setTyped(text);
              if (next) setColor(fromHex(next, color.hue));
            }}
            onFocus={event => event.target.select()}
            onBlur={() => { if (!invalid) setTyped(null); }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (!invalid) apply(); }
            }} />
          {invalid && <small id="hex-problem">Use 3 or 6 hex digits.</small>}
        </Field>}
      </div>
    </div>
    <div className="editor-actions">
      <Button variant="text" onClick={reset}>Reset</Button>
      <Button variant="text" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" onClick={apply} disabled={invalid}>Use {part}</Button>
    </div>
  </EditorDialog>, document.body);
}
