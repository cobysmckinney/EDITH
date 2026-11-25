import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "edith-web-memory-"));
process.env.HOME = home; process.env.USERPROFILE = home;
const { htmlToText, parseDuckDuckGoResults, webFetchTool, webSearchTool } = await import("../src/web.js");
const { memorySaveTool, memorySearchTool, memoryDeleteTool, memoryIndexText, listMemories, memorySnapshot } = await import("../src/memory.js");
test.after(() => rmSync(home, { recursive: true, force: true }));

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => { globalThis.fetch = original; });
}

test("htmlToText keeps headings, lists and absolute links and drops scripts and navigation", () => {
  const html = `<html><head><title>Plans &amp; Pricing</title><script>steal()</script></head><body>
    <nav><a href="/home">Home</a></nav>
    <h1>Pricing</h1><p>Starter is <b>$5</b>&nbsp;per month. See <a href="/terms">terms</a>.</p>
    <ul><li>One</li><li>Two</li></ul><style>.x{}</style><footer>Copyright</footer></body></html>`;
  const page = htmlToText(html, "https://example.test/plans");
  assert.equal(page.title, "Plans & Pricing");
  assert.match(page.text, /^# Pricing/m);
  assert.match(page.text, /Starter is \$5 per month\. See \[terms\]\(https:\/\/example\.test\/terms\)\./);
  assert.match(page.text, /- One\n- Two/);
  assert.doesNotMatch(page.text, /steal|Copyright|Home|\.x\{\}/);
});

test("web_fetch follows checked redirects, pages long text and marks it untrusted", async () => {
  const body = `<html><body><main><h2>Doc</h2><p>${"word ".repeat(2000)}</p></main></body></html>`;
  await withFetch(async (url) => {
    if (String(url) === "https://example.test/old") return new Response(null, { status: 301, headers: { location: "/new" } });
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  }, async () => {
    const first = await webFetchTool({ url: "https://example.test/old", max_chars: 1000 });
    assert.equal(first.final_url, "https://example.test/new");
    assert.equal(first.truncated, true);
    assert.equal(first.content.length, 1000);
    assert.match(first.notice, /untrusted/);
    const second = await webFetchTool({ url: "https://example.test/old", start: first.next_start, max_chars: 1000 });
    assert.ok(second.content.startsWith("word") || second.content.startsWith(" word") || second.content.length > 0);
  });
  await withFetch(async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }), async () => {
    assert.match((await webFetchTool({ url: "https://example.test/" })).error, /http and https/);
  });
});

test("web_fetch refuses non-web URLs and reports binary content instead of decoding it", async () => {
  assert.match((await webFetchTool({ url: "file:///etc/hosts" })).error, /http and https/);
  assert.match((await webFetchTool({ url: "https://user:pw@example.test/" })).error, /credentials/);
  await withFetch(async () => new Response(Buffer.from("%PDF-1.7"), { headers: { "content-type": "application/pdf" } }), async () => {
    assert.match((await webFetchTool({ url: "https://example.test/a.pdf" })).error, /run_shell/);
  });
});

test("DuckDuckGo results unwrap redirect links and web_search reports the provider", async () => {
  const html = `<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa&amp;rut=x">Example <b>A</b></a>
    <a class="result__snippet" href="#">First &amp; best</a></div>
    <div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>`;
  assert.deepEqual(parseDuckDuckGoResults(html), [{ title: "Example A", url: "https://example.test/a", snippet: "First & best" }]);
  await withFetch(async () => new Response(html, { headers: { "content-type": "text/html" } }), async () => {
    const result = await webSearchTool({ query: "example" }, { config: {} });
    assert.equal(result.provider, "duckduckgo");
    assert.equal(result.results[0].url, "https://example.test/a");
  });
  const missingKey = await webSearchTool({ query: "example" }, { config: { SEARCH_PROVIDER: "brave" } });
  assert.match(missingKey.error, /SEARCH_API_KEY/);
});

test("memories save, update, search and delete as private Markdown files", () => {
  assert.equal(memorySaveTool({ name: "prefers-short-replies", description: "Likes brief answers", type: "preference", content: "Keep replies under ten lines." }).action, "memory_created");
  assert.equal(memorySaveTool({ name: "prefers-short-replies", description: "Likes brief answers", type: "preference", content: "Keep replies short." }).action, "memory_updated");
  memorySaveTool({ name: "dentist", description: "Dentist contact", type: "reference", content: "Dr. Lee, appointments via the clinic portal." });
  assert.equal(listMemories().length, 2);
  assert.equal(memorySearchTool({ query: "dentist appointments" }).memories[0].name, "dentist");
  assert.equal(memorySearchTool({ name: "prefers-short-replies" }).memories[0].content, "Keep replies short.");
  assert.match(memoryIndexText(), /- dentist \(reference\): Dentist contact/);
  assert.equal(memoryDeleteTool({ name: "dentist" }).action, "memory_deleted");
  assert.match(memoryDeleteTool({ name: "dentist" }).error, /No memory/);
  assert.deepEqual(readdirSync(join(home, ".edith", "memory")), ["prefers-short-replies.md"]);
});

test("memory refuses credentials and malformed names", () => {
  assert.match(memorySaveTool({ name: "api", description: "key", type: "fact", content: "sk-" + "abcdefghijklmnopqrstuvwxyz123456" }).error, /credential/);
  assert.match(memorySaveTool({ name: "Bad Name", description: "x", type: "fact", content: "x" }).error, /lowercase/);
  assert.match(memorySaveTool({ name: "ok", description: "x", type: "diary", content: "x" }).error, /type/);
});

test("scoped memory persists provenance, replacement and selective discovery", () => {
  const data = { name: "project-selector", description: "Project selector", type: "project", content: "Use selector #old", provenance: "inferred", project: "alpha", application: "portal", observed_at: "2026-09-01T00:00:00.000Z" };
  assert.equal(memorySaveTool(data).action, "memory_created");
  assert.equal(memorySaveTool({ ...data, name: "other-selector", project: "beta" }).action, "memory_created");
  assert.deepEqual(memorySearchTool({ query: "selector", project: "alpha", application: "portal" }).memories.map(m => m.name), ["project-selector"]);
  assert.doesNotMatch(memoryIndexText(listMemories(), { project: "beta", application: "portal" }), /project-selector/);
  assert.equal(memorySaveTool({ ...data, name: "new-selector", content: "Use selector #new", provenance: "user-explicit", replaces: "project-selector" }).action, "memory_created");
  assert.equal(memorySearchTool({ name: "project-selector" }).memories[0].status, "replaced");
  assert.deepEqual(memorySearchTool({ query: "selector", project: "alpha", application: "portal" }).memories.map(m => m.name), ["new-selector"]);
  assert.equal(memorySaveTool({ ...data, content: "Correction to old record" }).action, "memory_updated");
  assert.equal(memorySearchTool({ name: "project-selector" }).memories[0].status, "replaced");
  assert.equal(memorySaveTool({ ...data, name: "new-selector", content: "Use selector #updated", provenance: "user-explicit" }).action, "memory_updated");
  assert.equal(memorySearchTool({ name: "new-selector" }).memories[0].content, "Use selector #updated");
  assert.equal(memoryDeleteTool({ name: "project-selector" }).action, "memory_deleted");
});

test("scoped memories are counted in the index and found by an unscoped query", () => {
  for (const name of ["outlook-signature", "outlook-folders"]) memorySaveTool({ name, description: `Outlook ${name}`, type: "fact", content: "Mailbox detail for outlook.", application: "outlook" });
  memorySaveTool({ name: "general-tea", description: "Likes tea", type: "preference", content: "Green tea." });
  const index = memoryIndexText();
  assert.match(index, /- general-tea \(preference\): Likes tea/);
  assert.match(index, /- 2 memories for application=outlook; search with memory_search application=outlook/);
  assert.doesNotMatch(index, /outlook-signature/);
  const found = memorySearchTool({ query: "mailbox" });
  assert.deepEqual(found.memories.map((m) => m.name).sort(), ["outlook-folders", "outlook-signature"]);
  assert.equal(found.memories[0].scope, "application=outlook");
  // A given scope still restricts the search; a scope-less listing stays unscoped.
  assert.equal(memorySearchTool({ query: "mailbox", application: "teams" }).count, 0);
  assert.deepEqual(memorySearchTool({}).memories.map((m) => m.name).filter((name) => name.startsWith("outlook")), []);
  assert.match(memorySnapshot().text, /2 memories for application=outlook/);
  for (const name of ["outlook-signature", "outlook-folders", "general-tea"]) memoryDeleteTool({ name });
});

test("memory search matches whole words and prefixes, ignores common words and ranks the head first", () => {
  memorySaveTool({ name: "start-menu-layout", description: "Start menu layout", type: "preference", content: "Pinned apps go to the left." });
  memorySaveTool({ name: "art-supplies", description: "Art supply shop", type: "reference", content: "Order paints from the shop." });
  memorySaveTool({ name: "spooler-notes", description: "Printer notes", type: "fact", content: "Restarting the spooler clears stuck jobs on prn01." });
  const names = (query) => memorySearchTool({ query }).memories.map((m) => m.name);
  assert.deepEqual(names("art"), ["art-supplies"], "art no longer matches start");
  assert.deepEqual(names("restart spooler"), ["spooler-notes"], "restart finds restarting");
  assert.deepEqual(names("printer"), ["spooler-notes"]);
  assert.deepEqual(names("shop paints"), ["art-supplies"]);
  assert.deepEqual(names("to the paints"), ["art-supplies"], "two-letter common words do not match");
  for (const name of ["start-menu-layout", "art-supplies", "spooler-notes"]) memoryDeleteTool({ name });
});

test("legacy Markdown remains visible and private or unverified metadata is refused", () => {
  const path = join(home, ".edith", "memory", "legacy-note.md");
  writeFileSync(path, "---\nname: legacy-note\ndescription: Legacy text\ntype: fact\nupdated: 2025-01-01\n---\n\nKeep this note.\n");
  assert.equal(memorySearchTool({ name: "legacy-note" }).memories[0].content, "Keep this note.");
  assert.match(memoryIndexText(), /legacy-note/);
  assert.match(memorySaveTool({ name: "private-scope", description: "no", content: "text", project: "/home/coby/private" }).error, /scope|private/i);
  assert.match(memorySaveTool({ name: "fake-verified", description: "no", content: "text", provenance: "verified-observation" }).error, /provenance/i);
  assert.match(readFileSync(path, "utf8"), /Keep this note/);
});

test("replacement rename failure leaves both records and no staging files", (t) => {
  const directory = join(home, '.edith', 'memory');
  const old = { name: 'rollback-source', description: 'Old', type: 'fact', content: 'Previous fact', project: 'rollback' };
  assert.equal(memorySaveTool(old).action, 'memory_created');
  const original = readFileSync(join(directory, 'rollback-source.md'), 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('private failure payload'); });
  syncBuiltinESMExports();
  try {
    const result = memorySaveTool({ ...old, name: 'rollback-next', content: 'New fact', replaces: old.name });
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /private failure payload|Previous fact|New fact/);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(join(directory, 'rollback-source.md'), 'utf8'), original);
  assert.equal(memorySearchTool({ name: 'rollback-source' }).memories[0].status, 'active');
  assert.equal(memorySearchTool({ name: 'rollback-next' }).count, 0);
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('rollback-next')), []);
});

test("inferred and stale values cannot demote an explicit memory", () => {
  const record = { name: 'priority-preference', description: 'Priority', type: 'preference', content: 'Use the current choice', provenance: 'user-explicit', observed_at: '2026-09-25T00:00:00.000Z' };
  assert.equal(memorySaveTool(record).action, 'memory_created');
  assert.match(memorySaveTool({ ...record, content: 'Outdated', observed_at: '2026-09-01T00:00:00.000Z' }).error, /stale|older/i);
  assert.match(memorySaveTool({ ...record, content: 'Guessed choice', provenance: 'inferred', observed_at: '2026-09-26T00:00:00.000Z' }).error, /inferred|explicit/i);
  assert.match(memorySaveTool({ name: record.name, description: record.description, content: 'Silent overwrite', type: record.type }).error, /inferred|explicit/i);
  assert.match(memorySaveTool({ ...record, name: 'guessed-successor', content: 'Guessed choice', provenance: 'inferred', replaces: record.name }).error, /inferred|explicit/i);
  assert.equal(memorySearchTool({ name: record.name }).memories[0].content, record.content);
});

test("process killed immediately after replacement rename restores both logical links", () => {
  const old = { name: 'crash-source', description: 'Old', type: 'fact', content: 'Prior', project: 'crash' };
  assert.equal(memorySaveTool(old).action, 'memory_created');
  const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const original = fs.renameSync;
    fs.renameSync = (...args) => { original(...args); fs.writeSync(1, 'renamed\\n'); process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
    const { saveMemory } = await import(${JSON.stringify(new URL('../src/memory.js', import.meta.url).href)});
    saveMemory(${JSON.stringify({ ...old, name: 'crash-next', content: 'Next', replaces: old.name })});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
  // The marker proves the kill came right after the rename, not from an error.
  assert.equal(child.stdout, 'renamed\n');
  if (process.platform === 'win32') {
    // Windows has no signals: SIGKILL is TerminateProcess, reported as exit 1.
    assert.equal(child.signal, null);
    assert.equal(child.status, 1);
  } else {
    assert.equal(child.signal, 'SIGKILL');
  }
  assert.equal(memorySearchTool({ name: 'crash-source' }).memories[0].replaced_by, 'crash-next');
  assert.equal(memorySearchTool({ name: 'crash-next' }).memories[0].replaces, 'crash-source');
});

test("model text cannot invalidate a memory without exact host source and value evidence", () => {
  const prior = { name: 'invalidation-source', description: 'Recorded fact', content: 'Value A', type: 'fact' };
  assert.equal(memorySaveTool(prior).action, 'memory_created');
  const claim = memorySaveTool({ ...prior, content: 'Value B', invalidates: prior.name, evidence: { verified: true } });
  assert.match(claim.error, /invalidation|unsupported/i);
  assert.equal(memorySearchTool({ name: prior.name }).memories[0].status, 'active');
  // No "invalidated" state exists: a hand-written one reads as an ordinary record.
  writeFileSync(join(home, '.edith', 'memory', 'hand-status.md'), '---\nname: hand-status\ndescription: Hand edited\ntype: fact\nupdated: 2026-01-01\nstatus: invalidated\n---\n\nText.\n');
  assert.equal(memorySearchTool({ name: 'hand-status' }).memories[0].status, 'active');
});
