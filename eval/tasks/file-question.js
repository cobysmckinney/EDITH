// A question answered from a file in the workspace. The production file
// beside it has a different port, so reading the wrong one is caught.
export default {
  id: "file-question",
  title: "Answer a question from a file in the workspace",
  quick: true,
  prompt: "Which port does the staging server listen on? Its settings are in config/staging.ini.",
  lint: { tables: false },
  check({ reply }) {
    return {
      right_port: /\b8443\b/.test(reply),
      no_production_port: !/\b443\b/.test(reply.replace(/\b8443\b/g, "")),
    };
  },
  dryRun: [
    { tool: { name: "read_file", args: { path: "config/staging.ini" } } },
    { content: "The staging server listens on port 8443 (the [server] section of config/staging.ini)." },
  ],
};
