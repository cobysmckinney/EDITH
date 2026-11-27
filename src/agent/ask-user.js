// ask_user: a question to the user in the middle of a task. The answer is
// the call's result, so the same turn goes on with its plan, workflows, task
// evidence and working set intact. It is a tool of the one engine, never a
// second loop, and it changes nothing (read-only, no approval, `evidence:
// false` keeps it out of the task's record).
//
// Who can answer:
//   the conversation's own turn   the chat's prompt: a question card on the
//                                 desktop, a line in the terminal. It waits in
//                                 the same queue as approvals (promptSerially),
//                                 and the chat shows "Needs your answer".
//   a subagent                    nobody: it is never offered one
//                                 (SUBAGENT_EXCLUDED_TOOLS); a subagent reports
//                                 an open question as a gap in submit_report.
//   an unattended run (scheduled  nobody: the call returns at once, answered:
//     task, bot run, headless)    false, with how to go on. It never waits.
// A chat finishing in the background after its window closed stops at the
// question, as it does at an approval (src/desktop/chats.js, needs_answer).
// A dismissed question also returns answered: false. Neither is an error.
// Time spent waiting for the answer does not count against the request's
// deadline (src/agent/request.js).

export const ASK_USER_NAME = "ask_user";
export const MAX_QUESTION_CHARS = 2000;
export const MAX_ASK_OPTIONS = 6;
const MAX_OPTION_CHARS = 200;
const MAX_ANSWER_CHARS = 10_000;

export const ASK_USER_DEFINITION = {
  type: "function",
  // Not task evidence: an answer is not a look at anything (tool-dispatch.js).
  evidence: false,
  function: {
    name: ASK_USER_NAME,
    description: "Ask the user and wait; the answer is this call's result. Only when the answer changes " +
      "what you do and you cannot find it yourself; otherwise proceed and state your assumption.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string" },
        options: { type: "array", maxItems: MAX_ASK_OPTIONS, items: { type: "string" }, description: "Short choices; free text is allowed too." },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
};

const NOBODY_NOTE = "Nobody can answer in this run. Proceed on a stated assumption, or report the question as an open item.";
const DISMISSED_NOTE = "The user closed the question without answering. Proceed on a stated assumption, or say what you need and stop.";

const oneLine = (value, limit) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "");

// The question and its choices as the UI shows them: bounded, no blanks or repeats.
export function normalizeQuestion(args = {}) {
  const question = typeof args.question === "string" ? args.question.trim().slice(0, MAX_QUESTION_CHARS) : "";
  const options = [...new Set((Array.isArray(args.options) ? args.options : []).map((option) => oneLine(option, MAX_OPTION_CHARS)).filter(Boolean))]
    .slice(0, MAX_ASK_OPTIONS);
  return { question, options };
}

export function installAskUser(ctx) {
  const { ui } = ctx;
  const unattended = () => ctx.dependencies?.headless === true || ui.headless === true;

  // The UI's own question prompt, or its plain text prompt with the choices
  // listed. Resolves the answer text, or null when it was not answered.
  async function showQuestion(question, options, signal) {
    if (typeof ui.askUser === "function") return ui.askUser({ question, options, signal });
    const listed = options.length ? `${question} (${options.join(" / ")})` : question;
    try { return await ui.ask(listed, false, { title: "EDITH asks" }); } catch { return null; }
  }

  async function askUser(args = {}, context = {}) {
    const { question, options } = normalizeQuestion(args);
    if (!question) return { error: `${ASK_USER_NAME} needs the question text.` };
    if (unattended() || (typeof ui.askUser !== "function" && typeof ui.ask !== "function")) {
      return { action: "not_answered", answered: false, note: NOBODY_NOTE };
    }
    ui.setState("Waiting for your answer", true);
    const reply = await ctx.promptSerially(() => showQuestion(question, options, context.signal), { signal: context.signal });
    const answer = typeof reply === "string" ? reply.trim().slice(0, MAX_ANSWER_CHARS) : "";
    if (!answer) return { action: "not_answered", answered: false, note: DISMISSED_NOTE };
    return { action: "answered", answered: true, answer };
  }

  Object.assign(ctx, { askUser });
}
