// Release notes written for people (#730, scripts/release-notes.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { removeTree } from './helpers/fixture-home.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleNotes, betaNotes, channelNotes, FRAGMENTS_DIRECTORY, fragmentWarning, isFragmentPath, isInternalSubject, manifestNotes, notesFile,
  parseBodyArguments, parseFragment, parseNameStatus, readFragments, releaseBody, stableNotes, stableOfPackageVersion, versionLabel } from '../scripts/release-notes.js';
import { releaseNotes } from '../scripts/release-build.js';

const root = fileURLToPath(new URL('../', import.meta.url));

test('every release-note fragment in the folder is one', () => {
  const directory = join(root, ...FRAGMENTS_DIRECTORY.split('/'));
  const names = readdirSync(directory).filter((name) => name !== 'README.md');
  assert.ok(names.every((name) => name.endsWith('.md')), `only <slug>.md files and README.md in ${FRAGMENTS_DIRECTORY}: ${names}`);
  const fragments = readFragments();
  assert.equal(fragments.length, names.length);
  for (const fragment of fragments) assert.ok(fragment.text.length > 0, fragment.slug);
  assert.ok(!isFragmentPath(`${FRAGMENTS_DIRECTORY}/README.md`));
});

// The first fragments, written with #829 before the format was settled, as
// they are.
const FIRST_FRAGMENTS = {
  'node-24.md': 'On macOS and Linux, Wingman now needs Node.js 24 or newer, because Node.js 22 stops getting security fixes on 30 April 2027. The installers stop and say so when an older Node.js is found; install the LTS release from https://nodejs.org first. Windows is not affected: Wingman runs on the Node.js inside its desktop runtime.\n',
  'provider-presets.md': 'Adding a provider now offers Azure OpenAI, Azure OpenAI (Government) and Anthropic: for Azure, enter the resource\'s name and Wingman builds the address. Ollama and LM Studio now start with native tool calls when a check finds they work.\n',
  'search-blocked.md': 'When DuckDuckGo blocks a web search (it limits automated searches, and some networks block it), Wingman now says the search was blocked instead of finding "No results", and points to Settings, Web search for another provider.\n',
};

test('the first fragments are read as they were written', () => {
  for (const [name, content] of Object.entries(FIRST_FRAGMENTS)) {
    assert.deepEqual(parseFragment(name, content), { slug: name.slice(0, -3), text: content.trim() });
    assert.deepEqual(parseFragment(name, `﻿${content.replace(/\n/g, '\r\n')}`).text, content.trim(), 'with a byte-order mark and CRLF');
  }
  // Wrapped over lines, as scheduled-runs-wait-for-network.md is.
  assert.equal(parseFragment('scheduled-runs-wait-for-network.md', 'A scheduled task or bot that comes due while the network is down, such as\nright after the computer wakes, now waits up to 15 minutes.\n').text,
    'A scheduled task or bot that comes due while the network is down, such as right after the computer wakes, now waits up to 15 minutes.');
});

test('a fragment is one paragraph without a heading, under a slug', () => {
  assert.equal(parseFragment('a.md', 'One sentence\nwrapped over lines.\n').text, 'One sentence wrapped over lines.');
  assert.equal(parseFragment('a.md', '- Written as a list item.').text, 'Written as a list item.');
  assert.throws(() => parseFragment('A b.md', 'x'), /A b\.md: name it <slug>\.md/);
  assert.throws(() => parseFragment('a.txt', 'x'), /name it/);
  assert.throws(() => parseFragment('a.md', ' \n\n'), /empty/);
  assert.throws(() => parseFragment('a.md', '# What changed\nText.'), /no heading/);
  assert.throws(() => parseFragment('a.md', 'One.\n\nTwo.'), /one paragraph/);
  assert.throws(() => parseFragment('a.md', 'x'.repeat(601)), /601 characters/);
});

test('a stable\'s notes file is named by its version', () => {
  assert.equal(notesFile('27.1.0'), 'docs/releases/27.1.md');
  assert.equal(notesFile('27.1.2'), 'docs/releases/27.1.2.md');
  assert.equal(versionLabel('6.4.0'), '6.4');
  assert.throws(() => notesFile('27.2.0-beta.20270101'), /not a stable version/);
  // assemble and path default to the stable of the line package.json names.
  assert.equal(stableOfPackageVersion('27.1.0-beta'), '27.1.0');
  assert.equal(stableOfPackageVersion('6.4.0'), '6.4.0');
  assert.equal(notesFile(stableOfPackageVersion('27.2.0-beta')), 'docs/releases/27.2.md');
});

test('assembling lists the fragments under the version, or adds them to the file already there', () => {
  const fragments = [{ slug: 'a', text: 'First.' }, { slug: 'b', text: 'Second.' }];
  assert.equal(assembleNotes('27.1.0', fragments), '# Wingman 27.1\n\n- First.\n- Second.\n');
  assert.equal(assembleNotes('27.1.0', fragments.slice(1), '# Wingman 27.1\n\n- First, edited.\n\n'), '# Wingman 27.1\n\n- First, edited.\n- Second.\n');
});

test('a stable manifest\'s notes are the file without its title, within the limit installed copies accept', () => {
  assert.equal(manifestNotes('# Wingman 27.1\r\n\r\n- First.\r\n- Second.\r\n', 'f', 8000), '- First.\n- Second.');
  assert.throws(() => manifestNotes('# Wingman 27.1\n\n', 'f', 8000), /f has no notes/);
  assert.throws(() => manifestNotes(`- ${'x'.repeat(50)}`, 'f', 40), /52 characters; a manifest's notes may have at most 40/);
});

test('publishing a stable without its notes file is refused', () => {
  const git = (...args) => (args[0] === 'ls-tree' ? '' : assert.fail(`git ${args.join(' ')}`));
  assert.throws(() => stableNotes('27.1.0', git, 8000), /Stable 27\.1\.0 needs its release notes in docs\/releases\/27\.1\.md, committed/);
  const present = (...args) => (args[0] === 'ls-tree' ? 'docs/releases/27.1.md' : '# Wingman 27.1\n\n- People notice this.\n');
  assert.equal(stableNotes('27.1.0', present, 8000), '- People notice this.');
  assert.equal(channelNotes({ channel: 'stable', version: '27.1.0', previousCommit: 'abc', git: present, limit: 8000 }), '- People notice this.');
});

test('release-build.js refuses a stable whose notes file is not committed, and its notes take the channel and version', () => {
  // This repository has no docs/releases/99.9.md at HEAD.
  assert.throws(() => releaseNotes('stable', '99.9.0', null), /Stable 99\.9\.0 needs its release notes in docs\/releases\/99\.9\.md, committed/);
  const source = readFileSync(join(root, 'scripts', 'release-build.js'), 'utf8');
  assert.match(source, /notes: releaseNotes\(channel, stamp\.version, previous\[channel\]\?\.commit\),/);
  const refusal = source.indexOf('if (channel === "stable") stableNotes(stamp.version, git, MAX_NOTES_CHARS);');
  assert.ok(refusal > 0 && refusal < source.indexOf('const files = releaseFiles();'), 'refused before anything is built or signed');
});

test('the GitHub release body of a stable is its notes file', () => {
  const file = '﻿# Wingman 27.1\r\n\r\n- People notice this.\r\n- And this.\r\n';
  const git = (...args) => (args[0] === 'ls-tree' ? 'docs/releases/27.1.md' : file);
  assert.equal(releaseBody({ channel: 'stable', version: '27.1.0', git }), '# Wingman 27.1\n\n- People notice this.\n- And this.\n');
  const missing = (...args) => (args[0] === 'ls-tree' ? '' : assert.fail(`git ${args.join(' ')}`));
  assert.throws(() => releaseBody({ channel: 'stable', version: '27.1.0', git: missing }), /needs its release notes in docs\/releases\/27\.1\.md/);
  const empty = (...args) => (args[0] === 'ls-tree' ? 'docs/releases/27.1.md' : '# Wingman 27.1\n');
  assert.throws(() => releaseBody({ channel: 'stable', version: '27.1.0', git: empty }), /has no notes/);
});

test('body takes the channel, the version and the commit the channel served before', () => {
  assert.deepEqual(parseBodyArguments(['--channel', 'beta', '--version', '27.2.0-beta.20270415', '--since', 'abc123']),
    { channel: 'beta', version: '27.2.0-beta.20270415', since: 'abc123' });
  assert.deepEqual(parseBodyArguments(['--version', '27.1.0', '--channel', 'stable']), { channel: 'stable', version: '27.1.0', since: null });
  assert.throws(() => parseBodyArguments(['--channel', 'nightly', '--version', '1.0.0']), /--channel stable or --channel beta/);
  assert.throws(() => parseBodyArguments(['--channel', 'beta']), /needs --version/);
  assert.throws(() => parseBodyArguments(['--channel', '--version', '1.0.0']), /Usage/);
  assert.throws(() => parseBodyArguments(['--channel', 'beta', '--version', '1.0.0', '--extra', 'x']), /Usage/);
});

test('beta notes list the fragments first and leave out Test:, CI:, Merge and Release subjects', () => {
  const notes = betaNotes({
    fragments: [{ slug: 'b', text: 'People notice this.' }],
    subjects: ['Test: a flaky case', 'CI: cache npm', 'Merge pull request #1 from x/y', 'Merge next into master', 'Release 6.4.0',
      'Desktop: a clearer error', 'test: lower case too', 'Tests: more', 'Releases page: wording'],
    limit: 8000,
  });
  assert.equal(notes, '- People notice this.\n- Desktop: a clearer error\n- Releases page: wording');
  assert.ok(['Test: x', 'CI: x', 'ci : x', 'Merge x', 'Release 27.1.0'].every(isInternalSubject));
  assert.ok(!['Testing: x', 'Desktop: Release button', 'Merged view'].some(isInternalSubject));
  assert.equal(betaNotes({ fragments: [], subjects: ['Desktop: one change'], limit: 8000 }), 'Desktop: one change', 'one entry as it is');
  const long = betaNotes({ fragments: [], subjects: Array.from({ length: 100 }, (_, index) => `Change ${index} ${'x'.repeat(30)}`), limit: 500 });
  assert.ok(long.length <= 500);
  assert.match(long, /\n- …and \d+ more$/);
});

test('a beta\'s notes take the fragments added since the channel\'s last release', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'wingman-notes-test-'));
  t.after(() => removeTree(directory));
  const git = (...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
  const fragment = (name, text) => {
    mkdirSync(join(directory, ...FRAGMENTS_DIRECTORY.split('/')), { recursive: true });
    writeFileSync(join(directory, ...FRAGMENTS_DIRECTORY.split('/'), name), text);
  };
  git('init', '--quiet');
  fragment('README.md', '# Release-note fragments\n');
  fragment('old.md', 'Already in the last beta.\n');
  git('add', '-A'); git('commit', '--quiet', '-m', 'Desktop: shipped before');
  const previous = git('rev-parse', 'HEAD');
  fragment('zeta.md', 'Second by name.\n');
  fragment('alpha.md', 'First by name.\n');
  git('add', '-A'); git('commit', '--quiet', '-m', 'Browser: a change people notice');
  writeFileSync(join(directory, 'x.test.js'), '');
  git('add', '-A'); git('commit', '--quiet', '-m', 'Test: cover it');
  const notes = (previousCommit) => channelNotes({ channel: 'beta', version: '27.2.0', previousCommit, git, limit: 8000 });
  assert.equal(notes(previous), '- First by name.\n- Second by name.\n- Browser: a change people notice');
  // No earlier beta (or one this commit does not contain): every fragment.
  assert.equal(notes(null), '- First by name.\n- Already in the last beta.\n- Second by name.');
  assert.equal(notes('0000000000000000000000000000000000000000'), '- First by name.\n- Already in the last beta.\n- Second by name.');
  // The GitHub release body: the same list, in Markdown.
  assert.equal(releaseBody({ channel: 'beta', version: '27.2.0-beta.20270415', previousCommit: previous, git }),
    '- First by name.\n- Second by name.\n- Browser: a change people notice\n');
  // A stable assembled from them: its body is the committed file.
  const notesPath = join(directory, 'docs', 'releases', '27.2.md');
  writeFileSync(notesPath, assembleNotes('27.2.0', readFragments(join(directory, ...FRAGMENTS_DIRECTORY.split('/')))));
  for (const name of ['old.md', 'alpha.md', 'zeta.md']) rmSync(join(directory, ...FRAGMENTS_DIRECTORY.split('/'), name));
  git('add', '-A'); git('commit', '--quiet', '-m', 'Release notes for 27.2');
  assert.equal(releaseBody({ channel: 'stable', version: '27.2.0', git }), readFileSync(notesPath, 'utf8'));
  assert.equal(releaseBody({ channel: 'stable', version: '27.2.0', git }), '# Wingman 27.2\n\n- First by name.\n- Already in the last beta.\n- Second by name.\n');
  assert.equal(channelNotes({ channel: 'stable', version: '27.2.0', previousCommit: null, git, limit: 8000 }), '- First by name.\n- Already in the last beta.\n- Second by name.');
});

test('CI warns about a renderer or feature change without a fragment, and not about a test-only one', () => {
  const changes = (text) => parseNameStatus(text);
  assert.match(fragmentWarning(changes('M\tsrc/desktop/renderer/Composer.jsx\nM\ttest/composer.test.js')), /changes src\/desktop\/renderer\/Composer\.jsx and adds no release note/);
  assert.match(fragmentWarning(changes('A\tsrc/features/new-thing.js\nM\tsrc/features/index.js')), /changes 2 files people see/);
  assert.equal(fragmentWarning(changes('M\ttest/composer.test.js\nA\ttest/fixtures/x.html')), '');
  assert.equal(fragmentWarning(changes('M\tsrc/desktop/renderer/Composer.jsx\nA\tdocs/releases/unreleased/composer.md')), '');
  assert.equal(fragmentWarning(changes('M\tsrc/desktop/renderer/Composer.jsx\nA\tdocs/releases/unreleased/README.md')) !== '', true, 'the folder\'s README is not a fragment');
  assert.equal(fragmentWarning(changes('D\tsrc/features/gone.js')), '', 'removing a module alone');
  assert.deepEqual(parseNameStatus('R087\tsrc/a.js\tsrc/features/b.js\n'), [{ status: 'R', path: 'src/features/b.js' }]);
});

test('CI runs the release-note check on pull requests, as a warning', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /fetch-depth: 2/);
  assert.match(workflow, /run: node scripts\/release-notes\.js pr-check HEAD\^1 HEAD/);
});
