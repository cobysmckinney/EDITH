// One deadline for a network request: the caller's cancellation signal (if
// any) combined with a fixed timeout. Shared by model requests and web tools.
export function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
