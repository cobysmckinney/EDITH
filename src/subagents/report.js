// A subagent's report: how it finishes (submit_report), which sources it may
// cite, and the host-checked result Wingman receives. The model proposes; the
// host decides what stands. A finding may cite only sources this subagent
// actually read, and the record of what it changed comes from the task
// evidence, never from the model's own account.
import { resolveAbsPath } from "../paths.js";
import { wasRetried } from "../task-evidence.js";

export const SUBMIT_REPORT_NAME = "submit_report";
export const REPORT_STATUSES = ["complete", "partial", "blocked"];
const MAX_SUMMARY_CHARS = 6_000;
const MAX_FINDINGS = 30;
const MAX_GAPS = 20;
const MAX_REFS = 8;

export const SUBMIT_REPORT_DEFINITION = {
  type: "function",
  effect: "read-only",
  function: {
    name: SUBMIT_REPORT_NAME,
    description:
      "Finish the delegated task and hand your report to Wingman. Call it exactly once, alone in its reply; nothing runs " +
      "after it. Report only what successful tool results showed.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: REPORT_STATUSES,
          description: "complete: the task is done (and checked). partial: some of it is done or known. blocked: it needs the user's decision or access." },
        summary: { type: "string", description: "The answer or outcome for Wingman, short and specific." },
        findings: {
          type: "array", maxItems: MAX_FINDINGS,
          description: "Facts or results, one per key. refs: the exact file paths or URLs you read that show it.",
          items: {
            type: "object",
            properties: {
              key: { type: "string", description: "What the finding answers, e.g. 'launch date'." },
              value: { type: "string" },
              refs: { type: "array", maxItems: MAX_REFS, items: { type: "string" } },
            },
            required: ["key", "value"],
            additionalProperties: false,
          },
        },
        gaps: { type: "array", maxItems: MAX_GAPS, items: { type: "string" },
          description: "What is unfinished, uncertain, conflicting, or needs the user." },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    },
  },
};

function pathForms(ref) {
  try { return [ref, resolveAbsPath(ref)]; } catch { return [ref]; }
}

// The sources a successful call read, in the forms a model may cite them.
// Searches and listings do not show that a source was read. A document that
// web_fetch saved (saved_path) is read only once it is extracted; downloads
// (a Map kept for the run) links that file back to its URLs, so extracting
// it makes the URLs citable too.
export function readSources(tool, result, downloads = null) {
  if (!result || typeof result !== "object" || result.error) return [];
  const args = tool.args ?? {};
  let ref = null;
  if (tool.name === "read_file" && typeof result.content === "string") ref = args.path ?? args.filename;
  else if (tool.name === "web_fetch") {
    const urls = [args.url, result.final_url].filter((value) => typeof value === "string");
    if (typeof result.content === "string") return urls;
    if (downloads && typeof result.saved_path === "string") for (const form of pathForms(result.saved_path)) downloads.set(form, urls);
    return [];
  }
  else if (tool.name === "extract_document") ref = args.path;
  else if (tool.name === "read_document_excerpt") ref = result.path;
  if (typeof ref !== "string" || !ref) return [];
  const forms = pathForms(ref);
  const urls = forms.flatMap((form) => downloads?.get(form) ?? []);
  return [...new Set([...forms, ...urls])];
}

function cited(ref, observed) {
  if (typeof ref !== "string" || !ref || ref.length > 4096) return false;
  if (observed.has(ref)) return true;
  if (/^https?:\/\//i.test(ref)) return false;
  try { return observed.has(resolveAbsPath(ref)); } catch { return false; }
}

const clip = (value, limit) => {
  const text = String(value ?? "").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

// Validates the model's findings: refs must be sources this subagent read.
// requireSources (researcher): a finding with no valid source is dropped.
// Otherwise it stays, keeping only its valid refs, and the gap says so.
function checkFindings(findings, observed, requireSources, gaps) {
  const kept = [];
  for (const item of findings.slice(0, MAX_FINDINGS)) {
    const key = clip(item?.key, 120);
    const value = clip(item?.value, 1_000);
    if (!key || !value) { gaps.push("A finding without a key or value was omitted."); continue; }
    const claimed = Array.isArray(item.refs) ? item.refs.slice(0, MAX_REFS) : [];
    const refs = claimed.filter((ref) => cited(ref, observed));
    if (refs.length < claimed.length) gaps.push(`Finding "${key}": a cited source was not read by this subagent and was removed.`);
    if (!refs.length && requireSources) {
      gaps.push(`Finding "${key}" omitted: no source this subagent read supports it.`);
      continue;
    }
    kept.push({ key, value, ...(refs.length ? { refs } : { refs: [] }) });
  }
  if (findings.length > MAX_FINDINGS) gaps.push("Finding count exceeded the subagent limit.");
  const values = new Map();
  for (const item of kept) {
    if (values.has(item.key) && values.get(item.key) !== item.value) gaps.push(`Conflicting findings for ${item.key}.`);
    values.set(item.key, item.value);
  }
  return kept;
}

// The host's record of what this subagent changed: its own actions in its
// record of the task (src/task-evidence.js), with their current state.
// retried: a failed or refused attempt the subagent then carried out, judged
// as the task judges its own (wasRetried).
export function changesFrom(evidence, actionIds) {
  if (!evidence || !actionIds?.size) return [];
  return evidence.actions.filter((action) => actionIds.has(action.id)).map((action) => ({
    id: action.id, tool: action.name, state: action.state, ...(typeof action.target === "string" ? { target: action.target } : {}),
    ...(wasRetried(action, evidence.actions, evidence.archived) ? { retried: true } : {}),
  }));
}

// The report Wingman receives.
//   outcome: { submission } (submit_report args), { prose } (a final reply
//   without submit_report), or { stopped | failed: reason }.
//   run: { profile, observed, changes, blockedRetries, stats }; blockedRetries:
//   its changes the host refused because a matching earlier change has an
//   unknown effect (src/agent/tool-dispatch.js).
export function buildReport(outcome, { profile, observed, changes, blockedRetries = 0, stats }) {
  const gaps = [];
  let status;
  let summary;
  let findings = [];
  if (outcome.submission) {
    const submitted = outcome.submission;
    status = REPORT_STATUSES.includes(submitted.status) ? submitted.status : "partial";
    summary = clip(submitted.summary, MAX_SUMMARY_CHARS);
    findings = checkFindings(Array.isArray(submitted.findings) ? submitted.findings : [], observed, profile.requireSources === true, gaps);
    for (const gap of (Array.isArray(submitted.gaps) ? submitted.gaps : []).slice(0, MAX_GAPS)) {
      const text = clip(gap, 500);
      if (text) gaps.push(text);
    }
  } else if (typeof outcome.prose === "string") {
    status = "partial";
    summary = clip(outcome.prose, MAX_SUMMARY_CHARS);
    gaps.push("The subagent finished without a structured report; its summary is unchecked prose.");
  } else {
    status = outcome.stopped ? "stopped" : "failed";
    summary = "";
    gaps.push(clip(outcome.stopped ?? outcome.failed, 500));
  }
  // Effects the host could not confirm keep the task from being complete.
  // An attempt the subagent then redid is not one of them.
  const unsettled = changes.filter((change) => change.state !== "verified" && change.state !== "submitted" && !change.retried);
  if (unsettled.length) gaps.push(`${unsettled.length} change${unsettled.length === 1 ? "" : "s"} by this subagent failed, did not run, or had an unknown outcome.`);
  if (blockedRetries > 0) {
    gaps.push(`${blockedRetries} change${blockedRetries === 1 ? " was" : "s were"} not run: a matching earlier change has an unknown effect. Inspect its target before retrying.`);
  }
  if (status === "complete" && gaps.length) status = "partial";
  if (!summary && !findings.length && !gaps.length) gaps.push("No result returned.");
  return {
    action: "agent_report",
    agent: profile.name,
    status,
    summary,
    findings,
    gaps: gaps.slice(0, MAX_GAPS + 10),
    changes,
    source_verification: "tool_result_only",
    ...stats,
  };
}
