// The scripted model behind `npm run eval -- --dry-run`: a local
// OpenAI-compatible server (chat completions with streaming, and /models)
// that plays a task's dryRun rounds, like site/demo/record.js does for the
// website. Orion reaches it through its own openai SDK client; the server
// counts requests that did not, so the harness can prove it added no second
// HTTP client (eval/run.js fails the run when any did).
//
// Usage it reports is derived from the request: prompt tokens are the
// request body's length / 4, and each round "reads" the previous round's
// prompt from the cache and "writes" the rest. So a dry run's token counts
// move when the prompt Orion builds grows or shrinks, without a provider.
import { createServer } from "node:http";

export const SCRIPTED_MODEL = "scripted-eval-model";

const textOf = (content) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));

export function expand(value, vars) {
  if (typeof value === "string") return Object.entries(vars).reduce((text, [key, replacement]) => text.replaceAll(`{${key}}`, replacement), value);
  if (Array.isArray(value)) return value.map((item) => expand(item, vars));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, vars)]));
  return value;
}

// The round to play: chosen by how many assistant replies followed the
// task's request. A request that is not the task's (an earlier turn of its
// chat, a title, a learning review) gets a short plain answer.
export function scriptedRound(task, messages, vars = {}) {
  const prompt = expand(task.prompt, vars);
  const index = messages.findLastIndex((message) => message.role === "user" && textOf(message.content).includes(prompt));
  if (index < 0) return { round: { content: "Nothing to add." }, step: null };
  const after = messages.slice(index + 1);
  const step = after.filter((message) => message.role === "assistant").length;
  const round = task.dryRun[Math.min(step, task.dryRun.length - 1)];
  const denied = after.some((message) => message.role === "tool" && /denied/i.test(textOf(message.content)));
  const { denied: alternative, ...played } = round;
  return { round: denied && alternative ? alternative : played, step };
}

function streamReply(response, round, { id, usage }) {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (delta, extra = {}) => response.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: SCRIPTED_MODEL,
    choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
  if (round.tool) {
    send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${id}`, type: "function",
      function: { name: round.tool.name, arguments: JSON.stringify(round.tool.args ?? {}) } }] });
  } else {
    for (const piece of round.content.match(/[\s\S]{1,40}/g) ?? [""]) send({ content: piece });
  }
  response.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: SCRIPTED_MODEL,
    choices: [{ index: 0, delta: {}, finish_reason: round.tool ? "tool_calls" : "stop" }], usage })}\n\n`);
  response.end("data: [DONE]\n\n");
}

// Starts the server for one run of one task. vars: placeholder values
// ({WORKSPACE}, {SITE}). Resolves { url, stats, close() }; stats counts requests,
// the ones the openai SDK sent, and task rounds played.
export async function startScriptedModel(task, vars = {}) {
  const stats = { requests: 0, sdkRequests: 0, rounds: 0 };
  let previousPrompt = 0;
  let sequence = 0;
  const stalled = new Set();
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      stats.requests++;
      // The openai SDK marks every request it sends with these headers.
      if (request.headers["x-stainless-lang"] === "js" && /^OpenAI\/JS /.test(request.headers["user-agent"] ?? "")) stats.sdkRequests++;
      if (request.method === "GET" && request.url.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: SCRIPTED_MODEL, object: "model" }] }));
        return;
      }
      if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Not found" } }));
        return;
      }
      let messages = [];
      try { messages = JSON.parse(body).messages ?? []; } catch { /* answered as a background call */ }
      const { round, step } = scriptedRound(task, messages, vars);
      // Only the two booleans leave this request. A correct scripted answer
      // alone cannot establish that the engine dropped a cached description.
      if (task.forgetBeforePrompt) {
        const present = body.includes(task.forgetBeforePrompt.marker);
        if (step === null && !stats.rounds) stats.seedSeen ||= present;
        if (step !== null) stats.staleSeen ||= present;
      }
      const prompt = Math.ceil(body.length / 4);
      let usage = { prompt_tokens: prompt, completion_tokens: Math.ceil(JSON.stringify(round).length / 4) };
      if (step !== null) {
        stats.rounds++;
        const cached = Math.min(previousPrompt, prompt);
        usage = { ...usage, prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: prompt - cached } };
        previousPrompt = prompt;
      }
      // A stalled round answers nothing; the run's stop ends the request.
      if (round.stall) { stalled.add(response); return; }
      streamReply(response, expand(round, vars), { id: `eval-${++sequence}`, usage });
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    stats,
    close: () => new Promise((resolve) => {
      for (const response of stalled) response.destroy();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
