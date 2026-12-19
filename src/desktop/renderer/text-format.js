// Small text formatters the pages share.

// A size as the pages show it: "650 B", "43 KB", "2.5 MB", "1.2 GB" (decimal
// units; one decimal place below 10 of a unit, none above). '' for a value
// that is not a size.
const UNITS = [['GB', 1_000_000_000], ['MB', 1_000_000], ['KB', 1_000]];

export function byteLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  for (const [unit, size] of UNITS) {
    if (bytes < size) continue;
    const value = bytes / size;
    return `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 })} ${unit}`;
  }
  return `${Math.round(bytes)} B`;
}

// "1 time", "3 times".
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// A string field from an event, at most limit characters; '' for anything else.
export const boundedText = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');
