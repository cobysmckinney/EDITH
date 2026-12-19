// Exact longest common subsequence for a bounded pair of line arrays.
// On a tie, a removal comes before an addition in every review surface.
export function matchLines(a, b) {
  const width = b.length + 1;
  // Each cell counts matches and can never exceed the shorter input.
  const Cells = Math.min(a.length, b.length) <= 65_535 ? Uint16Array : Uint32Array;
  const table = new Cells((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j;
      table[at] = a[i] === b[j] ? table[at + width + 1] + 1 : Math.max(table[at + width], table[at + 1]);
    }
  }
  const steps = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const at = i * width + j;
    if (a[i] === b[j]) { steps.push([" ", a[i++]]); j++; }
    else if (table[at + width] >= table[at + 1]) steps.push(["-", a[i++]]);
    else steps.push(["+", b[j++]]);
  }
  while (i < a.length) steps.push(["-", a[i++]]);
  while (j < b.length) steps.push(["+", b[j++]]);
  return steps;
}

// File and script reviews strip matching ends before applying their limits.
// A file approval still shows the replacement if exact matching is too big.
export function boundedDiff(before, after, maxCells, { showReplacement = false } = {}) {
  let start = 0, left = before.length, right = after.length;
  while (start < left && start < right && before[start] === after[start]) start++;
  while (left > start && right > start && before[left - 1] === after[right - 1]) { left--; right--; }
  const over = (left - start + 1) * (right - start + 1) > maxCells;
  if (over && !showReplacement) return null;
  const a = before.slice(start, left), b = after.slice(start, right);
  const middle = over ? a.map(line => ["-", line]).concat(b.map(line => ["+", line])) : matchLines(a, b);
  const kept = line => [" ", line];
  return before.slice(0, start).map(kept).concat(middle, before.slice(left).map(kept));
}

// Adjacent changes share their context. Each hunk covers [start, end).
// Count earlier insertions and deletions to locate it in both originals.
export function diffHunks(steps, context, marker = step => step[0]) {
  const hunks = [];
  let added = 0, removed = 0, hunk;
  for (let i = 0; i < steps.length; i++) {
    const kind = marker(steps[i]);
    if (kind !== "-" && kind !== "+") continue;
    const start = Math.max(0, i - context);
    if (!hunk || start > hunk.end) {
      hunk = { start, oldLine: start + 1 - added, newLine: start + 1 - removed, added: 0, removed: 0 };
      hunks.push(hunk);
    }
    hunk.end = Math.min(steps.length, i + context + 1);
    if (kind === "+") { added++; hunk.added++; }
    else { removed++; hunk.removed++; }
  }
  return { added, removed, hunks };
}
