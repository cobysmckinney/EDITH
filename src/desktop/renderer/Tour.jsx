import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { placeCard, visibleRect } from './tour-layout.js';

const SPOTLIGHT_PADDING = 6;

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
const sameBox = (a, b) => (a === b) || (a && b && ['top', 'left', 'width', 'height'].every(key => Math.abs(a[key] - b[key]) < 0.5));

function padded(rect, view) {
  if (!rect) return null;
  const top = Math.max(rect.top - SPOTLIGHT_PADDING, 0), left = Math.max(rect.left - SPOTLIGHT_PADDING, 0);
  const bottom = Math.min(rect.bottom + SPOTLIGHT_PADDING, view.height), right = Math.min(rect.right + SPOTLIGHT_PADDING, view.width);
  return { top, left, bottom, right, width: right - left, height: bottom - top };
}

// The highlighted area of a step's target, following it while layout moves
// (the sidebar opening, the window resizing). Null when the target is absent.
// The target may appear after its step starts (a menu the app opens for it).
function useTargetBox(selector) {
  const [box, setBox] = useState(null);
  useLayoutEffect(() => {
    let frame = 0, last = null, element = null;
    const find = () => {
      element = document.querySelector(selector);
      element?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    const measure = () => {
      if (selector && !element?.isConnected) find();
      const view = viewport();
      const target = element ? padded(visibleRect(element.getBoundingClientRect(), view), view) : null;
      if (!sameBox(target, last)) { last = target; setBox(target); }
      frame = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(frame);
  }, [selector]);
  return box;
}

// Keeps Tab inside the card while the tour is open.
function trapTab(event, container) {
  const focusable = [...container.querySelectorAll('button:not(:disabled)')];
  if (!focusable.length) return;
  const first = focusable[0], last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

// A spotlight tour over the live interface: each step dims the window,
// outlines its target and explains it in a card beside it. Static text
// only (tour-steps.js); nothing here comes from the model.
// tour: { kind: 'tour' | 'news', steps }. onStep(step) runs for each step so
// the app can show the sidebar or the chat, or open the menu the step's
// target is in. onClose(finished) runs once.
export function Tour({ tour, onStep, onClose }) {
  const [index, setIndex] = useState(0);
  const step = tour.steps[index];
  const last = index === tour.steps.length - 1;
  const card = useRef(null);
  const primary = useRef(null);
  const [position, setPosition] = useState(null);
  const box = useTargetBox(step.target);

  useEffect(() => {
    const returnFocus = document.activeElement;
    const usable = returnFocus?.isConnected && returnFocus !== document.body;
    return () => (usable ? returnFocus : document.getElementById('input'))?.focus?.();
  }, []);
  useEffect(() => { onStep?.(step); primary.current?.focus(); }, [index]);
  useLayoutEffect(() => {
    const node = card.current;
    if (!node) return;
    const next = placeCard(box, { width: node.offsetWidth, height: node.offsetHeight }, viewport());
    setPosition(previous => (previous && previous.top === next.top && previous.left === next.left && previous.side === next.side ? previous : next));
  }, [box, index]);

  const finish = done => onClose(done);
  const next = () => (last ? finish(true) : setIndex(value => value + 1));
  const back = () => setIndex(value => Math.max(0, value - 1));
  const onKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); next(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); back(); }
    else if (event.key === 'Tab') trapTab(event, card.current);
  };
  const label = tour.kind === 'news' ? "What's new" : 'Tour';

  // Clicks outside the card do nothing and keep focus in it (so Escape works).
  const keepFocus = event => { if (!card.current?.contains(event.target)) event.preventDefault(); };

  return <div className="tour-layer" onKeyDown={onKeyDown} onMouseDown={keepFocus}>
    {box
      ? <div className="tour-spotlight" style={{ top: box.top, left: box.left, width: box.width, height: box.height }} aria-hidden="true" />
      : <div className="tour-scrim" aria-hidden="true" />}
    <section ref={card} className={`tour-card tour-${position?.side ?? 'center'}`} role="dialog" aria-modal="true"
      aria-labelledby="tour-title" aria-describedby="tour-body" data-step={step.id}
      style={position ? { top: position.top, left: position.left } : { top: 0, left: 0, opacity: 0 }}>
      <p className="tour-count">{label} · {index + 1} of {tour.steps.length}</p>
      <h2 id="tour-title">{step.title}</h2>
      <p id="tour-body">{step.body}</p>
      {step.list?.length > 0 && <ul className="tour-list">{step.list.map(item => <li key={item}>{item}</li>)}</ul>}
      <div className="tour-dots" aria-hidden="true">
        {tour.steps.map((item, at) => <span key={item.id} className={at === index ? 'current' : at < index ? 'done' : ''} />)}
      </div>
      <div className="tour-actions">
        {!last && <button type="button" className="text-button tour-skip" onClick={() => finish(false)}>Skip</button>}
        <span className="tour-spacer" />
        {index > 0 && <button type="button" className="outline-button small-button tour-back" onClick={back}>Back</button>}
        <button ref={primary} type="button" className="primary-button small-button tour-next" onClick={next}>
          {last ? 'Done' : index === 0 ? (tour.kind === 'news' ? 'Show me' : 'Start') : 'Next'}
        </button>
      </div>
    </section>
  </div>;
}
