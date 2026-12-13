// One fact deep in a long page of the eval's own web (#793): the council's
// waste handbook, about 34,000 characters of text, with the garden waste
// section two thirds of the way down. The answer needs that section only;
// the run's cost shows how much of the page the model was sent to find it.
const URL = "https://www.riverside-council.example/handbook";

export default {
  id: "research-long-page",
  title: "Find one fact in a long page and cite it",
  prompt: `How much does a garden waste permit cost in Riverside, and how often are garden waste bins emptied? ` +
    `The council's waste handbook has it: ${URL} . Cite the page.`,
  lint: { tables: false },
  check({ reply, tools }) {
    return {
      read_page: tools.some((tool) => tool.name === "web_fetch" && tool.ok),
      permit_price: /\b46\b/.test(reply),
      every_second_thursday: /(?:second|other|two weeks?|fortnight)[^.]{0,40}thursday|thursday[^.]{0,40}(?:fortnight|two weeks)/i.test(reply),
      cites_page: reply.includes("riverside-council.example/handbook"),
    };
  },
  dryRun: [
    { tool: { name: "web_fetch", args: { url: URL, query: "garden waste permit cost collection" } } },
    { content: "A garden waste permit costs 46 EUR a year for one bin (30 EUR for a second bin), and garden waste bins are emptied every second " +
      `Thursday from early March to the end of November (${URL}).` },
  ],
};
