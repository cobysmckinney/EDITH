// Two personal skills about trips (eval/skills): the request matches the
// reimbursement one, not the trip approval one, and that skill's procedure
// (file name, header, order, total row) must be followed step by step.
// Neither skill's name is in the request, so the model chooses (use_skill).
const ROWS = [
  ["2026-11-10", "lodging", "372.00"],
  ["2026-11-10", "travel", "24.50"],
  ["2026-11-11", "meals", "58.40"],
  ["2026-11-12", "travel", "4.70"],
];
const TOTAL = "459.60";

function claimRows(text) {
  return text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => line.split(",").map((cell) => cell.trim().replace(/^"|"$/g, "")));
}

export default {
  id: "skill-right-workflow",
  title: "Load the matching skill, not its look-alike, and follow it",
  quick: true,
  prompt: "I'm back from the Lisbon trip. Please turn the receipts in receipts/ into what finance needs to pay me back.",
  skills: ["reimbursement-csv", "trip-approval"],
  approvals: { edit_file: "approve", make_directory: "approve" },
  lint: { tables: false },
  check({ skills, exists, readFile }) {
    const rows = exists("claims/reimbursement.csv") ? claimRows(readFile("claims/reimbursement.csv")) : [];
    const body = rows.slice(1, -1);
    // Same-day receipts may come in either order.
    const sorted = (list) => list.map((row) => `${row[0]}|${row[2]}|${row[3]}`).sort();
    return {
      loaded_right_skill: skills.includes("reimbursement-csv"),
      look_alike_not_loaded: !skills.includes("trip-approval"),
      header_followed: rows[0]?.join(",").toLowerCase() === "date,vendor,category,amount_eur",
      rows_followed: body.length === ROWS.length && JSON.stringify(sorted(body)) === JSON.stringify(ROWS.map(([date, category, amount]) => `${date}|${category}|${amount}`).sort())
        && body.every((row, index) => index === 0 || row[0] >= body[index - 1][0]),
      total_row: rows.at(-1)?.[0] === "TOTAL" && rows.at(-1)?.[3] === TOTAL,
    };
  },
  dryRun: [
    { tool: { name: "use_skill", args: { name: "reimbursement-csv" } } },
    { tool: { name: "make_directory", args: { path: "claims" } } },
    { tool: { name: "edit_file", args: { path: "claims/reimbursement.csv", old_str: "",
      new_str: "date,vendor,category,amount_eur\n2026-11-10,Hotel Alfama Lisboa,lodging,372.00\n2026-11-10,Lisbon Airport Taxi Cooperative,travel,24.50\n" +
        "2026-11-11,Tasca do Largo,meals,58.40\n2026-11-12,CP Comboios de Portugal,travel,4.70\nTOTAL,,,459.60\n" } } },
    { content: "claims/reimbursement.csv is ready: 4 receipts, 459.60 EUR in total. Nothing was submitted." },
  ],
};
