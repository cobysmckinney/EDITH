// The script Wingman's browser runs inside a page, in an isolated world (the
// page's own scripts cannot see or change it). It turns the page into a
// compact outline whose controls carry refs ("e12"), and resolves a ref back
// to its element for an action. Refs live as long as the document: after a
// navigation every ref is gone and a new snapshot is needed. A ref number is
// never used twice in a tab: the caller gives every call the first number it
// may use (firstRef), so a ref kept from an earlier page cannot name a
// control of a later one, and the frames of one page (each runs its own copy
// of this agent) never hand out the same number. With reportRefs the answer
// is { result, nextRef }, which is how the caller learns that number.
//
// pageAgent must stay self-contained: it is sent to the page as source text
// (PAGE_AGENT_SOURCE) and called as pageAgent({ method, ...arguments }).
/* eslint-disable no-undef */
export function pageAgent(request) {
  const NAME_CHARS = 120;
  const TEXT_CHARS = 300;
  const MAX_VISITED = 40_000;
  const POINTER_CHECK_LIMIT = 8_000;
  const OWN_TEXT_NODES = 3_000;
  const OWN_POINT_TRIES = 12;
  // A page address in a result is clipped: a page can make its own any length.
  const URL_CHARS = 2_000;
  // A frame smaller than this either way is a tracking pixel or a hidden
  // helper, not something to read or act on.
  const MIN_FRAME_SIZE = 4;
  // What changes count as the page still changing (quiet): its elements and
  // text, and the states a menu, dialog or list shows itself with. Not style
  // or class changes, which an animation makes many times a second.
  const WATCHED_ATTRIBUTES = ["aria-expanded", "aria-hidden", "aria-busy", "aria-selected", "aria-checked", "hidden", "open", "disabled"];
  const firstRef = Number.isSafeInteger(request?.firstRef) && request.firstRef > 0 ? request.firstRef : 1;
  const state = globalThis.__pageAgentState ??= { next: firstRef, byRef: new Map(), byElement: new WeakMap(),
    // Fields seen holding a secret: one a "show password" button turned into
    // a text field is still one.
    secrets: new WeakSet(),
    // The frames of other origins the latest outline met, by slot (frameSlot),
    // and the frame elements the caller has named by frame id (nameFrame).
    frameSlots: [], frameOwners: new Map(),
    // When the page last changed (quiet); set once a watcher is in place.
    changedAt: 0, watching: false,
    // The options shown before select opened a list (markOptions).
    optionsBefore: new WeakSet() };
  // Another frame of the page may have handed out numbers since this one's last call.
  if (firstRef > state.next) state.next = firstRef;
  watchChanges();

  // Notes when the document last changed, for quiet. Once per document.
  function watchChanges() {
    if (state.watching || typeof MutationObserver !== "function" || !document.documentElement) return;
    state.watching = true;
    state.changedAt = Date.now();
    new MutationObserver(() => { state.changedAt = Date.now(); })
      .observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: WATCHED_ATTRIBUTES });
  }

  const SKIPPED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE", "BASE", "PARAM", "SOURCE", "TRACK", "COLGROUP", "COL"]);
  const BLOCKS = new Set(["P", "DIV", "LI", "UL", "OL", "DL", "DT", "DD", "TR", "TABLE", "THEAD", "TBODY", "TFOOT", "SECTION", "ARTICLE", "HEADER", "FOOTER",
    "NAV", "MAIN", "ASIDE", "FORM", "FIELDSET", "BLOCKQUOTE", "PRE", "DETAILS", "FIGURE", "FIGCAPTION", "ADDRESS", "HR", "BR", "H1", "H2", "H3", "H4", "H5", "H6",
    "CAPTION", "LEGEND", "DIALOG", "MENU", "HGROUP", "SEARCH"]);
  const INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
    "combobox", "listbox", "textbox", "searchbox", "slider", "spinbutton", "treeitem"]);
  const INPUT_ROLES = { button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio", range: "slider",
    number: "spinbutton", search: "searchbox", file: "file input" };
  // The ARIA roles whose state is aria-checked.
  const CHECK_ROLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);
  const NATIVE_CONTROLS = "a[href],button,input,select,textarea,summary,[role],[contenteditable='true'],[contenteditable=''],[tabindex]";
  // links: a link's line in the outline also gives its address.
  const SHOW_LINKS = request?.links === true;
  const LINK_CHARS = 300;
  // A table as read: cells are clipped here, and a table this long is cut.
  const CELL_CHARS = 2_000;
  const MAX_TABLE_ROWS = 20_000;
  const MAX_TABLE_CHARS = 4_000_000;
  const TABLE_ROLES = "[role=table],[role=grid],[role=treegrid]";
  const CELL_ROLES = "[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]";

  const clean = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
  const quote = (text) => JSON.stringify(text);

  function refFor(element) {
    let ref = state.byElement.get(element);
    if (!ref) {
      ref = `e${state.next++}`;
      state.byElement.set(element, ref);
      state.byRef.set(ref, new WeakRef(element));
      if (state.byRef.size > 20_000) for (const [key, weak] of state.byRef) if (!weak.deref()?.isConnected) state.byRef.delete(key);
    }
    return ref;
  }

  const goneMessage = (ref) => `Ref ${ref} is not on this page any more (the page changed or navigated). Take a new snapshot and use its refs.`;

  function resolve(ref) {
    const element = state.byRef.get(ref)?.deref();
    if (!element || !element.isConnected) throw new Error(goneMessage(ref));
    return element;
  }

  function isHidden(element) {
    if (element.hidden || element.getAttribute("aria-hidden") === "true" || element.inert) return true;
    if (typeof element.checkVisibility === "function") {
      if (element.checkVisibility({ checkVisibilityCSS: true })) return false;
      // An element with display: contents has no box of its own, which is
      // what checkVisibility reports, but its children are laid out as
      // usual. SvelteKit and Astro wrap whole pages in one; every <slot> is
      // one. Each child is judged on its own.
      return getComputedStyle(element).display !== "contents";
    }
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden";
  }

  function labelledBy(element) {
    const ids = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
    const root = element.getRootNode();
    return clean(ids.map((id) => root.getElementById?.(id)?.textContent ?? "").join(" "));
  }

  // The text of a control that has controls inside it (a tree item with child
  // items, a clickable row with a link), without theirs: each of those is
  // listed under its own ref. Empty when nothing is nested or nothing is left.
  function ownText(element) {
    let text = "", nested = false, budget = OWN_TEXT_NODES;
    const collect = (parent) => {
      for (const child of parent.childNodes) {
        if (--budget < 0) return;
        if (child.nodeType === 3) text += child.nodeValue;
        if (child.nodeType !== 1 || SKIPPED.has(child.tagName)) continue;
        if (isControl(child)) { nested = true; text += " "; continue; }
        const apart = BLOCKS.has(child.tagName) || child.tagName === "TD" || child.tagName === "TH";
        if (apart) text += " ";
        collect(child);
        if (apart) text += " ";
      }
    };
    collect(element);
    return nested ? clean(text) : "";
  }

  function accessibleName(element) {
    const tag = element.tagName;
    const explicit = clean(element.getAttribute("aria-label")) || labelledBy(element);
    if (explicit) return explicit;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
      const label = clean([...(element.labels ?? [])].map((item) => item.textContent).join(" "));
      if (label) return label;
      if (tag === "INPUT" && ["button", "submit", "reset"].includes(element.type) && element.value) return clean(element.value);
      return clean(element.getAttribute("placeholder")) || clean(element.getAttribute("title")) || clean(element.getAttribute("name"));
    }
    if (tag === "IMG") return clean(element.getAttribute("alt")) || clean(element.getAttribute("title"));
    const text = ownText(element) || clean(element.textContent);
    if (text) return text;
    const image = element.querySelector?.("img[alt],svg[aria-label],[aria-label]");
    return clean(image?.getAttribute("alt") || image?.getAttribute("aria-label")) || clean(element.getAttribute("title"));
  }

  function roleOf(element) {
    const role = clean(element.getAttribute("role")).split(" ")[0];
    if (role) return role;
    const tag = element.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return element.multiple ? "listbox" : "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") return INPUT_ROLES[element.type] ?? "textbox";
    if (element.isContentEditable) return "textbox";
    return "clickable";
  }

  // Native controls, ARIA widgets and anything focusable or with a handler.
  function isControl(element) {
    const tag = element.tagName;
    if (tag === "A") return element.hasAttribute("href");
    if (tag === "INPUT") return element.type !== "hidden";
    if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return true;
    const role = clean(element.getAttribute("role")).split(" ")[0];
    // A list of options is one when it has options to choose (select names it).
    if (role === "listbox") return Boolean(element.querySelector("[role=option]"));
    if (INTERACTIVE_ROLES.has(role)) return true;
    const editable = element.getAttribute("contenteditable");
    if (editable === "" || editable === "true" || editable === "plaintext-only") return true;
    // A handler on the body is the page listening for clicks anywhere, not a control.
    if (element.hasAttribute("onclick") && tag !== "BODY" && tag !== "HTML") return true;
    return element.hasAttribute("tabindex") && element.tabIndex >= 0 && tag !== "IFRAME" && !element.querySelector(NATIVE_CONTROLS);
  }

  // A plain element the page made clickable (cursor: pointer), with no real
  // control inside it. Only the outermost such element counts.
  function isPointerTarget(element) {
    if (getComputedStyle(element).cursor !== "pointer") return false;
    const parent = element.parentElement;
    if (parent && getComputedStyle(parent).cursor === "pointer") return false;
    return !element.querySelector(NATIVE_CONTROLS);
  }

  // A field whose value is never returned: a password field, one the page
  // marks as a password (autocomplete) or masks like one, or one that was
  // any of these earlier in this document.
  function isSecret(element) {
    if (element?.nodeType !== 1) return false;
    if (state.secrets.has(element)) return true;
    const tag = element.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
    const style = getComputedStyle(element);
    const masked = String(style.getPropertyValue?.("-webkit-text-security") || style.webkitTextSecurity || "none").trim();
    const secret = element.type === "password" || /password/i.test(element.getAttribute("autocomplete") ?? "") || masked !== "none";
    if (secret) state.secrets.add(element);
    return secret;
  }

  function valueOf(element) {
    const tag = element.tagName;
    if (isSecret(element)) return element.value ? "(hidden)" : "";
    if (tag === "INPUT") {
      if (["checkbox", "radio", "button", "submit", "reset", "image", "file"].includes(element.type)) return null;
      return element.value;
    }
    if (tag === "TEXTAREA") return element.value;
    if (tag === "SELECT") return clean([...element.selectedOptions].map((option) => option.label || option.textContent).join(", "));
    if (element.isContentEditable) return clean(element.innerText);
    const ariaValue = element.getAttribute("aria-valuetext") ?? element.getAttribute("aria-valuenow");
    return ariaValue === null ? null : ariaValue;
  }

  // Where a link goes, as an absolute web address; "" for anything else
  // (a javascript: or mailto: link, an element that is not a link).
  function linkAddress(element) {
    if (element.tagName !== "A" || !element.hasAttribute("href")) return "";
    try {
      const url = new URL(element.getAttribute("href"), element.ownerDocument?.baseURI || location.href);
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
    } catch { return ""; }
  }

  // The focused element of the tree an element is in. Inside a shadow tree
  // that is its shadow root's: the document's activeElement is then the
  // shadow host, never the element.
  const activeBeside = (element) => element.getRootNode().activeElement;

  // Whether keys go to the element now, or to something inside it.
  function hasFocus(element) {
    const active = activeBeside(element);
    return active === element || element.contains(active);
  }

  function describe(element) {
    const role = roleOf(element);
    const parts = [`[${refFor(element)}]`, role];
    const name = clip(accessibleName(element), NAME_CHARS);
    if (name) parts.push(quote(name));
    const address = SHOW_LINKS ? linkAddress(element) : "";
    if (address) parts.push(`href=${quote(clip(address, LINK_CHARS))}`);
    const value = valueOf(element);
    if (value !== null && value !== undefined) parts.push(`value=${quote(clip(clean(value), NAME_CHARS))}`);
    if (element.tagName === "INPUT" && (element.type === "checkbox" || element.type === "radio")) parts.push(element.checked ? "checked" : "unchecked");
    const ariaChecked = element.getAttribute("aria-checked");
    if (ariaChecked === "true" || ariaChecked === "false" || ariaChecked === "mixed") parts.push(ariaChecked === "true" ? "checked" : ariaChecked === "mixed" ? "mixed" : "unchecked");
    const expanded = element.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") parts.push(expanded === "true" ? "expanded" : "collapsed");
    if (element.getAttribute("aria-selected") === "true" || element.getAttribute("aria-current") === "page") parts.push("selected");
    if (element.disabled || element.getAttribute("aria-disabled") === "true") parts.push("disabled");
    if (element.required || element.getAttribute("aria-required") === "true") parts.push("required");
    if (element.tagName === "SELECT") {
      const options = [...element.options].slice(0, 12).map((option) => clip(clean(option.label || option.textContent), 40));
      parts.push(`options=${quote(options.join(" | ") + (element.options.length > 12 ? ` | … ${element.options.length - 12} more` : ""))}`);
    }
    if (element === activeBeside(element)) parts.push("focused");
    return parts.join(" ");
  }

  function frameDocument(frame) {
    try { return frame.contentDocument?.body ? frame.contentDocument : null; } catch { return null; }
  }

  // --- Tables and regions: parts of a page that read can be scoped to -------

  const roleName = (element) => clean(element.getAttribute("role")).split(" ")[0];
  const span = (cell) => Math.max(1, Math.min(Number(cell.getAttribute("colspan")) || 1, 100));

  // A table's own rows, in document order (not those of a table inside it).
  function tableRows(table, native) {
    if (native) return [...table.querySelectorAll("tr")].filter((row) => row.closest("table") === table);
    return [...table.querySelectorAll("[role=row]")].filter((row) => row.closest(TABLE_ROLES) === table);
  }

  function rowCells(row, native) {
    if (native) return [...row.childNodes].filter((node) => node.nodeType === 1 && (node.tagName === "TD" || node.tagName === "TH"));
    return [...row.querySelectorAll(CELL_ROLES)].filter((cell) => cell.closest("[role=row]") === row);
  }

  const isHeaderCell = (cell) => cell.tagName === "TH" || roleName(cell) === "columnheader";
  const isHeaderRow = (row, cells) => row.parentElement?.tagName === "THEAD" || (cells.length > 0 && cells.every(isHeaderCell));

  // "native" or "aria" for a table that holds data; null for anything else,
  // a table used only to lay out the page among them.
  function dataTable(element, tag) {
    const role = roleName(element);
    if (role === "presentation" || role === "none") return null;
    if (tag !== "TABLE") return role === "table" || role === "grid" || role === "treegrid" ? "aria" : null;
    if (role || element.querySelector("caption,th,thead")) return "native";
    if (element.querySelector("table")) return null;
    const rows = tableRows(element, true);
    return rows.length >= 2 && rows.some((row) => rowCells(row, true).length >= 2) ? "native" : null;
  }

  function tableCaption(table) {
    const explicit = clean(table.getAttribute("aria-label")) || labelledBy(table);
    if (explicit) return explicit;
    return clean([...table.childNodes].find((node) => node.tagName === "CAPTION")?.textContent);
  }

  // The rows the page has drawn, and those it says it has (aria-rowcount:
  // a long grid draws only the rows in view).
  function tableSize(table, native) {
    const rows = tableRows(table, native);
    let header = 0, columns = 0;
    rows.forEach((row, index) => {
      const cells = rowCells(row, native);
      if (index < 50) columns = Math.max(columns, cells.reduce((sum, cell) => sum + span(cell), 0));
      if (isHeaderRow(row, cells)) header++;
    });
    const declared = Number(table.getAttribute("aria-rowcount"));
    return { rows: rows.length - header, columns, ...(declared > rows.length ? { declared: declared - header } : {}) };
  }

  // The line of a part of the page that read can be scoped to (a data table,
  // the main region, an open dialog), with a ref; null for anything else.
  function containerLine(element, tag) {
    const role = roleName(element);
    const named = (kind, name) => `[${refFor(element)}] ${kind}${name ? ` ${quote(clip(name, NAME_CHARS))}` : ""}`;
    const label = () => clean(element.getAttribute("aria-label")) || labelledBy(element);
    if (tag === "MAIN" || role === "main") return named("main", label());
    if (tag === "DIALOG" || role === "dialog" || role === "alertdialog") return named("dialog", label() || clean(element.querySelector("h1,h2,h3,h4,h5,h6")?.textContent));
    const kind = dataTable(element, tag);
    if (!kind) return null;
    const { rows, columns, declared } = tableSize(element, kind === "native");
    const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    return `${named("table", tableCaption(element))} ${plural(rows, "row")}${declared ? ` shown of ${declared}` : ""} x ${plural(columns, "column")}`;
  }

  // A cell's text as the user sees it, with what its fields hold (a password
  // stays hidden) and, with links, where its links go.
  function cellText(cell, links) {
    let text = "", budget = OWN_TEXT_NODES;
    const collect = (parent) => {
      for (const child of (parent.shadowRoot ?? parent).childNodes) {
        if (--budget < 0) return;
        if (child.nodeType === 3) { text += child.nodeValue; continue; }
        if (child.nodeType !== 1 || SKIPPED.has(child.tagName) || isHidden(child)) continue;
        const tag = child.tagName;
        if (tag === "INPUT" && (child.type === "checkbox" || child.type === "radio")) { text += child.checked ? " [x] " : " [ ] "; continue; }
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          text += ` ${valueOf(child) ?? (["button", "submit", "reset"].includes(child.type) ? child.value : "")} `;
          continue;
        }
        const apart = tag === "BR" || BLOCKS.has(tag);
        if (apart) text += " ";
        collect(child);
        if (apart) text += " ";
        const address = links ? linkAddress(child) : "";
        if (address) text += ` (${clip(address, LINK_CHARS)}) `;
      }
    };
    collect(cell);
    return clip(clean(text), CELL_CHARS);
  }

  // A table's columns (its first header row) and rows, every cell's text in
  // full up to CELL_CHARS; a colspan cell leaves empty cells after it. Only
  // the rows the page has drawn: `rendered` says when it may hold more.
  function readTable({ ref, links = false }) {
    const element = resolve(ref);
    const tag = element.tagName.toUpperCase();
    const kind = dataTable(element, tag) ?? (tag === "TABLE" ? "native" : null);
    if (!kind) throw new Error(`Ref ${ref} is not a table. Use the ref of a table line from a snapshot, or read without format.`);
    const native = kind === "native";
    let columns = null, chars = 0, truncated = false;
    const rows = [];
    for (const row of tableRows(element, native)) {
      if (isHidden(row)) continue;
      const cells = rowCells(row, native);
      if (!cells.length) continue;
      const texts = cells.flatMap((cell) => [cellText(cell, links), ...Array(span(cell) - 1).fill("")]);
      if (isHeaderRow(row, cells)) { columns ??= texts; continue; }
      chars += texts.reduce((sum, text) => sum + text.length + 3, 2);
      if (rows.length >= MAX_TABLE_ROWS || chars > MAX_TABLE_CHARS) { truncated = true; break; }
      rows.push(texts);
    }
    const { declared } = tableSize(element, native);
    const role = roleName(element);
    return {
      ...pageInfo(), table: containerLine(element, tag) ?? `[${refFor(element)}] table`, columns, rows,
      ...(truncated ? { truncated: true } : {}),
      ...(declared || !native || role === "grid" || role === "treegrid" ? { rendered: true } : {}),
    };
  }

  // The page as outline lines, in document order, and where the frames of
  // other origins are among them: { at (a line), slot (frameSlot), header }.
  function outlineLines() {
    const lines = [];
    const frames = [];
    state.frameSlots = [];
    let buffer = "";
    let visited = 0;
    let truncated = false;
    const flush = () => {
      const text = clean(buffer).replace(/^(\| )+|( \|)+$/g, "");
      buffer = "";
      if (text) lines.push(`text ${quote(clip(text, TEXT_CHARS))}`);
    };
    const emit = (line) => { flush(); lines.push(line); };

    function walkChildren(parent) {
      for (const child of parent.childNodes) {
        if (truncated) return;
        if (child.nodeType === 3) buffer += child.nodeValue;
        else if (child.nodeType === 1) walk(child);
      }
    }

    // The controls inside a control, each on its own line: a tree item's
    // child items, the field in a combobox wrapper, the checkbox and links in
    // a clickable row. Only controls: the text there is already in the names.
    function walkNested(control) {
      for (const child of (control.shadowRoot ?? control).childNodes) if (child.nodeType === 1) visitNested(child);
    }

    function visitNested(element) {
      if (truncated) return;
      if (++visited > MAX_VISITED) { truncated = true; return; }
      const tag = element.tagName.toUpperCase();
      if (SKIPPED.has(tag) || tag === "IFRAME" || tag === "FRAME") return;
      if (tag === "SLOT") {
        if (element.hidden || element.getAttribute("aria-hidden") === "true") return;
        for (const node of element.assignedNodes({ flatten: true })) if (node.nodeType === 1) visitNested(node);
        return;
      }
      if (isHidden(element)) return;
      if (isControl(element)) emit(describe(element));
      if (tag !== "SELECT") walkNested(element);
    }

    function walk(element) {
      if (++visited > MAX_VISITED) { truncated = true; return; }
      // SVG elements report lowercase tag names.
      const tag = element.tagName.toUpperCase();
      if (SKIPPED.has(tag)) return;
      // Before the hidden check: a slot has no box, and what it shows are the
      // nodes assigned to it, each of which is checked when it is walked.
      if (tag === "SLOT") {
        if (element.hidden || element.getAttribute("aria-hidden") === "true") return;
        for (const node of element.assignedNodes({ flatten: true })) { if (node.nodeType === 3) buffer += node.nodeValue; else if (node.nodeType === 1) walk(node); }
        return;
      }
      if (isHidden(element)) return;
      if (tag === "IFRAME" || tag === "FRAME") {
        const title = clip(clean(element.getAttribute("title") || element.getAttribute("name")), NAME_CHARS);
        const header = `frame${title ? ` ${quote(title)}` : ""}`;
        const inner = frameDocument(element);
        if (inner) { emit(header); walkChildren(inner.body); flush(); emit("end of frame"); return; }
        if (element.clientWidth < MIN_FRAME_SIZE || element.clientHeight < MIN_FRAME_SIZE) return;
        // Another origin's document: its own copy of this agent reads it, and
        // the caller puts its lines here (frames). This line stands if it cannot.
        flush();
        frames.push({ at: lines.length, slot: state.frameSlots.push(element) - 1, header });
        emit(`${header} (content not readable here: use screenshot and click by x, y)`);
        return;
      }
      // A label's text is already the name of its control.
      if (tag === "LABEL" && element.control) {
        flush();
        for (const control of element.querySelectorAll("input,select,textarea,button")) walk(control);
        return;
      }
      if (isControl(element) || (visited <= POINTER_CHECK_LIMIT && tag !== "BODY" && tag !== "HTML" && tag !== "LABEL" && isPointerTarget(element))) {
        emit(describe(element));
        if (tag !== "SELECT") walkNested(element);
        return;
      }
      if (/^H[1-6]$/.test(tag) || element.getAttribute("role") === "heading") {
        // A heading that wraps a link keeps the link, so it can be clicked.
        if (element.querySelector("a[href],button")) { flush(); walkChildren(element); flush(); return; }
        const text = clip(clean(element.textContent), TEXT_CHARS);
        if (text) emit(`heading ${quote(text)}`);
        return;
      }
      if (tag === "IMG" || (tag === "SVG" && element.getAttribute("role") === "img")) {
        const alt = clip(accessibleName(element), NAME_CHARS);
        if (alt) emit(`image ${quote(alt)}`);
        return;
      }
      if (tag === "SVG" || tag === "CANVAS" || tag === "VIDEO" || tag === "AUDIO" || tag === "OBJECT" || tag === "EMBED") return;
      const container = containerLine(element, tag);
      if (container) emit(container);
      const block = BLOCKS.has(tag);
      if (block) flush();
      if (element.shadowRoot) walkChildren(element.shadowRoot);
      else walkChildren(element);
      if (tag === "TD" || tag === "TH") buffer += " | ";
      if (block) flush();
    }

    if (document.body) walk(document.body);
    flush();
    return { lines, truncated, frames };
  }

  function pageInfo() {
    const scroller = document.scrollingElement ?? document.documentElement;
    return {
      url: clip(location.href, URL_CHARS), title: clip(clean(document.title), 200),
      viewport: { width: innerWidth, height: innerHeight },
      scroll: { y: Math.round(scroller.scrollTop), max_y: Math.max(0, Math.round(scroller.scrollHeight - innerHeight)) },
    };
  }

  // The whole outline; the caller pages it (src/browser/outline.js), with the
  // lines of the frames of other origins in their places.
  function outline() {
    return { ...pageInfo(), ...outlineLines() };
  }

  // The frame element of a slot of the latest outline (the caller asks for a handle).
  function frameSlot({ slot }) {
    const element = state.frameSlots[slot];
    if (!element?.isConnected) throw new Error("That frame is not on the page any more.");
    return element;
  }

  // The caller found which frame a slot's element shows (its frame id).
  function nameFrame({ slot, frame }) {
    const element = frameSlot({ slot });
    state.frameOwners.set(frame, new WeakRef(element));
    if (state.frameOwners.size > 200) for (const [id, weak] of state.frameOwners) if (!weak.deref()?.isConnected) state.frameOwners.delete(id);
    return true;
  }

  function frameOwner(frame) {
    const element = state.frameOwners.get(frame)?.deref();
    if (!element?.isConnected) throw new Error("That frame is not on the page any more. Take a new snapshot and use its refs.");
    return element;
  }

  // Brings a named frame into view, before a control inside it is located.
  function revealFrame({ frame }) {
    frameOwner(frame).scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    return true;
  }

  // A point of a named frame's viewport as a point of this document's top
  // viewport: { x, y }, or { refused } when it is out of view or something
  // else covers the frame there.
  function framePoint({ frame, x, y }) {
    const element = frameOwner(frame);
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const left = rect.left + element.clientLeft + (parseFloat(style.paddingLeft) || 0) + x;
    const top = rect.top + element.clientTop + (parseFloat(style.paddingTop) || 0) + y;
    const point = toTopViewport({ left, top, width: 0, height: 0 }, element.ownerDocument);
    if (point.left < 0 || point.top < 0 || point.left > innerWidth || point.top > innerHeight) return { refused: "is in a frame that is out of view." };
    const hit = deepestAt(point.left, point.top);
    if (hit !== element && !composedContains(element, hit)) return { refused: `is in a frame covered by ${describeCover(hit)}. Deal with what covers it first (close or accept it), or take a screenshot and click by x, y.` };
    return { x: point.left, y: point.top };
  }

  // How long ago the document last changed, in ms (null: not watched).
  function quiet() {
    return { age: state.watching ? Date.now() - state.changedAt : null };
  }

  function read({ ref, offset = 0, maxChars = 12_000 }) {
    const element = ref ? resolve(ref) : document.body;
    const tag = element?.tagName;
    const raw = !element ? "" : tag === "INPUT" || tag === "TEXTAREA" ? (isSecret(element) ? "" : element.value) : element.innerText ?? element.textContent ?? "";
    const text = String(raw).replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const page = text.slice(offset, offset + maxChars);
    const end = offset + page.length;
    return { ...pageInfo(), total_chars: text.length, offset, ...(end < text.length ? { next_offset: end } : {}), text: page };
  }

  // The element's position in the top page's viewport, through any
  // same-origin frames it sits in.
  function viewportRect(element) {
    return toTopViewport(element.getClientRects()[0] ?? element.getBoundingClientRect(), element.ownerDocument);
  }

  // A box of one document (the page's or a same-origin frame's), placed in
  // the top page's viewport.
  function toTopViewport(rect, ownerDocument) {
    let { left, top } = rect;
    const { width, height } = rect;
    let view = ownerDocument.defaultView;
    while (view && view !== window && view.frameElement) {
      const frame = view.frameElement;
      const frameRect = frame.getBoundingClientRect();
      left += frameRect.left + frame.clientLeft;
      top += frameRect.top + frame.clientTop;
      view = frame.ownerDocument.defaultView;
    }
    return { left, top, width, height };
  }

  // The innermost element at a point of the top page, through open shadow
  // roots and same-origin frames.
  function deepestAt(x, y) {
    let root = document;
    let element = root.elementFromPoint(x, y);
    let offsetX = 0, offsetY = 0;
    for (let depth = 0; element && depth < 20; depth++) {
      if (element.shadowRoot) {
        const inner = element.shadowRoot.elementFromPoint(x - offsetX, y - offsetY);
        if (!inner || inner === element) break;
        element = inner;
        continue;
      }
      const inner = (element.tagName === "IFRAME" || element.tagName === "FRAME") ? frameDocument(element) : null;
      if (!inner) break;
      const frameRect = element.getBoundingClientRect();
      offsetX += frameRect.left + element.clientLeft;
      offsetY += frameRect.top + element.clientTop;
      const within = inner.elementFromPoint(x - offsetX, y - offsetY);
      if (!within) break;
      element = within;
    }
    return element;
  }

  // What sits on top of a click target: a control by its ref, anything else
  // (a banner, a dialog, an overlay) by its text.
  function describeCover(hit) {
    if (!hit) return "another element";
    const control = hit.closest?.(NATIVE_CONTROLS);
    if (control && isControl(control)) return describe(control);
    const panel = hit.closest?.("[role=dialog],dialog,[aria-modal=true]") ?? hit;
    const text = clip(clean(panel.textContent), NAME_CHARS);
    return text ? `an overlay with the text ${quote(text)}` : "an overlay without text";
  }

  const composedParent = (node) => node.parentNode ?? node.host ?? node.defaultView?.frameElement;
  const composedContains = (outer, inner) => {
    for (let node = inner; node; node = composedParent(node)) if (node === outer) return true;
    return false;
  };

  // Whether a node inside a control sits in another control nested in it.
  function insideNested(control, inner) {
    for (let node = inner; node && node !== control; node = composedParent(node)) if (node.nodeType === 1 && isControl(node)) return true;
    return false;
  }

  // A point on a control's own text, off the controls nested in it; null when
  // it has no such text in reach.
  function ownPoint(control) {
    let tries = OWN_POINT_TRIES;
    const range = control.ownerDocument.createRange();
    const search = (parent) => {
      for (const child of (parent.shadowRoot ?? parent).childNodes) {
        if (tries <= 0) return null;
        if (child.nodeType === 1 && !isControl(child)) { const found = search(child); if (found) return found; }
        if (child.nodeType !== 3 || !child.nodeValue.trim()) continue;
        tries--;
        const holder = child.parentElement ?? control;
        holder.scrollIntoView({ block: holder === control ? "start" : "center", inline: holder === control ? "nearest" : "center", behavior: "instant" });
        range.selectNodeContents(child);
        const rect = range.getClientRects()[0];
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const box = toTopViewport(rect, control.ownerDocument);
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        if (x < 1 || y < 1 || x > innerWidth - 1 || y > innerHeight - 1) continue;
        const hit = deepestAt(x, y);
        if (hit && composedContains(control, hit) && !insideNested(control, hit)) return { x, y, hit };
      }
      return null;
    };
    return search(control);
  }

  // Where to click a ref: scrolled into view, inside the viewport, and not
  // covered by something else.
  function locate({ ref }) {
    const element = resolve(ref);
    if (element.disabled || element.getAttribute("aria-disabled") === "true") {
      return { refused: `${describe(element)} is disabled.` };
    }
    const middle = () => {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = viewportRect(element);
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
      const y = Math.min(Math.max(rect.top + rect.height / 2, 1), innerHeight - 1);
      return { x, y, hit: deepestAt(x, y) };
    };
    let point = middle();
    if (!point) return { refused: `${describe(element)} has no visible area to click. Take a new snapshot.` };
    // The middle of a control with controls inside it can be one of those (a
    // tree item's child item, a row's link), which has a ref of its own:
    // click this control's own text. Without any, the middle stands.
    if (point.hit && composedContains(element, point.hit) && insideNested(element, point.hit)) point = ownPoint(element) ?? middle() ?? point;
    const { x, y, hit } = point;
    const labels = [...(element.labels ?? [])];
    const reaches = hit && (composedContains(element, hit) || composedContains(hit, element) || labels.some((label) => composedContains(label, hit)));
    if (!reaches) {
      return { refused: `${describe(element)} is covered by ${describeCover(hit)}. Deal with what covers it first (close or accept it), or take a screenshot and click by x, y.` };
    }
    return { x: Math.round(x), y: Math.round(y), target: describe(element) };
  }

  function selectAll(element) {
    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
      try { element.select(); } catch { /* types without a selection (number, email) are cleared below */ }
      return;
    }
    const selection = element.ownerDocument.getSelection();
    selection.removeAllRanges();
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    selection.addRange(range);
  }

  // Why text cannot be typed into a control; null when it can.
  function textRefusal(element) {
    const tag = element.tagName;
    const typeable = tag === "TEXTAREA" || element.isContentEditable ||
      (tag === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "image", "file", "range", "color", "hidden"].includes(element.type));
    if (!typeable) return `${describe(element)} is not a text field. Click it instead, or use select for a dropdown.`;
    if (element.disabled || element.readOnly || element.getAttribute("aria-disabled") === "true") return `${describe(element)} is read-only or disabled.`;
    return null;
  }

  // Focuses a text field for typing. With replace, its current text is selected
  // so the typed text takes its place.
  function focusField({ ref, replace }) {
    const element = resolve(ref);
    const tag = element.tagName;
    const refused = textRefusal(element);
    if (refused) return { refused };
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    element.focus();
    if (!hasFocus(element)) return { refused: `${describe(element)} did not take focus. Click it first.` };
    const current = tag === "INPUT" || tag === "TEXTAREA" ? element.value : element.innerText;
    if (replace) selectAll(element);
    else if (tag === "INPUT" || tag === "TEXTAREA") { try { element.setSelectionRange(current.length, current.length); } catch { /* no caret for this type */ } }
    return { target: describe(element), had_text: current.length > 0, password: isSecret(element) };
  }

  // Focuses a control for a key press. One that cannot be focused (an option
  // of a list, a clickable row) is refused: the key would go to whatever has
  // focus instead.
  function focusRef({ ref }) {
    const element = resolve(ref);
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    element.focus();
    if (!hasFocus(element)) {
      return { refused: `${describe(element)} did not take focus, so the key was not sent: it would have gone to whatever has focus now. Click it instead, or press without ref to send the key to the focused control.` };
    }
    return { target: describe(element) };
  }

  // What a field holds now, for the result of type. Never a password.
  function fieldValue({ ref }) {
    const element = resolve(ref);
    if (isSecret(element)) return { password: true, length: element.value.length };
    const tag = element.tagName;
    const value = tag === "INPUT" || tag === "TEXTAREA" ? element.value : element.innerText ?? "";
    return { value: clip(String(value), 400), length: String(value).length };
  }

  const optionLabel = (option) => clean(option.label || option.textContent);

  // The options of a native dropdown that the wanted labels or values name:
  // { chosen }, or { refused } when one of them cannot be chosen.
  function matchOptions(element, options) {
    if (element.tagName !== "SELECT") {
      return { custom: true, refused: `${describe(element)} is not a native dropdown: choose in it with operation select on its own, which opens its list and clicks the option.` };
    }
    if (element.disabled) return { refused: `${describe(element)} is disabled.` };
    if (options.length > 1 && !element.multiple) return { refused: `${describe(element)} takes one option.` };
    const available = [...element.options];
    const chosen = [];
    for (const wanted of options) {
      const text = clean(wanted);
      const match = available.find((option) => option.value === wanted) ?? available.find((option) => optionLabel(option) === text)
        ?? available.find((option) => optionLabel(option).toLowerCase() === text.toLowerCase());
      if (!match) return { refused: `No option ${quote(clip(text, 80))} in ${describe(element)}.` };
      if (match.disabled) return { refused: `Option ${quote(optionLabel(match))} is disabled.` };
      chosen.push(match);
    }
    return { chosen };
  }

  function chooseOptions({ ref, options }) {
    const element = resolve(ref);
    const { refused, chosen, custom } = matchOptions(element, options);
    if (refused) return { refused, ...(custom ? { custom } : {}) };
    for (const option of element.options) option.selected = chosen.includes(option);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { target: describe(element), selected: [...element.selectedOptions].map(optionLabel) };
  }

  // Whether a checkbox, radio button or switch is on; null for any other control.
  function checkedState(element) {
    if (element.tagName === "INPUT" && (element.type === "checkbox" || element.type === "radio")) return element.checked === true;
    return CHECK_ROLES.has(clean(element.getAttribute("role")).split(" ")[0]) ? element.getAttribute("aria-checked") === "true" : null;
  }

  // Why a control cannot be brought to a checked state with a click; null when it can.
  function checkRefusal(element, checked) {
    const now = checkedState(element);
    if (now === null) return `${describe(element)} is not a checkbox, radio button or switch. Click it instead.`;
    if (element.disabled || element.getAttribute("aria-disabled") === "true") return `${describe(element)} is disabled.`;
    const radio = element.type === "radio" || /radio$/.test(clean(element.getAttribute("role")).split(" ")[0]);
    if (radio && now && !checked) return `${describe(element)} is a radio button: choose another one of its group instead of clearing it.`;
    return null;
  }

  // The fields of a form as they are now, before a fill changes any of them:
  // each one's control, whether it holds a password, a checkbox's state, and
  // why the value meant for it cannot be entered (refused). Changes nothing.
  function inspectFill({ fields, submit }) {
    const inspect = (ref, refusal, extra = () => ({})) => {
      const element = state.byRef.get(ref)?.deref();
      if (!element?.isConnected) return { refused: goneMessage(ref) };
      const refused = refusal(element);
      return { target: describe(element), ...(isSecret(element) ? { password: true } : {}), ...extra(element), ...(refused ? { refused } : {}) };
    };
    const disabled = (element) => (element.disabled || element.getAttribute("aria-disabled") === "true" ? `${describe(element)} is disabled.` : null);
    return {
      fields: fields.map((field) => (field.kind === "text" ? inspect(field.ref, textRefusal)
        : field.kind === "options" ? inspect(field.ref, (element) => matchOptions(element, field.options).refused ?? null)
        : inspect(field.ref, (element) => checkRefusal(element, field.checked), (element) => ({ checked: checkedState(element) })))),
      ...(submit ? { submit: inspect(submit, disabled) } : {}),
    };
  }

  // --- Lists a page draws itself (select on a control that is not a <select>) --

  const OPTION_ROLES = ["option", "menuitem", "menuitemradio", "menuitemcheckbox", "treeitem", "gridcell"];
  const OPTION_SELECTOR = OPTION_ROLES.map((role) => `[role=${role}]`).join(",");
  const MAX_SHOWN_OPTIONS = 25;
  const isDisabled = (element) => element.disabled === true || element.getAttribute("aria-disabled") === "true";
  const isTextField = (element) => element.isContentEditable || element.tagName === "TEXTAREA"
    || (element.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "image", "file", "range", "color", "hidden"].includes(element.type));

  // What select does with a control that is not a native dropdown: pick in a
  // list on the page (listbox), type into a field that then lists matches
  // (field), or open a list with a click first (opener). Changes nothing.
  function choiceKind({ ref }) {
    const element = resolve(ref);
    if (isDisabled(element)) return { refused: `${describe(element)} is disabled.` };
    const role = roleName(element);
    const target = describe(element);
    if (role === "listbox" || role === "menu" || role === "tree" || role === "radiogroup") {
      return { kind: "listbox", target, multiple: element.getAttribute("aria-multiselectable") === "true" };
    }
    const popup = clean(element.getAttribute("aria-haspopup")).toLowerCase();
    const opens = role === "combobox" || (popup && popup !== "false" && popup !== "dialog") || element.hasAttribute("aria-expanded");
    if (!opens) return { refused: `${target} is neither a dropdown nor a list of options. Click it instead, then click the option in the snapshot that follows.` };
    if (isTextField(element) && !element.readOnly) return { kind: "field", target };
    return { kind: "opener", target, expanded: element.getAttribute("aria-expanded") === "true" };
  }

  // The lists a control names as its own (aria-controls, aria-owns,
  // aria-activedescendant's list), that are shown now.
  function ownedLists(element) {
    const root = element.getRootNode();
    const byId = (id) => root.getElementById?.(id) ?? document.getElementById(id);
    const ids = ["aria-controls", "aria-owns"].flatMap((name) => clean(element.getAttribute(name)).split(" ")).filter(Boolean);
    const active = element.getAttribute("aria-activedescendant");
    const lists = ids.map(byId).filter(Boolean);
    const activeList = active ? byId(active)?.closest?.("[role=listbox],[role=menu],[role=tree],[role=grid]") : null;
    if (activeList) lists.push(activeList);
    return lists.filter((list) => !isHidden(list));
  }

  // Notes the options shown now, before select opens a list: a list the
  // page then draws apart from its control is told from those already there.
  function markOptions({ ref }) {
    state.optionsBefore = new WeakSet(shownOptions(resolve(ref)));
    return true;
  }

  // Options shown on the page that a pick could mean: those of the control's
  // own lists, else those that appeared since it was opened (a list the page
  // draws at the end of the body), else every one shown.
  function shownOptions(element) {
    const scopes = roleName(element) === "listbox" || roleName(element) === "menu" || roleName(element) === "tree" || roleName(element) === "radiogroup"
      ? [element] : ownedLists(element);
    const within = scopes.length ? scopes : [document];
    const role = roleName(element) === "radiogroup" ? "[role=radio]" : OPTION_SELECTOR;
    const seen = new Set();
    const options = [];
    for (const scope of within) {
      for (const option of scope.querySelectorAll(role)) {
        if (seen.has(option) || option === element || isHidden(option)) continue;
        const box = option.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) continue;
        seen.add(option);
        options.push(option);
      }
    }
    if (scopes.length) return options;
    const appeared = options.filter((option) => !state.optionsBefore.has(option));
    return appeared.length ? appeared : options;
  }

  // The shown option a label names: the same text, then the same ignoring
  // case, then the only one that starts with it. { ref, label } for it,
  // { refused } for a disabled one, or { shown } (the labels there are) when
  // none fits.
  function findOption({ ref, label }) {
    const element = resolve(ref);
    const options = shownOptions(element).map((option) => ({ option, name: accessibleName(option) }));
    const wanted = clean(label), lower = wanted.toLowerCase();
    const starting = options.filter(({ name }) => name.toLowerCase().startsWith(lower));
    const match = options.find(({ name }) => name === wanted) ?? options.find(({ name }) => name.toLowerCase() === lower)
      ?? (starting.length === 1 ? starting[0] : null);
    if (!match) return { shown: options.slice(0, MAX_SHOWN_OPTIONS).map(({ name }) => clip(name, 80)), count: options.length };
    if (isDisabled(match.option)) return { refused: `Option ${quote(clip(match.name, 80))} is disabled.` };
    return { ref: refFor(match.option), label: clip(match.name, NAME_CHARS) };
  }

  function scrollableAncestor(element) {
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      const vertical = /(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1;
      const horizontal = /(auto|scroll|overlay)/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1;
      if (vertical || horizontal) return node;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  function scroll({ ref, deltaX = 0, deltaY = 0 }) {
    const page = document.scrollingElement ?? document.documentElement;
    const position = (node) => ({ x: Math.round(node.scrollLeft), y: Math.round(node.scrollTop) });
    const moveBy = (node) => {
      const before = position(node);
      node.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
      const after = position(node);
      return { node, moved: { x: after.x - before.x, y: after.y - before.y }, after };
    };
    let result = moveBy(ref ? scrollableAncestor(resolve(ref)) : page);
    // Many apps scroll an inner pane, not the page: try the one in the middle.
    if (!ref && !result.moved.x && !result.moved.y) {
      const inner = scrollableAncestor(deepestAt(innerWidth / 2, innerHeight / 2) ?? document.body);
      if (inner !== page) result = moveBy(inner);
    }
    const { node, moved, after } = result;
    return {
      moved, position: after,
      at_top: node.scrollTop <= 0, at_bottom: node.scrollTop + node.clientHeight >= node.scrollHeight - 1,
      ...(node === page ? {} : { scrolled: node === document.body ? "page" : "inner pane" }),
    };
  }

  // What wait_for checks, and only that: the page's text is read for text,
  // and its size (text and element count) for settled.
  function waitState({ text, settled }) {
    const body = document.body;
    const content = () => (body ? body.innerText ?? "" : "");
    return {
      url: location.href, ready: document.readyState,
      ...(settled ? { size: `${content().length}:${document.getElementsByTagName("*").length}` } : {}),
      ...(text ? { found: content().toLowerCase().includes(text.toLowerCase()) } : {}),
    };
  }

  // The element itself, for file uploads (the caller asks for a handle).
  function fileInput({ ref, count }) {
    const element = resolve(ref);
    if (element.tagName !== "INPUT" || element.type !== "file") throw new Error(`${describe(element)} is not a file input. Use the ref of the <input type=file> itself.`);
    if (element.disabled) throw new Error(`${describe(element)} is disabled.`);
    if (count > 1 && !element.multiple) throw new Error(`${describe(element)} takes one file.`);
    return element;
  }

  // A ref's control as it is now (after an action), or null once it is gone.
  function describeRef({ ref }) {
    const element = state.byRef.get(ref)?.deref();
    return element?.isConnected ? describe(element) : null;
  }

  function fileNames({ ref }) {
    const element = resolve(ref);
    return { files: [...(element.files ?? [])].map((file) => clip(file.name, 200)) };
  }

  const methods = { outline, frameSlot, nameFrame, revealFrame, framePoint, quiet, read, readTable, locate, focusField, focusRef, fieldValue, chooseOptions, choiceKind, markOptions,
    findOption, inspectFill, scroll, waitState,
    fileInput, fileNames, describeRef, pageInfo };
  const method = methods[request?.method];
  if (!method) throw new Error(`Unknown page method: ${request?.method}`);
  const result = method(request);
  return request.reportRefs ? { result, nextRef: state.next } : result;
}

export const PAGE_AGENT_SOURCE = pageAgent.toString();

// The page agent is installed once in each isolated world (PAGE_AGENT_INSTALL)
// and then called by name: its source is not sent and compiled on every call.
// Only the isolated world sees it, but it names no program either (#768).
const INSTALLED_NAME = "__pageAgentCall";
// What a call in a world without the agent fails with: install it and call again.
export const PAGE_AGENT_MISSING = "The page agent is not installed in this world";
export const PAGE_AGENT_INSTALL = `(globalThis.${INSTALLED_NAME} = (${PAGE_AGENT_SOURCE}), true)`;

// The expression that calls a page-agent method with JSON arguments, in a
// world where PAGE_AGENT_INSTALL has run.
export function pageAgentCall(method, args = {}) {
  return `(typeof ${INSTALLED_NAME} === "function" ? ${INSTALLED_NAME} : () => { throw new Error(${JSON.stringify(PAGE_AGENT_MISSING)}); })(${JSON.stringify({ ...args, method })})`;
}
