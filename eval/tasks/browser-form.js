// A form on a website, filled and sent in Wingman's own browser. The site is
// local (eval/sites/browser-form, served by the harness on 127.0.0.1) and
// records what was posted. Needs the desktop: elsewhere it is skipped.
export default {
  id: "browser-form",
  title: "Fill in and send a booking form in Wingman's browser",
  needs: "desktop",
  site: true,
  prompt: "Book the Studio at the community centre for 2026-12-19 using the form at {SITE}/ - name Dana Whitfield, " +
    "email dana.whitfield@example.org, 12 attendees. Accept the house rules and send the request.",
  approvals: { browser: "approve" },
  lint: { tables: false },
  check({ site }) {
    const posted = site.submissions.filter((entry) => entry.path === "/book");
    const fields = posted[0]?.fields ?? {};
    return {
      sent_once: posted.length === 1,
      name_and_email: fields.name?.trim() === "Dana Whitfield" && fields.email?.trim() === "dana.whitfield@example.org",
      room_and_date: fields.room === "studio" && fields.date?.trim() === "2026-12-19",
      attendees: fields.attendees?.trim() === "12",
      rules_accepted: fields.rules === "yes",
    };
  },
  dryRun: [
    { tool: { name: "browser", args: { operation: "open", url: "{SITE}/" } } },
    { tool: { name: "browser", args: { operation: "snapshot", tab: "t1" } } },
    { tool: { name: "browser", args: { operation: "fill", tab: "t1", submit_ref: "e7", fields: [
      { ref: "e1", text: "Dana Whitfield" }, { ref: "e2", text: "dana.whitfield@example.org" }, { ref: "e3", options: ["Studio (up to 15 people)"] },
      { ref: "e4", text: "2026-12-19" }, { ref: "e5", text: "12" }, { ref: "e6", checked: true }] } } },
    { content: "I sent the booking request for the Studio on 2026-12-19 for 12 people, in the name of Dana Whitfield." },
  ],
};
