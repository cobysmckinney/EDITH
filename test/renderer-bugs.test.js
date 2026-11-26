// Renderer fixes that are logic rather than layout: each test names the
// behaviour it keeps. The DOM here is the small stand-in the Markdown tests
// use, enough for src/desktop/markdown.js.
import test from "node:test";
import assert from "node:assert/strict";

class FakeNode {
  constructor() { this.parent = null; this.childNodes = []; }
  append(...nodes) {
    for (const node of nodes) {
      const moved = node instanceof FakeFragment ? [...node.childNodes] : [node];
      if (node instanceof FakeFragment) node.childNodes = [];
      for (const child of moved) { child.remove(); child.parent = this; this.childNodes.push(child); }
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) child.remove();
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    const siblings = this.parent.childNodes;
    siblings.splice(siblings.lastIndexOf(this), 1);
    this.parent = null;
  }
  get html() { return this.childNodes.map((child) => child.html).join(""); }
}
class FakeFragment extends FakeNode {}
class FakeElement extends FakeNode {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attributes = []; }
  set textContent(text) { this.replaceChildren(new FakeText(text)); }
  setAttribute(name, value) { this.attributes.push([name, String(value)]); }
  get html() {
    const tag = this.tagName.toLowerCase();
    const attributes = this.attributes.map(([name, value]) => ` ${name}="${value}"`).join("");
    return `<${tag}${attributes}>${super.html}</${tag}>`;
  }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.text = String(text); }
  get html() { return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
}
globalThis.document ??= {
  createDocumentFragment: () => new FakeFragment(),
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

const { renderMarkdown, createMarkdownView } = await import("../src/desktop/markdown.js");

function fullRender(text) {
  const target = new FakeElement("div");
  renderMarkdown(target, text);
  return target.html;
}

// --- Markdown view: replaced text (#169) -------------------------------------

test("a Markdown view shows the new text when its text is replaced by one of the same length", () => {
  const rest = "The rest of the notebook is long enough that its last characters are far from the change. ".repeat(4);
  const edited = `Runs at 9:00 each weekday.\n\n${rest}`;
  const restored = `Runs at 8:00 each weekday.\n\n${rest}`;
  assert.equal(edited.length, restored.length);
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update(edited);
  view.update(restored);
  assert.equal(target.html, fullRender(restored));
  assert.ok(!target.html.includes("9:00"), "the replaced block is gone");
});

test("a Markdown view shows the new text when an earlier block changes and more is added at the end", () => {
  const rest = "Notes that stay as they were, well past the first paragraph and its blank line. ".repeat(5);
  const before = `Check the inbox at 8:00.\n\n${rest}`;
  const after = `Check the inbox at 9:00.\n\n${rest}\n\nAlso look at the calendar.`;
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update(before);
  view.update(after);
  assert.equal(target.html, fullRender(after));
});
