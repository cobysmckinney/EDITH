// Return the Levenshtein distance up to limit, or a value above it. Only
// cells within that many letters of the diagonal can matter. Keep one extra
// row so host names can also count adjacent swapped letters as one edit.
export function editDistance(a, b, limit, { swaps = false } = {}) {
  if (Math.abs(a.length - b.length) > limit) return Infinity;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let current = [], older = [];
  for (let i = 1; i <= a.length; i++) {
    const start = Math.max(1, i - limit);
    const end = Math.min(b.length, i + limit);
    current[start - 1] = start === 1 ? i : Infinity;
    current[end + 1] = Infinity;
    for (let j = start; j <= end; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (swaps && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        current[j] = Math.min(current[j], older[j - 2] + 1);
      }
    }
    [older, previous, current] = [previous, current, older];
  }
  return previous[b.length];
}
