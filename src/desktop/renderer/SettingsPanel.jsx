import React, { useEffect, useRef, useState, memo } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Toggle, ConfirmButton, useLoader, SettingsGroup, SettingRow } from './ui.jsx';
import { ContextWindowSettings, ProvidersSettings } from './ProvidersSettings.jsx';
import { UpdatesSettings } from './UpdatesSettings.jsx';
import { UsageSettings } from './UsageSettings.jsx';
import { SubagentsSettings } from './SubagentsSettings.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { DictationSettings } from './Dictation.jsx';
import { CustomToolsSettings } from './CustomToolsSettings.jsx';
import { DataTransferSettings } from './DataTransferSettings.jsx';
import { LEARNING_MODE_LABELS } from './learning-view.js';
import { SETTINGS_TABS, settingsTab, tabAfterKey } from './settings-tabs.js';
import { backgroundSwitchText } from './schedule-view.js';
import { byteLabel } from './text-format.js';
import { MODE_NAMES } from '../../approval-wording.js';

const api = window.wingman;

// Five plain tabs, then Advanced (./settings-tabs.js, board M6); only the
// chosen one is shown. Every change saves as it is made: toggles and choices
// at once, typed values when the field is left.

// The rail: two tab lists, the plain one and Advanced under a divider. The
// arrow keys, Home and End move along both as one (tabAfterKey).
function SettingsTabs({ tab, onTab }) {
  const select = id => () => onTab(id);
  const move = event => {
    const next = tabAfterKey(tab, event.key);
    if (!next) return;
    event.preventDefault();
    onTab(next);
    document.getElementById(`settings-tab-${next}`)?.focus();
  };
  const tabs = group => SETTINGS_TABS.filter(entry => entry[3] === group).map(([id, label, icon]) =>
    <button key={id} id={`settings-tab-${id}`} type="button" role="tab"
      aria-selected={tab === id} aria-controls={`settings-panel-${id}`} tabIndex={tab === id ? 0 : -1} onClick={select(id)}>
      <Icon name={icon} size={15} /> {label}
    </button>);
  return <nav className="settings-tabs" aria-label="Settings sections" onKeyDown={move}>
    <div role="tablist" aria-orientation="vertical" aria-label="Settings">{tabs('plain')}</div>
    <div className="settings-rail-sep" aria-hidden="true">Advanced</div>
    <div role="tablist" aria-orientation="vertical" aria-label="Advanced settings">{tabs('advanced')}</div>
  </nav>;
}

// Problems in the settings file (~/.edith/config: a value Wingman cannot
// use, a key it does not know, a file it could not read). Each is also in
// the Activity log; the chat no longer shows them (#756).
function ConfigWarnings({ warnings }) {
  if (!Array.isArray(warnings) || !warnings.length) return null;
  return <section id="settings-config-warnings" className="settings-warning" role="status" aria-labelledby="settings-config-warnings-title">
    <h3 id="settings-config-warnings-title"><Icon name="shield" size={15} /> {warnings.length === 1 ? 'A problem in your settings file' : `${warnings.length} problems in your settings file`}</h3>
    <ul>{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
    <p>Wingman uses the default for each setting named here. Changing that setting here saves a correct value.</p>
  </section>;
}

// A typed value, saved when the field is left (or Enter is pressed) and
// only if it changed. Secrets are cleared after saving.
function TextSetting({ value, saved, onCommit, secret = false, ...input }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const commit = () => {
    if (secret ? draft === '' : draft === saved) return;
    onCommit(draft);
    if (secret) setDraft('');
  };
  return <input {...input} type={secret ? 'password' : input.type ?? 'text'} value={draft} autoComplete="off"
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} />;
}

// "Start Wingman in the tray at sign-in" (Windows, macOS) or "Run when
// Wingman is closed" (Linux): a sign-in entry main creates or removes
// (src/desktop/autostart.js). Its state is the system's, not a setting.
function BackgroundToggle() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { window.wingman.autostart.status().then(setStatus, problem => setError(problem.message)); }, []);
  const change = enabled => { setError(''); window.wingman.autostart.set(enabled).then(setStatus, problem => setError(problem.message)); };
  if (!status && !error) return null;
  const { label, description } = backgroundSwitchText(status);
  return <>
    <Toggle label={label} description={description}
      checked={Boolean(status?.enabled)} onChange={change} />
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}

// The mode a new chat starts in, by the composer's names (CONFIRM_TOOLS: on is
// Asks first). Plans first is chosen per chat, in its message box.
function NewChatMode({ confirmTools, commit }) {
  const mode = confirmTools ? 'ask' : 'auto';
  return <SettingRow setting="CONFIRM_TOOLS" label="New chats start in" description={`${MODE_NAMES[mode].description} Each chat can change it from the message box, where Plans first is too.`}>
    <select id="new-chat-mode" value={mode} onChange={event => commit({ confirmTools: event.target.value === 'ask' })} aria-label="New chats start in">
      {['ask', 'auto'].map(id => <option key={id} value={id}>{MODE_NAMES[id].label}</option>)}
    </select>
  </SettingRow>;
}

// Asking and safety (board M6): how much a new chat asks, and the rules
// "Always allow" saved, which Advanced, Rules lists and edits.
function SafetySettings({ values, commit, onTab }) {
  const { data } = useLoader(api.permissions);
  const count = Array.isArray(data?.rules) ? data.rules.length : null;
  return <>
    <SettingsGroup title="How much Wingman asks">
      <NewChatMode confirmTools={values.confirmTools} commit={commit} />
    </SettingsGroup>
    <SettingsGroup title="Things you always allowed" description="Rules saved with Always allow in an approval, and any you added. Risky commands and Administrator actions still ask.">
      <SettingRow label={count === null ? 'Saved rules' : count === 1 ? '1 saved rule' : `${count} saved rules`}>
        <button type="button" className="outline-button small-button" onClick={() => onTab('permissions')}>Open Rules</button>
      </SettingRow>
    </SettingsGroup>
  </>;
}

// General's Chats group: the window's own preferences (boards M2, M4),
// saved apart from the config (idle chats becoming Done, usage figures),
// then the chats' settings in the config.
function ChatsSettings({ values, commit, preferences, onPreferences, onError, onEditGuidance }) {
  const save = changes => { onPreferences(changes).catch(onError); };
  const windowPreferences = Boolean(preferences && onPreferences);
  return <SettingsGroup title="Chats">
    {windowPreferences && <>
      <SettingRow label="Mark idle chats Done" description="After this many days without a message the chat moves to History. Never while a chat is working, waiting for you, or pinned.">
        <select id="auto-done-days" value={preferences.autoDoneDays} onChange={event => save({ autoDoneDays: Number(event.target.value) })} aria-label="Mark idle chats Done">
          {AUTO_DONE_LABELS.map(([days, label]) => <option key={days} value={days}>{label}</option>)}
        </select>
      </SettingRow>
      <Toggle id="model-done" label="Wingman may mark finished chats Done" description="When Wingman finishes what you asked, the chat moves to History after you have read the reply and left the chat. Never a pinned chat, or one working or waiting for you."
        checked={preferences.modelDone !== false} onChange={value => save({ modelDone: value })} />
      <Toggle label="Show usage and cost" description="Tokens and cost under each reply and in the chat's menu. Settings, Usage always has the full report."
        checked={preferences.showUsage} onChange={value => save({ showUsage: value })} />
    </>}
    <Toggle setting="AGENTS_ENABLED" label="Follow this folder's instruction file" description="When a chat works in a folder with an AGENTS.md file, Wingman follows the instructions in it."
      checked={values.agentsEnabled} onChange={value => commit({ agentsEnabled: value })} />
    <SettingRow label="Instruction file" description="Opens this folder's AGENTS.md in the current chat.">
      <button type="button" className="outline-button small-button" onClick={onEditGuidance}><Icon name="pencil" size={14} /> Edit</button>
    </SettingRow>
    <Toggle setting="RECOVERY_ENABLED" label="Save progress so interrupted work can continue" description="Wingman saves checkpoints while it works, so a task cut off by a crash or a restart can be resumed."
      checked={values.recoveryEnabled} onChange={value => commit({ recoveryEnabled: value })} />
    {values.maxWorkingChats !== undefined && <SettingRow setting="MAX_WORKING_CHATS" label="Chats working at once" description="How many chats may run a task at the same time. Each one uses the model and may use the computer.">
      <select value={values.maxWorkingChats} onChange={event => commit({ maxWorkingChats: Number(event.target.value) })} aria-label="Chats working at once">
        {MAX_WORKING_CHOICES.map(count => <option key={count} value={count}>{count}</option>)}
      </select>
    </SettingRow>}
  </SettingsGroup>;
}

const ON_CLOSE_LABELS = { ask: 'Ask each time', background: 'Keep them working in the background', stop: 'Stop them and quit' };

// The window: what closing it does, notifications, sleep and sign-in.
// These also change while chats are working.
function WindowSettings({ values, commit }) {
  return <SettingsGroup title="Window">
    <SettingRow setting="ON_CLOSE" label="When you close the window while chats work" description="In the background they finish without a window, and Wingman closes when the last one ends.">
      <select value={values.onClose} onChange={event => commit({ onClose: event.target.value })} aria-label="When you close the window while chats work">
        {Object.entries(ON_CLOSE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </SettingRow>
    <Toggle setting="NOTIFY_CHATS" label="Tell me when a chat finishes or needs me" description="While Wingman is not in front: flashes the taskbar and shows a notification with the chat's name."
      checked={values.notifyChats} onChange={value => commit({ notifyChats: value })} />
    <Toggle setting="KEEP_AWAKE" label="Keep the PC awake while chats work" disabled={values.keepAwakeFromEnvironment}
      description={values.keepAwakeFromEnvironment ? `Set by ${values.keepAwakeVariable || 'WINGMAN_KEEP_AWAKE'} in the environment Wingman was started with.` : 'Stops idle sleep while a chat or scheduled task works. The screen may still turn off and lock.'}
      checked={values.keepAwake} onChange={value => commit({ keepAwake: value })} />
    <BackgroundToggle />
  </SettingsGroup>;
}

// General (board M6): appearance, chats, the window, bots and dictation.
function GeneralSettings({ values, commit, onEditGuidance, preferences, onPreferences, onError }) {
  return <>
    <ChatsSettings values={values} commit={commit} preferences={preferences} onPreferences={onPreferences} onError={onError} onEditGuidance={onEditGuidance} />
    {values.onClose !== undefined && <WindowSettings values={values} commit={commit} />}
    <SettingsGroup title="Bots and scheduled tasks">
      <Toggle setting="SCHEDULER_ENABLED" label="Run scheduled tasks and bots" disabled={values.runsDisabled}
        description={values.runsDisabled ? 'Paused by your administrator. Your schedule is saved.' : 'Turn off to pause them all, also while Wingman is closed.'}
        checked={!values.runsDisabled && values.schedulerEnabled} onChange={value => commit({ schedulerEnabled: value })} />
    </SettingsGroup>
  </>;
}

// Advanced, Learning details: whether Wingman learns from finished work.
function LearningSettings({ values, commit }) {
  return <SettingsGroup title="Learning" description="What Wingman learned is on the Skills, Memory and Bots pages, where you can review or undo it.">
    {values.learningMode && <SettingRow setting="LEARNING" label="Learn from my work" description="After multi-step tasks Wingman saves reusable skills and lasting facts as memories, and a bot updates its notebook from your chats with it.">
      <select value={values.learningMode} onChange={event => commit({ learningMode: event.target.value })} aria-label="Learn from my work">
        {Object.entries(LEARNING_MODE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </SettingRow>}
  </SettingsGroup>;
}

const MAX_WORKING_CHOICES = Array.from({ length: 16 }, (_, index) => index + 1);
const THEMES = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];
const TEXT_SIZES = [['small', 'Small'], ['default', 'Default'], ['large', 'Large'], ['larger', 'Larger']];

// Buttons of which one is pressed: a small segmented choice.
function Steps({ label, choices, value, onChoose }) {
  return <span className="setting-steps" role="group" aria-label={label}>
    {choices.map(([id, name]) => <button key={id} type="button" aria-pressed={value === id} onClick={() => value !== id && onChoose(id)}>{name}</button>)}
  </span>;
}

// Appearance (#747, board M6): the theme, saved with the window's
// preferences, and the text size, which is the window's zoom level.
export function Appearance({ preferences, onPreferences, textSize, onTextSize, onError }) {
  if (!preferences || !onPreferences) return null;
  const between = textSize && !textSize.size ? ` Now ${textSize.percent}%.` : '';
  return <SettingsGroup title="Appearance">
    <SettingRow label="Theme" description={preferences.theme === 'system' ? 'Follows your computer’s light or dark setting.' : ''}>
      <Steps label="Theme" choices={THEMES} value={preferences.theme ?? 'system'} onChoose={theme => onPreferences({ theme }).catch(onError)} />
    </SettingRow>
    {onTextSize && <SettingRow label="Text size" description={`Also Ctrl+= and Ctrl+-.${between}`}>
      <Steps label="Text size" choices={TEXT_SIZES} value={textSize?.size ?? ''} onChoose={size => onTextSize(size).catch(onError)} />
    </SettingRow>}
  </SettingsGroup>;
}

// When an idle chat becomes Done by itself (src/desktop/preferences.js AUTO_DONE_CHOICES).
const AUTO_DONE_LABELS = [[0, 'Never'], [1, 'After 1 day'], [3, 'After 3 days'], [7, 'After 7 days'], [14, 'After 14 days'], [30, 'After 30 days']];

function ContextSettings({ values, saved, commit }) {
  return <>
    <SettingsGroup title="Long conversations">
      <SettingRow setting="COMPACTION" label="When a conversation gets long" description="How older messages are kept within the model's limit.">
        <select value={values.compaction} onChange={event => commit({ compaction: event.target.value })} aria-label="When a conversation gets long">
          <option value="model">Summarize with the model</option>
          <option value="deterministic">Keep a plain record</option>
        </select>
      </SettingRow>
      <SettingRow setting="CONTEXT_TOKENS" label="Context window" description="In tokens, if you know your model's limit. Empty uses a character budget.">
        <TextSetting inputMode="numeric" className="short-input" value={values.contextTokens} saved={saved.contextTokens}
          onCommit={value => commit({ contextTokens: value })} placeholder="200000" aria-label="Context window" />
      </SettingRow>
    </SettingsGroup>
    <SettingsGroup title="Usage and cost" description="Only used for the totals and estimates in Activity and Usage.">
      <Toggle setting="STREAM_USAGE" label="Ask for token counts" description="Needed for usage totals on most providers. Turn off if your gateway rejects stream_options."
        checked={values.streamUsage} onChange={value => commit({ streamUsage: value })} />
      <SettingRow setting="PRICE_INPUT_PER_MTOK PRICE_CACHED_INPUT_PER_MTOK PRICE_OUTPUT_PER_MTOK" label="Prices" description="Dollars per million tokens: input, cached input, output.">
        <div className="price-grid">
          {[['priceInput', 'Input'], ['priceCachedInput', 'Cached'], ['priceOutput', 'Output']].map(([key, label]) =>
            <TextSetting key={key} inputMode="decimal" value={values[key]} saved={saved[key]} onCommit={value => commit({ [key]: value })}
              placeholder={label} aria-label={`${label} price`} />)}
        </div>
      </SettingRow>
    </SettingsGroup>
  </>;
}

function WebSettings({ values, saved, commit }) {
  const needsKey = ['brave', 'tavily'].includes(values.searchProvider);
  return <SettingsGroup title="Web search" description="Where web_search looks things up. Pages are read directly either way.">
    <SettingRow setting="SEARCH_PROVIDER" label="Search provider">
      <select value={values.searchProvider} onChange={event => commit({ searchProvider: event.target.value })} aria-label="Search provider">
        <option value="duckduckgo">DuckDuckGo (no key needed)</option>
        <option value="brave">Brave Search API</option>
        <option value="tavily">Tavily</option>
        <option value="searxng">SearXNG (your instance)</option>
      </select>
    </SettingRow>
    {needsKey && <SettingRow setting="SEARCH_API_KEY" label="API key" description={values.searchKeyConfigured ? 'A key is saved. Enter a new one to replace it.' : 'Saved when you leave the field.'}>
      <TextSetting secret value="" saved="" onCommit={value => commit({ searchKey: value, searchProvider: values.searchProvider })}
        placeholder={values.searchKeyConfigured ? 'Saved' : 'Provider key'} aria-label="Search API key" />
    </SettingRow>}
    {values.searchProvider === 'searxng' && <SettingRow setting="SEARCH_URL" label="SearXNG address">
      <TextSetting type="url" value={values.searchUrl} saved={saved.searchUrl} onCommit={value => commit({ searchUrl: value })}
        placeholder="https://search.example.org" aria-label="SearXNG address" />
    </SettingRow>}
  </SettingsGroup>;
}

const DECISIONS = [['allow', 'Allow'], ['ask', 'Ask first'], ['deny', 'Block']];
const decisionTag = { allow: 'tag-sage', ask: 'tag-brass', deny: 'tag-rose' };
const BLANK_RULE = { tool: '', decision: 'allow', command: '', path: '', operation: '' };

// tools: the tool names Wingman knows now; a rule for another name is saved
// but matches nothing until such a tool exists.
function RuleForm({ tools, onAdded, onCancel }) {
  const [rule, setRule] = useState(BLANK_RULE);
  const [error, setError] = useState('');
  const change = (key, value) => setRule(previous => ({ ...previous, [key]: value }));
  const add = event => {
    event.preventDefault();
    setError('');
    api.addPermission(rule).then(onAdded).catch(problem => setError(problem.message));
  };
  const name = rule.tool.trim();
  const unknown = Boolean(name) && name !== '*' && Array.isArray(tools) && tools.length > 0 && !tools.includes(name);
  return <form className="editor" onSubmit={add} aria-label="Add a rule">
    <h2>Add a rule</h2>
    <div className="rule-form">
      <input value={rule.tool} onChange={event => change('tool', event.target.value)} placeholder="Tool, e.g. run_shell or *" aria-label="Tool" required
        list="permission-tools" aria-describedby={unknown ? 'permission-tool-warning' : undefined} />
      {Array.isArray(tools) && <datalist id="permission-tools">{tools.map(tool => <option key={tool} value={tool} />)}</datalist>}
      <select value={rule.decision} onChange={event => change('decision', event.target.value)} aria-label="Decision">
        {DECISIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <input className="wide" value={rule.path} onChange={event => change('path', event.target.value)} placeholder="Path, e.g. ~/Work/** (optional)" aria-label="Path pattern" />
      <input className="wide" value={rule.command} onChange={event => change('command', event.target.value)} placeholder="Command pattern, e.g. ^git status$ (optional)" aria-label="Command pattern" />
      <input className="wide" value={rule.operation} onChange={event => change('operation', event.target.value)} placeholder="Browser operation, e.g. click (optional)" aria-label="Browser operation" />
    </div>
    {unknown && <p id="permission-tool-warning" className="form-warning" role="status">
      No tool is named {name} right now. The rule can be saved, but it matches nothing until a tool with that name exists.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">Add rule</button>
    </div>
  </form>;
}

// One rule as it reads: an exact command rule ("Always allow") shows the
// command itself, other command rules the pattern.
function RuleRow({ item, detail, index, onRemove, onMove, first, last }) {
  const scripts = item?.scripts && typeof item.scripts === 'object' ? Object.keys(item.scripts).length : 0;
  return <div className="rule-row">
    <div className="row-main">
      <span className={`tag ${decisionTag[item?.decision] ?? ''}`}>{DECISIONS.find(([id]) => id === item?.decision)?.[1] ?? String(item?.decision ?? '')}</span>
      <strong>{item?.tool === '*' ? 'Any tool' : String(item?.tool ?? '')}</strong>
      {typeof item?.command === 'string' && (typeof detail?.exactCommand === 'string'
        ? <code>exactly: {detail.exactCommand}</code> : <code>command matches {item.command}</code>)}
      {typeof item?.path === 'string' && <code>path {item.path}</code>}
      {typeof item?.operation === 'string' && <code>{item.operation}</code>}
      {typeof item?.cwd === 'string' && <code>in {item.cwd}</code>}
      {scripts > 0 && <span className="rule-note">while its {scripts === 1 ? 'script file is' : `${scripts} script files are`} unchanged</span>}
      {typeof item?.note === 'string' && item.note && <span className="rule-note">{item.note}</span>}
    </div>
    {onMove && detail?.id && <div className="rule-order">
      <button type="button" className="icon-button" disabled={first} onClick={() => onMove(index, 'up', detail.id)} aria-label="Move up" title="Move up">↑</button>
      <button type="button" className="icon-button" disabled={last} onClick={() => onMove(index, 'down', detail.id)} aria-label="Move down" title="Move down">↓</button>
    </div>}
    <ConfirmButton className="text-button small-button" confirmLabel="Confirm remove" onConfirm={() => onRemove(index, detail?.id)}>Remove</ConfirmButton>
  </div>;
}

// Block rules stop a matching call wherever they are in approvals.json, so
// they are listed apart and have no order. Allow and ask rules are checked
// from the top, first match deciding: they move up and down among themselves.
function Permissions({ onError }) {
  const { data, setData } = useLoader(api.permissions);
  const [adding, setAdding] = useState(false);
  const remove = (index, id) => api.removePermission(index, id).then(setData).catch(onError);
  const move = (index, direction, id) => api.movePermission(index, direction, id).then(setData).catch(onError);
  const rules = (data?.rules ?? []).map((item, index) => ({ item, index, detail: data?.details?.[index] }));
  const blocks = rules.filter(({ item }) => item?.decision === 'deny');
  const ordered = rules.filter(({ item }) => ['allow', 'ask'].includes(item?.decision));
  // Rules with no valid decision are ignored when calls are decided; they are listed so they can be removed.
  const others = rules.filter(({ item }) => !['allow', 'ask', 'deny'].includes(item?.decision));
  const row = ({ item, index, detail }, position, list) => <RuleRow key={`${index}-${JSON.stringify(item)}`} item={item} detail={detail} index={index}
    onRemove={remove} onMove={list === ordered ? move : null} first={position === 0} last={position === list.length - 1} />;
  return <SettingsGroup id="settings-permissions" title="Rules"
    description="Block rules stop a call wherever they are in the list, even when Wingman works without asking. Allow and ask rules are checked from the top and the first one that matches decides, so their order matters. A command flagged as risky still asks unless Always allow saved a rule for that exact command in that folder. Always allow in an approval adds a rule at the top."
    action={!adding && <button type="button" className="outline-button small-button" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> Add a rule</button>}>
    {adding && <RuleForm tools={data?.tools} onAdded={next => { setData(next); setAdding(false); }} onCancel={() => setAdding(false)} />}
    {blocks.length > 0 && <p className="rule-section-head">Block: apply wherever they are</p>}
    {blocks.map((entry, position) => row(entry, position, blocks))}
    {ordered.length > 0 && <p className="rule-section-head">Allow and ask: checked from the top, the first match decides</p>}
    {ordered.map((entry, position) => row(entry, position, ordered))}
    {others.map((entry, position) => row(entry, position, others))}
    {data && !rules.length && !adding && <p className="settings-empty">No rules yet. Without rules, each chat's mode decides: Asks first, Works on its own or Plans first.</p>}
    {data?.warnings.map(warning => <p key={warning} className="form-error">{warning}</p>)}
  </SettingsGroup>;
}

const FOLDERS = [['memory', 'Memory'], ['skills', 'Skills'], ['subagents', 'Subagents'], ['attachments', 'Attachments'], ['downloads', 'Downloads'], ['outputs', 'Outputs'], ['runs', 'Scheduled run reports'], ['logs', 'Event log'], ['debug', 'Debug packs']];

function Storage({ onError }) {
  const { data } = useLoader(api.diagnostics);
  const open = name => api.openFolder(name).catch(onError);
  const logSize = data ? `${(data.logs.bytes / 1_048_576).toFixed(1)} MB in ${data.logs.files} ${data.logs.files === 1 ? 'file' : 'files'}` : '';
  return <SettingsGroup id="settings-storage" title="Storage"
    description={`Everything Wingman keeps lives in ${data?.dataFolder ?? 'your Wingman data folder'}. The event log and debug packs hold metadata only: no conversation text, arguments or keys.`}>
    <div className="folder-list">
      {FOLDERS.map(([name, label]) => <button key={name} type="button" className="outline-button small-button" onClick={() => open(name)}><Icon name="folder" size={14} /> {label}</button>)}
    </div>
    {data && <p className="settings-empty">Event log: {logSize}, kept for 30 days. Debug packs: {data.packs.length} saved; Wingman adds one whenever something goes wrong.</p>}
    <HistoryBudget />
  </SettingsGroup>;
}

// History's budget: what it holds and the limits past which the oldest
// conversations that are not kept are removed.
function HistoryBudget() {
  const { data } = useLoader(api.historyStorage);
  if (!data) return null;
  const { conversations, kept, bytes, limits } = data;
  return <p id="history-budget" className="settings-empty">
    History: {conversations.toLocaleString()} of {limits.conversations.toLocaleString()} conversations ({kept.toLocaleString()} kept), {byteLabel(bytes)} of {byteLabel(limits.bytes)}.
    {' '}Every conversation stays until you delete it; past either limit the oldest that are not kept are removed. Kept ones never are.
  </p>;
}

function SaveStatus({ saving, error, saved }) {
  if (error) return <p className="form-error settings-status" role="alert">{error}</p>;
  return <p className="settings-status" role="status" aria-live="polite">
    {saving ? 'Saving…' : saved ? <><Icon name="check" size={14} /> Saved</> : ''}
  </p>;
}

export const SettingsPanel = memo(function SettingsPanel({ initial, tab, onTab, onSave, onEditGuidance, providers, onProvidersChanged, onUseModel, onStartTour, onBeforeRestart, updateStatus, onUpdateStatus, saving, error, onError, refresh,
  preferences = null, onPreferences = null, unknownWindows = [], textSize = null, onTextSize = null, configWarnings = [] }) {
  // From the first render when the settings are already loaded.
  const [values, setValues] = useState(() => (initial ? { ...initial } : null));
  const [saved, setSaved] = useState(false);
  const initialRef = useRef(initial);
  initialRef.current = initial;
  useEffect(() => { if (initial) setValues({ ...initial }); }, [initial]);
  useEffect(() => {
    if (!saved) return undefined;
    const timer = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [saved]);
  // Shows the change at once; puts the saved value back if it is refused.
  const commit = async changes => {
    setSaved(false);
    setValues(previous => ({ ...previous, ...changes }));
    const ok = await onSave(changes);
    if (ok === false) setValues(previous => ({ ...previous, ...Object.fromEntries(Object.keys(changes).map(key => [key, initialRef.current?.[key] ?? previous[key]])) }));
    else setSaved(true);
  };
  const [id, label] = settingsTab(tab) ?? SETTINGS_TABS[0];
  const settingsReady = Boolean(values);
  // The tabs whose settings come from the config (getSettings).
  const needsValues = ['general', 'safety', 'model-details', 'web', 'learning'].includes(id);

  return <main className="page settings-page" aria-label="Settings">
    <PageHeader title="Settings"><SaveStatus saving={saving} error={error} saved={saved} /></PageHeader>
    <div className="settings-layout">
      <SettingsTabs tab={id} onTab={onTab} />
      <div id={`settings-panel-${id}`} className="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${id}`}>
        <h2 className="settings-panel-title">{label}</h2>
        <ConfigWarnings warnings={configWarnings} />
        {id === 'general' && <Appearance preferences={preferences} onPreferences={onPreferences} textSize={textSize} onTextSize={onTextSize} onError={onError} />}
        {id === 'models' && <ProvidersSettings view={providers} onChanged={onProvidersChanged} onUse={onUseModel} onError={onError} />}
        {id === 'models' && <ContextWindowSettings unknown={unknownWindows} view={providers} onChanged={onProvidersChanged} onError={onError} />}
        {id === 'connections' && <ConnectionsSettings onError={onError} />}
        {id === 'updates' && <UpdatesSettings status={updateStatus} onStatus={onUpdateStatus} onError={onError} onStartTour={onStartTour} onBeforeRestart={onBeforeRestart} />}
        {id === 'subagents' && <SubagentsSettings providers={providers} onError={onError} />}
        {id === 'permissions' && <Permissions onError={onError} />}
        {id === 'system' && <><Storage onError={onError} /><DataTransferSettings onError={onError} /><CustomToolsSettings onError={onError} /></>}
        {id === 'usage' && <UsageSettings refresh={refresh} />}
        {needsValues && (!settingsReady ? <p className="page-note">Loading settings…</p> : <>
          {id === 'general' && <GeneralSettings values={values} commit={commit} onEditGuidance={onEditGuidance} preferences={preferences} onPreferences={onPreferences} onError={onError} />}
          {id === 'safety' && <SafetySettings values={values} commit={commit} onTab={onTab} />}
          {id === 'model-details' && <ContextSettings values={values} saved={initial} commit={commit} />}
          {id === 'web' && <WebSettings values={values} saved={initial} commit={commit} />}
          {id === 'learning' && <LearningSettings values={values} commit={commit} />}
        </>)}
        {id === 'general' && settingsReady && <DictationSettings onError={onError} />}
      </div>
    </div>
  </main>;
});
