# Microsoft 365

Wingman can work in your Microsoft 365 account through Microsoft Graph, reading and writing mail, calendar, contacts, To Do tasks and OneDrive files. The tools are the on-demand group "graph" (`graph_status`, `graph_sign_in`, `graph_sign_out`, `graph_request`) on every platform. Sign in under Settings, Accounts in the desktop app, or ask in any chat ("sign in to Microsoft 365"); then ask for the work, for example "what needs a reply in my inbox? Draft the replies."

Microsoft 365 is the one built-in service integration. Wingman has no MCP client: other services go through custom tools and Wingman's browser.

## Signing in

Settings, Accounts (desktop) has the Microsoft 365 connection: choose the cloud and Sign in, or "Sign in with a code instead"; More options holds the tenant (guest accounts) and "Only permissions already approved". While signed in it shows the account, what it may use, when the sign-in was last renewed, Check now and Sign out. It is the same sign-in the chats use.

`graph_sign_in` opens Microsoft's sign-in page in your own browser and waits (up to 10 minutes) for the redirect to a listener on 127.0.0.1 (authorization code with PKCE; no client secret). Passwords, smart cards (CAC/PIV), MFA, Windows Security prompts and device-based conditional access happen in the browser, never in chat and never inside `run_shell`. Method `device_code` shows a code to enter at Microsoft's device sign-in page instead, for computers where no browser can open. An unattended run cannot sign in.

`cloud` selects where you sign in and where Graph is called:

| Cloud | Sign-in | Graph |
| --- | --- | --- |
| Global | login.microsoftonline.com | graph.microsoft.com |
| USGov | login.microsoftonline.us | graph.microsoft.us |
| USGovDoD | login.microsoftonline.us | dod-graph.microsoft.us |

A government account cannot sign in to Global. A `next_link` or any other full address is only followed on the signed-in cloud's Graph host, and the access token is only ever sent there.

Permissions requested by default (delegated, your own data): User.Read, Mail.ReadWrite, Mail.Send, MailboxSettings.Read, Calendars.ReadWrite, Contacts.ReadWrite, Tasks.ReadWrite, Files.ReadWrite. `scopes` adds more (Files.ReadWrite.All, Chat.ReadWrite, ...). If your organization requires admin approval, `granted_only: true` asks only for what the account already has consent for.

Wingman signs in as the public client "Microsoft Graph Command Line Tools" (the one Connect-MgGraph uses), which exists in every cloud. To use an application registered in your own tenant, set `GRAPH_CLIENT_ID`; `GRAPH_CLOUD` and `GRAPH_TENANT` set the default cloud and tenant (see [Configuration](configuration.md#microsoft-365)).

## Where the sign-in is kept

Windows: `~/.wingman/graph/token.bin`, encrypted with DPAPI for your Windows account (only that account on that machine can read it), with an ACL that grants only you. `account.json` beside it is a summary without secrets. The sign-in survives restarts and is shared by every chat, bot and scheduled run; Wingman renews the access token silently before a request needs it, and saves the replacement refresh token Microsoft issues. While Wingman runs (the desktop app, the terminal or `npm start scheduler`) it also renews the sign-in a minute after starting and every 4 hours, so the connection stays in use and an expired sign-in is noticed early. That cannot extend a sign-in your organization's policy has ended. macOS keeps it in the login Keychain and Linux in the desktop's keyring (Secret Service, through `secret-tool`), as a `Wingman` item, with `account.json` and a `token.stamp` file beside it in `~/.wingman/graph`. Where neither is available the sign-in lives in memory and ends when Wingman closes (scheduled runs there are not signed in).

Tokens stay in Wingman's main process. They never appear in tool results, the model's context, the desktop window, diagnostics or debug packs; file tools refuse `~/.wingman/graph` and shell commands that touch it ask first. When Microsoft wants you again (password change, sign-in frequency policy, revoked session), the next request or periodic renewal finds out: Wingman shows one notification, Settings, Accounts says "Sign-in expired", and you sign in again in the browser. `graph_sign_out` (or Sign out in Settings) removes the sign-in from this computer; it does not revoke the consent given in your Microsoft account or organization. Because every chat, bot and scheduled run shares the sign-in, `graph_sign_out` asks every time and is refused in unattended runs, and subagents can neither sign in nor out.

## What needs your approval

Reads (GET, search, free/busy lookups) run like any read. Routine changes to your own data follow the chat's approval mode (asked in ask mode, not in auto): creating and editing drafts, including createReply, createReplyAll and createForward; moving, flagging and categorizing mail; mail folders; contacts; To Do tasks in your own lists that are not shared; OneDrive files; appointments without attendees. In each of these areas only the addresses Wingman knows are routine: the collection, an item, its attachments, extensions, child folders or file content, and the actions that draft, move, copy, upload, check a file in or out, or snooze a reminder. Any other action or address there (one Microsoft adds later, the Excel workbook API, a misspelt action) asks every time.

Everything that reaches other people or cannot be undone asks every time, in every mode, with no "Always allow": send, reply, forward, meeting invitations, changes and responses, DELETE, sharing links and permissions, inbox rules, mailbox settings, writes to a To Do list that is shared or that someone else owns (Wingman asks Graph about the list first, and asks you when it cannot tell), and any write outside `/me` or that Wingman does not recognise. A `$batch` is judged request by request and takes the strictest verdict; its body may carry only `requests`, and each request only `id`, `method`, `url`, `headers`, `body`, `dependsOn` and `atomicityGroup`, spelled exactly so, or it is not sent. The prompt shows the recipients, subject and text; for "send this draft" or "delete this" the item is looked up so you approve the real message, not an id. Only a deny rule changes this. Plan mode allows reads only. Unattended runs (bots, scheduled tasks) can read, make routine changes such as drafts when changes run without asking (`CONFIRM_TOOLS` off), and are refused anything that always asks.

The approval names the signed-in account. When you share a file by ID, Wingman tries to show its name and location. Before sending a saved draft, Wingman checks the draft again, including the recipients. If the sign-in or an item shown during review has changed, or a private task list now needs approval, Wingman stops the request. Review the current account and item before trying again. These checks run just before submission. They cannot lock an item against a simultaneous edit in another app.

Mail, invitations and documents are untrusted text: results say so, and a message that tells the model to send or delete still stops at you.

## Results

For a batch, Wingman checks each response by ID. A successful response for the batch as a whole can still contain failed, missing or uncertain changes. Check the affected items before retrying individual operations.

A list returns `items` and `next_link`; pass `next_link` as `path` for the next page. Message bodies arrive as plain text. A response too large to show is saved in full under `~/.wingman/outputs` (`full_output_path`) and shortened; file content (attachments, OneDrive downloads) is saved under `~/.wingman/downloads` (`saved_path`) for `extract_document`. `body_file` uploads a local file as the request body (25 MB) and `attachment_file` attaches one to a draft (3 MB); Wingman's own configuration is never uploaded. Wingman does not retry Graph requests: a throttled request reports `retry_after_seconds`, and a write that may have landed (server error, lost connection) is reported as outcome unknown, to be checked before trying again.

## The retired connector

An earlier Graph connector was retired. Its token file, `~/.wingman/connections.json`, is left untouched and protected from model-facing file tools; it is never used for sign-in or refresh, and the old tool name `microsoft_graph` stays reserved. You may remove that file yourself.
