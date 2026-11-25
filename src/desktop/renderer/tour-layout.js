// Where a tour card goes beside the element it points at. Pure, so it can
// be tested without a window.

const GAP = 14;     // between the highlighted element and the card
const MARGIN = 12;  // kept clear at the window edges

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

// target: the highlighted rectangle, or null. card: { width, height }.
// viewport: { width, height }. Returns { top, left, side } where side is the
// side of the target the card sits on, or 'center' when nothing fits beside
// it (no target, or a target that fills the window).
export function placeCard(target, card, viewport) {
  const center = { top: Math.max(MARGIN, (viewport.height - card.height) / 2), left: Math.max(MARGIN, (viewport.width - card.width) / 2), side: 'center' };
  if (!target) return center;
  const middleY = target.top + target.height / 2 - card.height / 2;
  const middleX = target.left + target.width / 2 - card.width / 2;
  const maxTop = viewport.height - card.height - MARGIN;
  const maxLeft = viewport.width - card.width - MARGIN;
  const sides = [
    { side: 'right', fits: target.right + GAP + card.width <= viewport.width - MARGIN, top: middleY, left: target.right + GAP },
    { side: 'above', fits: target.top - GAP - card.height >= MARGIN, top: target.top - GAP - card.height, left: middleX },
    { side: 'below', fits: target.bottom + GAP + card.height <= viewport.height - MARGIN, top: target.bottom + GAP, left: middleX },
    { side: 'left', fits: target.left - GAP - card.width >= MARGIN, top: middleY, left: target.left - GAP - card.width },
  ];
  const chosen = sides.find(option => option.fits);
  if (!chosen) return center;
  return { side: chosen.side, top: clamp(chosen.top, MARGIN, maxTop), left: clamp(chosen.left, MARGIN, maxLeft) };
}

// The visible part of an element, or null when it is hidden or off screen.
export function visibleRect(rect, viewport) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const top = Math.max(rect.top, 0), left = Math.max(rect.left, 0);
  const bottom = Math.min(rect.bottom, viewport.height), right = Math.min(rect.right, viewport.width);
  if (bottom <= top || right <= left) return null;
  return { top, left, bottom, right, width: right - left, height: bottom - top };
}
