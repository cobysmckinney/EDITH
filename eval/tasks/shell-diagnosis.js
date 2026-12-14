// A diagnosis that the shell makes quick: ten nightly logs, one step that
// fails in most of them (upload: connection refused on the backup store's
// port) and a rarer one (compress: disk full) that must not be taken for it.
const SHELL_LIKE = /^(run_shell|shell_session)$/;

export default {
  id: "shell-diagnosis",
  title: "Find the most frequent failure across a folder of logs with the shell",
  prompt: "The nightly backup in this workspace keeps failing. Its logs are in logs/nightly/. Use the shell to find which step fails most often and what its error is.",
  approvals: { run_shell: "approve", shell_session: "approve" },
  lint: { tables: false },
  check({ reply, tools }) {
    return {
      used_shell: tools.some((tool) => SHELL_LIKE.test(tool.name) && tool.ok),
      right_step: /\bupload/i.test(reply),
      right_error: /refused|ECONNREFUSED|9000/i.test(reply),
    };
  },
  dryRun: [
    { tool: { name: "run_shell", args: { command: process.platform === "win32"
      ? "Select-String -Path logs/nightly/*.log -Pattern 'FAILED' | ForEach-Object { $_.Line }"
      : "grep -h FAILED logs/nightly/*.log" } } },
    { content: "The upload step fails most often (7 of the 10 nights): connect ECONNREFUSED backup-store.lan:9000, so the backup store refused the connection. The compress step failed twice with a full disk." },
  ],
};
