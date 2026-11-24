import test from "node:test";
import assert from "node:assert/strict";

// A minimal DOM, just enough for src/desktop/markdown.js, serialized to HTML
// so the streaming view can be compared with a full render.
class FakeNode {
  constructor() { this.parent = null; this.childNodes = []; }
  append(...nodes) {
    for (const node of nodes) {
      const moved = node instanceof FakeFragment ? [...node.childNodes] : [node];
      if (node instanceof FakeFragment) node.childNodes = [];
      for (const child of moved) {
        child.remove();
        child.parent = this;
        this.childNodes.push(child);
      }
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
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); }
  set textContent(text) { this.replaceChildren(new FakeText(text)); }
  get html() { return `<${this.tagName.toLowerCase()}>${super.html}</${this.tagName.toLowerCase()}>`; }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.text = String(text); }
  get html() { return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
}
globalThis.document = {
  createDocumentFragment: () => new FakeFragment(),
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

const { renderMarkdown, createMarkdownView, lastStableBoundary } = await import("../src/desktop/markdown.js");

function fullRender(text) {
  const target = new FakeElement("div");
  renderMarkdown(target, text);
  return target.html;
}

const BLOCKS = [
  "Plain paragraph with **bold**, *em* and `code`.", "Second line of the same paragraph.",
  "# Heading", "### Deep *heading*", "- first item", "- second item", "1. numbered", "2. numbered again",
  "* star item", "```js", "const x = 1;", "", "```", "  ```", "", "", "> quote-like line", "tail without newline",
];

function randomText(seed) {
  let state = seed;
  const next = (n) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
  const lines = Array.from({ length: 4 + next(30) }, () => BLOCKS[next(BLOCKS.length)]);
  return { text: lines.join("\n"), next };
}

test("the streaming Markdown view matches a full render at every step", () => {
  let steps = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const { text, next } = randomText(seed);
    const target = new FakeElement("div");
    const view = createMarkdownView(target);
    for (let end = 0; end < text.length;) {
      end = Math.min(text.length, end + 1 + next(12));
      view.update(text.slice(0, end));
      assert.equal(target.html, fullRender(text.slice(0, end)), `seed ${seed}, ${end} characters`);
      steps++;
    }
  }
  assert(steps > 10_000);
});

test("the streaming view recovers when the text is replaced rather than extended", () => {
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update("first paragraph\n\nsecond");
  view.update("different\n\ncontent");
  assert.equal(target.html, fullRender("different\n\ncontent"));
});

test("stable boundaries never fall inside a code fence", () => {
  assert.equal(lastStableBoundary("a\n\nb"), 3);
  assert.equal(lastStableBoundary("```\ncode\n\nmore"), 0);
  assert.equal(lastStableBoundary("```\ncode\n```\n\nafter"), 14);
  assert.equal(lastStableBoundary("no blank line yet\n"), 0);
});

test("streaming a long code block appends to the open fence instead of re-rendering it", () => {
  const original = document.createTextNode;
  let created = 0;
  document.createTextNode = (text) => { created++; return original(text); };
  try {
    const lines = Array.from({ length: 2000 }, (_, index) => index % 7 ? `line ${index}` : "");
    const text = `Intro\n\`\`\`js\n${lines.join("\n")}\n\`\`\`\nAfter`;
    const target = new FakeElement("div");
    const view = createMarkdownView(target);
    for (let end = 0; end < text.length;) {
      end = Math.min(text.length, end + 9);
      view.update(text.slice(0, end));
    }
    assert.equal(target.html, fullRender(text));
    // Linear: a few nodes per update, not one per code line per update.
    assert.ok(created < 10 * Math.ceil(text.length / 9), `${created} text nodes created`);
  } finally { document.createTextNode = original; }
});
