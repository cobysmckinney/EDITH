import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTreeSync } from '../src/core/remove-tree.js';

function scratch(t) {
  const folder = mkdtempSync(join(tmpdir(), 'wingman-remove-tree-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('a tree holding read-only files is removed', t => {
  const root = join(scratch(t), 'tree');
  mkdirSync(join(root, 'objects', 'ab'), { recursive: true });
  const file = join(root, 'objects', 'ab', 'cdef');
  writeFileSync(file, 'object');
  chmodSync(file, 0o444);
  removeTreeSync(root);
  assert.equal(existsSync(root), false);
});

test('a path already gone is fine', t => {
  assert.doesNotThrow(() => removeTreeSync(join(scratch(t), 'missing')));
});

test('a link inside the tree is removed, never followed', t => {
  const folder = scratch(t);
  const outside = join(folder, 'outside');
  mkdirSync(outside);
  const kept = join(outside, 'kept.txt');
  writeFileSync(kept, 'kept');
  chmodSync(kept, 0o444);
  const root = join(folder, 'tree');
  mkdirSync(root);
  const locked = join(root, 'locked.txt');
  writeFileSync(locked, 'x');
  chmodSync(locked, 0o444);
  symlinkSync(outside, join(root, 'link'), 'junction');
  removeTreeSync(root);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(kept), true, 'the folder the link pointed to is untouched');
  chmodSync(kept, 0o644);
});

test('other errors and other platforms are not retried', () => {
  assert.throws(() => removeTreeSync('\0bad', {}, 'linux'));
});
