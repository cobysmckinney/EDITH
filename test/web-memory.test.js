import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
import { createServer } from "node:http";
import { fixtureHome, spyOnFs } from "./helpers/fixture-home.js";

const { home } = fixtureHome("web-memory");
const { htmlToText, parseDuckDuckGoResults, webFetchTool, webSearchTool, clearWebFetchCache, decodeBody, pagePassages } = await import("../src/web.js");
const { isPrivateAddress } = await import("../src/web-guard.js");
const { sanitizeFilename, documentExtension, saveDocument } = await import("../src/web-downloads.js");
const { extractDocument } = await import("../src/document-extraction.js");
const { memorySaveTool, memorySearchTool, memoryDeleteTool, memoryIndexText, listMemories, memorySnapshot, memorySnapshotHolds, memoryChangesText } = await import("../src/memory.js");
const publicLookup = async () => [{ address: "93.184.215.14", family: 4 }];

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

test("an end tag with white space before its \">\" still ends the element", () => {
  const between = htmlToText("<script>var a = 1;</script ><p>Important content.</p><script>var b = 2;</script><p>After.</p>");
  assert.equal(between.text, "Important content.\n\nAfter.");
  const last = htmlToText("<p>Before.</p><style>p { color: red }</style\n><p>Important content.</p>");
  assert.equal(last.text, "Before.\n\nImportant content.");
  const body = htmlToText("<html><body><h2>Title</h2><p>Text.</p></body >Trailing</html>");
  assert.doesNotMatch(body.text, /Trailing/);
});

test("a page with several articles is read whole; a single article is the page's content", () => {
  const post = (number) => `<article><h2>Post ${number}</h2><p>${`Reply ${number} text. `.repeat(40)}</p></article>`;
  const thread = htmlToText(`<html><body><h1>Thread title</h1>${post(1)}${post(2)}${post(3)}<p>Page 1 of 4</p></body></html>`);
  for (const part of ["# Thread title", "## Post 1", "## Post 2", "## Post 3", "Reply 3 text.", "Page 1 of 4"]) assert.ok(thread.text.includes(part), part);
  const single = htmlToText(`<html><body><header>Site menu</header>${post(1)}<aside>Related links</aside></body></html>`);
  assert.ok(single.text.includes("Reply 1 text."));
  assert.doesNotMatch(single.text, /Site menu|Related links/);
  // <main> still wins over the articles inside or beside it.
  const marked = htmlToText(`<html><body>${post(1)}<main><p>${"Main text. ".repeat(60)}</p></main>${post(2)}</body></html>`);
  assert.match(marked.text, /^Main text\./);
  assert.doesNotMatch(marked.text, /Post 1|Post 2/);
});

test("HTML that never closes its tags is converted in linear time", () => {
  // Each of these took seconds to minutes when every unclosed tag was read to the end of the page.
  const pages = ["<a href=x>".repeat(100_000), "<button x".repeat(50_000), "<h2>".repeat(100_000), "<!-- ".repeat(100_000), "<![CDATA[ ".repeat(100_000),
    "<title>".repeat(100_000), "<body ".repeat(100_000), "<main>".repeat(100_000), "<article>".repeat(100_000), "<script>".repeat(100_000),
    "< ".repeat(300_000), "<p ".repeat(100_000), `${"<a href=x><h2><script>".repeat(30_000)}</a></h2></script>`];
  for (const page of pages) {
    const started = performance.now();
    htmlToText(page, "https://example.test/");
    assert.ok(performance.now() - started < 2_000, `${page.slice(0, 12)}… took ${Math.round(performance.now() - started)} ms`);
  }
});

test("htmlToText treats unclosed and unusual markup the way it always has", () => {
  const text = (html) => htmlToText(html, "https://example.test/").text;
  assert.equal(text("<p>Before <a href='/x'>unclosed link</p><p>after</p>"), "Before unclosed link\n\nafter");
  assert.equal(text("<p>one<script>var a = '<p>'; if (a < 1 && 2 > 1) {}</script>two</p>"), "onetwo");
  assert.equal(text("<p>kept</p><script>never closed"), "kept\nnever closed");
  assert.equal(text("<h2>Title <em>here</em></h2><H3 class=x>Next</H3>"), "## Title here\n\n### Next");
  assert.equal(text("a <!-- hidden --> b <!-- unclosed"), "a b <!-- unclosed");
  assert.equal(text("<p>1 <> 2</p><p>x < y</p>"), "1 <> 2\n\nx < y");
  assert.equal(text("<ul><li class=a>One<li>Two</ul><table><tr><td>A<td colspan=2>B</table>"), "- One\n- Two\n\n| A | B");
  assert.equal(text("<form><input name=q><p>Kept</p><button type=submit>Go</button><select><option>x</option></select></form>"), "Kept");
  assert.equal(htmlToText("<html><head><TITLE lang=en>A &amp; B</TITLE></head><body>x</body></html>").title, "A & B");
  assert.equal(text("<html><body class=a>inside</body> outside </body></html>"), "inside outside");
});

test("web_fetch follows checked redirects, pages long text and marks it untrusted", async () => {
  const body = `<html><body><main><h2>Doc</h2><p>${"word ".repeat(2000)}</p></main></body></html>`;
  await withFetch(async (url) => {
    if (String(url) === "https://example.test/old") return new Response(null, { status: 301, headers: { location: "/new" } });
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  }, async () => {
    const first = await webFetchTool({ url: "https://example.test/old", max_chars: 1000 }, { lookup: publicLookup });
    assert.equal(first.final_url, "https://example.test/new");
    assert.equal(first.truncated, true);
    assert.equal(first.content.length, 1000);
    assert.match(first.notice, /untrusted/);
    const second = await webFetchTool({ url: "https://example.test/old", start: first.next_start, max_chars: 1000 }, { lookup: publicLookup });
    assert.ok(second.content.startsWith("word") || second.content.startsWith(" word") || second.content.length > 0);
  });
  await withFetch(async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }), async () => {
    assert.match((await webFetchTool({ url: "https://example.test/" }, { lookup: publicLookup })).error, /http and https/);
  });
});

test("web_fetch with a query returns the page's matching passages and where each is (#793)", async () => {
  const filler = (topic) => Array.from({ length: 30 }, (_, index) => `<p>${topic} paragraph ${index}: ${"general council information ".repeat(12)}</p>`).join("");
  const body = `<html><body><main><h1>Handbook</h1><h2>Parking</h2>${filler("Parking")}` +
    `<h2>Garden waste</h2><p>A garden waste permit costs 46 EUR a year. Bins are emptied every second Thursday.</p>${filler("Libraries")}</main></body></html>`;
  clearWebFetchCache();
  await withFetch(async () => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } }), async () => {
    const found = await webFetchTool({ url: "https://example.test/handbook", query: "garden waste permit cost" }, { lookup: publicLookup });
    assert.equal(found.query, "garden waste permit cost");
    assert.ok(found.passages_shown >= 1);
    assert.ok(found.page_chars > 20_000);
    assert.ok(found.content.length < 4_000, `${found.content.length} characters`);
    const [, from, to, heading] = /^\[characters (\d+)-(\d+), under "([^"]+)"\]/.exec(found.content) ?? [];
    assert.equal(heading, "Garden waste");
    assert.match(found.content, /46 EUR/);
    // The range is the page's: reading from it gives the same passage.
    const page = await webFetchTool({ url: "https://example.test/handbook", start: Number(from), max_chars: Number(to) - Number(from) }, { lookup: publicLookup });
    assert.equal(page.from_cache, true);
    assert.match(page.content, /46 EUR/);
    const none = await webFetchTool({ url: "https://example.test/handbook", query: "zebra crossing" }, { lookup: publicLookup });
    assert.match(none.query_note, /No passage matches/);
    assert.ok(none.content.startsWith("# Handbook"));
    assert.equal((await webFetchTool({ url: "https://example.test/handbook", query: 7 }, { lookup: publicLookup })).not_executed, true);
  });
});

test("page passages retain source offsets for Windows line endings and adjacent Markdown headings", () => {
  const text = "# Hours\r\n\r\nOpen daily.\r\n \r\n## Pickup\r\nBring a receipt.\r\n\r\nAt the front desk.";
  const passages = pagePassages(text);
  assert.deepEqual(passages.map(({ heading, text }) => [heading, text]), [
    ["Hours", "# Hours\r\n\r\nOpen daily."],
    ["Pickup", "## Pickup\r\nBring a receipt."],
    ["Pickup", "At the front desk."],
  ]);
  for (const passage of passages) assert.equal(text.slice(passage.start, passage.end), passage.text);
});

test("a long paragraph is split in time linear in its length, at line ends when there are any (#994)", () => {
  // 5 MB on one line (minified JSON, text): each cut used to scan back to
  // the paragraph's start, about 3 s here, with the window frozen.
  const line = "word ".repeat(1_000_000);
  const started = performance.now();
  const passages = pagePassages(line);
  const took = performance.now() - started;
  assert.ok(took < 750, `${Math.round(took)} ms`);
  assert.equal(passages[0].start, 0);
  assert.equal(passages.at(-1).end, line.length);
  for (let index = 1; index < passages.length; index += 1) assert.equal(passages[index].start, passages[index - 1].end);
  assert.ok(passages.every((passage) => passage.end - passage.start <= 2_400));
  // With line ends, every cut but the last lands on one.
  const lines = Array.from({ length: 40 }, (_, index) => `line ${index} ${"x".repeat(500)}`).join("\n");
  const cut = pagePassages(lines);
  assert.ok(cut.length > 1);
  for (const passage of cut.slice(0, -1)) assert.equal(lines[passage.end], "\n");
  assert.equal(cut.at(-1).end, lines.length);
});

test("web_fetch refuses non-web URLs and reports binary content instead of decoding it", async () => {
  assert.match((await webFetchTool({ url: "file:///etc/hosts" })).error, /http and https/);
  assert.match((await webFetchTool({ url: "https://user:pw@example.test/" }, { lookup: publicLookup })).error, /credentials/);
  await withFetch(async () => new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { headers: { "content-type": "image/png" } }), async () => {
    assert.match((await webFetchTool({ url: "https://example.test/a.png" }, { lookup: publicLookup })).error, /not text/);
  });
});

test("web_fetch saves PDF, Office and CSV documents for extract_document", async () => {
  const downloads = join(home, ".edith", "downloads");
  const responses = {
    "https://example.test/Annual%20Report%3F.pdf": () => new Response(Buffer.from("%PDF-1.7 test"), { headers: { "content-type": "application/pdf" } }),
    "https://example.test/get?id=7": () => new Response(Buffer.from("name,price\nwidget,4\n"), { headers: {
      "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"..\\\\prices<1>.csv\"" } }),
    "https://example.test/files/deck.pptx": () => new Response(Buffer.from("PK\x03\x04"), { headers: { "content-type": "application/zip" } }),
    "https://example.test/huge.pdf": () => new Response(Buffer.from("%PDF"), { headers: { "content-type": "application/pdf", "content-length": "30000000" } }),
  };
  await withFetch(async (url) => responses[String(url)](), async () => {
    const pdf = await webFetchTool({ url: "https://example.test/papers/../../Annual%20Report%3F.pdf" }, { lookup: publicLookup });
    assert.equal(pdf.content_type, "application/pdf");
    assert.equal(pdf.bytes, 13);
    assert.match(pdf.note, /extract_document/);
    assert.equal(dirname(pdf.saved_path), downloads);
    assert.match(basename(pdf.saved_path), /^[0-9a-f]{12}-Annual_Report\.pdf$/);
    assert.equal(readFileSync(pdf.saved_path, "utf8"), "%PDF-1.7 test");
    const again = await webFetchTool({ url: "https://example.test/papers/../../Annual%20Report%3F.pdf" }, { lookup: publicLookup });
    assert.equal(again.saved_path, pdf.saved_path);

    const csv = await webFetchTool({ url: "https://example.test/get?id=7" }, { lookup: publicLookup });
    assert.match(basename(csv.saved_path), /^[0-9a-f]{12}-prices_1\.csv$/);
    const extracted = extractDocument({ path: csv.saved_path });
    assert.deepEqual(extracted.header, ["name", "price"]);

    assert.match(basename((await webFetchTool({ url: "https://example.test/files/deck.pptx" }, { lookup: publicLookup })).saved_path), /-deck\.pptx$/);
    const huge = await webFetchTool({ url: "https://example.test/huge.pdf" }, { lookup: publicLookup });
    assert.match(huge.error, /larger than 25 MB/);
    assert.equal(huge.saved_path, undefined);
  });
  assert.equal(sanitizeFilename("../../etc/passwd", ".csv"), "passwd.csv");
  assert.equal(sanitizeFilename("CON", ".pdf"), "CON.pdf");
  assert.equal(sanitizeFilename("....", ".pdf"), "download.pdf");
  assert.equal(documentExtension("text/html", "https://example.test/a.pdf"), "");
});

test("a repeat download leaves an edited copy alone and returns the requested bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "orion-download-"));
  try {
    const options = { url: "https://example.test/data.csv", extension: ".csv", dir };
    const bytes = Buffer.from("first");
    const old = saveDocument(bytes, options);
    writeFileSync(old, "edits");
    const current = saveDocument(bytes, options);
    assert.equal(readFileSync(current, "utf8"), "first");
    assert.equal(readFileSync(old, "utf8"), "edits");
    assert.equal(saveDocument(bytes, options), current);
  } finally { removeTreeSync(dir, { maxRetries: 5 }); }
});

test("the retained download counts toward the limit even after a clock change", () => {
  const dir = mkdtempSync(join(tmpdir(), "orion-download-"));
  try {
    const future = new Date(Date.now() + 60_000);
    for (let i = 0; i < 40; i++) {
      const path = join(dir, String(i));
      writeFileSync(path, "prior");
      fs.utimesSync(path, future, future);
    }
    const saved = saveDocument(Buffer.from("new"), { url: "https://example.test/new.csv", extension: ".csv", dir });
    assert.equal(readFileSync(saved, "utf8"), "new");
    assert.equal(readdirSync(dir).length, 40);
  } finally { removeTreeSync(dir, { maxRetries: 5 }); }
});

test("the downloads folder keeps only the newest files", () => {
  const dir = mkdtempSync(join(tmpdir(), "edith-downloads-"));
  try {
    for (let index = 0; index < 45; index++) {
      const path = saveDocument(Buffer.from(`file ${index}`), { url: `https://example.test/f${index}.csv`, extension: ".csv", dir });
      const time = new Date(Date.now() - (45 - index) * 1000);
      fs.utimesSync(path, time, time);
    }
    const kept = readdirSync(dir);
    assert.equal(kept.length, 40);
    assert.ok(kept.some((name) => name.endsWith("-f44.csv")) && !kept.some((name) => name.endsWith("-f0.csv")));
  } finally { removeTreeSync(dir, { maxRetries: 5 }); }
});

test("web_fetch pages from a bounded, expiring cache instead of downloading again", async (t) => {
  clearWebFetchCache();
  const requested = [];
  const body = `<html><body><main><p>${"cached ".repeat(1000)}</p></main></body></html>`;
  await withFetch(async (url) => {
    requested.push(String(url));
    if (String(url) === "https://example.test/start") return new Response(null, { status: 301, headers: { location: "/final" } });
    return new Response(body, { headers: { "content-type": "text/html" } });
  }, async () => {
    const first = await webFetchTool({ url: "https://example.test/start", max_chars: 1000 }, { lookup: publicLookup });
    const second = await webFetchTool({ url: "https://example.test/start", start: first.next_start, max_chars: 1000 }, { lookup: publicLookup });
    const byFinal = await webFetchTool({ url: "https://example.test/final", start: 2000, max_chars: 1000 }, { lookup: publicLookup });
    assert.equal(requested.length, 2);
    assert.equal(second.from_cache, true);
    assert.equal(second.final_url, "https://example.test/final");
    const text = htmlToText(body, "https://example.test/final").text;
    assert.equal(first.content + second.content + byFinal.content, text.slice(0, 3000));
    assert.equal(byFinal.from_cache, true);
    for (let page = 0; page < 8; page++) await webFetchTool({ url: `https://example.test/other-${page}` }, { lookup: publicLookup });
    requested.length = 0;
    await webFetchTool({ url: "https://example.test/final" }, { lookup: publicLookup });
    assert.equal(requested.length, 1, "the oldest page is evicted beyond eight entries");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await webFetchTool({ url: "https://example.test/final" }, { lookup: publicLookup });
    assert.equal(requested.length, 1);
    t.mock.timers.tick(5 * 60_000 + 1);
    await webFetchTool({ url: "https://example.test/final" }, { lookup: publicLookup });
    assert.equal(requested.length, 2, "an expired page is downloaded again");
    t.mock.timers.reset();
  });
  clearWebFetchCache();
});

test("private, loopback and link-local addresses are classified as not public", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0",
    "100.64.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:c0a8:101::1", "not-an-ip"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["93.184.215.14", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "2002:808:808::1"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test("web_fetch refuses local targets on the first request and on every redirect hop", async () => {
  let hits = 0;
  const server = createServer((request, response) => { hits++; response.end("local secret"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const direct = await webFetchTool({ url: `http://127.0.0.1:${server.address().port}/` });
    assert.match(direct.error, /private or local address 127\.0\.0\.1[\s\S]*ask them/);
    assert.match((await webFetchTool({ url: `http://[::1]:${server.address().port}/` })).error, /private or local/);
    const resolvesLocal = await webFetchTool({ url: "http://intranet.example/" }, { lookup: async () => [{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }] });
    assert.match(resolvesLocal.error, /10\.0\.0\.5/);
    assert.equal(hits, 0);
  } finally { server.close(); }
  const requested = [];
  await withFetch(async (url) => {
    requested.push(String(url));
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  }, async () => {
    const result = await webFetchTool({ url: "https://example.test/hop" }, { lookup: publicLookup });
    assert.match(result.error, /169\.254\.169\.254/);
    assert.deepEqual(requested, ["https://example.test/hop"]);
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

// #805: a rate-limited search is reported as blocked, not as "No results".
test("a DuckDuckGo bot check or refusal is reported as blocked; an empty result page is still No results", async () => {
  const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const answer = (body, status = 200) => async () => new Response(body, { status, headers: { "content-type": "text/html; charset=UTF-8" } });

  // The bot check, with a 2xx status as DuckDuckGo often sends it.
  for (const status of [200, 202]) {
    await withFetch(answer(fixture("duckduckgo-challenge.html"), status), async () => {
      const result = await webSearchTool({ query: "example" }, { config: {} });
      assert.equal(result.blocked, true, `HTTP ${status}`);
      assert.equal(result.provider, "duckduckgo");
      assert.match(result.error, /bot check/);
      assert.match(result.error, status === 200 ? /^(?!.*HTTP)/ : /\(HTTP 202\)/);
      assert.match(result.error, /Settings, Web search/);
      assert.doesNotMatch(JSON.stringify(result), /No results/);
    });
  }

  // Any other status: blocked, with the status in the note.
  await withFetch(answer("Too many requests", 429), async () => {
    const result = await webSearchTool({ query: "example" }, { config: {} });
    assert.equal(result.blocked, true);
    assert.match(result.error, /HTTP 429/);
    assert.match(result.error, /Settings, Web search/);
  });

  // A real empty result page.
  await withFetch(answer(fixture("duckduckgo-empty.html")), async () => {
    const result = await webSearchTool({ query: "zqxjkvwpq" }, { config: {} });
    assert.equal(result.blocked, undefined);
    assert.equal(result.error, undefined);
    assert.equal(result.count, 0);
    assert.equal(result.note, "No results. Try different wording.");
  });
});

test("web_search sends the saved key only to the provider it was entered for (#640)", async () => {
  const requests = [];
  const answer = async (url, init) => { requests.push([new URL(url).host, init.headers]); return new Response(JSON.stringify({ results: [] }), { headers: { "content-type": "application/json" } }); };
  await withFetch(answer, async () => {
    // A Brave key, then the provider was changed to Tavily (and back).
    const braveKey = { SEARCH_API_KEY: "brave-key", SEARCH_KEY_PROVIDER: "brave" };
    const refused = await webSearchTool({ query: "example" }, { config: { ...braveKey, SEARCH_PROVIDER: "tavily" } });
    assert.match(refused.error, /entered for Brave, so it is not sent to Tavily\. Enter Tavily's key in Settings, Web search\./);
    assert.doesNotMatch(JSON.stringify(refused), /brave-key/);
    assert.deepEqual(requests, [], "nothing is requested with another provider's key");
    assert.equal((await webSearchTool({ query: "example" }, { config: { ...braveKey, SEARCH_PROVIDER: "brave" } })).error, undefined);
    assert.equal(requests[0][0], "api.search.brave.com");
    assert.equal(requests[0][1]["x-subscription-token"], "brave-key");
    // A record that names no provider matches none.
    const unknown = await webSearchTool({ query: "example" }, { config: { SEARCH_PROVIDER: "brave", SEARCH_API_KEY: "k", SEARCH_KEY_PROVIDER: "elsewhere" } });
    assert.match(unknown.error, /entered for another provider/);
    assert.equal(requests.length, 1);
    // A key saved before the record existed is the key of the provider in use.
    assert.equal((await webSearchTool({ query: "example" }, { config: { SEARCH_PROVIDER: "tavily", SEARCH_API_KEY: "old-key" } })).error, undefined);
    assert.deepEqual([requests[1][0], requests[1][1].authorization], ["api.tavily.com", "Bearer old-key"]);
  });
});

test("web_search reads at most 2 MB of a provider's answer", async () => {
  let sent = 0;
  const endless = () => new ReadableStream({ pull(controller) { sent += 65_536; controller.enqueue(new Uint8Array(65_536).fill(32)); } });
  await withFetch(async () => new Response(endless(), { headers: { "content-type": "text/html" } }), async () => {
    const result = await webSearchTool({ query: "example" }, { config: {} });
    assert.equal(result.count, 0);
    assert.ok(sent < 3_000_000, "DuckDuckGo's page is cut off, not read forever");
  });
  await withFetch(async () => new Response(endless(), { headers: { "content-type": "application/json" } }), async () => {
    const result = await webSearchTool({ query: "example" }, { config: { SEARCH_PROVIDER: "searxng", SEARCH_URL: "https://search.example.test" } });
    assert.match(result.error, /more than 2 MB/);
  });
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
  // Each memory keeps its last good copy (#778); a deleted one takes its copy with it.
  assert.deepEqual(readdirSync(join(home, ".edith", "memory")).sort(), ["prefers-short-replies.md", "prefers-short-replies.md.bak"]);
});

test("memory refuses credentials and malformed names", () => {
  assert.match(memorySaveTool({ name: "api", description: "key", type: "fact", content: "sk-" + "abcdefghijklmnopqrstuvwxyz123456" }).error, /credential/);
  assert.match(memorySaveTool({ name: "Bad Name", description: "x", type: "fact", content: "x" }).error, /lowercase/);
  assert.match(memorySaveTool({ name: "ok", description: "x", type: "diary", content: "x" }).error, /type/);
});

const readMemoryFile = (name) => { try { return readFileSync(join(home, ".edith", "memory", `${name}.md`), "utf8"); } catch { return null; } };

test("memory refuses the secrets the learning loop's check finds, in the body and the whole description", () => {
  const refused = (fields) => memorySaveTool({ name: "nas-login", type: "reference", ...fields }).error;
  assert.match(refused({ description: "NAS login", content: "Sign in to the NAS with password = hunter2" }), /credential/);
  assert.match(refused({ description: "NAS login", content: "admin password: Tr0ub4dor&3" }), /credential/);
  assert.match(refused({ description: "NAS password = hunter2", content: "Sign in as admin." }), /credential/);
  // Past the 200 characters the index keeps: checked before it is cut.
  assert.match(refused({ description: `${"NAS details ".repeat(20)}password = hunter2`, content: "Sign in as admin." }), /credential/);
  assert.match(refused({ description: "Old key", content: "sk-" + "abcdefghijklmnopqrstuvwxyz123456" }), /credential/);
  assert.equal(readMemoryFile("nas-login"), null, "nothing refused reaches the disk");
  // Prose that says where a secret is kept, and placeholders, stay savable.
  for (const content of ["The NAS password is in 1Password.", "Connect with -Password <your password>.", "Reset the password at the portal."]) {
    assert.equal(memorySaveTool({ name: "nas-login", description: "Where the NAS password is kept", type: "reference", content }).error, undefined, content);
  }
  memoryDeleteTool({ name: "nas-login" });
});

test("a memory saved before the check keeps its secret on disk but never shows it to the model", () => {
  const file = "---\nname: legacy-wifi\ndescription: Wifi password = hunter2\ntype: fact\nupdated: 2025-01-01T00:00:00.000Z\n---\n\nHome wifi: password = hunter2, router in the hall.\n";
  writeFileSync(join(home, ".edith", "memory", "legacy-wifi.md"), file);
  assert.match(memoryIndexText(), /- legacy-wifi \(fact\): Wifi password = <redacted>/);
  assert.doesNotMatch(memoryIndexText(), /hunter2/);
  const [shown] = memorySearchTool({ name: "legacy-wifi" }).memories;
  assert.equal(shown.redacted, true);
  assert.equal(shown.content, "Home wifi: password = <redacted>, router in the hall.");
  assert.doesNotMatch(JSON.stringify(memorySearchTool({ query: "wifi router" })), /hunter2/);
  // Saving the redacted copy back would erase what the user kept.
  assert.match(memorySaveTool({ name: "legacy-wifi", description: "Wifi password = <redacted>", type: "fact", content: shown.content }).error, /Memory page/);
  assert.equal(readMemoryFile("legacy-wifi"), file, "the legacy file is left as it was");
  // Memories without a secret are not marked, and forgetting it still works.
  memorySaveTool({ name: "plain-fact", description: "Plain", type: "fact", content: "Nothing hidden." });
  assert.equal(memorySearchTool({ name: "plain-fact" }).memories[0].redacted, undefined);
  assert.equal(memoryDeleteTool({ name: "legacy-wifi" }).action, "memory_deleted");
  memoryDeleteTool({ name: "plain-fact" });
});

test("a memory snapshot holds while memories are only added, and not once a listed entry changes", () => {
  const save = (name, fields = {}) => memorySaveTool({ name, description: `About ${name}`, type: "fact", content: `${name} body`, ...fields });
  save("snap-edit"); save("snap-delete"); save("snap-replace"); save("snap-scope"); save("snap-hand");
  const holds = () => memorySnapshotHolds(snapshot);
  let snapshot = memorySnapshot();
  assert.equal(holds(), true);
  save("snap-new");
  assert.equal(holds(), true, "an addition leaves the snapshot in place");
  assert.match(memoryChangesText(snapshot), /snap-new \(fact\): About snap-new \[new\]/);
  const changes = [
    () => save("snap-edit", { description: "Edited" }),
    () => memoryDeleteTool({ name: "snap-delete" }),
    () => save("snap-replacement", { replaces: "snap-replace" }),
    () => save("snap-scope", { project: "alpha" }),
    // A hand edit that leaves the `updated` header alone.
    () => {
      const path = join(home, ".edith", "memory", "snap-hand.md");
      writeFileSync(path, readFileSync(path, "utf8").replace("About snap-hand", "Hand edit"));
    },
  ];
  for (const change of changes) {
    snapshot = memorySnapshot();
    change();
    assert.equal(holds(), false, change.toString());
  }
  assert.equal(memorySnapshotHolds(null), false);
  for (const name of ["snap-edit", "snap-replacement", "snap-replace", "snap-scope", "snap-hand", "snap-new"]) memoryDeleteTool({ name });
});

test("a cached scope summary expires when its count or label changes and new scopes stay discoverable", () => {
  const first = { name: "one", status: "active", project: "summit", application: "mail" };
  const second = { ...first, name: "two" };
  const other = { ...first, name: "three", project: "coast" };
  const snapshot = memorySnapshot([first, second]);
  assert.match(snapshot.text, /2 memories for project=summit, application=mail/);
  assert.equal(memorySnapshotHolds(snapshot, [first]), false);
  assert.equal(memorySnapshotHolds(snapshot, [first, { ...second, status: "replaced" }]), false);
  assert.equal(memorySnapshotHolds(snapshot, [first, second, other]), true);
  const changes = memoryChangesText(snapshot, [first, second, other]);
  assert.match(changes, /1 memory for project=coast, application=mail/);
  assert.doesNotMatch(changes, /summit/);
  const last = memorySnapshot([first]);
  assert.equal(memorySnapshotHolds(last, []), false);
  assert.equal(memorySnapshotHolds(last, [{ ...first, project: "coast" }]), false);
  assert.equal(memorySnapshotHolds(last, [{ ...first, application: "calendar" }]), false);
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

const statusOf = (prefix) => Object.fromEntries(listMemories().filter((memory) => memory.name.startsWith(prefix)).map((memory) => [memory.name, memory.status]));

test("every earlier link of a replacement chain stays retired, whatever the names sort to", (t) => {
  const zone = (name, content, replaces) => memorySaveTool({ name, description: `Time zone ${content}`, type: "user", content, ...(replaces ? { replaces } : {}) });
  // The newest name sorts first: the order that used to bring the oldest back.
  assert.equal(zone("tz-berlin", "Europe/Berlin").action, "memory_created");
  assert.equal(zone("tz-london", "Europe/London", "tz-berlin").action, "memory_created");
  assert.equal(zone("tz-austin", "America/Chicago", "tz-london").action, "memory_created");
  assert.deepEqual(statusOf("tz-"), { "tz-austin": "active", "tz-berlin": "replaced", "tz-london": "replaced" });
  assert.equal(memorySearchTool({ name: "tz-berlin" }).memories[0].replaced_by, "tz-london");
  assert.equal(memorySearchTool({ name: "tz-london" }).memories[0].replaced_by, "tz-austin");
  assert.deepEqual(memorySearchTool({ query: "time zone" }).memories.map((m) => m.name).filter((name) => name.startsWith("tz-")), ["tz-austin"]);
  assert.doesNotMatch(memoryIndexText(), /tz-berlin|tz-london/);

  // Deleting the middle link hands what it retired to the memory that retired it.
  // If that hand-over cannot be written, nothing is deleted.
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("disk full"); });
  syncBuiltinESMExports();
  try { assert.match(memoryDeleteTool({ name: "tz-london" }).error, /nothing was deleted/); }
  finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(statusOf("tz-"), { "tz-austin": "active", "tz-berlin": "replaced", "tz-london": "replaced" });
  assert.deepEqual(memoryDeleteTool({ name: "tz-london" }), { action: "memory_deleted", name: "tz-london" });
  assert.deepEqual(statusOf("tz-"), { "tz-austin": "active", "tz-berlin": "replaced" });
  assert.equal(memorySearchTool({ name: "tz-austin" }).memories[0].replaces, "tz-berlin");
  assert.equal(memorySearchTool({ name: "tz-berlin" }).memories[0].replaced_by, "tz-austin");

  // Deleting the current one makes the memory it replaced current again, and says so.
  const deleted = memoryDeleteTool({ name: "tz-austin" });
  assert.equal(deleted.reactivated, "tz-berlin");
  assert.match(deleted.note, /tz-berlin.*current again/);
  assert.deepEqual(statusOf("tz-"), { "tz-berlin": "active" });
  assert.deepEqual(memoryDeleteTool({ name: "tz-berlin" }), { action: "memory_deleted", name: "tz-berlin" });
});

test("reusing a deleted memory's name does not let its old successor retire the new memory", () => {
  const earlier = { name: "reuse-old", description: "Office hours", content: "Nine to five" };
  const later = { name: "reuse-new", description: "Changed hours", content: "Eight to four", replaces: earlier.name };
  assert.equal(memorySaveTool(earlier).action, "memory_created");
  assert.equal(memorySaveTool(later).action, "memory_created");
  const path = listMemories().find(memory => memory.name === later.name).path;
  const customized = readFileSync(path, "utf8").replace("name:", "future_field: kept\nname:") + "replaces: in the body\n";
  writeFileSync(path, customized);
  assert.equal(memoryDeleteTool({ name: earlier.name }).action, "memory_deleted");
  assert.equal(readFileSync(path, "utf8"), customized.replace("replaces: reuse-old\n", ""));
  assert.equal(memorySaveTool({ ...earlier, content: "Use this name for a different office" }).action, "memory_created");
  assert.deepEqual(statusOf("reuse-"), { "reuse-old": "active", "reuse-new": "active" });
  assert.equal(memorySearchTool({ name: later.name }).memories[0].replaces, undefined);
  assert.equal(memoryDeleteTool({ name: later.name }).reactivated, undefined);
  memoryDeleteTool({ name: earlier.name });
});

test("a memory's saved status follows a successor only in the same scope", () => {
  const previous = { name: "scope-previous", description: "Hours", content: "Open at nine" };
  const next = { name: "scope-next", description: "Summer hours", content: "Open at eight" };
  assert.equal(memorySaveTool(previous).action, "memory_created");
  assert.equal(memorySaveTool({ ...next, replaces: previous.name }).action, "memory_created");
  assert.equal(memorySaveTool({ ...previous, content: "Open at nine daily" }).action, "memory_updated");
  assert.equal(memorySaveTool({ ...next, project: "another" }).action, "memory_updated");
  assert.equal(memorySearchTool({ name: previous.name }).memories[0].status, "active");
  memoryDeleteTool({ name: next.name });
  memoryDeleteTool({ name: previous.name });
});

test("a memory save cannot overwrite an explicit edit made before the writer took the lock", (t) => {
  const fields = { name: "edit-race", description: "Lunch", content: "Noon", provenance: "inferred" };
  assert.equal(memorySaveTool(fields).action, "memory_created");
  const path = listMemories().find(item => item.name === fields.name).path;
  const explicit = readFileSync(path, "utf8").replace("provenance: inferred", "provenance: user-explicit").replace("Noon", "One");
  const write = fs.writeFileSync;
  let changed = false;
  const mock = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (file === `${path}.lock` && !changed) { changed = true; write(path, explicit); }
    return write(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const result = memorySaveTool({ ...fields, content: "Two" });
    assert.equal(changed, true);
    assert.match(result.error, /changed elsewhere/);
    assert.equal(readFileSync(path, "utf8"), explicit);
  } finally {
    mock.mock.restore(); syncBuiltinESMExports();
    memoryDeleteTool({ name: fields.name });
  }
});

test("two pending saves cannot both claim the same new memory", async () => {
  const { saveMemoryAsync } = await import("../src/memory.js");
  const fields = { name: "two-creates", description: "Lunch", content: "Noon" };
  const first = saveMemoryAsync({ ...fields, provenance: "user-explicit" });
  const second = saveMemoryAsync({ ...fields, provenance: "inferred", content: "Two" });
  await Promise.all([first, assert.rejects(second, { code: "ESTALE" })]);
  assert.equal(memorySearchTool({ name: fields.name }).memories[0].content, "Noon");
  memoryDeleteTool({ name: fields.name });
});

test("only one proposed successor can retire an active memory", async (t) => {
  const { saveMemory, saveMemoryAsync, readMemory } = await import("../src/memory.js");
  const original = { name: "race-origin", description: "Meeting day", content: "Friday" };
  const proposed = { ...original, name: "race-one", replaces: original.name, content: "Saturday" };
  const other = { ...proposed, name: "race-two", content: "Sunday" };
  t.after(() => { for (const { name } of [other, proposed, original]) if (readMemory(name)) memoryDeleteTool({ name }); });
  saveMemory(original);
  const outcomes = await Promise.allSettled([saveMemoryAsync(proposed), saveMemoryAsync(other)]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(result => result.status === "rejected").reason.code, "ESTALE");
  const winner = readMemory(original.name).replaced_by;
  assert.ok([proposed.name, other.name].includes(winner));
  assert.equal(readMemory(winner).status, "active");
  assert.equal(readMemory(winner === proposed.name ? other.name : proposed.name), null);
});

test("a queued replacement cannot retire a newer explicit edit or a deleted record", async (t) => {
  const { saveMemory, saveMemoryAsync, readMemory, deleteMemory } = await import("../src/memory.js");
  for (const remove of [false, true]) {
    const original = { name: remove ? "late-gone" : "late-edit", description: "Meeting day", content: "Tuesday" };
    const next = { ...original, name: original.name + "-next", content: "Wednesday", replaces: original.name };
    t.after(() => { for (const { name } of [next, original]) if (readMemory(name)) memoryDeleteTool({ name }); });
    saveMemory(original);
    const pending = saveMemoryAsync(next);
    if (remove) deleteMemory(original.name);
    else saveMemory({ ...original, provenance: "user-explicit", content: "Monday" });
    await assert.rejects(pending, { code: "ESTALE" });
    assert.equal(readMemory(next.name), null);
    if (!remove) assert.equal(readMemory(original.name).status, "active");
  }
});

test("a queued Forget does not orphan the successor added before it acquired the lock", async (t) => {
  const { saveMemory, readMemory, deleteMemoryAsync } = await import("../src/memory.js");
  const original = { name: "forget-active", description: "Meeting day", content: "Friday" };
  const next = { ...original, name: "forget-active-next", content: "Saturday", replaces: original.name };
  t.after(() => { for (const { name } of [next, original]) if (readMemory(name)) memoryDeleteTool({ name }); });
  saveMemory(original);
  const pending = deleteMemoryAsync(original.name);
  saveMemory(next);
  await assert.rejects(pending, { code: "ESTALE" });
  assert.equal(readMemory(original.name).replaced_by, next.name);
  assert.equal(readMemory(next.name).replaces, original.name);
});

test("memory search notices a replacement with the same size and modification time", () => {
  const fields = { name: "copied-choice", description: "Colour", content: "Blue" };
  assert.equal(memorySaveTool(fields).action, "memory_created");
  const path = listMemories().find(item => item.name === fields.name).path;
  const when = 1_600_000_000;
  fs.utimesSync(path, when, when);
  assert.equal(memorySearchTool({ name: fields.name }).memories[0].content, "Blue");
  const matches = query => memorySearchTool({ query }).memories.some(memory => memory.name === fields.name);
  assert.equal(matches("blue"), true);
  const temporary = `${path}.incoming`;
  writeFileSync(temporary, readFileSync(path, "utf8").replace("Blue", "Gold"));
  fs.utimesSync(temporary, when, when);
  fs.renameSync(temporary, path);
  assert.equal(memorySearchTool({ name: fields.name }).memories[0].content, "Gold");
  assert.equal(matches("gold"), true);
  assert.equal(matches("blue"), false);
  memoryDeleteTool({ name: fields.name });
});

test("a retired memory that was edited since follows its successor the same way", () => {
  const address = { name: "home-address", description: "Home address", type: "user", content: "1 Old Street" };
  memorySaveTool(address);
  memorySaveTool({ ...address, name: "home-address-2", content: "2 New Street", replaces: "home-address" });
  // Editing the retired record stores its state in the file; the state still follows the successor.
  assert.equal(memorySaveTool({ ...address, content: "1 Old Street, flat 3" }).action, "memory_updated");
  assert.match(readFileSync(join(home, ".edith", "memory", "home-address.md"), "utf8"), /replaced_by: home-address-2/);
  assert.deepEqual(statusOf("home-address"), { "home-address": "replaced", "home-address-2": "active" });
  assert.equal(memoryDeleteTool({ name: "home-address-2" }).reactivated, "home-address");
  const restored = memorySearchTool({ name: "home-address" }).memories[0];
  assert.equal(restored.status, "active");
  assert.equal(restored.replaced_by, undefined);
  assert.match(memoryIndexText(), /- home-address \(user\)/);
  memoryDeleteTool({ name: "home-address" });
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

test("the Memory page edits a memory the user stated and saves what they type as their own", async () => {
  const { saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  const provenance = (name) => memorySearchTool({ name }).memories[0].provenance;
  memorySaveTool({ name: "lives-in-paris", description: "Lives in Paris", type: "user", content: "Lives in Paris.", provenance: "user-explicit" });
  const edited = await saveMemoryFromDesktop({ name: "lives-in-paris", description: "Lives in Lyon", type: "user", content: "Moved to Lyon." });
  assert.equal(edited.find((memory) => memory.name === "lives-in-paris").content, "Moved to Lyon.");
  assert.equal(provenance("lives-in-paris"), "user-explicit");

  // Typed into the form: the user's own statement, which a later guess cannot overwrite.
  await saveMemoryFromDesktop({ name: "typed-on-the-page", description: "Typed on the page", type: "fact", content: "The user typed this." });
  assert.equal(provenance("typed-on-the-page"), "user-explicit");
  assert.match(memorySaveTool({ name: "typed-on-the-page", description: "Typed on the page", type: "fact", content: "A guess." }).error, /explicit/);

  // A guess the user corrects on the page becomes their statement.
  memorySaveTool({ name: "guessed-editor", description: "Uses Vim", type: "preference", content: "Seems to use Vim.", provenance: "inferred" });
  await saveMemoryFromDesktop({ name: "guessed-editor", description: "Uses Helix", type: "preference", content: "Uses Helix." });
  assert.equal(provenance("guessed-editor"), "user-explicit");
  for (const name of ["lives-in-paris", "typed-on-the-page", "guessed-editor"]) memoryDeleteTool({ name });
});

// #670: "Add memory" sends a name made from the summary; an existing memory with that name is not an edit.
test("the Memory page's Add refuses a name that is taken instead of replacing that memory", async () => {
  const { saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  memorySaveTool({ name: "home-address", description: "Home address", type: "user", content: "12 Rue de Lyon, Paris.", provenance: "user-explicit", project: "moving" });
  const added = { name: "home-address", description: "Home address!", type: "fact", content: "Parents live at 4 Elm St." };
  await assert.rejects(() => saveMemoryFromDesktop({ ...added, create: true }),
    /^Error: A memory named home-address already exists\. Edit it, or choose another short name\.$/);
  const kept = memorySearchTool({ name: "home-address" }).memories[0];
  assert.deepEqual([kept.content, kept.type, kept.description], ["12 Rue de Lyon, Paris.", "user", "Home address"]);
  await assert.rejects(() => saveMemoryFromDesktop({ ...added, create: "yes" }), /Invalid memory/);
  // A free name is created, and an edit (no create) still replaces the text.
  assert.ok((await saveMemoryFromDesktop({ ...added, name: "parents-address", create: true })).some((memory) => memory.name === "parents-address"));
  assert.equal((await saveMemoryFromDesktop({ ...added, create: false })).find((memory) => memory.name === "home-address").content, "Parents live at 4 Elm St.");
  for (const name of ["home-address", "parents-address"]) memoryDeleteTool({ name });
});

test("a stale Memory page cannot confirm, edit or forget a newer fact, or recreate a deleted one", async () => {
  const { saveMemoryFromDesktop, deleteMemoryFromDesktop, memoriesView } = await import("../src/desktop/data.js");
  const original = { name: "office-days", description: "Office days", type: "fact", content: "Monday" };
  memorySaveTool(original);
  const find = () => memoriesView([]).find(item => item.name === original.name);
  const { revision } = find();
  assert.match(revision, /^[a-f0-9]{64}$/);
  await saveMemoryFromDesktop({ ...original, revision, content: "Tuesday" }, []);
  const updated = find();
  assert.equal(updated.content, "Tuesday");
  assert.notEqual(updated.revision, revision);
  await assert.rejects(saveMemoryFromDesktop({ ...original, revision }, []), /changed elsewhere/);
  await assert.rejects(deleteMemoryFromDesktop(original.name, [], revision), /changed elsewhere/);
  assert.deepEqual(find(), updated);
  await deleteMemoryFromDesktop(original.name, [], updated.revision);
  await assert.rejects(saveMemoryFromDesktop({ ...original, revision: updated.revision }, []), /changed elsewhere/);
  assert.equal(find(), undefined);
});

test("an edit racing with Forget cannot partially relink a replacement chain", async () => {
  const { deleteMemoryFromDesktop, memoriesView } = await import("../src/desktop/data.js");
  const fact = (name, content, replaces) => memorySaveTool({ name, type: "fact", description: "Office location", content, ...(replaces ? { replaces } : {}) });
  const entry = name => memoriesView([]).find(item => item.name === name);
  const first = "location-one", second = "location-two", third = "location-three";
  try {
    fact(first, "First");
    fact(second, "Second", first);
    fact(third, "Third", second);
    const forgetting = deleteMemoryFromDesktop(second, [], entry(second).revision);
    fact(second, "Edited while waiting");
    await assert.rejects(forgetting, /changed elsewhere/);
    assert.equal(entry(second).content, "Edited while waiting");
    assert.equal(entry(second).status, "replaced");
    assert.equal(entry(third).replaces, second);
    await deleteMemoryFromDesktop(second, [], entry(second).revision);
    assert.equal(entry(third).replaces, first);
    assert.equal(entry(first).status, "replaced");
  } finally {
    for (const name of [third, second, first]) memoryDeleteTool({ name });
  }
});

test("two simultaneous desktop creates cannot silently overwrite the same memory", async () => {
  const { saveMemoryFromDesktop } = await import("../src/desktop/data.js");
  const fields = { name: "office-race", description: "Office days", type: "fact", create: true };
  const results = await Promise.allSettled(["Monday", "Tuesday"].map(content => saveMemoryFromDesktop({ ...fields, content }, [])));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /already exists|changed elsewhere/);
  memoryDeleteTool({ name: fields.name });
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



test("web_fetch caps a page below the result budget and pages without gaps", async () => {
  const text = Array.from({ length: 100_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(text, { headers: { "content-type": "text/plain" } });
  try {
    const first = await webFetchTool({ url: "https://example.test/", max_chars: 60_000 }, { lookup: publicLookup });
    assert.equal(first.content.length, 40_000);
    assert.equal(first.next_start, 40_000);
    const second = await webFetchTool({ url: "https://example.test/", start: first.next_start, max_chars: 60_000 }, { lookup: publicLookup });
    assert.equal(first.content + second.content, text.slice(0, 80_000));
  } finally { globalThis.fetch = original; }
});

// 13. Declared character sets are honored.
test("web_fetch decodes the HTTP or meta charset", async () => {
  const latin = Buffer.from([0x43, 0x61, 0x66, 0xe9]); // "Café" in windows-1252
  assert.equal(decodeBody(latin, "text/plain; charset=windows-1252"), "Café");
  const html = Buffer.concat([Buffer.from('<html><head><meta charset="iso-8859-1"></head><body>'), latin, Buffer.from("</body></html>")]);
  assert.match(decodeBody(html, "text/html"), /Café/);
  const sjis = Buffer.from([0x82, 0xa0]); // "あ"
  assert.equal(decodeBody(sjis, "text/plain; charset=Shift_JIS"), "あ");
  assert.equal(decodeBody(Buffer.from("plain ü"), "text/plain"), "plain ü");
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(html, { headers: { "content-type": "text/html" } });
  try {
    assert.match((await webFetchTool({ url: "https://example.test/charset" }, { lookup: publicLookup })).content, /Café/);
  } finally { globalThis.fetch = original; }
});

// 14. WebForms pages keep their content.
test("htmlToText keeps content inside <form> and drops only the controls", () => {
  const page = htmlToText(`<html><body><form id="aspnetForm" method="post"><input type="hidden" name="__VIEWSTATE" value="abc">
    <h1>Account summary</h1><p>Balance due: $42</p><select><option>Hidden choice</option></select>
    <textarea>draft text</textarea><button>Submit now</button></form></body></html>`);
  assert.match(page.text, /# Account summary/);
  assert.match(page.text, /Balance due: \$42/);
  assert.doesNotMatch(page.text, /Hidden choice|draft text|Submit now|VIEWSTATE/);
});

test("memory_search caps its own output and marks previews", () => {
  for (let i = 0; i < 12; i++) {
    assert.equal(memorySaveTool({ name: `bulk-${i}`, description: "Bulk memory", type: "fact", content: `bulk ${"w".repeat(7_900)}` }).action, "memory_created");
  }
  const result = memorySearchTool({ query: "bulk", max_results: 25 });
  assert.equal(result.count, 12);
  assert.ok(JSON.stringify(result).length <= 45_000);
  assert.ok(result.memories.some((memory) => memory.content_truncated));
  assert.match(result.note, /memory_search name/);
  assert.equal(memorySearchTool({ name: "bulk-11" }).memories[0].content.length, 7_905);
});

// 20. Parsed memories are cached by directory listing and file stamps.
test("listMemories reuses parsed files until a memory changes", (t) => {
  memorySaveTool({ name: "cache-one", description: "First", type: "fact", content: "one" });
  listMemories();
  const reads = spyOnFs(t, "readFileSync");
  try {
    listMemories();
    listMemories();
    assert.equal(reads.spy.mock.callCount(), 0);
  } finally { reads.restore(); }
  memorySaveTool({ name: "cache-two", description: "Second", type: "fact", content: "two" });
  assert.ok(listMemories().some((memory) => memory.name === "cache-two"));
  listMemories()[0].status = "mutated";
  assert.notEqual(listMemories()[0].status, "mutated");
});

test("page text keeps feed CDATA, custom elements and the real href", () => {
  const feed = htmlToText("<rss><channel><item><title><![CDATA[Quarterly results are in]]></title><description><![CDATA[<p>Revenue rose.</p>]]></description></item></channel></rss>");
  assert.match(feed.text, /Quarterly results are in/);
  assert.match(feed.text, /Revenue rose\./);
  const page = htmlToText("<body><nav-bar>menu</nav-bar><p>Real content one</p><nav>n</nav><p>after</p></body>");
  assert.match(page.text, /Real content one/);
  assert.match(page.text, /after/);
  assert.equal(htmlToText('<body><a data-href="/wrong" href="/right">Link</a></body>', "https://e.test/").text, "[Link](https://e.test/right)");
});
