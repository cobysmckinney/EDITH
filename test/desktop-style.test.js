// The desktop stylesheet's tokens (#742, #747): every colour it uses is
// defined, text keeps to the five-size type scale with a 12 px floor, every
// text and background pair reaches WCAG AA contrast in both themes, and the
// narrow layout follows the chat column, not the window.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AA_NORMAL, contrast, contrastTable, themeTokens } from "../scripts/check-contrast.js";

const css = readFileSync(new URL("../src/desktop/style.css", import.meta.url), "utf8");
// Comments out, so a token named in prose is not counted.
const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");

// Custom properties the renderer sets on an element itself (style={{ ... }}),
// always read with a fallback.
const INLINE = new Set(["--height", "--logo-cut"]);

test("every var(--name) in style.css is defined there, or set inline and read with a fallback", () => {
  const defined = new Set([...rules.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
  const missing = [];
  for (const [, name, rest] of rules.matchAll(/var\(\s*(--[\w-]+)\s*(,|\))/g)) {
    if (defined.has(name)) continue;
    if (INLINE.has(name) && rest === ",") continue;
    missing.push(name);
  }
  assert.deepEqual([...new Set(missing)], [], "undefined custom properties");
});

test("the check fails on an undefined variable", () => {
  const defined = new Set([...".a { --ink: #000; }".matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
  const used = [...".a { color: var(--pomegranate); }".matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);
  assert.deepEqual(used.filter((name) => !defined.has(name)), ["--pomegranate"]);
});

const SCALE = { "--t-small": 12, "--t-ui": 13.5, "--t-body": 15, "--t-title": 17, "--t-page": 22 };
// Large display headings set outside the scale (#747): the welcome, first-run
// setup (#755) and a bot's greeting, page titles and the splash word.
const DISPLAY = [".bot-welcome h1", ".welcome h1", ".first-run-card h1", ".page-header h1", ".splash-word"];

// [selector, size text] for every font-size and font shorthand.
function fontSizes(text) {
  const found = [];
  for (const [, selector, body] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const [, value] of body.matchAll(/font-size:\s*([^;]+)/g)) found.push([selector.trim(), value.trim()]);
    for (const [, value] of body.matchAll(/(?:^|[;\s])font:\s*([^;]+)/g)) {
      if (/^(inherit|initial|unset)$/.test(value.trim())) continue;
      const size = /(?:^|\s)((?:var\(--[\w-]+\))|(?:clamp\([^)]*\))|(?:[\d.]+px))(?:\/|\s)/.exec(` ${value} `);
      found.push([selector.trim(), size ? size[1] : value.trim()]);
    }
  }
  return found;
}

test("the type scale is the board's: 12 / 13.5 / 15 / 17 / 22 px on a 15 px base", () => {
  const root = themeTokens(css).dark;
  for (const [name, px] of Object.entries(SCALE)) assert.equal(root[name.slice(2)], `${px}px`, name);
  assert.match(css, /:root \{[^}]*font: var\(--t-body\)\/1\.55 var\(--sans\)/);
});

test("no text in style.css is under 12 px, and every size is a scale token or a display heading", () => {
  const sizes = fontSizes(rules);
  assert.ok(sizes.length > 200, "the stylesheet's sizes were found");
  const offScale = [];
  for (const [selector, value] of sizes) {
    const token = /^var\((--t-[\w-]+)\)$/.exec(value);
    if (token) { assert.ok(token[1] in SCALE, `${selector}: ${value} is not one of the five sizes`); continue; }
    const pixels = [...value.matchAll(/([\d.]+)px/g)].map((match) => Number(match[1]));
    for (const px of pixels) assert.ok(px >= 12, `${selector}: ${px}px is under the 12 px floor`);
    if (!DISPLAY.some((display) => selector.split(",").some((part) => part.trim() === display))) offScale.push(`${selector}: ${value}`);
  }
  assert.deepEqual(offScale, [], "sizes outside the scale");
});

test("every text and background pair reaches 4.5:1 in both themes (WCAG AA)", () => {
  const rows = contrastTable(css);
  assert.ok(rows.length >= 30);
  const failing = rows.filter((row) => row.dark < AA_NORMAL || row.light < AA_NORMAL);
  assert.deepEqual(failing, []);
  // The formula itself: black on white is 21:1, a colour on itself 1:1.
  assert.equal(Math.round(contrast("#000", "#fff") * 100) / 100, 21);
  assert.equal(contrast("#777777", "#777777"), 1);
});

test("the narrow chat layout follows the chat column's width, not the window's", () => {
  assert.match(rules, /\.main-pane \{[^}]*container: chat-column \/ inline-size/);
  const column = /@container chat-column \(max-width: 760px\) \{([\s\S]*?)\n\}/.exec(rules)?.[1] ?? "";
  for (const selector of [".chat-header", ".header-label", "#conversation", ".chat-footer", ".model-trigger"]) {
    assert.ok(column.includes(selector), `${selector} is narrowed by the chat column`);
  }
  const windowRules = /@media \(max-width: 760px\) \{([\s\S]*?)\n\}/.exec(rules)?.[1] ?? "";
  assert.doesNotMatch(windowRules, /\.chat-header|#conversation|\.header-label/, "the window query keeps only the sidebar, panels and drawer");
  // A long placeholder never wraps out of the message box.
  assert.match(rules, /#input::placeholder \{[^}]*white-space: nowrap/);
});
