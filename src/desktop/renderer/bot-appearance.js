import { ORION_BOT } from '../../bot-mentions.js';
import { SHAPES, shapeSettings } from './bot-shape.js';
export { SHAPES };

// The original eight silhouettes retain their automatic assignments.
const DEFAULT_SHAPES = 8;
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
export const MAIN_BOT = ORION_BOT.id;

// Existing bots get the same face across restarts, renames and list reorders.
export function botLook(id = MAIN_BOT, saved) {
  const { shape, color } = saved ?? {};
  const chosen = Number.isInteger(shape) && SHAPES[shape] ? shape : shapeSettings(shape);
  const hex = colorHex(color);
  if (chosen !== null && hex) return { shape: chosen, color: typeof color === 'string' ? hex : color };
  if (id === MAIN_BOT) return { shape: 0, color: 0 };
  let seed = 0;
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
  return { shape: seed % DEFAULT_SHAPES, color: 1 + seed % (ORIGINAL_COLORS.length - 1) };
}

export function botExpression(tone, phase) {
  if (tone === 'attention' || tone === 'error') return 'waiting';
  if (tone === 'working') return phase === 'Thinking' ? 'thinking' : 'working';
  return tone === 'unread' || tone === 'done' ? 'done' : 'idle';
}
