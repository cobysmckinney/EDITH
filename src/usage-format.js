// Shared by the desktop and terminal. Importing a formatter in the
// renderer must not pull in the ledger or the user's settings.
export function formatTokens(count) {
  if (!count) return "0";
  if (count < 1000) return String(count);
  if (count < 999_500) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

// A subtotal can have a positive cost even if some requests were unpriced.
export function formatCost({ priced, cost }) {
  if (!priced || !Number.isFinite(cost) || cost < 0) return "—";
  return `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`;
}

export function cachedPercent(total) {
  return total?.input > 0 ? Math.round((total.cached / total.input) * 100) : null;
}
