// A plain JSON object: not null, not an array.
export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
