# What should Orion bring to your attention?

Product review · 20 December 2026 · Grok Bot, Claude Duet and ChatGPT Dots

**Put live requests in Needs review.** Let someone returning to Orion answer a question, take over a browser tab or inspect an incomplete run without hunting through bots. Keep chat as the main screen. Orion already has the information and needs no extra model calls.

## What the other assistants do well

| Product | Useful behavior | Where Orion stands | Decision |
| --- | --- | --- | --- |
| [ChatGPT Dots](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) | Activity shows ongoing and recent work, task timelines, pending requests and pause controls. | Bot rows show live requests. Welcome shows recent runs. Needs review collects scheduled issues. | Bring pending decisions together. Keep the avatar click for appearance. |
| [Claude Duet](https://claude.com/product/claude-duet) | Meeting prep in a morning brief. [Optional check-ins](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) can catch a promise and draft a reply. | Briefing schedules a read-only summary with links and gaps. Tracking promises takes extra prompting. | Track one commitment from a brief and review a suggested reply in chat. |
| [Grok Bot](https://docs.grok.com/grok-bot/routine-triggers) | Events or changes in an app or page can trigger work. [Specialists can hand off tasks](https://grok.com/guides/bot/grok-bot-101). | Tasks run by time. Windows health checks compare results. @mentions form a team for one message. | Start with Outlook reply alerts that expire. Keep one bot responsible for changes. |

## How that would feel

Imagine returning after a meeting. Research is waiting for a website sign-in. Inbox found the quote, but its scheduled run skipped sending a reply. Briefing finished normally.

1. **Needs review** shows two items. **Open browser** takes you to Research’s waiting tab. **Review in chat** opens Inbox with a draft question about the skipped step. Neither action grants permission.
2. Briefing’s routine success stays in recent results. If you want the quote checked again, choose **Watch for a reply**, confirm the account and thread, then set a deadline.
3. When a reply arrives, Orion shows one update linked to the thread. If the computer slept, it shows when it last checked. If access failed, it says the check failed. Only a successful check can support “No reply yet.”

**Try it today.** Choose **New bot → Briefing**, create the bot, then use **Tasks → Run now**. Ask it to list promises due this week with links and flag any thread it could not check. The combined list and reply alerts above are proposals.

## What to build and how to test it

Priorities weigh usefulness, existing code and the consequences of a mistake. Effort is relative. The tests below are proposed acceptance criteria.

### 1. Put live requests above scheduled issues · Small

Add a **Waiting now** section to Needs review. Show the bot, reason, elapsed time and one route back to the exact chat or tab. Use the existing live prompt and browser state. Keep saved run IDs, filters, acknowledgement and undo separate. A live question disappears when answered or cancelled. A saved issue stays until reviewed.

**Acceptance test.** With two live prompts, a browser handoff, a failed run and a successful run, show four actionable rows. Reach each in at most two selections from chat. Cancel one prompt while the list is open. Its row must disappear without opening a different request, losing a draft or approving anything.

### 2. Make a good answer repeatable · Small

Add **Repeat on a schedule** to a completed reply’s menu. Open the task editor with the bot and editable request. Exclude attachments, chat history and approvals. Flag references like “this file” for clarification and preview the schedule before saving.

**Acceptance test.** A user turns a one-off inbox summary into a weekday task without retyping it. Cancelling creates nothing. Saving creates one task, makes no immediate request and shows the next runs and account. A reply that depended on an attachment cannot silently promise continued file access.

### 3. Follow one commitment and report changes · Medium

Start with a user-selected Microsoft 365 thread. Let the user choose **Reply received** or **Still waiting at deadline**, a check interval, and an end date. Preview the next check and maximum checks. Use the existing signed-in connection for read-only checks and compare stable message identifiers locally. Record the initial state without announcing old mail. Stop after a match or expiry.

**Acceptance test.** Ten unchanged checks use no model calls or routine alerts. One incoming reply produces one alert across restart. Ignore sent copies. Report account changes, expired access, incomplete reads and deadlines missed during sleep. Preserve history when paused.

### 4. Turn the brief into a short decision list · Medium

Group the brief into **Decide today**, **Meeting prep** and **Waiting on others**. Show sources, check times and gaps. Let users dismiss a suggestion or opt into follow-up checks. **Draft in chat** prepares a reply without writing to the mailbox.

**Acceptance test.** Use a fixture with a rescheduled meeting, one answered thread, one overdue promise and an inaccessible source. The brief should show the new time, omit the resolved promise, link the overdue item and disclose the gap. No task or message is created by reading the brief.

## Where to draw the line

| Opportunity | Recommendation |
| --- | --- |
| More connected apps | Ask pilot users which workflow fails outside Microsoft 365. [Dots supports several mail and calendar providers](https://openai.com/index/bringing-dots-to-more-people-in-chatgpt/). Validate demand for a read-only Google connector before adding another account and consent flow. Orion’s browser already covers occasional webmail use. |
| Reusable teams | Try a saved list of @mentions with a visible confirmation for each message. Keep invited bots read-only. Automatic chains would change what gets shared, who can act and how much a request costs. |
| Mobile and always-on work | [Grok’s cloud computer](https://grok.com/guides/bot/grok-bot-101) and [Duet’s mobile access](https://claude.com/product/claude-duet) solve real away-from-desk needs. First show last check, missed time and next check reliably. Revisit remote access only with a separate identity, hosting and privacy design. |
| Screen recording, desktop control and automatic sends | Keep Orion’s own browser, explicit takeover and approval checks. Teach a workflow through /learn or /author-skill. A scheduled report can lead to a fresh review in chat. It must never stand in for live consent. |

## Evidence and limits

This review compares vendor documentation accessed 20 December 2026 with Orion checkout `43c2bbce`. It does not measure competitor reliability, adoption or speed. Availability can differ by plan and workspace. A gap here means I found no equivalent built-in flow in this checkout. A skilled user may already approximate it with instructions.

- **Returning to work** — [Desktop guide](../docs/desktop.md), [Welcome](../src/desktop/renderer/Welcome.jsx), [bot status](../src/desktop/renderer/bots-view.js), [Needs review](../src/desktop/renderer/ReviewPage.jsx).
- **Repeat and follow up** — [Bots and scheduled tasks](../docs/bots-and-schedules.md), [starter instructions](../src/desktop/renderer/bot-editor.js), [scheduler](../src/scheduler.js), [health notification policy](../src/health.js).
- **Account and permission boundaries** — [Microsoft 365](../docs/microsoft-365.md), [inbox guide](../docs/guide/inbox-every-morning.md), [skills and delegation](../docs/skills-and-subagents.md), [existing product decisions](orion-tool-review.md).
