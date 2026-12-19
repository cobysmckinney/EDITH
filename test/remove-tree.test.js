import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree, removeTreeSync } from '../src/core/remove-tree.js';
import { removeTreeNoFollow } from '../site/public/install.mjs';
import { createFixture } from '../eval/lib/fixture.js';

// #967: the desktop runtime's Node (Electron 44, Node 24.21), which the
// Windows suite runs on in CI, deletes what a junction inside a tree points
// to during a recursive rmSync. Every remover here must leave it alone.
const REMOVERS = [
  ['removeTreeSync', (path) => removeTreeSync(path)],
  ['removeTree (async)', (path) => removeTree(path)],
  ["install.mjs's removeTreeNoFollow", (path) => removeTreeNoFollow(path)],
];

function scratch(t) {
  const folder = mkdtempSync(join(tmpdir(), 'orion-remove-tree-'));
  // The fix under test cleans up after itself, links and all.
  t.after(() => removeTreeSync(folder));
  return folder;
}

// A folder outside the tree, holding a file (read-only, as an
// administrator's files often are) that must survive the removal.
function outsideFolder(folder) {
  const outside = join(folder, 'outside');
  mkdirSync(join(outside, 'inner'), { recursive: true });
  const kept = join(outside, 'kept.txt');
  writeFileSync(kept, 'kept');
  writeFileSync(join(outside, 'inner', 'deeper.txt'), 'deeper');
  chmodSync(kept, 0o444);
  return { outside, kept };
}

// A link to a folder: a junction on Windows (no privilege needed), a
// directory symlink elsewhere (Node ignores the type there).
function linkFolder(target, path) {
  symlinkSync(target, path, 'junction');
  assert.equal(lstatSync(path).isSymbolicLink(), true, 'the link is in place');
}

function assertOutsideUntouched({ outside, kept }) {
  assert.equal(readFileSync(kept, 'utf8'), 'kept', 'the file the link pointed at is untouched');
  assert.equal(readFileSync(join(outside, 'inner', 'deeper.txt'), 'utf8'), 'deeper');
  assert.deepEqual(readdirSync(outside).sort(), ['inner', 'kept.txt']);
}

test('removing an eval workspace leaves the destination of a folder link alone', t => {
  const folder = scratch(t);
  const outside = outsideFolder(folder);
  const fixture = createFixture('cleanup', folder);
  t.after(fixture.remove);
  linkFolder(outside.outside, join(fixture.workspace, 'shared'));
  fixture.remove();
  assert.equal(existsSync(fixture.root), false);
  assertOutsideUntouched(outside);
});

test('an eval fixture cleans up after a failed setup', t => {
  const folder = scratch(t);
  const key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const original = process.env[key];
  process.env[key] = folder;
  try {
    assert.throws(() => createFixture('incomplete', folder, { skills: ['missing'], skillsDir: folder }), { code: 'ENOENT' });
    assert.deepEqual(readdirSync(folder), []);
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

for (const [name, remove] of REMOVERS) {
  test(`${name}: a link to a folder outside the tree is removed, never followed`, async t => {
    const folder = scratch(t);
    const outside = outsideFolder(folder);
    const root = join(folder, 'tree');
    mkdirSync(root);
    writeFileSync(join(root, 'own.txt'), 'own');
    linkFolder(outside.outside, join(root, 'link'));
    await remove(root);
    assert.equal(existsSync(root), false, 'the tree is gone');
    assertOutsideUntouched(outside);
  });

  test(`${name}: .asar entries are files, directories or links on disk`, async t => {
    const folder = scratch(t);
    const outside = outsideFolder(folder);
    const root = join(folder, 'tree');
    const resources = join(root, 'folder.asar');
    mkdirSync(resources, { recursive: true });
    const file = join(resources, 'app.asar');
    writeFileSync(file, 'not an archive');
    chmodSync(file, 0o444);
    linkFolder(outside.outside, join(root, 'link.asar'));
    await remove(root);
    assert.equal(existsSync(root), false);
    assertOutsideUntouched(outside);
  });

  test(`${name}: also with a read-only file in the tree`, async t => {
    const folder = scratch(t);
    const outside = outsideFolder(folder);
    const root = join(folder, 'tree');
    mkdirSync(join(root, 'objects', 'ab'), { recursive: true });
    const locked = join(root, 'objects', 'ab', 'cdef');
    writeFileSync(locked, 'object');
    chmodSync(locked, 0o444);
    linkFolder(outside.outside, join(root, 'link'));
    await remove(root);
    assert.equal(existsSync(root), false, 'the tree is gone');
    assertOutsideUntouched(outside);
  });

  test(`${name}: also with the link nested two levels deep`, async t => {
    const folder = scratch(t);
    const outside = outsideFolder(folder);
    const root = join(folder, 'tree');
    mkdirSync(join(root, 'one', 'two'), { recursive: true });
    writeFileSync(join(root, 'one', 'two', 'own.txt'), 'own');
    linkFolder(outside.outside, join(root, 'one', 'two', 'link'));
    await remove(root);
    assert.equal(existsSync(root), false, 'the tree is gone');
    assertOutsideUntouched(outside);
  });

  test(`${name}: a path that is itself a link is removed, not what it points to`, async t => {
    const folder = scratch(t);
    const outside = outsideFolder(folder);
    const link = join(folder, 'link');
    linkFolder(outside.outside, link);
    await remove(link);
    assert.equal(existsSync(link), false);
    assert.throws(() => lstatSync(link), { code: 'ENOENT' }, 'the link itself is gone');
    assertOutsideUntouched(outside);
  });

  test(`${name}: a tree holding read-only files is removed`, async t => {
    const root = join(scratch(t), 'tree');
    mkdirSync(join(root, 'objects', 'ab'), { recursive: true });
    const file = join(root, 'objects', 'ab', 'cdef');
    writeFileSync(file, 'object');
    chmodSync(file, 0o444);
    await remove(root);
    assert.equal(existsSync(root), false);
  });

  test(`${name}: a path already gone is fine`, async t => {
    await remove(join(scratch(t), 'missing'));
    await remove(join(scratch(t), 'missing', 'deeper'));
  });
}

test('a link to a file inside the tree is removed, not the file', t => {
  const folder = scratch(t);
  const kept = join(folder, 'kept.txt');
  writeFileSync(kept, 'kept');
  const root = join(folder, 'tree');
  mkdirSync(root);
  try { symlinkSync(kept, join(root, 'link.txt'), 'file'); }
  catch (error) {
    if (error.code === 'EPERM') return t.skip('file links need a privilege on this Windows account');
    throw error;
  }
  removeTreeSync(root);
  assert.equal(existsSync(root), false);
  assert.equal(readFileSync(kept, 'utf8'), 'kept');
});

test('a directory symlink (not a junction) inside the tree is removed, never followed', t => {
  const folder = scratch(t);
  const outside = outsideFolder(folder);
  const root = join(folder, 'tree');
  mkdirSync(root);
  try { symlinkSync(outside.outside, join(root, 'link'), 'dir'); }
  catch (error) {
    if (error.code === 'EPERM') return t.skip('directory symlinks need a privilege on this Windows account');
    throw error;
  }
  removeTreeSync(root);
  assert.equal(existsSync(root), false);
  assertOutsideUntouched(outside);
});

test('errors other than a missing path are reported', async () => {
  assert.throws(() => removeTreeSync('\0bad'));
  await assert.rejects(() => removeTree('\0bad'));
  assert.throws(() => removeTreeNoFollow('\0bad'));
});

// --- Every recursive removal goes through remove-tree.js (#967) ---------------

const ROOT_PATH = fileURLToPath(new URL('..', import.meta.url));

// Where code that removes files lives. The renderer's build output is
// generated; site/public/install.mjs is the installer's bootstrap, which
// runs on its own and has its own copy (removeTreeNoFollow, tested above).
const SCANNED = ['src', 'scripts', 'eval/lib', 'test'];
const SKIPPED = new Set(['src/desktop/dist']);
const EXTRA_FILES = ['site/public/install.mjs', 'site/demo/record.js'];
// This frozen historical installer is read by the 6.4 compatibility tests.
// The source under test must remain byte-for-byte the original release.
const REVIEWED_EXCEPTIONS = new Set(['test/fixtures/wingman-6.4/install.mjs']);

function sourceFiles(directory, found = []) {
  for (const entry of readdirSync(join(ROOT_PATH, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (SKIPPED.has(path)) continue;
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (/\.(?:m?js|cjs)$/.test(entry.name)) found.push(path);
  }
  return found;
}

// The text of a call's arguments: from the opening parenthesis to its match.
function callArguments(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')' && --depth === 0) return text.slice(open + 1, index);
  }
  return text.slice(open + 1);
}

// Flag recursive calls and function references that allow a caller to
// supply the recursive option later.
function recursiveRemovals(text) {
  const found = [];
  const code = text.replace(/^import\s[^;]*?from\s+["'][^"']+["'];?/gms, (line) => line.replace(/[^\n]/g, ' '));
  for (const match of code.matchAll(/(?<![\w.$])(?:(?:fs(?:\.promises)?|fsPromises|promises|fsp)\.)?(rmdirSync|rmdir|rmSync|rm)\b(\s*\()?/g)) {
    const line = code.slice(0, match.index).split('\n').length;
    const isRemover = ['rmSync', 'rm'].includes(match[1]);
    if (!match[2]) {
      // Shell commands in safety tests use the command name followed by flags.
      if (match[1] === 'rm' && /^\s+-/.test(code.slice(match.index + match[0].length))) continue;
      if (isRemover && /[=:,(]\s*$/.test(code.slice(Math.max(0, match.index - 20), match.index))) found.push({ line, what: `${match[1]} as a value` });
      continue;
    }
    if (/\brecursive\b/.test(callArguments(code, match.index + match[0].length - 1))) found.push({ line, what: `${match[1]}(..., { recursive })` });
  }
  return found;
}

test('the source check finds recursive removals', () => {
  const cases = JSON.parse(readFileSync(new URL('./fixtures/removal-checks.json', import.meta.url), 'utf8'));
  for (const [code, ...expected] of cases) {
    assert.deepEqual(recursiveRemovals(code).map(f => f.what), expected, code);
  }
});

test('the app, installer, eval and tests always remove trees through remove-tree.js', () => {
  const files = [...SCANNED.flatMap((directory) => sourceFiles(directory)), ...EXTRA_FILES];
  assert.ok(files.length > 100, `scanned ${files.length} files`);
  assert.ok(files.includes('src/core/remove-tree.js'));
  assert.ok(files.includes('test/helpers/fixture-home.js'));
  const offenders = [];
  for (const file of files) {
    if (REVIEWED_EXCEPTIONS.has(file)) continue;
    for (const { line, what } of recursiveRemovals(readFileSync(join(ROOT_PATH, file), 'utf8'))) offenders.push(`${file}:${line} ${what}`);
  }
  assert.deepEqual(offenders, [], 'use removeTreeSync or removeTree (src/core/remove-tree.js): the desktop runtime\'s Node ' +
    'follows a junction inside the tree during a recursive rmSync and deletes what it points to (#967)');
});
