import { useLayoutEffect, useState } from 'react';
import { stageBounds, probePoints } from './browser-panel-view.js';

const PROBE_MS = 250;

// Keeps a native page over the stage element: reports the stage's bounds to
// the main process (setBounds) whenever they change, and hides the page
// while anything is drawn over the stage (the page is a native view above
// all of the app's own content). Returns whether the page is currently
// hidden for that reason.
export function useStage(stage, active, setBounds) {
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const node = stage.current;
    if (!node || !active) return undefined;
    let last = 'unset';
    const report = () => {
      const bounds = stageBounds(node.getBoundingClientRect());
      const over = Boolean(bounds) && probePoints(bounds).some(point => {
        const top = document.elementFromPoint(point.x, point.y);
        return top && top !== node && !node.contains(top);
      });
      setCovered(over);
      const next = over ? null : bounds;
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      setBounds(next).catch(() => { last = 'unset'; });
    };
    const observer = new ResizeObserver(report);
    observer.observe(node);
    window.addEventListener('resize', report);
    const timer = setInterval(report, PROBE_MS);
    report();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
      clearInterval(timer);
      setBounds(null).catch(() => {});
    };
  }, [active]);
  return covered;
}
