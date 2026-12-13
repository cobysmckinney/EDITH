// web_fetch's citation metadata: what a page says about itself (dates,
// author, site, canonical address), capped, and kept for every page of a
// fetch, also from the cache.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "edith-web-source-"));
process.env.HOME = home; process.env.USERPROFILE = home;
test.after(() => rmSync(home, { recursive: true, force: true }));

const { webFetchTool, pageSource, clearWebFetchCache, userAgent } = await import("../src/web.js");

const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  clearWebFetchCache();
  try { return await run(); } finally { globalThis.fetch = original; clearWebFetchCache(); }
}
const page = (head, body) => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const ARTICLE_HEAD = '<title>Rates rise</title>' +
  '<meta property="og:site_name" content="The Example Times">' +
  '<meta property="article:published_time" content="2026-03-14T09:30:00Z">' +
  '<meta property="article:modified_time" content="2026-03-15T11:00:00Z">' +
  '<meta name="author" content="Ada Lovelace &amp; Charles Babbage">' +
  '<meta name="description" content="The central bank raised rates.">' +
  '<link rel="canonical" href="/news/rates-rise">';

test("an article with standard meta tags gives its dates, author, site and canonical address", () => {
  assert.deepEqual(pageSource(page(ARTICLE_HEAD, "<p>Text</p>"), "https://news.example.test/news/rates-rise?utm=x"), {
    published: "2026-03-14T09:30:00Z",
    modified: "2026-03-15T11:00:00Z",
    author: "Ada Lovelace & Charles Babbage",
    site: "The Example Times",
    canonical: "https://news.example.test/news/rates-rise",
    description: "The central bank raised rates.",
  });
  assert.equal(pageSource(page("<title>Plain</title>", "<p>No metadata here.</p>")), null, "a page that declares nothing has no source");
});

test("JSON-LD and <time datetime> fill what the meta tags leave out", () => {
  const jsonLd = JSON.stringify({ "@context": "https://schema.org", "@graph": [
    { "@type": "BreadcrumbList", datePublished: "1999-01-01" },
    { "@type": "NewsArticle", datePublished: "2025-12-01", dateModified: "2025-12-02",
      author: [{ "@type": "Person", name: "Grace Hopper" }, "Alan Turing"], publisher: { "@type": "Organization", name: "Example Wire" } },
  ] });
  assert.deepEqual(pageSource(page(`<script type="application/ld+json">${jsonLd}</script>`, "<p>Body</p>")), {
    published: "2025-12-01", modified: "2025-12-02", author: "Grace Hopper, Alan Turing", site: "Example Wire",
  }, "the article's own node wins over a breadcrumb list");
  assert.deepEqual(pageSource(page('<meta property="article:published_time" content="2026-01-01">' +
    `<script type="application/ld+json">${jsonLd}</script>`, "")).published, "2026-01-01", "a meta tag wins over JSON-LD");
  assert.deepEqual(pageSource(page("", '<p>Posted <time datetime="2024-05-06">May 6</time>, <time pubdate datetime="2024-05-01">May 1</time></p>')),
    { published: "2024-05-01" }, "a <time> marked pubdate wins over the first one");
  assert.deepEqual(pageSource(page("", '<script type="application/ld+json">{not json</script><time datetime="2023-02-03T04:05">x</time>')),
    { published: "2023-02-03T04:05" }, "broken JSON-LD is ignored");
});

test("metadata is capped, and author pages, dateless dates and unsafe canonical addresses are left out", () => {
  const source = pageSource(page(`<meta name="description" content="${"long ".repeat(200)}">` +
    '<meta property="article:author" content="https://social.example.test/ada">' +
    '<meta property="article:published_time" content="Yesterday">' +
    `<meta property="og:site_name" content="${"S".repeat(500)}">` +
    '<link rel="canonical" href="javascript:alert(1)">', ""));
  assert.equal(source.description.length, 300);
  assert.ok(source.description.endsWith("…"));
  assert.equal(source.site.length, 120);
  assert.equal(source.author, undefined, "an author page's address is not a name");
  assert.equal(source.published, undefined, "a date without a year is left out");
  assert.equal(source.canonical, undefined, "only http(s) canonical addresses are kept");
  assert.equal(pageSource(page('<meta property="og:site_name" content="Line\u0007one\nsecond">', "")).site, "Line one second");
});

test("the metadata scans stay linear on hostile HTML", () => {
  const started = Date.now();
  pageSource(`${"<meta ".repeat(100_000)}${"<time ".repeat(100_000)}${"<script type=application/ld+json>".repeat(20_000)}`);
  pageSource(`<meta name="description" content="x"${" a".repeat(200_000)}>${"<link rel=canonical ".repeat(50_000)}`);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test("web_fetch returns source and fetched_at on every page, also from the cache", async () => {
  const body = `<article><h1>Rates rise</h1><p>${"The central bank raised rates again. ".repeat(100)}</p></article>`;
  let requests = 0;
  await withFetch(async () => {
    requests++;
    return new Response(page(ARTICLE_HEAD, body), { headers: { "content-type": "text/html; charset=utf-8" } });
  }, async () => {
    const first = await webFetchTool({ url: "https://news.example.test/news/rates-rise", max_chars: 500 }, { lookup: publicLookup });
    assert.equal(first.source.published, "2026-03-14T09:30:00Z");
    assert.equal(first.source.site, "The Example Times");
    assert.ok(!Number.isNaN(Date.parse(first.fetched_at)));
    assert.ok(first.truncated);
    const second = await webFetchTool({ url: "https://news.example.test/news/rates-rise", start: first.next_start, max_chars: 500 }, { lookup: publicLookup });
    assert.equal(second.from_cache, true);
    assert.deepEqual(second.source, first.source);
    assert.equal(second.fetched_at, first.fetched_at, "a cached page keeps the time it was fetched");
    assert.equal(requests, 1);
  });
  await withFetch(async () => new Response('{"a":1}', { headers: { "content-type": "application/json" } }), async () => {
    const json = await webFetchTool({ url: "https://api.example.test/data" }, { lookup: publicLookup });
    assert.equal(json.source, undefined, "only HTML pages carry source metadata");
    assert.ok(json.fetched_at);
  });
});

test("letters that lengthen when lowercased do not shift the tags read after them", () => {
  const dotted = "İ".repeat(40);
  assert.deepEqual(pageSource(page(`<title>${dotted}</title><META name="author" content="Ada">`, "<p>x</p>")), { author: "Ada" });
});

test("pages are fetched as Wingman with its release, never under its old name (#764)", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(userAgent("27.1.0"), "Mozilla/5.0 (compatible; Wingman/27.1.0; personal agent)");
  assert.equal(userAgent(version), `Mozilla/5.0 (compatible; Wingman/${version}; personal agent)`);
  assert.equal(userAgent("not a version; (x)"), "Mozilla/5.0 (compatible; Wingman; personal agent)");
  assert.equal(userAgent(""), "Mozilla/5.0 (compatible; Wingman; personal agent)");
  assert.doesNotMatch(userAgent(), /edith/i);
});
