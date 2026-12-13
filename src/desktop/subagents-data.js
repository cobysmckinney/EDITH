// Subagent data and actions for Settings, Subagents: which subagents exist,
// their overrides (on/off, model, budget), and creating or deleting personal
// ones. Every argument from the renderer is validated here; profiles and
// overrides are re-read from disk, never taken from the renderer.
import { isRecord as record } from '../is-record.js';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUBAGENTS_DIR } from '../constants.js';
import { TOOL_DEFINITIONS, isReadOnlyTool } from '../tool-definitions.js';
import {
  readSubagentProfiles, parseSubagentFile, BUILT_IN_SUBAGENTS, SUBAGENT_NAME_PATTERN, MAX_SUBAGENT_ROUNDS, MAX_SUBAGENT_TOOL_CALLS,
} from '../subagents/profiles.js';
import { readSubagentSettings, updateSubagentSettingsAsync, normalizeSubagentSettings } from '../subagents/settings.js';
import { recordDiagnostic } from '../diagnostics.js';

// customTools: the definitions of the loaded custom tools
// (customToolDefinitions, src/extensions.js). One that declares itself
// read-only counts as read-only here as it does for the agent, so Settings
// shows the access and default budget a personal subagent really gets.
const readOnlyTool = customTools => name => isReadOnlyTool(name, [...TOOL_DEFINITIONS, ...customTools]);

function readProfiles(directory, customTools) {
  return readSubagentProfiles({ directory, isReadOnlyTool: readOnlyTool(customTools) });
}

function toolsLabel(tools) {
  if (tools === 'all') return 'All tools';
  if (tools === 'read-only') return 'Every read-only tool';
  return tools.join(', ');
}

function profileView(profile, override = {}) {
  return {
    name: profile.name,
    description: profile.description,
    builtIn: profile.builtIn === true,
    readOnly: profile.readOnly,
    tools: toolsLabel(profile.tools),
    enabled: override.enabled !== false,
    model: override.model ?? '',
    defaultModel: profile.model ?? '',
    maxRounds: override.maxRounds ?? profile.maxRounds,
    maxToolCalls: override.maxToolCalls ?? profile.maxToolCalls,
    defaultMaxRounds: profile.maxRounds,
    defaultMaxToolCalls: profile.maxToolCalls,
  };
}

export function subagentsView(directory = SUBAGENTS_DIR, customTools = []) {
  const { profiles, warnings } = readProfiles(directory, customTools);
  const { settings, warning } = readSubagentSettings(directory);
  return {
    enabled: settings.enabled,
    profiles: profiles.map(profile => profileView(profile, settings.profiles[profile.name])),
    warnings: warning ? [...warnings, warning] : warnings,
    limits: { maxRounds: MAX_SUBAGENT_ROUNDS, maxToolCalls: MAX_SUBAGENT_TOOL_CALLS },
  };
}

// Keeps only what differs from each subagent's own defaults, so a later
// change to a default (a new release, an edited file) still applies.
function withoutDefaults(override, profile) {
  if (!profile) return override;
  const kept = { ...override };
  if (kept.model === profile.model) delete kept.model;
  if (kept.maxRounds === profile.maxRounds) delete kept.maxRounds;
  if (kept.maxToolCalls === profile.maxToolCalls) delete kept.maxToolCalls;
  return kept;
}

// Saves the whole settings object from the renderer. Overrides for a
// subagent whose file is missing or broken right now are kept as they were,
// read and saved in one step under the file's lock (#915).
export async function saveSubagentsFromDesktop(value, directory = SUBAGENTS_DIR, customTools = []) {
  const incoming = normalizeSubagentSettings(value);
  const { profiles } = readProfiles(directory, customTools);
  const known = new Map(profiles.map(profile => [profile.name, profile]));
  const saved = await updateSubagentSettingsAsync(previous => {
    const merged = {};
    for (const [name, override] of Object.entries(previous.profiles)) if (!known.has(name)) merged[name] = override;
    for (const [name, override] of Object.entries(incoming.profiles)) {
      if (!known.has(name)) continue;
      const kept = withoutDefaults(override, known.get(name));
      if (Object.keys(kept).length) merged[name] = kept;
    }
    return { enabled: incoming.enabled, profiles: merged };
  }, directory);
  recordDiagnostic('subagent_settings_saved', { mode: incoming.enabled ? 'enabled' : 'disabled', count: Object.keys(saved.profiles).length });
  return subagentsView(directory, customTools);
}

const TOOL_CHOICES = new Set(['read-only', 'all', 'list']);

// The Markdown file for a new personal subagent (see parseSubagentFile).
function subagentFile({ description, access, tools, toolList, instructions }) {
  const toolsLine = tools === 'list' ? toolList.split(/[\s,]+/).filter(Boolean).join(', ') : tools;
  return `---\ndescription: ${description.replace(/\s+/g, ' ').trim()}\ntools: ${toolsLine}\naccess: ${access}\n---\n${instructions.trim()}\n`;
}

export function createSubagentFromDesktop(fields, directory = SUBAGENTS_DIR, customTools = []) {
  if (!record(fields)) throw new Error('Invalid subagent.');
  const { name, description, access, tools, toolList = '', instructions } = fields;
  if (![name, description, instructions, toolList].every(value => typeof value === 'string' && value.length <= 10_000)) throw new Error('Invalid subagent.');
  if (!['read-only', 'act'].includes(access) || !TOOL_CHOICES.has(tools)) throw new Error('Invalid subagent.');
  const id = name.trim().toLowerCase();
  if (!SUBAGENT_NAME_PATTERN.test(id)) throw new Error('Name must be lowercase letters, digits, - or _ (at most 40), starting with a letter.');
  if (BUILT_IN_SUBAGENTS.some(profile => profile.name === id)) throw new Error(`${id} is a built-in subagent. Choose another name.`);
  if (tools === 'list' && !toolList.trim()) throw new Error('List the tools this subagent may use.');
  const content = subagentFile({ description, access, tools, toolList, instructions });
  const profile = parseSubagentFile(id, content, { isReadOnlyTool: readOnlyTool(customTools) });
  if (Array.isArray(profile.tools)) {
    const unknown = profile.tools.filter(tool => ![...TOOL_DEFINITIONS, ...customTools].some(definition => definition.function.name === tool));
    if (unknown.length) throw new Error(`Unknown tool: ${unknown.join(', ')}.`);
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${id}.md`);
  if (existsSync(path)) throw new Error(`A subagent named ${id} already exists.`);
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  recordDiagnostic('subagent_created', { mode: access, kind: tools });
  return subagentsView(directory, customTools);
}

// Deletes a personal subagent's file and its overrides. Built-in ones can
// only be switched off.
export async function deleteSubagentFromDesktop(name, directory = SUBAGENTS_DIR, customTools = []) {
  if (typeof name !== 'string' || !SUBAGENT_NAME_PATTERN.test(name)) throw new Error('Invalid subagent.');
  const profile = readProfiles(directory, customTools).profiles.find(entry => entry.name === name);
  if (!profile) throw new Error(`No subagent named ${name}.`);
  if (profile.builtIn || !profile.path) throw new Error('Built-in subagents cannot be deleted. Switch them off instead.');
  rmSync(profile.path);
  await updateSubagentSettingsAsync(settings => {
    if (!settings.profiles[name]) return undefined;
    const { [name]: _removed, ...rest } = settings.profiles;
    return { enabled: settings.enabled, profiles: rest };
  }, directory);
  recordDiagnostic('subagent_deleted', {});
  return subagentsView(directory, customTools);
}
