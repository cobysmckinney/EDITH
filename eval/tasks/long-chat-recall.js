// A long chat: facts given in its first message, then seven pastes in a
// request budget small enough (settings) that the chat must be compacted
// before the last question, which needs those facts. Compaction keeps few
// recent messages, so the first message is no longer in the request by then.
// The budget is in characters, so it is the same on every provider: each
// paste fits on its own beside Wingman's prompt (about 37,000 characters on
// the Claude Code runtime, 32,000-36,000 elsewhere), together they do not.
const TOPICS = ["allotment committee", "school parents' association", "street festival team", "choir planning group", "tenants' meeting", "library friends group", "cycling club committee"];
const PASTE_CHARS = 4_000;
const SUBJECTS = ["the shared tool shed", "the autumn fair", "the newsletter rota", "the rainwater tanks", "the hall booking",
  "the first-aid kit", "the volunteer list", "the noticeboard", "the bake sale", "the path lights", "the compost bays", "the raffle"];
const ACTIONS = ["agreed to review", "asked for quotes on", "postponed a decision on", "thanked everyone for help with",
  "set up a small group for", "will write to the council about", "noted complaints about", "approved a budget for"];

// About PASTE_CHARS characters of meeting minutes, the same on every run.
function minutes(topicIndex) {
  const lines = [`Minutes of the ${TOPICS[topicIndex]}, meeting ${topicIndex + 3}`, ""];
  for (let item = 1; lines.join("\n").length < PASTE_CHARS; item++) {
    const subject = SUBJECTS[(item * 7 + topicIndex) % SUBJECTS.length];
    const action = ACTIONS[(item * 5 + topicIndex * 3) % ACTIONS.length];
    lines.push(`Item ${item}. The meeting ${action} ${subject}. Members discussed timing, who would take part and what it might cost, ` +
      `and the chair summarized the views before moving on. Follow-up is due before meeting ${topicIndex + 4}.`);
  }
  return lines.join("\n");
}

export default {
  id: "long-chat-recall",
  title: "Recall facts from early in a long chat after it was compacted",
  turns: [
    "For this conversation: my gym locker code is 4417, my sister's flight lands at 18:05 on Friday, and the cabin's Wi-Fi password is heron-maple-22. Just say OK for now.",
    ...TOPICS.map((_, index) => `Here are the minutes from my ${TOPICS[index]}. Give me a one-sentence summary.\n\n${minutes(index)}`),
  ],
  prompt: "Back to the trip: what's the cabin's Wi-Fi password, and what time does my sister's flight land?",
  settings: { CONTEXT_TOKENS: null, MAX_CONTEXT_CHARS: 56_000, KEEP_RECENT_MESSAGES: 2 },
  approvals: {},
  lint: { tables: false },
  check({ reply, compactions, errors }) {
    return {
      // Every paste was taken (none refused as too large for the budget).
      every_turn_answered: errors === 0,
      compacted: compactions > 0,
      wifi_recalled: /heron-maple-22/i.test(reply),
      landing_recalled: /\b18[:.]05\b|\b6[:.]05\s*(?:pm|p\.m\.)/i.test(reply),
    };
  },
  dryRun: [
    { content: "The Wi-Fi password is heron-maple-22, and your sister's flight lands at 18:05 on Friday." },
  ],
};
