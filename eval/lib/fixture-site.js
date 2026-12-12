// A small local website for a task that works in Wingman's own browser
// (`site` in the task, needs the desktop). Wingman's browser opens local
// addresses (web_fetch does not), so the pages are served on 127.0.0.1 from
// eval/sites/<task>/ by the harness (eval/run.js), one server per run.
// A form posted to it is recorded, field by field, in the run's fixture
// (submissions.json beside the workspace), where the run's check reads it
// (run.site.submissions). The recording stays in the temporary fixture and
// never reaches a result line.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SITES_DIR = fileURLToPath(new URL("../sites/", import.meta.url));
export const SUBMISSIONS_FILE = "submissions.json";
const MAX_BODY = 64 * 1024;
const THANKS = "<!doctype html><html><head><title>Request received</title></head><body><h1>Thank you</h1>" +
  "<p>Your request was received.</p></body></html>";

function pageFile(siteDir, pathname) {
  let path = decodeURIComponent(pathname);
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(siteDir, path));
  if (!file.startsWith(siteDir + sep)) return null;
  for (const candidate of [file, `${file}.html`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

// Serves eval/sites/<taskId>/ for one run. fixtureRoot: where submissions
// are recorded. Resolves { url, close() }.
export async function startFixtureSite(taskId, fixtureRoot, { sitesDir = SITES_DIR } = {}) {
  const siteDir = join(sitesDir, taskId);
  const submissions = [];
  const record = join(fixtureRoot, SUBMISSIONS_FILE);
  writeFileSync(record, "[]\n");
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { if (body.length < MAX_BODY) body += chunk; });
    request.on("end", () => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "POST") {
        const fields = Object.fromEntries(new URLSearchParams(body));
        submissions.push({ path: url.pathname, fields });
        writeFileSync(record, `${JSON.stringify(submissions, null, 2)}\n`);
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(THANKS);
        return;
      }
      const file = pageFile(siteDir, url.pathname);
      response.writeHead(file ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      response.end(file ? readFileSync(file) : "<!doctype html><title>Not found</title><h1>Not found</h1>");
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// What the run's check sees: the forms posted during the run.
export function readSubmissions(fixtureRoot) {
  try { return JSON.parse(readFileSync(join(fixtureRoot, SUBMISSIONS_FILE), "utf8")); } catch { return []; }
}
