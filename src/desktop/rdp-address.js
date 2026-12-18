const hostname = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isRdpName(address) {
  if (typeof address !== 'string' || address.length > 253 || /^[0-9.]+$/.test(address)) return false;
  const labels = address.split('.');
  // Preserve the final dot for confirmation and Windows DNS lookup.
  if (labels.length > 2 && labels.at(-1) === '') labels.pop();
  return labels.every(label => hostname.test(label));
}
