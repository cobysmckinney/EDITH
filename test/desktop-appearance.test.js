// Settings, General, Appearance (#747, board M6): Theme (System, Light,
// Dark) through nativeTheme, and Text size in four steps on the zoom level
// that Ctrl+= and Ctrl+- also change.
import test from "node:test";
import assert from "node:assert/strict";
import { markup } from "./fixtures/renderer-components.js";

const { Appearance } = await import("../src/desktop/renderer/SettingsPanel.jsx");
const { TEXT_SIZES, textSizeLevel, textSizeView, nextZoomLevel } = await import("../src/desktop/zoom.js");
const { applyTheme, windowBackground } = await import("../src/desktop/theme.js");

const NOOP = () => Promise.resolve();
const preferences = { autoDoneDays: 7, showUsage: false, modelDone: true, theme: "system" };

test("Text size has four steps on the zoom grid, and a level between steps shows none", () => {
  assert.deepEqual(TEXT_SIZES.map((step) => [step.id, step.label, textSizeView(step.level).percent]),
    [["small", "Small", 91], ["default", "Default", 100], ["large", "Large", 120], ["larger", "Larger", 144]]);
  assert.equal(textSizeLevel("large"), 1);
  assert.throws(() => textSizeLevel("huge"), /Choose a text size/);
  assert.deepEqual(textSizeView(0), { level: 0, percent: 100, size: "default" });
  // Ctrl+= from Default lands between Default and Large.
  assert.deepEqual(textSizeView(nextZoomLevel(0, "in")), { level: 0.5, percent: 110, size: null });
  assert.equal(textSizeView(Number.NaN).size, "default", "an unreadable saved level is the usual size");
});

test("the theme goes to nativeTheme.themeSource, and the window's background follows it", () => {
  const native = { themeSource: "system", shouldUseDarkColors: true };
  assert.equal(applyTheme(native, "light"), "light");
  assert.equal(native.themeSource, "light");
  assert.equal(applyTheme(native, "sepia"), "system", "an unknown value follows the computer");
  assert.equal(native.themeSource, "system");
  assert.equal(windowBackground({ shouldUseDarkColors: true }), "#000000");
  assert.equal(windowBackground({ shouldUseDarkColors: false }), "#ffffff");
});

test("Appearance shows the theme and text size chosen, as pressed buttons", () => {
  const html = markup(Appearance, { preferences, onPreferences: NOOP, textSize: textSizeView(1), onTextSize: NOOP, onError: NOOP });
  assert.match(html, /<h3 id="group-appearance-title">Appearance<\/h3>/);
  assert.match(html, /<p>Follows your computer’s light or dark setting\.<\/p>/);
  const themes = markup => [...markup.matchAll(/<button type="button" aria-pressed="(true|false)"><svg class="bot-avatar [^]*?<\/svg>(\w+)<\/button>/g)].map(([, pressed, name]) => [name, pressed === "true"]);
  assert.match(html, /role="group" aria-label="Theme"/);
  assert.deepEqual(themes(html), [["System", true], ["Light", false], ["Dark", false]]);
  assert.match(html, /<strong>Text size<\/strong><small>Use Ctrl\+= and Ctrl\+- to adjust text size\.<\/small>/);
  assert.match(html, /aria-label="Text size"><button type="button" aria-pressed="false">Small<\/button><button type="button" aria-pressed="false">Default<\/button><button type="button" aria-pressed="true">Large<\/button><button type="button" aria-pressed="false">Larger<\/button>/);
  // Between steps (Ctrl+=), none is pressed and the percent is said.
  const between = markup(Appearance, { preferences: { ...preferences, theme: "dark" }, onPreferences: NOOP, textSize: textSizeView(0.5), onTextSize: NOOP });
  assert.match(between, /<small>Use Ctrl\+= and Ctrl\+- to adjust text size\. Now 110%\.<\/small>/);
  assert.doesNotMatch(between, /aria-label="Text size">[^]*aria-pressed="true"/);
  assert.deepEqual(themes(between), [["System", false], ["Light", false], ["Dark", true]]);
  assert.doesNotMatch(between, /Follows your computer/);
});

test("theme and text size apply before the window opens, so the splash has them after a restart", async () => {
  const { readFileSync } = await import("node:fs");
  const main = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8");
  const created = main.indexOf("window = new BrowserWindow({");
  assert.ok(created > 0);
  assert.ok(main.indexOf("applyTheme(nativeTheme, preferences.read().theme)") > 0 && main.indexOf("applyTheme(nativeTheme, preferences.read().theme)") < created,
    "the saved theme is applied before the window exists");
  const options = main.slice(created, main.indexOf("});", created));
  assert.match(options, /backgroundColor: windowBackground\(nativeTheme\)/);
  assert.match(options, /zoomFactor: 1\.2 \*\* textZoom\.level\(\)/, "the first frame has the saved text size");
});
