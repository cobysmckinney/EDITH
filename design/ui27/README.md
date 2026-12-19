# Desktop design archive

[Open the Orion design guide](../README.md) to capture the current app.

These screenshots and notes document the earlier proposals for #743. They keep the language, branding and open questions from that review. For the original interactive boards and their capture tools, see `design/ui27` at commit `f78ac4d1454a0d352cc9134d48cd7446d221dd64`. Use the desktop stylesheet from that same commit.

## Screenshots

| Board | Issues | 1280 px | 480 px |
|---|---|---|---|
| M1 Main window without the tab strip | #746, #754 | [light](screenshots/m01-main-window-light-1280.png) · [dark](screenshots/m01-main-window-dark-1280.png) | [light](screenshots/m01-main-window-light-480.png) · [dark](screenshots/m01-main-window-dark-480.png) |
| M2 Chat lifecycle: Done, Pin, Delete | #748 | [light](screenshots/m02-chat-lifecycle-light-1280.png) · [dark](screenshots/m02-chat-lifecycle-dark-1280.png) | [light](screenshots/m02-chat-lifecycle-light-480.png) · [dark](screenshots/m02-chat-lifecycle-dark-480.png) |
| M3 Approvals and questions | #751, #750 | [light](screenshots/m03-approvals-light-1280.png) · [dark](screenshots/m03-approvals-dark-1280.png) | [light](screenshots/m03-approvals-light-480.png) · [dark](screenshots/m03-approvals-dark-480.png) |
| M4 Composer and chat header | #749 | [light](screenshots/m04-composer-header-light-1280.png) · [dark](screenshots/m04-composer-header-dark-1280.png) | [light](screenshots/m04-composer-header-light-480.png) · [dark](screenshots/m04-composer-header-dark-480.png) |
| M5 First run | #820 (first run), #751 | [light](screenshots/m05-first-run-light-1280.png) · [dark](screenshots/m05-first-run-dark-1280.png) | [light](screenshots/m05-first-run-light-480.png) · [dark](screenshots/m05-first-run-dark-480.png) |
| M6 Settings | #756, #747 | [light](screenshots/m06-settings-light-1280.png) · [dark](screenshots/m06-settings-dark-1280.png) | [light](screenshots/m06-settings-light-480.png) · [dark](screenshots/m06-settings-dark-480.png) |
| M7 Update line and What's new | #736 | [light](screenshots/m07-updates-light-1280.png) · [dark](screenshots/m07-updates-dark-1280.png) | [light](screenshots/m07-updates-light-480.png) · [dark](screenshots/m07-updates-dark-480.png) |
| M8 Search and command palette | #746 (palette deferred) | [light](screenshots/m08-search-light-1280.png) · [dark](screenshots/m08-search-dark-1280.png) | [light](screenshots/m08-search-light-480.png) · [dark](screenshots/m08-search-dark-480.png) |
| M9 Bots with scheduled tasks | #757 | [light](screenshots/m09-bots-light-1280.png) · [dark](screenshots/m09-bots-dark-1280.png) | [light](screenshots/m09-bots-light-480.png) · [dark](screenshots/m09-bots-dark-480.png) |
| M10 Help home | #820 (Help) | [light](screenshots/m10-help-light-1280.png) · [dark](screenshots/m10-help-dark-1280.png) | [light](screenshots/m10-help-light-480.png) · [dark](screenshots/m10-help-dark-480.png) |
| M11 Live work and the type scale | #747, #749 | [light](screenshots/m11-live-work-type-light-1280.png) · [dark](screenshots/m11-live-work-type-dark-1280.png) | [light](screenshots/m11-live-work-type-light-480.png) · [dark](screenshots/m11-live-work-type-dark-480.png) |
| M12 The Browser panel per chat | #809, #808, #810 | [light](screenshots/m12-browser-per-chat-light-1280.png) · [dark](screenshots/m12-browser-per-chat-dark-1280.png) | [light](screenshots/m12-browser-per-chat-light-480.png) · [dark](screenshots/m12-browser-per-chat-dark-480.png) |

The [browser studies](browser/README.md) compare three designs based on M12 and include the original research.

## Original questions and recommendations

B2's open questions 1 to 13 (tracker #825, B2 notes, section 3), where each
is drawn, then the new questions the boards raised. Each board also lists
its questions at its foot.

### B2 questions 1 to 13

1. **Remove the tab strip?** Answered 2026-12-11: remove it. Drawn on M1;
   the "tabs for chats only" fallback is kept on M1 for reference only.
2. **"Asks first" as the default for new installs** (owner question 7a; M3,
   M5, M6). Recommendation: yes; existing installs keep their mode; policy
   can set a minimum (M6, locked row).
3. **Bots and scheduled tasks as one list named "Bots"** (M9).
   Recommendation: yes, keep the name "Bots".
4. **Idle chats become Done on their own** (owner question 7b; M2).
   Recommendation: yes, after 7 days, adjustable in Settings, General; never
   while working, waiting or pinned; the History row says it happened
   automatically.
5. **Exact command on risky approvals** (M3). Recommendation: visible for
   risky and Administrator actions, under Details for routine ones.
6. **Tokens and cost in the header and under replies** (owner question 7c;
   M4, M11). Recommendation: off for new installs with "Show usage and cost"
   in Settings, General; on for existing installs.
7. **Base text size 14 or 15 px** (M11, side by side). Recommendation:
   15 px with five sizes (12 / 13.5 / 15 / 17 / 22) and a 12 px floor.
8. **An organization notice at first run** (M5, scene B). Recommendation:
   optional policy text, shown only when supplied.
9. **Rename the Artifacts panel to "Files"** (M1, scene C).
   Recommendation: "Files" in the UI; "artifact" stays in code, tools and
   stored data.
10. **Mode names "Asks first / Works on its own / Plans first"** (owner
    question 7d; M4). Recommendation: yes; `/ask`, `/auto`, `/plan` keep
    working.
11. **Mockup format.** Answered 2026-12-11: static HTML in `design/ui27/`.
12. **Ctrl+W without tabs** (M1). Recommendation: Back on a place, close the
    right panel when it is open, otherwise nothing; Done stays a deliberate
    click.
13. **Accent colour** (M11, scene D). Recommendation: monochrome, with
    colour only for meaning (amber needs you, red danger, green done), links
    underlined in the ink colour. It also fixes a measured problem: the
    green used for links is 4.38:1 on white, under the 4.5:1 minimum.

### Browser per chat (tracker owner question 8; M12)

- **8a. One shared profile and sign-ins for all chats.** Recommendation:
  yes; the empty panel says so (M12, scene F).
- **8b. A tab the user opens belongs to the chat in view.** Recommendation:
  yes.
- **8c and 8d. Tabs close with Done or Delete and are not restored after a
  restart; 8 tabs per chat, 24 loaded in total, idle chats' tabs unloaded.**
  Recommendation: yes, with one change to #810 for your word: the 8-tab
  limit applies to tabs Wingman opens, and a tab the user opens by hand is
  allowed up to the loaded total, so the user is never blocked by Wingman's
  budget.
- **New: a notice in the panel when another chat needs you?**
  Recommendation: no. The panel never changes for another chat (#809); the
  Needs you group and the badge on the sidebar button (kept visible when the
  panel has the whole window) are enough.

### Other questions the boards raise

- **M1: approve the layout** (sidebar bands; no tab strip; one right panel
  with Browser and Files). Recommendation: approve. One design choice to
  note: beside the panel, the header compacts (Browser and Files become
  icons with accessible names, the status pill goes, Done hides while the
  chat works), because today the title shrinks to "Co…" there.
- **M2: "Done" and "Pin"** in place of Settle and Keep (owner question 7d).
  Recommendation: yes.
- **M2: is a "closed but not Done" state still needed?** (#748)
  Recommendation: no; with one list there are only Chats and History.
- **M3: button words** "Don't allow", "Always allow…", "Allow once", and
  "Approve for this chat" on plans. Recommendation: yes.
- **M4: placeholder "Message Wingman…"** without "Type / for commands".
  Recommendation: yes; it clips at 480 px, and "/" still opens the list.
- **M5: Microsoft 365 and browser sign-in out of setup**, offered when
  first needed. Recommendation: yes.
- **M6: the grouping and the renames** ("Follow this folder's instruction
  file", "Save progress so interrupted work can continue", "Organization
  (tenant)"). Recommendation: approve.
- **M7: update timings**: × snoozes 3 days, amber after 2 days, no × after
  7 days, never a restart without a click while a window is open.
  Recommendation: yes. And What's new as a card on the welcome screen, not
  an automatic tour: yes.
- **M8: keep the visible search box in 27.1**, opening History search until
  the palette exists. Recommendation: yes.
- **M10: where "Report a problem" sends people** (tracker owner question
  11). Recommendation: a mail draft to one support address, with the pack's
  folder opened for attaching.

## What these boards are not

- No behaviour was built or tested; the boards are pictures with real
  styles. Sample chats, sites and names are invented (`.example` domains).
- The type-scale and accent scenes (M11) apply the proposals only inside
  their tiles; every other board uses today's sizes and colours.
- The contrast ratios on M11 were computed from the tokens in
  `src/desktop/style.css` with the WCAG formula, not measured on screen.
