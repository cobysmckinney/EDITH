// Build a face in a 64-unit square. A preset is a set of corners and
// starting slider values. Custom faces store numbers only, never paths.
const box = [[-1,-1], [1,-1], [1,1], [-1,1]];
function polygon(sides, radii = [1]) {
  const n = sides * radii.length;
  return Array.from({ length: n }, (_, i) => {
    const angle = i * 2 * Math.PI / n, radius = radii[i % radii.length];
    return [Math.sin(angle) * radius, -Math.cos(angle) * radius];
  });
}

export const SHAPE_CONTROLS = [
  ['width', 'Width', 72, 140],
  ['round', 'Roundness', 0, 100],
  ['taper', 'Taper', -100, 100],
  ['slant', 'Slant', -100, 100],
  ['tilt', 'Tilt', -30, 30],
];

function preset(name, corners, round, tilt = 0, width = 100, gaze = 0) {
  return { name, corners, round, tilt, width, taper: 0, slant: 0, gaze };
}

export const SHAPES = [
  preset('Circle', box, 100, 0, 100, -5),
  preset('Sail', [[-.73,-1,.61], [1,-.22], [.99,1], [-1,1]], 98, -7, 100, 2),
  preset('Block', box, 52, -12, 100, -3),
  preset('Arch', [[-1,-1], [1,-1], [1,1,.32], [-1,1,.32]], 100, 4, 100, 1),
  preset('Kite', polygon(4), 48, -3),
  preset('Peak', polygon(3), 65, -7, 100, 2),
  preset('Hexagon', polygon(6), 39, -4, 112, -1),
  { ...preset('Oval', box, 100, -15, 128), capsule: true },
  preset('Bloom', polygon(6, [.68, 1, 1]), 98, 5),
  preset('Spark', polygon(5, [1, .61]), 59, 10),
  preset('Heart', [[0,-.57,.18],[.42,-1.01],[1,-.83],[1,-.02],[0,1,.42],[-1,-.02],[-1,-.83],[-.42,-1.01]], 100, -8),
];

function validBase(index) {
  return Number.isInteger(index) && Boolean(SHAPES[index]);
}

// Normalize a saved look or turn a preset into its editable controls.
export function shapeSettings(shape) {
  const base = typeof shape === 'object' ? shape?.base : shape;
  if (!validBase(base) || Array.isArray(shape)) return null;
  const source = base === shape ? SHAPES[base] : shape;
  const settings = { base };
  for (const [key, , min, max] of SHAPE_CONTROLS) {
    const value = source[key];
    if (!Number.isInteger(value) || value < min || value > max) return null;
    settings[key] = value;
  }
  return settings;
}

const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

// The ends of each corner move from the vertex to the neighboring
// midpoints. A cubic with handles 0.5523 of the way to the vertex traces
// a quarter circle on a square. Adjacent curves share a tangent.
function outline({ base, width, round, slant, taper }) {
  const { corners, capsule } = SHAPES[base];
  const points = corners.map(([x, y, factor = 1]) => [
    (x * (1 + y * taper * .0027) + y * slant * .0027) * width / 100, y, factor,
  ]);
  return points.map((point, index) => {
    const t = (.085 + round * .00415) * point[2];
    const cut = p => mix(point, p, capsule && p[1] === point[1] ? t * .75 : t);
    const a = cut(points.at(index - 1));
    const b = cut(points[(index + 1) % points.length]);
    return [a, mix(a, point, .5523), mix(b, point, .5523), b];
  });
}

function curvePoint([a, b, c, d], t) {
  const middle = mix(b, c, t);
  return mix(mix(mix(a, b, t), middle, t), mix(middle, mix(c, d, t), t), t);
}

function buildShape(settings) {
  const curves = outline(settings);
  // Fit the whole outline even when the animation rotates it. Use the
  // inner radius to leave room for both eyes to look around the face.
  const samples = curves.flatMap(curve => Array.from({ length: 9 }, (_, j) => curvePoint(curve, j / 8)));
  const middle = values => (Math.min(...values) + Math.max(...values)) / 2;
  const cx = middle(samples.map(([x]) => x)), cy = middle(samples.map(([, y]) => y));
  const radius = Math.max(...samples.map(([x, y]) => Math.hypot(x - cx, y - cy)));
  const span = Math.max(...samples.map(([x, y]) => Math.max(Math.abs(x - cx), Math.abs(y - cy))));
  const scale = Math.min(28.5 / span, 31.5 / radius);
  const center = ([x, y]) => [(x - cx) * scale, (y - cy) * scale];
  const coords = point => center(point).map(v => Math.round((v + 32) * 100) / 100).join(' ');
  const path = curves.map(([a, b, c, d], i) => (i ? 'L' : 'M') + coords(a) + 'C' + [b, c, d].map(coords).join(' ')).join('') + 'Z';
  const { base, tilt } = settings;
  const { x, y, eyes } = placeEyes(samples.map(center));
  return { base, path, tilt, gaze: SHAPES[base].gaze, x: 32 + x, y: 32 + y, eyes };
}

// The eyes sweep a wider area than they are tall. Find the space for
// that motion, favoring the natural position slightly above and right
// of center. Blend nearby positions to keep slider edits continuous.
function placeEyes(points) {
  const ring = points.map(([x, y]) => [x, y * 1.15]);
  const edges = ring.map(([u, v], i) => {
    const [a, b] = ring.at(i - 1);
    const dx = a - u, dy = b - v;
    return { u, v, dx, dy, length2: dx * dx + dy * dy || 1 };
  });
  function room(x, y) {
    let best = Infinity;
    for (const { u, v, dx, dy, length2 } of edges) {
      const t = Math.min(1, Math.max(0, ((x - u) * dx + (y - v) * dy) / length2));
      best = Math.min(best, (x - u - t * dx) ** 2 + (y - v - t * dy) ** 2);
    }
    return Math.min(1, Math.sqrt(best) / 21.5);
  }
  let x = 0, y = 0, sum = 0;
  for (let a = -7; a <= 9; a += 4) for (let b = -5; b <= 11; b += 4) {
    const weight = room(a, b) ** 14 * Math.exp(-((a - 2.6) ** 2 + (b + 1) ** 2) / 27);
    sum += weight;
    x += a * weight;
    y += b * weight;
  }
  x /= sum;
  y /= sum;
  return { x, y: y / 1.15, eyes: room(x, y) };
}

const faces = SHAPES.map((_, i) => buildShape(shapeSettings(i)));
export function faceShape(shape) {
  if (validBase(shape)) return faces[shape];
  const settings = shapeSettings(shape);
  return settings ? buildShape(settings) : faces[0];
}
