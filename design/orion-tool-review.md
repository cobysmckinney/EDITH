# Orion feature review

## Decisions

A bot is the home for a role, instructions, a notebook, work in progress and optional tasks. The everyday action is sending a message. A capability earns a separate control when it helps someone do something useful, provides a safer route to an operation or explains an outcome. This review uses the implementations, test cases and workflows. It makes no assumptions about how often anyone uses them.

- **Remove Remote Desktop.** Opening an external viewer gave the bot no way to work there. Remove the viewer, launcher, connection UI and tool. Keep handling for old policy files and approval records. Windows inventory and WinRM are separate, operational tools.
- **Retire chat management from the sidebar.** Switch directly between bots. History, pinned work, recovery, report links and the terminal still need saved sessions. A fresh context belongs to the current bot. Use the same Manage and Tasks controls for Orion and specialists.
- **Use one place for schedules.** A one-time reminder and a repeating brief belong to a bot. Upcoming collects them. Keep the old mission schedule readable, editable and pausable on its own so upgrading never creates a duplicate job. Windows health checks can run on a schedule even when no model is available.
- **Show one answer.** Explicit @mentions invite other bots to a request. The lead answers and the work summary expands to show the board. Keep delegation for single-purpose subagents. An invited bot has a profile and notebook of its own. The shared board has no persistent inbox or recursive invitations.
- **Keep direct control over sites.** The browser identifies the bot and sign-in scope, shows waiting tabs and returns the user to a pending prompt. Keep the Library for finding a tab or bookmark, history and downloads. Sign-in and certificate decisions stay with the user. Separate working folders and site profiles share the operating system account. There is no virtual desktop or new password store.
- **Keep reviewable files and reversible work.** The Files panel previews actual outputs. Preserve the separate offline reader, file change previews, history, restore, dry runs, approval checks and Stop. Leave raw tool details, event logs and diagnostic exports available on demand.
- **Keep specialist controls out of the main navigation.** Skills, Memory and the Windows-only Scripts and Changes pages sit under Tools. Retain keyboard shortcuts, the command picker, first-run guidance and Help for discovery. Voice input is local and opt-in. Keep the terminal for diagnosis and recovery.

## Tool coverage

The Windows catalog contains 92 definitions after removing Remote Desktop. The host, platform, task mode, available integrations and policy determine what can actually be used. The counts below exclude custom extensions and three tools added only during a specific kind of work. The sources of truth are [definitions](../src/tool-definitions.js), [feature registration](../src/features/index.js), [tool groups](../src/toolsets.js) and [availability checks](../src/agent/settings.js).

### Core

| Workflow | Tools | Why keep the distinction |
| --- | --- | --- |
| Inspect a folder | `list_files`, `find_files`, `search_files`, `file_info` | Listing, name matching, content search and metadata answer different questions without running a shell. |
| Work with files | `read_file`, `edit_file`, `make_directory`, `move_path`, `copy_path`, `delete_path` | Focused, reviewable changes with path and overwrite checks. |
| Read source material | `extract_document`, `read_document_excerpt`, `view_image` | Located document evidence and a bounded next excerpt differ from visual input. |
| Research public sources | `web_search`, `web_fetch` | Discover sources and read them without opening a signed-in site. |
| Reuse procedures | `use_skill`, `save_skill` | Following a workflow and saving a new one require different permissions. |
| Recall and correction | `memory_save`, `memory_search`, `memory_delete`, `session_search`, `session_read` | Deliberately retained facts can be corrected or forgotten. A bounded lookup of prior work can recover its context. |
| Work in progress | `update_plan`, `task_notes`, `ask_user`, `mark_done` | Public progress, working notes, a question that needs an answer and a completion request each have different lifetimes. |
| Specialized work | `load_tools`, `delegate_task` | A tool group adds capabilities to the active bot. Delegation assigns bounded work in a separate context. |
| Use local utilities | `run_shell`, `shell_session` | Run a command or inspect and reset session state. Retain the checks for each host. |
| Desktop integration | `read_clipboard`, `write_clipboard`, `notify` | Copy, paste and draw attention to a result. Clipboard tools require a desktop host. |

### On demand

| Workflow | Tools | Why keep the distinction |
| --- | --- | --- |
| Bot profiles | `bot_create`, `bot_list`, `bot_get`, `bot_update`, `bot_run`, `bot_notebook`, `bot_delete` | Profile, notebook and background run each have a distinct effect. Keep deletion explicit and recheck the reviewed target. |
| Bot tasks | `schedule_task`, `update_scheduled_task`, `list_scheduled_tasks`, `cancel_scheduled_task` | Several independent jobs per bot. Edits preserve run history. |
| Interactive sites | `browser` | One validated interface for tabs, interaction and handoff. The user can intervene. |
| Microsoft 365 | `graph_status`, `graph_sign_in`, `graph_sign_out`, `graph_request` | Check the connection, manage consent and work with mail, calendars and files. Policy checks apply before each operation. |
| Correct a procedure | `update_skill` | Review a change to an existing personal skill and keep its versions. |
| Deliver a file | `write_document`, `create_artifact`, `show_artifact` | Separate writers handle Word and Excel, or HTML, PDF and slides. A preview can reopen a file without rewriting it. |
| Process a CSV | `batch_begin`, `batch_interpret`, `batch_read`, `batch_report`, `batch_export` | Keep source identity, resumable decisions, verified counts and export separate from ad hoc spreadsheet edits. |
| Windows scripts | `check_script`, `script_save`, `script_list`, `script_show`, `script_run`, `script_test`, `script_generate_tests`, `script_delete`, `script_export` | Parsing, writing starter Pester tests, executing tests and running a saved script are distinct operations. Preserve review, versioning and archives. |
| Windows health | `health_check_run`, `health_baseline`, `health_check_define`, `health_check_list`, `health_schedule` | Repeatable local checks and baseline comparisons can run without prompting a model. |
| Windows events | `event_log_list`, `event_log_query` | Discover available logs and retrieve a filtered, grouped result. |
| Recorded changes | `change_plan`, `change_snapshot`, `change_preview`, `change_apply`, `change_verify`, `change_rollback`, `change_log` | Preserve a before state, preview, explicit approval, verification, rollback and audit trail. |
| Windows elevation | `run_shell_elevated`, `admin_session` | Administrator approval and session closure stay deliberate. |
| Managed hosts | `host_list`, `host_add`, `host_update`, `host_remove`, `host_test`, `host_credential_set`, `run_remote`, `host_facts`, `host_note` | Inventory, connectivity checks, user-entered credentials, approved remote commands, observed facts and saved notes support real administrative work. |

The engine adds `propose_plan` in plan mode, `submit_report` for a child report and `ask_bot` for a follow-up on the current board. None needs a permanent toolbar button.

## Maintenance

When two actions look alike, check their scope, approval policy, side effects and recovery behavior before merging them. Keep one implementation when those match. Keep a dedicated entry point when a merger would hide an important choice, require a model for a local operation or invalidate saved work.
