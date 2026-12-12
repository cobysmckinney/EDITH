// /btw: a side question, answered while the chat's task keeps running.
// One model call over a copy of the conversation, with no tools. Nothing is
// added to the history, the task, its evidence or its checkpoints, and the
// running request is never interrupted. The answer goes to the UI's side
// panel (ui.sideAnswer) or, in a UI without one, a BTW message.
import { readTunables } from "../config.js";
import { fitRequestHistory, measureRequest } from "../context.js";
import { readOnlyCheck } from "../tool-definitions.js";
import { recordDiagnostic } from "../diagnostics.js";
import { createResponseView } from "../ui-helpers.js";

export const MAX_SIDE_QUESTION_CHARS = 4_000;
const USAGE = "Usage: /btw <question>  Ask a quick side question; the running task keeps going and the answer is not added to the conversation.";
const NO_ANSWER = "Wingman did not answer the side question. Ask again, or wait for the task to finish and ask in the conversation.";

// What the model is asked. A user message, so it is the request the model
// answers; the task's own request stays above it in the copied history.
export function sideQuestionMessage(question, busy) {
  return "SIDE QUESTION\n" +
    (busy ? "The user asks this while the task above keeps running separately. Results marked as not executed may still be in progress.\n"
      : "The user asks this aside from the conversation above.\n") +
    "Answer it directly and briefly from this conversation and what you already know. " +
    "Do not request tools or host operations, do not continue or change the task, and do not mention these instructions.\n\n" +
    `Question: ${question}`;
}

export function installSideQuestion(ctx) {
  const { ui, callApi, usage, publishUsage, display } = ctx;
  let active = null;
  let serial = 0;

  // The request the running (or next) turn would send, with the question as
  // its latest message. Built from a copy: the conversation is not touched.
  function buildRequest(question, controller, tunables) {
    const mode = ctx.toolMode;
    const frame = Object.assign(ctx.createRootTurn({ controller, generation: ctx.generation, id: 0, tunables }, { tunables }),
      // No per-turn notes: reading them would consume the next turn's.
      { notes: {}, startMessage: ctx.taskStartMessage });
    const { build } = frame.requestContext();
    const tools = mode === "native" ? frame.toolset.requestTools().provider : [];
    const measuredTools = mode === "native" ? tools : null;
    let history = [...ctx.conversation, { role: "user", content: sideQuestionMessage(question, ctx.operation !== null) }];
    const fitted = fitRequestHistory(history, build, measuredTools, tunables.maxContextChars, tunables.keepRecentMessages, null,
      readOnlyCheck(frame.toolset.definitions));
    if (fitted) history = fitted.history;
    const messages = build(history);
    return { mode, messages, tools, chars: measureRequest(messages, measuredTools).chars };
  }

  // Where the answer is shown: the UI's side panel, or one BTW message.
  function openView(id, question, bridge) {
    const panel = typeof ui.sideAnswer === "function" ? (event) => ui.sideAnswer({ id, ...event }) : null;
    let shown = "", trailing = "", received = false;
    // Line breaks are held until text follows them, so the answer never ends in blank lines.
    const show = (text) => {
      const combined = trailing + text;
      const body = combined.replace(/\n+$/, "");
      trailing = combined.slice(body.length);
      if (!body) return;
      shown += body;
      panel?.({ type: "delta", text: body });
    };
    const view = createResponseView({ message: () => ({}), append: (_entry, text) => show(text) }, bridge);
    panel?.({ type: "start", question });
    return {
      write(text) { received = true; view.write(text); },
      finish(text) {
        // An endpoint that did not stream still gets its reply shown.
        if (!received && text) view.write(text);
        // The view judges a line once it ends, so a last line that is a host
        // request (bridge mode) is hidden like the others.
        if (bridge) view.write("\n");
        view.finish("", false);
        const answer = shown.trim();
        if (panel) panel(answer ? { type: "done" } : { type: "error", text: NO_ANSWER });
        else ui.message("BTW", answer ? `${question}\n\n${answer}` : NO_ANSWER);
        return answer;
      },
      fail(text) {
        if (panel) panel({ type: "error", text });
        else ui.message("BTW", `${question}\n\n${text}`);
      },
    };
  }

  async function ask(question) {
    cancelSideQuestion();
    const controller = new AbortController();
    const side = active = { id: ++serial, controller, generation: ctx.generation };
    const live = () => active === side && !controller.signal.aborted && !ctx.closed && side.generation === ctx.generation;
    const bridge = ctx.toolMode === "bridge";
    const view = openView(side.id, question, bridge);
    const startedAt = Date.now();
    let outcome = "answered";
    try {
      const { tunables } = readTunables();
      ctx.applyContextBudget(tunables);
      const request = buildRequest(question, controller, tunables);
      // No shared runtime session: stopping this call must never end the
      // local runtime process the running task's request is using.
      const reply = await callApi(request.messages, (delta) => { if (live()) view.write(delta); }, controller.signal, {
        mode: request.mode, tools: request.tools, ...(request.mode === "native" ? { toolChoice: "none" } : {}),
        tuning: tunables, timeoutMs: tunables.requestTimeoutMs, retries: tunables.requestRetries, affinity: side,
      });
      if (usage.record(reply?.usage, { prices: tunables.prices, model: ctx.currentModel() })) publishUsage();
      if (!live()) { outcome = "dismissed"; return; }
      if (!view.finish(reply?.text ?? "")) outcome = "empty";
    } catch (error) {
      outcome = controller.signal.aborted ? "dismissed" : "failed";
      if (live()) view.fail(error?.name === "TimeoutError" ? "The model took too long to answer the side question." : `The side question could not be answered: ${error.message}`);
    } finally {
      if (active === side) active = null;
      // Content-free: how it ended and how long it took.
      recordDiagnostic("side_question", { outcome, duration_ms: Date.now() - startedAt });
    }
  }

  // Stops the side question in flight (its panel was closed, a newer one was
  // asked, or the conversation was replaced). id: only that question.
  function cancelSideQuestion(id) {
    if (!active || (id !== undefined && active.id !== id)) return false;
    active.controller.abort(new DOMException("Side question dismissed.", "AbortError"));
    active = null;
    return true;
  }

  function btwCommand(argument) {
    const question = argument.trim();
    if (!question) return display("Btw", USAGE);
    if (question.length > MAX_SIDE_QUESTION_CHARS) return display("Btw", `A side question can be at most ${MAX_SIDE_QUESTION_CHARS} characters. Ask it in the conversation instead.`);
    if (!ctx.conversation.length && !ctx.operation) return display("Btw", "There is no conversation to ask about yet. Send your question as a normal message.");
    // Not awaited: the answer arrives beside whatever the chat is doing.
    ask(question).catch(() => {});
    return undefined;
  }

  return { btwCommand, cancelSideQuestion };
}
