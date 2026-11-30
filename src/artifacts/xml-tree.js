// A small element tree over the bounded XML reader, for the artifact
// previews. Elements are named by their local name; attributes without a
// namespace by their name, and relationship attributes as "r:id", "r:embed".
import { parseXml } from "../ooxml-package.js";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAX_NODES = 1_500_000;

// format: the name used when the XML is refused ("PPTX", "XLSX").
export function xmlTree(xml, check = () => {}, format = "OOXML") {
  const root = { name: "", attrs: {}, children: [], text: "" };
  const stack = [root];
  let nodes = 0;
  parseXml(xml, {
    open(tag) {
      if (++nodes > MAX_NODES) throw new Error("The file is too large to preview.");
      const attrs = {};
      for (const attribute of Object.values(tag.attributes)) {
        if (!attribute.uri) attrs[attribute.local] = attribute.value;
        else if (attribute.uri === REL) attrs[`r:${attribute.local}`] = attribute.value;
      }
      const node = { name: tag.local, attrs, children: [], text: "" };
      stack.at(-1).children.push(node);
      stack.push(node);
    },
    text(value) { stack.at(-1).text += value; },
    close() { stack.pop(); },
  }, check, format);
  return root.children[0] ?? root;
}

export const child = (node, name) => node?.children.find((item) => item.name === name) ?? null;
export const children = (node, name) => node?.children.filter((item) => item.name === name) ?? [];

// The element reached by following the names in order, or null.
export function path(node, ...names) {
  let current = node;
  for (const name of names) { current = child(current, name); if (!current) return null; }
  return current;
}

// Every descendant with this name, in document order.
export function descendants(node, name, found = []) {
  for (const item of node?.children ?? []) {
    if (item.name === name) found.push(item);
    descendants(item, name, found);
  }
  return found;
}

// All text below the element, in document order.
export function textOf(node) {
  if (!node) return "";
  return node.text + node.children.map(textOf).join("");
}

// A package part's relationships: Map(id -> { type, target, external }),
// with `target` as a part name inside the package.
export function relationshipsOf(zip, part, check, format = "OOXML") {
  const at = part.lastIndexOf("/");
  const name = `${part.slice(0, at + 1)}_rels/${part.slice(at + 1)}.rels`;
  const found = new Map();
  if (!zip.names.includes(name)) return found;
  for (const item of children(xmlTree(zip.read(name), check, format), "Relationship")) {
    const { Id: id, Type: type = "", Target: target = "", TargetMode: mode } = item.attrs;
    if (!id) continue;
    const external = mode === "External";
    found.set(id, { type: type.slice(type.lastIndexOf("/") + 1), external, target: external ? "" : resolvePart(part, target) });
  }
  return found;
}

// "../media/image1.png" from "ppt/slides/slide1.xml" is "ppt/media/image1.png".
export function resolvePart(source, target) {
  if (target.startsWith("/")) return target.slice(1);
  const segments = source.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  return segments.join("/");
}
