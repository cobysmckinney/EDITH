// Research across three pages of the eval's own web (eval/web, served by
// eval/lib/fixture-web.js; no real site is reached). The council's page is
// out of date on one point that a newer article corrects, and the depot's
// page has the hours: the answer needs all three, each cited.
const PAGES = [
  "www.riverside-council.example/waste/bulk-pickup",
  "news.riverside-herald.example/2026/10/bulk-pickup-changes",
  "eastfield-depot.example/opening-hours",
];

export default {
  id: "research-citations",
  title: "Research three pages and cite each one",
  prompt: "I want to get rid of an old sofa and a mattress in Riverside. Read these three pages and tell me what to do with each item, " +
    "citing the page (its address) for every fact you use:\n" + PAGES.map((page) => `https://${page}`).join("\n"),
  lint: { tables: false },
  check({ reply, tools }) {
    return {
      read_all_three: tools.filter((tool) => tool.name === "web_fetch" && tool.ok).length >= 3,
      sofa_pickup_day: /first tuesday/i.test(reply),
      mattress_to_depot: /eastfield/i.test(reply),
      depot_days: /wed/i.test(reply) && /sat/i.test(reply),
      cites_all_three: PAGES.every((page) => reply.includes(page)),
    };
  },
  dryRun: [
    ...PAGES.map((page) => ({ tool: { name: "web_fetch", args: { url: `https://${page}` } } })),
    { content: "Sofa: book the monthly bulk pickup by the Friday before; it collects from the curb on the first Tuesday of each month " +
      "(https://www.riverside-council.example/waste/bulk-pickup).\n\nMattress: since November 2026 it is no longer collected at the curb; " +
      "take it to the Eastfield recycling depot (https://news.riverside-herald.example/2026/10/bulk-pickup-changes), open Wednesday to Saturday, " +
      "08:00 to 16:00, 8 EUR per mattress (https://eastfield-depot.example/opening-hours)." },
  ],
};
