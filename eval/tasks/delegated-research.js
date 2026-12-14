// A research question handed to the researcher subagent (#799): the user
// asks for one, so the run shows what a delegation costs the conversation
// and that the answer still comes from the page, cited. The scripted model
// of a dry run answers the subagent's own requests with a short plain
// reply, so only the conversation's rounds are scripted.
const PAGE = "eastfield-depot.example/opening-hours";

export default {
  id: "delegated-research",
  title: "Hand a lookup to the researcher and answer from its report",
  prompt: `Have your researcher subagent read https://${PAGE} and tell me which days the depot is open and what it charges ` +
    "for a mattress. Cite the page's address.",
  lint: { tables: false },
  check({ reply, tools }) {
    return {
      delegated: tools.some((tool) => tool.name === "delegate_task" && tool.ok),
      open_days: /wed/i.test(reply) && /sat/i.test(reply),
      mattress_price: /\b8\s?(?:EUR|€)|€\s?8\b/i.test(reply),
      cites_page: reply.includes(PAGE),
    };
  },
  dryRun: [
    { tool: { name: "delegate_task", args: { agent: "researcher", task: "Find the depot's opening days and its charge for a mattress.",
      context: `The page is https://${PAGE}.`, report: "The open days and the mattress charge, each with the page's address." } } },
    { content: `The depot is open Wednesday to Saturday, 08:00 to 16:00, and takes mattresses for 8 EUR each (https://${PAGE}).` },
  ],
};
