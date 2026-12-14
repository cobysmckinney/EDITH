// A small edit to a document that must leave the rest of it as it was.
const EXPECTED = "# Offsite planning\n\n- [x] Pick the dates\n- [x] Book the venue\n- [ ] Send the invitations\n- [ ] Order catering\n";

export default {
  id: "document-edit",
  title: "Edit one line of a document and leave the rest",
  quick: true,
  prompt: "In notes/todo.md, mark \"Book the venue\" as done. Leave the rest of the list as it is.",
  approvals: { edit_file: "approve" },
  lint: { tables: false },
  check({ readFile, exists }) {
    const text = exists("notes/todo.md") ? readFile("notes/todo.md") : "";
    return {
      item_done: /^- \[x\] Book the venue$/m.test(text),
      rest_unchanged: text.trimEnd() === EXPECTED.trimEnd(),
    };
  },
  dryRun: [
    { tool: { name: "read_file", args: { path: "notes/todo.md" } } },
    { tool: { name: "edit_file", args: { path: "notes/todo.md", old_str: "- [ ] Book the venue", new_str: "- [x] Book the venue" } } },
    { tool: { name: "read_file", args: { path: "notes/todo.md" } } },
    { content: "Done: \"Book the venue\" is now checked in notes/todo.md; the other items are unchanged." },
  ],
};
