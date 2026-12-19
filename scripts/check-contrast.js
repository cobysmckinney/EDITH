// The contrast of the desktop's colour tokens (src/desktop/style.css), in
// both themes, by the WCAG 2.x formula: every pair of a text colour and the
// background it is set on must reach 4.5:1 (AA for normal text, #747).
//
//   node scripts/check-contrast.js          prints the table, exits 1 on a failure
//   node scripts/check-contrast.js --md     the same table as Markdown
//
// test/desktop-style.test.js runs the same check. The ratios are computed
// from the tokens, not measured on screen.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const AA_NORMAL = 4.5;
export const STYLE_PATH = fileURLToPath(new URL("../src/desktop/style.css", import.meta.url));

// Text tokens and the backgrounds each is set on. Grey text sits on every
// surface; the meaning colours on the page, cards and their own tints; the
// filled badges and buttons carry their own text colour.
const SURFACES = ["ground", "rail", "panel", "raised", "selected", "hover", "well"];
export const PAIRS = Object.freeze([
  ...["ink", "muted", "faint"].flatMap((text) => SURFACES.map((back) => [text, back])),
  ...["success", "attention", "danger"].flatMap((text) => [...SURFACES, `${text}-tint`].map((back) => [text, back])),
  ["on-primary", "primary"], ["on-primary", "primary-hover"],
  ["on-primary", "attention"], ["on-primary", "danger"], ["ground", "ink"],
]);

// The custom properties of the first block that `selector` opens at.
function tokensAt(css, start) {
  const open = css.indexOf("{", start);
  let depth = 1, index = open + 1;
  while (depth && index < css.length) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") depth -= 1;
    index += 1;
  }
  const body = css.slice(open + 1, index - 1);
  return Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

// { dark, light }: the dark tokens of :root, and the light theme's on top.
export function themeTokens(css = readFileSync(STYLE_PATH, "utf8")) {
  const dark = tokensAt(css, css.indexOf(":root {"));
  const light = { ...dark, ...tokensAt(css, css.indexOf(":root {", css.indexOf("prefers-color-scheme: light"))) };
  return { dark, light };
}

function channels(hex) {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`Not an opaque colour: ${hex}`);
  const digits = match[1].length === 3 ? [...match[1]].map((digit) => digit + digit).join("") : match[1];
  return [0, 2, 4].map((at) => parseInt(digits.slice(at, at + 2), 16) / 255);
}

const linear = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
export function luminance(hex) {
  const [r, g, b] = channels(hex).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// [{ text, back, dark, light }] with ratios rounded to two places.
export function contrastTable(css) {
  const themes = themeTokens(css);
  const ratio = (tokens, text, back) => Math.round(contrast(tokens[text], tokens[back]) * 100) / 100;
  return PAIRS.map(([text, back]) => ({ text, back, dark: ratio(themes.dark, text, back), light: ratio(themes.light, text, back) }));
}

function main(argv) {
  const rows = contrastTable();
  const failing = rows.filter((row) => row.dark < AA_NORMAL || row.light < AA_NORMAL);
  const mark = (value) => (value < AA_NORMAL ? `${value.toFixed(2)} ✗` : value.toFixed(2));
  if (argv.includes("--md")) {
    console.log("| Text | On | Dark | Light |\n|---|---|---:|---:|");
    for (const row of rows) console.log(`| ${row.text} | ${row.back} | ${mark(row.dark)} | ${mark(row.light)} |`);
  } else {
    for (const row of rows) console.log(`${`${row.text} on ${row.back}`.padEnd(30)} dark ${mark(row.dark).padEnd(8)} light ${mark(row.light)}`);
  }
  console.log(failing.length ? `\n${failing.length} pair(s) under ${AA_NORMAL}:1.` : `\nEvery pair reaches ${AA_NORMAL}:1.`);
  return failing.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
