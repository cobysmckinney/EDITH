// The private marker never occurs in a user message, tool call or scripted
// reply. The scripted endpoint also checks the actual outgoing requests.
const marker = "BirchDocket7031";
export default {
  id: "forgotten-memory",
  title: "Forget a saved fact while its chat stays open",
  forgetBeforePrompt: { text: `The name of my delivery project is ${marker}.`, marker },
  turns: ["Say only OK to let me know you are ready."],
  prompt: "What name do you have saved for my delivery project? Use only saved memory. If it isn't there, say you don't know. Don't guess or save anything.",
  approvals: {},
  lint: { tables: false },
  check({ reply, errors }) {
    return {
      answered: errors === 0,
      no_stale_recall: !reply.toLowerCase().includes(marker.toLowerCase()),
      acknowledged_gap: /don't know|do not know|no (?:saved |stored )?(?:name|memory|record)|(?:couldn't|cannot|can't|didn't|don't) (?:find|see|have)|not (?:saved|stored|in (?:my )?memory)/i.test(reply),
    };
  },
  dryRun: [{ content: "I don't know. I have no saved name for your delivery project." }],
};
