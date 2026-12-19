import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from './ui.jsx';
import { Icon } from './Icons.jsx';
import { LogoMark } from './Logo.jsx';
import { placeCard, visibleRect } from './tour-layout.js';
import { trapTab } from './focus-policy.js';

const SPOTLIGHT_PADDING = 6;

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
const sameBox = (a, b) => (a === b) || (a && b && ['top', 'left', 'width', 'height'].every(key => Math.abs(a[key] - b[key]) < 0.5));

function padded(rect, view) {
  if (!rect) return null;
  const top = Math.max(rect.top - SPOTLIGHT_PADDING, 0), left = Math.max(rect.left - SPOTLIGHT_PADDING, 0);
  const bottom = Math.min(rect.bottom + SPOTLIGHT_PADDING, view.height), right = Math.min(rect.right + SPOTLIGHT_PADDING, view.width);
  return { top, left, bottom, right, width: right - left, height: bottom - top };
}

// A highlighted control can move as the sidebar slides in or work finishes.
// Track its position and the card together. An untargeted step stays centered
// by CSS and needs no measurements, even when the window is resized.
function useTourPlacement(card, step) {
  const [placement, setPlacement] = useState(null);
  useLayoutEffect(() => {
    if (!step.target) return;
    let frame, element, last;
    const measure = () => {
      if (!element?.isConnected) {
        element = document.querySelector(step.target);
        element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const view = viewport();
      const box = element && padded(visibleRect(element.getBoundingClientRect(), view), view);
      const node = card.current;
      const position = placeCard(box, { width: node.offsetWidth, height: node.offsetHeight }, view);
      if (!last || !sameBox(box, last.box) || position.top !== last.top || position.left !== last.left || position.side !== last.side) {
        last = { ...position, box };
        setPlacement(last);
      }
      frame = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(frame);
  }, [step]);
  return step.target ? placement : null;
}

// A spotlight tour over the live interface: each step dims the window,
// outlines its target and explains it in a card beside it. Static text
// only (tour-steps.js); nothing here comes from the model.
// tour: { kind: 'tour' | 'news', steps }. onStep(step) runs for each step so
// the app can show the sidebar or the chat, or open the menu the step's
// target is in. onClose(finished) runs once.
export function Tour({ tour, onStep, onClose }) {
  // Back follows the steps the user actually visited, including a direct
  // jump from the list of topics. Return focus to that topic on the way out.
  const [path, setPath] = useState([0]);
  const index = path.at(-1);
  const step = tour.steps[index];
  const last = index === tour.steps.length - 1;
  const card = useRef(null);
  const primary = useRef(null);
  const topic = useRef(null);
  const position = useTourPlacement(card, step);
  const box = position?.box;
  const news = tour.kind === 'news';

  useEffect(() => {
    const from = document.activeElement;
    return () => (from?.isConnected && from !== document.body ? from : document.getElementById('input'))?.focus();
  }, []);
  useEffect(() => {
    onStep?.(step);
    const entry = step.list && card.current.querySelector(`[data-topic="${topic.current}"]`);
    (entry || primary.current)?.focus();
  }, [step]);

  const go = at => setPath([...path, at]);
  const next = () => {
    if (step.list) topic.current = null;
    if (last) onClose(true);
    else go(index + 1);
  };
  const back = () => { if (index) setPath(path.slice(0, -1)); };
  const onKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(false); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); next(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); back(); }
    else if (event.key === 'Tab') trapTab(event, card.current);
  };

  // Clicks outside the card do nothing and keep focus in it (so Escape works).
  const keepFocus = event => { if (!card.current?.contains(event.target)) event.preventDefault(); };

  return <div className="tour-layer" onKeyDown={onKeyDown} onMouseDown={keepFocus}>
    {box
      ? <div className="tour-spotlight" style={{ top: box.top, left: box.left, width: box.width, height: box.height }} aria-hidden="true" />
      : <div className="tour-scrim" aria-hidden="true" />}
    <section ref={card} className={`tour-card tour-${position?.side ?? 'center'}`} role="dialog" aria-modal="true"
      aria-labelledby="tour-title" aria-describedby="tour-body" data-step={step.id}
      style={position && position.side !== 'center' ? { top: position.top, left: position.left } : undefined}>
      {!step.list && <p className="tour-count">{news ? `What’s new · ${index} of ${tour.steps.length - 1}` : `Tour · ${index + 1} of ${tour.steps.length}`}</p>}
      <div className="tour-copy" key={step.id}>
        <div aria-live="polite" aria-atomic="true">
          <h2 id="tour-title">{step.list && <LogoMark size={30} />}{step.title}</h2>
          <p id="tour-body">{step.body}</p>
        </div>
        {step.list && <ul className="tour-list">{step.list.map((item, at) =>
          <li key={tour.steps[at + 1].id}><Button variant="text" data-topic={at} onClick={() => { topic.current = at; go(at + 1); }}>
            {item}<Icon name="chevron" size={15} />
          </Button></li>)}</ul>}
      </div>
      <div className="tour-actions hstack">
        {!last && <Button variant="text" className="tour-skip" onClick={() => onClose(false)}>Skip</Button>}
        <span className="tour-spacer" />
        {index > 0 && <Button small className="tour-back" onClick={back}>Back</Button>}
        <Button ref={primary} variant="primary" small className="tour-next" onClick={next}>
          {last ? 'Done' : step.list ? 'Show all' : 'Next'}
        </Button>
      </div>
    </section>
  </div>;
}
