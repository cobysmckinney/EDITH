import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { pdfFixture } from './fixtures/pdf-package.js';
import { temporaryFolder } from './helpers/fixture-home.js';
import { runPdfWorker, withPdfSlot } from '../src/pdf-extraction.js';

const root = temporaryFolder('wingman-pdf-');
const source = (name, bytes) => { const path = join(root, name); writeFileSync(path, bytes); return path; };

test('PDF text pages retain physical page, SHA-256 and bounded excerpt without invented cells', async () => {
  const bytes = pdfFixture({ pages: ['Page one', 'Page two', 'Page three'] });
  const path = source('pages.pdf', bytes);
  const first = await TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  assert.equal(first.complete, true, JSON.stringify(first));
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.format, 'pdf');
  assert.equal(first.method, 'pdf-text-layer');
  assert.equal(first.total_items, 3);
  assert.deepEqual(first.items, [{ page: 1, text: 'Page one' }]);
  assert.equal(first.has_more, true);
  const rest = await TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 2, max_items: 2 });
  assert.deepEqual(rest.items, [{ page: 2, text: 'Page two' }, { page: 3, text: 'Page three' }]);
  assert.equal(rest.has_more, false);
  assert.equal(rest.source_sha256, first.source_sha256);
  assert(!JSON.stringify(rest).includes('cells'));
  writeFileSync(path, pdfFixture({ pages: ['Changed'] }));
  assert.match((await TOOL_REGISTRY.read_document_excerpt({ handle: first.handle })).error, /Source changed/);
});

test('PDF image-only and mixed pages explicitly report unavailable OCR with page provenance', async () => {
  const path = source('mixed.pdf', pdfFixture({ pages: ['Readable', null] }));
  const mixed = await TOOL_REGISTRY.extract_document({ path });
  assert.equal(mixed.complete, false);
  assert.deepEqual(mixed.items, [{ page: 1, text: 'Readable' }]);
  assert(mixed.warnings.some(w => /page 2.*image-only.*OCR unavailable/i.test(w)));
  const image = await TOOL_REGISTRY.extract_document({ path: source('image.pdf', pdfFixture({ pages: [null], imageOnly: true })) });
  assert.equal(image.complete, false);
  assert.equal(image.items.length, 0);
  assert(image.warnings.some(w => /page 1.*image-only.*OCR unavailable/i.test(w)));
});

test('PDF malformed, encrypted and huge inputs fail closed without disclosing contents', async () => {
  for (const [name, bytes, expected] of [
    ['bad.pdf', Buffer.from('SECRET not pdf'), /malformed|invalid/i],
    ['encrypted.pdf', readFileSync(new URL('./fixtures/encrypted.pdf', import.meta.url)), /encrypt|password/i],
    ['huge.pdf', Buffer.alloc(25_000_001, 32), /limit/i],
  ]) {
    const result = await TOOL_REGISTRY.extract_document({ path: source(name, bytes) });
    assert.equal(result.complete, false);
    assert.match(result.error, expected);
    assert.equal(result.handle, undefined);
    assert(!JSON.stringify(result).includes('SECRET'));
  }
});

test('PDF cancellation does not retain a handle or disclose page text', async () => {
  const path = source('cancel.pdf', pdfFixture({ pages: ['PRIVATE TEXT'] }));
  const controller = new AbortController(); controller.abort();
  const result = await TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  assert.match(result.error, /cancelled/i);
  assert.equal(result.handle, undefined);
  assert(!JSON.stringify(result).includes('PRIVATE TEXT'));
});

test('PDF reads up to the page limit and truncates oversized decoded page text, with warnings', async () => {
  const pages = Array.from({ length: 102 }, (_unused, at) => `page${at + 1}`);
  const tooMany = await TOOL_REGISTRY.extract_document({ path: source('pages-limit.pdf', pdfFixture({ pages })) });
  assert.equal(tooMany.error, undefined);
  assert.equal(tooMany.complete, false);
  assert.equal(tooMany.total_items, 100);
  assert.equal(tooMany.items[0].text, 'page1');
  assert.ok(tooMany.warnings.some(w => /page limit reached: the document has 102 pages; pages 101-102 omitted/i.test(w)), JSON.stringify(tooMany.warnings));
  const tooLong = await TOOL_REGISTRY.extract_document({ path: source('text-limit.pdf', pdfFixture({ pages: ['x'.repeat(8_001)], width: 100_000 })) });
  assert.equal(tooLong.error, undefined);
  assert.equal(tooLong.complete, false);
  assert.equal(tooLong.items[0].text, 'x'.repeat(8_000));
  assert(tooLong.warnings.some(w => /page 1 text truncated/i.test(w)));
});

test('PDF text limits account for later lines, leading and trailing whitespace and whole characters', async () => {
  const padding = ' '.repeat(17_000);
  const bytes = pdfFixture({
    pages: ['X\nVisible', 'X', 'Y\nHere', 'Z'],
    unicode: { X: 'A' + padding, Y: padding + 'Ready', Z: 'a'.repeat(7_999) + '😀!' },
  });
  const result = await runPdfWorker(bytes, undefined, 10_000);
  assert.equal(result.complete, false);
  assert.equal(result.items[0].text.trimEnd(), 'A');
  assert.equal(result.items[1].text, 'A');
  assert.equal(result.items[2].text, 'Ready\nHere');
  assert.equal(result.items[3].text, 'a'.repeat(7_999));
  assert.deepEqual(result.warnings.map(w => w.match(/^Page (\d+) text truncated/)?.[1]), ['1', '4']);
});

test('PDF asynchronous parse observes in-flight cancellation', async () => {
  const path = source('inflight.pdf', pdfFixture({ pages: Array(40).fill('PRIVATE PAGE') }));
  const controller = new AbortController();
  const pending = TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.match(result.error, /cancelled/i);
  assert.equal(result.handle, undefined);
  assert(!JSON.stringify(result).includes('PRIVATE PAGE'));
});

test('a PDF batch admits two reads at a time and hands failed slots to the oldest waiter', async () => {
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers());
  const started = [];
  const reads = gates.map((gate, i) => withPdfSlot(undefined, () => {
    started.push(i);
    return gate.promise;
  }));
  assert.deepEqual(started, [0, 1]);
  gates[1].reject(new Error('Failed read'));
  await assert.rejects(reads[1], /Failed read/);
  // Leave the first read running throughout. Only the other slot turns over.
  for (let i = 2; i < gates.length; i++) {
    assert.equal(started.length, i + 1);
    assert.equal(started[i], i);
    gates[i].resolve(i);
    assert.equal(await reads[i], i);
  }
  gates[0].resolve(0);
  assert.equal(await reads[0], 0);
});

test('queued PDF tools can cancel immediately and get their full deadline after a slot opens', async t => {
  const path = source('queued.pdf', pdfFixture({ pages: ['Queued text'] }));
  const first = await TOOL_REGISTRY.extract_document({ path });
  assert.ok(first.handle);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const active = new AbortController();
  const busy = [1, 2].map(i => TOOL_REGISTRY.extract_document({
    path: source(`busy-${i}.pdf`, pdfFixture({ pages: [`Busy ${i}`] })),
  }, { signal: active.signal }));
  const cancelled = new AbortController();
  const waiting = TOOL_REGISTRY.extract_document({ path }, { signal: cancelled.signal });
  const excerpt = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle });
  const next = TOOL_REGISTRY.extract_document({ path });
  cancelled.abort();
  assert.match((await waiting).error, /cancelled/i);
  // Both slots are still occupied. An excerpt must recheck the file when
  // admitted, and the time spent waiting must not exhaust the next read.
  t.mock.timers.tick(20_000);
  writeFileSync(path, pdfFixture({ pages: ['New text'] }));
  active.abort();
  for (const result of await Promise.all(busy)) assert.match(result.error, /cancelled/i);
  assert.match((await excerpt).error, /Source changed/);
  assert.deepEqual((await next).items, [{ page: 1, text: 'New text' }]);
});

test('PDF noncooperative decode is terminated by hard wall-clock deadline', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  const began = Date.now();
  await assert.rejects(runPdfWorker(Buffer.from('stall'), undefined, 100, { workerUrl: worker }), /time limit/i);
  assert(Date.now() - began < 1500, 'decode must not block the parent event loop');
});

test('PDF oversized worker output is refused before a handle can be issued', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  await assert.rejects(runPdfWorker(Buffer.from('oversize'), undefined, 1000, { workerUrl: worker }), /resource|output limit/i);
});

test('PDF worker heap exhaustion is contained and returns a resource error', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  await assert.rejects(runPdfWorker(Buffer.from('heap'), undefined, 1500, { workerUrl: worker }), /resource limit/i);
});

test('PDF cancellation terminates worker and discards its late result', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  const controller = new AbortController();
  const pending = runPdfWorker(Buffer.from('late'), controller.signal, 1000, { workerUrl: worker });
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
  await new Promise(resolve => setTimeout(resolve, 90));
});
