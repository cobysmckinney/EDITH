import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

test('declared Node floor includes the pinned PDF parser requirement', () => {
  const match = pkg.engines.node.match(/^>=(\d+)(?:\.(\d+))?(?:\.\d+)?$/);
  assert(match, `Unexpected Node engine range: ${pkg.engines.node}`);
  const minimum = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  assert(minimum > 22 || minimum === 22 && minor >= 13,
    `Node engine ${pkg.engines.node} admits runtimes below pdfjs-dist's >=22.13 requirement`);
  // #816: Node.js 22 reaches end of life on 2027-04-30.
  assert(minimum >= 24, `Node engine ${pkg.engines.node} admits Node.js 22, which reaches end of life on 2027-04-30`);
  assert.equal(lock.packages[''].engines.node, pkg.engines.node);
  assert.match(lock.packages['node_modules/pdfjs-dist'].engines.node, />=22\.13/);
});
