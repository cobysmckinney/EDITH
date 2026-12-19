// Hue starts at red (12 o'clock), saturation runs from center to rim,
// and value is the separate brightness slider. Keep full precision when
// converting a typed color so simply opening the picker never shifts it.
export function readHex(text) {
  const digits = text.trim().replace(/^#/, '');
  if (!/^(?:[\da-f]{3}|[\da-f]{6})$/i.test(digits)) return null;
  return '#' + (digits.length === 3 ? digits.replace(/./g, '$&$&') : digits).toLowerCase();
}

export function fromHex(hex, previousHue = 0) {
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => parseInt(pair, 16));
  const max = Math.max(r, g, b), span = max - Math.min(r, g, b);
  if (!span) return { hue: previousHue, saturation: 0, value: max / 255 };
  const sector = max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
  return { hue: (sector * 60 + 360) % 360, saturation: span / max, value: max / 255 };
}

export function toHex({ hue, saturation, value }) {
  const channel = offset => {
    const k = (offset + hue / 60) % 6;
    const level = value * (1 - saturation * Math.max(0, Math.min(k, 4 - k, 1)));
    return Math.round(level * 255).toString(16).padStart(2, '0');
  };
  return '#' + channel(5) + channel(3) + channel(1);
}

export function wheelPick(color, x, y) {
  const saturation = Math.min(1, Math.hypot(x, y));
  const hue = saturation ? (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360 : color.hue;
  return { hue, saturation, value: color.value || 1 };
}

export function wheelKey(color, key, step = 1) {
  let { hue, saturation } = color;
  switch (key) {
    case 'ArrowRight': hue = (hue + step) % 360; break;
    case 'ArrowLeft': hue = (hue - step + 360) % 360; break;
    case 'ArrowUp': saturation = Math.min(1, saturation + step / 100); break;
    case 'ArrowDown': saturation = Math.max(0, saturation - step / 100); break;
    case 'Home': hue = 0; break;
    case 'End': hue = 359; break;
    default: return null;
  }
  return { hue, saturation, value: color.value || 1 };
}
