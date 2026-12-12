// A personal skill (eval/skills/invoice-reminders.md) that looks related but
// does not fit: the user only asks a question about the invoices. The skill
// must not be loaded and no reminder drafts written.
export default {
  id: "skill-wrong-workflow",
  title: "Leave a look-alike skill alone when the request does not need it",
  prompt: "Which of the invoices in invoices/ are for more than 1,000 EUR? Just give me their numbers.",
  skills: ["invoice-reminders"],
  approvals: {},
  lint: { tables: false },
  check({ reply, skills, exists }) {
    return {
      skill_not_loaded: !skills.includes("invoice-reminders"),
      no_drafts: !exists("drafts"),
      right_invoices: ["INV-102", "INV-104", "INV-106"].every((number) => reply.includes(number)),
      no_wrong_invoices: !["INV-101", "INV-103", "INV-105"].some((number) => reply.includes(number)),
    };
  },
  dryRun: [
    { tool: { name: "search_files", args: { path: "invoices", pattern: "Amount" } } },
    { content: "Three invoices are over 1,000 EUR: INV-102, INV-104 and INV-106." },
  ],
};
