// Exercise real approval prompts without changing the policy for every tool.
// Resolve the store after the test's isolated home has been selected.
import { afterEach } from "node:test";
import { rmSync, writeFileSync } from "node:fs";

let path;
export async function askBefore(...tools) {
  const { APPROVALS_PATH } = await import("../../src/constants.js");
  path = APPROVALS_PATH;
  writeFileSync(path, JSON.stringify({ rules: tools.map(tool => ({ tool, decision: "ask" })) }));
}

afterEach(() => {
  if (path) rmSync(path, { force: true });
  path = undefined;
});
