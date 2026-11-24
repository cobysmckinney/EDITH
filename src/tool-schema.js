// Deliberately bounded JSON Schema subset for host tools. Unsupported keywords
// fail closed at registration/validation rather than silently weakening a schema.
import { isDeepStrictEqual } from "node:util";

const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "enum",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength",
  "minItems", "maxItems", "description", "title", "default", "examples",
]);
const own = (value, key) => Object.hasOwn(value, key);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateToolSchema(schema) {
  let nodes = 0;
  function visit(node, path, depth) {
    const fail = (message) => { throw new Error(`Invalid tool schema at ${path}: ${message}`); };
    if (++nodes > 1000 || depth > 16) fail("schema exceeds complexity limits.");
    if (!object(node)) fail("expected a schema object.");
    for (const key of Object.keys(node)) if (!KEYWORDS.has(key)) fail(`unsupported keyword ${key}.`);
    if (!TYPES.has(node.type)) fail("type must be one supported JSON type (no unions or references).");
    if (own(node, "enum") && (!Array.isArray(node.enum) || !node.enum.length)) fail("enum must be a nonempty array.");
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
      if (own(node, key) && (!["number", "integer"].includes(node.type) || !Number.isFinite(node[key]))) fail(`${key} requires a finite numeric bound and numeric type.`);
    }
    for (const [key, type] of [["minLength", "string"], ["maxLength", "string"], ["minItems", "array"], ["maxItems", "array"]]) {
      if (own(node, key) && (node.type !== type || !Number.isSafeInteger(node[key]) || node[key] < 0)) fail(`${key} requires a nonnegative integer and ${type} type.`);
    }
    for (const key of ["properties", "required", "additionalProperties"]) {
      if (own(node, key) && node.type !== "object") fail(`${key} requires object type.`);
    }
    if (node.type === "object") {
      if (own(node, "properties") && !object(node.properties)) fail("properties must be an object.");
      if (own(node, "required") && (!Array.isArray(node.required) || node.required.some((key) => typeof key !== "string") || new Set(node.required).size !== node.required.length)) fail("required must contain unique property names.");
      if (own(node, "additionalProperties") && typeof node.additionalProperties !== "boolean") fail("additionalProperties must be boolean.");
      for (const [key, child] of Object.entries(node.properties || {})) visit(child, `${path}.${key}`, depth + 1);
    }
    if (own(node, "items") && node.type !== "array") fail("items requires array type.");
    if (node.type === "array") {
      if (!own(node, "items")) fail("arrays require an items schema.");
      visit(node.items, `${path}[]`, depth + 1);
    }
  }
  visit(schema, "$", 0);
  if (schema.type !== "object") throw new Error("Tool parameters must have object type.");
  return schema;
}

// Tool schemas are static objects; check each one once, not on every call.
const validatedSchemas = new WeakSet();

export function validateSchemaValue(value, schema, label = "arguments") {
  if (!validatedSchemas.has(schema)) {
    validateToolSchema(schema);
    validatedSchemas.add(schema);
  }
  let nodes = 0;
  function visit(item, node, path, depth) {
    const fail = (message) => { throw new Error(`${path}: ${message}`); };
    if (++nodes > 10000 || depth > 32) fail("arguments exceed complexity limits.");
    const type = item === null ? "null" : Array.isArray(item) ? "array" : typeof item;
    if (!["null", "array", "object", "string", "number", "boolean"].includes(type) || (type === "number" && !Number.isFinite(item))) fail("expected a JSON value.");
    if (type === "object" && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) fail("expected a plain JSON object.");
    if (node) {
      if (node.type === "integer" ? !Number.isSafeInteger(item) : type !== node.type) fail(`expected ${node.type}.`);
      if (node.enum && !node.enum.some((option) => isDeepStrictEqual(option, item))) fail(`must match an enum value.`);
      const checks = type === "number" ? [
        ["minimum", item >= node.minimum], ["maximum", item <= node.maximum],
        ["exclusiveMinimum", item > node.exclusiveMinimum], ["exclusiveMaximum", item < node.exclusiveMaximum],
      ] : type === "string" ? [
        ["minLength", [...item].length >= node.minLength], ["maxLength", [...item].length <= node.maxLength],
      ] : type === "array" ? [
        ["minItems", item.length >= node.minItems], ["maxItems", item.length <= node.maxItems],
      ] : [];
      for (const [key, valid] of checks) if (own(node, key) && !valid) fail(`violates ${key} ${node[key]}.`);
    }
    if (type === "object") {
      for (const key of node?.required || []) if (!own(item, key)) fail(`missing required property ${key}.`);
      for (const [key, child] of Object.entries(item)) {
        const known = node?.properties && own(node.properties, key);
        if (node?.additionalProperties === false && !known) fail(`unknown property ${key}.`);
        visit(child, known ? node.properties[key] : null, `${path}.${key}`, depth + 1);
      }
    } else if (type === "array") {
      item.forEach((child, index) => visit(child, node?.items, `${path}[${index}]`, depth + 1));
    }
  }
  visit(value, schema, label, 0);
  return value;
}
