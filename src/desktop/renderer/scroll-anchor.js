// Where a conversation is scrolled to, kept as an item of the message list
// and an offset into it instead of a pixel position. Items that are off
// screen are not laid out (content-visibility in style.css) and have an
// estimated height until they are, so a pixel position saved in one showing
// of a chat points somewhere else in the next.
//
// scroller: the scrolling element. list: the element whose children are the
// items, stacked in order. Only getBoundingClientRect and scrollTop are used,
// so both can be stand-ins in tests.

// The first item that reaches below the top of the scroller, and how far the
// top of the scroller is into it: { index, offset }. Null without items.
export function findAnchor(scroller, list) {
  const items = list?.children;
  if (!scroller || !items?.length) return null;
  const top = scroller.getBoundingClientRect().top;
  let low = 0, high = items.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].getBoundingClientRect().bottom > top) high = middle;
    else low = middle + 1;
  }
  return { index: low, offset: Math.round(top - items[low].getBoundingClientRect().top) };
}

// Scrolls so the anchored item sits where it did. The item is laid out at its
// real size first: as an off-screen estimate it would put the offset, which
// was measured in the real item, somewhere else. Returns a function that lets
// the item be skipped again when it is off screen (call it once the view has
// been drawn), or null when the anchor does not name an item of the list
// (the conversation changed).
export function scrollToAnchor(scroller, list, anchor) {
  const item = Number.isInteger(anchor?.index) ? list?.children[anchor.index] : null;
  if (!scroller || !item) return null;
  item.style.contentVisibility = "visible";
  scroller.scrollTop += item.getBoundingClientRect().top - scroller.getBoundingClientRect().top + anchor.offset;
  return () => { item.style.contentVisibility = ""; };
}

// Whether the view keeps following new output after a scroll. Near the bottom
// it does. Further away it still does while the reader has not scrolled up:
// the distance then grew because content below did (a reply streaming, items
// being laid out as they come into view), not because the reader left.
export function followsAfterScroll({ following, distance, movedUp, slack }) {
  return distance < slack || (following && !movedUp);
}
