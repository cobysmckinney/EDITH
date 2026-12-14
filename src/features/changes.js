// Safe changes feature: change_plan / change_snapshot / change_preview /
// change_apply / change_verify / change_rollback / change_log. The work is in
// src/changes.js; this file declares the tools. change_apply and
// change_rollback carry approval: "always" (asked even when CONFIRM_TOOLS is
// off) and an approvalDetail that shows the change record and its risk.
// change_snapshot, change_preview and change_verify ask when the script they
// run is risky (assess) and show that script whenever they ask.
import {
  planChange, snapshotChange, previewChange, applyChange, verifyChange, rollbackChange,
  applyApprovalDetail, rollbackApprovalDetail, scriptApprovalDetail, assessChangeTool,
} from "../changes.js";
import { STATUSES, changeLog } from "../change-records.js";
import { TARGET_TYPES } from "../change-targets.js";
import { commonTarget } from "../tool-presentation.js";
import { toolDefinition } from "./tool-definition.js";
import { powerShellHost } from "../windows-system.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

// The PowerShell this machine runs change scripts in (PowerShell 7 when it is
// installed); a remote host runs them in its endpoint's edition.
const LOCAL_EDITION = powerShellHost().edition === "core" ? "PowerShell 7" : "Windows PowerShell 5.1";

// Approval-time checks: the risk of the model-written PowerShell that
// snapshot, preview and verify run, running as Administrator through the
// chat's elevated session, remote host policies (see assessChangeTool).
const assess = Object.fromEntries(["change_snapshot", "change_preview", "change_verify", "change_apply", "change_rollback"]
  .map((name) => [name, (args, options) => assessChangeTool(name, args, options)]));

// change_snapshot, change_preview and change_verify run PowerShell the model
// wrote into the record (a custom target's read_command, the apply and verify
// scripts). When such a call asks, the approval shows that text.
const showsScripts = (name) => ({ approvalDetail: (args) => scriptApprovalDetail(name, args) });

const ID = { type: "string", description: "Change id, like CHG-20261124-001." };

const TARGET = {
  type: "object",
  properties: {
    type: { type: "string", enum: TARGET_TYPES },
    path: { type: "string", description: "registry: key such as HKLM:\\SOFTWARE\\Policies\\X (whole key tree is captured; separate keys with \\, a / is then part of the key name); file: absolute file path; scheduled_task: full task path such as \\Folder\\TaskName." },
    name: { type: "string", description: "service: service name (not display name); firewall_rule: rule Name (or a unique DisplayName); windows_feature: feature name." },
    read_command: { type: "string", description: "custom only: read-only PowerShell that prints the current state (no exit statements)." },
    requires_admin: { type: "boolean", description: "custom only: true when reading or changing it needs admin." },
  },
  required: ["type"],
  additionalProperties: false,
};

const tool = toolDefinition;

const definitions = [
  tool("change_plan",
    "Plan a recorded, reversible change to the configuration of this machine or a WinRM inventory host (registry, services, files, scheduled tasks, firewall rules, local security/audit policy, Windows features). Creates a change record (status planned) with the targets to snapshot, the PowerShell apply_script, and a verify_script that exits 0 only when the desired state holds. Scripts run with $ErrorActionPreference = 'Stop'. Rollback is generated from the before snapshot unless rollback_script is given (required for custom targets). Nothing on the system changes yet. The result says whether apply_script can be dry-run (previewable) and, when it cannot, which parts would really run under -WhatIf (preview_blockers); its next field names the following call.",
    {
      title: { type: "string", description: "Short title, e.g. \"STIG V-93147: disable SMBv1\"." },
      reason: { type: "string", description: "Why the change is made (ticket, STIG rule, user request)." },
      targets: { type: "array", items: TARGET, minItems: 1, maxItems: 25, description: "Everything the apply_script changes; each is snapshotted before and after." },
      apply_script: { type: "string", description: `PowerShell script that makes the change. It runs in ${LOCAL_EDITION} on this machine, and on a remote host in its endpoint's edition (PowerShell 7 or Windows PowerShell 5.1), so write syntax valid in both.` },
      verify_script: { type: "string", description: "PowerShell that exits 0 when the desired state holds and non-zero otherwise." },
      rollback_script: { type: "string", description: "Optional PowerShell that undoes the change; omit to restore from snapshots." },
      host: { type: "string", description: "\"localhost\" (default) or one WinRM (Windows) inventory host name: every snapshot, script and rollback then runs there and snapshots are copied back. Read-only hosts refuse apply/rollback." },
      timeout_seconds: { type: "integer", minimum: 10, maximum: 3600, description: "Apply/rollback time limit (default 600)." },
    },
    ["title", "reason", "targets", "apply_script", "verify_script"], { approval: "never" }),
  tool("change_snapshot",
    `Capture the current state of every target of a change (registry export + values, service config + security descriptor, file copy + hash + ACL, task XML, firewall rule + filters, secedit/auditpol export, feature state, custom output). Writes only under ${DATA_DIR_LABEL}/changes. Optional: change_apply takes the "before" snapshot itself when there is none, and the "after" one. Use it to look at the current state first.`,
    { id: ID, phase: { type: "string", enum: ["before", "after"] } }, ["id", "phase"], showsScripts("change_snapshot")),
  tool("change_preview",
    "Dry-run a change's apply_script with $WhatIfPreference = $true and report what it would do. Refuses (executes nothing) when the script contains native commands (reg.exe, sc.exe, auditpol...), .NET method calls, redirections, cmdlets without -WhatIf or, under PowerShell 7, commands of modules it loads through the Windows PowerShell compatibility layer (ServerManager, WebAdministration...) not given -WhatIf themselves, and lists them for review. Only worth calling when change_plan reported previewable: true.",
    { id: ID }, ["id"], showsScripts("change_preview")),
  tool("change_apply",
    "Apply a planned change: always asks the user for approval (showing the record, the scripts, the preview result or why none exists, the current state when a snapshot was taken, and the risk), takes the before snapshot if missing, runs apply_script, then verify_script and an after snapshot, and records the diff. Status becomes applied, verify_failed or failed.",
    { id: ID }, ["id"], { approval: "always", approvalDetail: applyApprovalDetail }),
  tool("change_verify",
    "Re-run a change's verify_script and record whether the desired state still holds.",
    { id: ID }, ["id"], showsScripts("change_verify")),
  tool("change_rollback",
    "Undo an applied change: always asks for approval, restores every target from its before snapshot (or runs the planned rollback_script), then checks that the restored state matches the before snapshot. Status becomes rolled_back or rollback_failed.",
    { id: ID }, ["id"], { approval: "always", approvalDetail: rollbackApprovalDetail }),
  tool("change_log",
    "List or show Wingman's recorded changes (on this machine and remote hosts). With id: the full record (scripts, snapshots, diff, history). Otherwise filter by host, target text, status, and a since/until window (ISO dates; resolve phrases like \"last Tuesday\" from the current date first).",
    {
      id: ID,
      target: { type: "string", description: "Text to match in target labels, e.g. \"Spooler\" or \"HKLM\\SOFTWARE\\Policies\"." },
      since: { type: "string", description: "ISO date or date-time; changes with activity at or after it." },
      until: { type: "string", description: "ISO date or date-time; changes with activity at or before it." },
      status: { type: "string", enum: STATUSES },
      host: { type: "string", description: "Only changes on this host (an inventory host name, or localhost)." },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }),
];

export const changesFeature = {
  name: "changes",
  present: {
    change_plan: { label: "Planning change" }, change_snapshot: { label: "Capturing change state", target: (args) => commonTarget(args) || args.id },
    change_preview: { label: "Previewing change", target: (args) => commonTarget(args) || args.id },
    change_apply: { label: "Applying change", target: (args) => commonTarget(args) || args.id },
    change_verify: { label: "Verifying change", target: (args) => commonTarget(args) || args.id },
    change_rollback: { label: "Rolling back change", target: (args) => commonTarget(args) || args.id },
    change_log: { label: "Reading change log", target: (args) => commonTarget(args) || args.id || args.target },
  },
  platforms: ["win32"],
  definitions,
  readOnly: ["change_log"],
  group: {
    id: "changes",
    title: "Safe system changes",
    summary: "Load before changing system configuration (registry, services, policies, scheduled tasks, firewall, " +
      "Windows features, system files) instead of using raw run_shell: plan, snapshot, preview, apply with " +
      "verification, roll back, and the log of what Wingman changed.",
  },
  handlers: {
    change_plan: (args, context) => planChange(args, context),
    change_snapshot: (args, context) => snapshotChange(args, context),
    change_preview: (args, context) => previewChange(args, context),
    change_apply: (args, context) => applyChange(args, context),
    change_verify: (args, context) => verifyChange(args, context),
    change_rollback: (args, context) => rollbackChange(args, context),
    change_log: (args) => changeLog(args),
  },
  assess,
  guidance: "System changes: for any change to system configuration (registry, services, policies, scheduled tasks, firewall, Windows features, system files), use change_plan -> change_preview (only when the plan says previewable) -> change_apply (which asks the user, takes the before snapshot itself and verifies) and offer change_rollback; change_snapshot is only for looking at the current state first; don't make such changes with raw run_shell or run_shell_elevated (changes that need admin run elevated after the user approves). For an inventory host, plan with host; change_log answers what Wingman changed, where and when.",
};
