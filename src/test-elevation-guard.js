// No test may ask Windows for an administrator. Two test runs on the
// owner's computer once did: a test reached the real Program Files\Wingman,
// and the code asked Windows to elevate. Node's test runner sets
// NODE_TEST_CONTEXT in every test file's process (and processes started
// from it inherit it), so the code that would start a UAC prompt
// (src/update/elevate.js, src/elevation.js) refuses there and asks the test
// to pass its stand-in. The lane runner also guards every test process
// (test/helpers/machine-guard.js).
//
// NODE_TEST_CONTEXT is Node's own variable, not one of Wingman's
// (src/env-names.js). It only ever stops a prompt from starting.
export function refuseElevationUnderTests(what, env = process.env) {
  if (env?.NODE_TEST_CONTEXT) {
    throw new Error(`${what}: a test may not ask Windows for an administrator. Pass a stand-in instead; nothing was started.`);
  }
}
