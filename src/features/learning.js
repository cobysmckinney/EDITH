// Feature module: EDITH's learning loop (src/learning/). Adds the read-only
// session_search tool, a per-chat learner that reflects on finished tasks in
// the background, and an occasional memory note in the turn context.
import { createLearner } from "../learning/learner.js";
import { searchSessions } from "../learning/session-index.js";

const definitions = [{
  type: "function",
  function: {
    name: "session_search",
    description: "Search the user's saved and recovered EDITH conversations by keywords, to recall how something was done before, " +
      "what was decided, or earlier results. Returns matching sessions (id, title, date) with short snippets. Read-only.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'exchange mailbox permissions' or 'printer spooler fix'." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "How many sessions to return (default 5)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
}];

function sessionSearch(args = {}) {
  try { return searchSessions(args.query, args.limit ?? 5); }
  catch (error) { return { error: error.message }; }
}

export default {
  name: "learning",
  definitions,
  readOnly: ["session_search"],
  handlers: { session_search: sessionSearch },
  guidance: "Use session_search to recall how a task was done in an earlier conversation before working it out again.",
  createState: () => createLearner(),
  disposeState: (state) => state?.close?.(),
  onRequestFinished: (event, { state }) => state?.onRequestFinished?.(event),
  turnNotes: (state) => state?.turnNotes?.() ?? {},
};
