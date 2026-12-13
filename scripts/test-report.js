// A node --test reporter (scripts/run-tests.js adds it beside the usual spec
// output): how long each test file took and which tests failed, as one line
// of JSON. A file's time is the sum of its top-level tests. Names only:
// never a test's output or error text.
import { relative, sep } from "node:path";

const ROOT = process.cwd();

// The file as the repository names it (test/x.test.js).
export function reportedFile(file) {
  return file ? relative(ROOT, file).split(sep).join("/") : "(unknown file)";
}

export default async function* testReport(source) {
  const files = {};
  const failed = [];
  for await (const { type, data } of source) {
    if ((type !== "test:pass" && type !== "test:fail") || data.nesting !== 0) continue;
    const file = reportedFile(data.file);
    files[file] = Math.round((files[file] ?? 0) + (data.details?.duration_ms ?? 0));
    if (type === "test:fail") failed.push({ file, name: String(data.name) });
  }
  yield `${JSON.stringify({ files, failed })}\n`;
}
