// All faces use one 64-unit view box. Saved choices select a silhouette
// and either a palette entry or a six-digit RGB color, never an SVG.
export const SHAPES = [
  ['Circle','M32 3.6a28.4 28.4 0 1 0 0 56.8a28.4 28.4 0 1 0 0-56.8Z',0,0,-5],
  ['Sail','M19.6 5.2 Q24 3.6 29.6 6 L44 13.7 C58.4 21.2 63.5 35.9 56.5 48.1 C51 58.6 40.8 61.5 28.5 59.3 Q4.1 55.6 5.2 32.9 L8.1 17.8 Q9.8 8.5 19.6 5.2Z',-7,1.5,2],
  ['Block','M20.3 6.8H43.7Q57.2 6.8 57.2 20.3V43.7Q57.2 57.2 43.7 57.2H20.3Q6.8 57.2 6.8 43.7V20.3Q6.8 6.8 20.3 6.8Z',-12,0,-3],
  ['Arch','M5.2 31C5.2 15 15.6 5.1 32 5.1S58.8 15 58.8 31V45.5Q58.8 57 47.3 57H16.7Q5.2 57 5.2 45.5Z',4,0,1],
  ['Kite','M23.5 5.8Q32 -1 40.5 5.8L56.7 20.7Q66.3 30.1 57.9 40.1L42.6 56.7Q33.4 66.3 23.7 58.7L6.3 42.8Q-2.5 33.1 5.6 23.5Z',-3,0,0],
  ['Peak','M19 11.8Q24 4 32 4T45 11.8L59.1 35.9C65 46.5 58.3 57.2 47.1 57.2H16.9C5.7 57.2 -1 46.5 4.9 35.9Z',-7,4,2],
  ['Hexagon','M26.1 4.5Q32 1.5 38 4.5L52 12.1Q58.7 15.7 58.7 22.6V41.4Q58.7 48.5 52 51.9L38 59.5Q32 62.8 26.1 59.5L12 51.9Q5.3 48.5 5.3 41.4V22.6Q5.3 15.7 12 12.1Z',-4,0,-1],
  ['Oval','M23.4 10H40.6A22 22 0 0 1 40.6 54H23.4A22 22 0 0 1 23.4 10Z',-15,0,0],
];
// Keep the original indices and default assignments when adding swatches.
const ORIGINAL_COLORS = [
  ['Violet','#8053f6'],
  ['Mint','#02ae99'],
  ['Coral','#fa5833'],
  ['Azure','#167ff1'],
  ['Amber','#f39a08'],
  ['Rose','#f13966'],
  ['Indigo','#485de5'],
  ['Green','#0bb973'],
];
export const COLORS = [
  ...ORIGINAL_COLORS,
  ['Lilac','#c7adff'],
  ['Sky','#48c9ff'],
  ['Orchid','#d540bb'],
  ['Lemon','#ffda45'],
  ['Lime','#aadf48'],
  ['Slate','#73829b'],
  ['Graphite','#242630'],
];

export function colorHex(color) {
  if (Number.isInteger(color)) return COLORS[color]?.[1];
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
}

// Keep white eyes on the original faces. Flip them over light fills and
// give near-black or near-white shapes an edge against matching themes.
export function facePaint(color) {
  const fill = colorHex(color) ?? COLORS[0][1];
  const [r, g, b] = fill.slice(1).match(/../g).map(pair => (parseInt(pair, 16) / 255) ** 2.2);
  const light = .2126 * r + .7152 * g + .0722 * b;
  return { fill, eyes: light > .45 ? '#181a22' : 'white', edge: light < .05 || light > .77 };
}

export const EXPRESSIONS = [['idle', 'Ready'], ['thinking', 'Thinking'], ['working', 'Working'], ['waiting', 'Needs you'], ['done', 'Done']];
export const MAIN_BOT = 'main';

// Existing bots get the same face across restarts, renames and list reorders.
export function botLook(id = MAIN_BOT, saved) {
  const { shape, color } = saved ?? {};
  if (Number.isInteger(shape) && SHAPES[shape] && colorHex(color)) {
    return { shape, color: typeof color === 'string' ? color.toLowerCase() : color };
  }
  if (id === MAIN_BOT) return { shape: 0, color: 0 };
  let seed = 0;
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
  return { shape: seed % SHAPES.length, color: 1 + seed % (ORIGINAL_COLORS.length - 1) };
}

export function botExpression(tone, phase) {
  if (tone === 'attention' || tone === 'error') return 'waiting';
  if (tone === 'working') return phase === 'Thinking' ? 'thinking' : 'working';
  return tone === 'unread' || tone === 'done' ? 'done' : 'idle';
}
