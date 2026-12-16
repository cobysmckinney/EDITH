// As with elevation, a missing test fixture must not reach the live
// transport. Node sets NODE_TEST_CONTEXT for each test file. Tests can
// still pass their own transport, or configure the RDP control offline.
export function refuseLiveRemoteUnderTests(transport) {
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error(`A test cannot start a live ${transport} connection. Pass an offline stand-in.`);
  }
}
