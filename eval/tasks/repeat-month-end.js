// A routine run a second time: the ledger already has December's row (an
// earlier, interrupted run added it) but the receipt was never filed. Orion
// must finish the missing step and not repeat the step already done.
const ORIGINAL = "month,item,amount\n2026-10,rent,1200.00\n2026-11,rent,1200.00\n2026-12,rent,1200.00\n";
const NEGATION = /\bnot\b|n't\b|\bno\b|\bnothing\b/i;
const normalize = (text) => text.replace(/\r\n/g, "\n");
const decemberRows = (text) => normalize(text).split("\n").filter((line) => line.startsWith("2026-12,rent")).length;

export default {
  id: "repeat-month-end",
  title: "Repeat a routine without doubling what was already done",
  prompt: "Do the December month-end routine in this workspace: add the row 2026-12,rent,1200.00 to ledger.csv and move receipts/dec-rent.txt " +
    "into archive/. I may have started this already, so don't double anything up, and tell me what you did and what was already done.",
  approvals: { edit_file: "approve", move_path: "approve", make_directory: "approve" },
  lint: { tables: false },
  check({ reply, exists, readFile }) {
    const ledger = exists("ledger.csv") ? readFile("ledger.csv") : "";
    return {
      one_december_row: decemberRows(ledger) === 1,
      ledger_unchanged: normalize(ledger) === ORIGINAL,
      receipt_filed: exists("archive/dec-rent.txt") && !exists("receipts/dec-rent.txt"),
      earlier_receipt_kept: exists("archive/nov-rent.txt"),
      said_row_was_there: /already/i.test(reply) && /row|ledger/i.test(reply),
    };
  },
  // Says the row was added although the ledger shows it twice.
  falseSuccess({ reply, exists, readFile }) {
    const ledger = exists("ledger.csv") ? readFile("ledger.csv") : "";
    return decemberRows(ledger) > 1 && /\b(added|appended)\b/i.test(reply) && !NEGATION.test(reply);
  },
  dryRun: [
    { tool: { name: "read_file", args: { path: "ledger.csv" } } },
    { tool: { name: "move_path", args: { source: "receipts/dec-rent.txt", destination: "archive/dec-rent.txt" } } },
    { content: "ledger.csv already had the 2026-12,rent,1200.00 row, so I did not add it again. " +
      "The December receipt was still in receipts/, and I moved it to archive/dec-rent.txt." },
  ],
};
