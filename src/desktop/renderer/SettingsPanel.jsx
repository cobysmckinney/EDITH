import React, { useEffect, useLayoutEffect, useRef, useState, memo } from 'react';
import { useBotProfiles } from './BotAvatar.jsx';
import { Icon, IconButton } from './Icons.jsx';
import { Toggle, ConfirmButton, useLoader, SettingsGroup, SettingRow, SettingSelect } from './ui.jsx';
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
import { FIRST_RUN_MODES, modeSettings } from './first-run-view.js';

const api = window.wingman;

// Five plain tabs, then Advanced (./settings-tabs.js, board M6); only the
// chosen one is shown. Every change saves as it is made: toggles and choices
// at once, typed values when the field is left.

// The rail: two tab lists, the plain one and Advanced under a divider. The
// arrow keys, Home and End move along both as one (tabAfterKey).
function SettingsTabs({ tab, onTab }) {
  const rail = useRef(null);
  const [orientation, setOrientation] = useState('vertical');
  // The rail becomes a horizontal strip in a narrow pane. Keep the current
  // section in sight after a resize without scrolling the settings form.
  useLayoutEffect(() => {
    const nav = rail.current;
    const observer = new ResizeObserver(() => {
      setOrientation(getComputedStyle(nav.firstElementChild).flexDirection === 'row' ? 'horizontal' : 'vertical');
      nav.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, [tab]);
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
  return <nav ref={rail} className="settings-tabs" aria-label="Settings sections" onKeyDown={move}>
    <div role="tablist" aria-orientation={orientation} aria-label="Settings">{tabs('plain')}</div>
    <div className="settings-rail-sep" aria-hidden="true">Advanced</div>
    <div role="tablist" aria-orientation={orientation} aria-label="Advanced settings">{tabs('advanced')}</div>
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
  return <SettingSelect id="new-chat-mode" setting="CONFIRM_TOOLS" label="Default approval mode"
    description={`${MODE_NAMES[mode].description} You can switch modes, including Plans first, below the message box.`}
    value={mode} onChange={id => commit(modeSettings(id))} choices={FIRST_RUN_MODES.map(({ id, label }) => [id, label])} />;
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

// Window preferences and settings for working with a bot.
function WorkSettings({ values, commit, preferences, onPreferences, onError, onEditGuidance }) {
  const save = changes => { onPreferences(changes).catch(onError); };
  const windowPreferences = Boolean(preferences && onPreferences);
  return <SettingsGroup title="Messages and History">
    {windowPreferences && <>
      <SettingSelect id="auto-done-days" label="Mark idle work Done" description="Move idle work to History. Pinned work, running tasks and requests waiting for you stay open."
        value={preferences.autoDoneDays} onChange={days => save({ autoDoneDays: Number(days) })} choices={AUTO_DONE_LABELS} />
      <Toggle id="model-done" label="Let Wingman mark finished work Done" description="After you read the reply and leave, Wingman can move completed work to History. Pinned work stays open."
        checked={preferences.modelDone !== false} onChange={value => save({ modelDone: value })} />
      <Toggle label="Show usage and cost" description="Show totals under replies and in the bot menu. The full report stays in Usage."
        checked={preferences.showUsage} onChange={value => save({ showUsage: value })} />
    </>}
    <Toggle setting="AGENTS_ENABLED" label="Follow this folder's instruction file" description="Read the folder’s AGENTS.md for instructions when present."
      checked={values.agentsEnabled} onChange={value => commit({ agentsEnabled: value })} />
    <SettingRow label="Instruction file" description="Edit this folder’s AGENTS.md with the selected bot.">
      <button type="button" className="outline-button small-button" onClick={onEditGuidance}><Icon name="pencil" size={14} /> Edit</button>
    </SettingRow>
    <Toggle setting="RECOVERY_ENABLED" label="Save progress so interrupted work can continue" description="Resume from a checkpoint after a crash or restart."
      checked={values.recoveryEnabled} onChange={value => commit({ recoveryEnabled: value })} />
    {values.maxWorkingChats !== undefined && <SettingSelect setting="MAX_WORKING_CHATS" label="Concurrent tasks"
      description="Limit how many requests your bots can work on at once. Each uses the model and may use the computer."
      value={values.maxWorkingChats} onChange={count => commit({ maxWorkingChats: Number(count) })} choices={MAX_WORKING_CHOICES} />}
  </SettingsGroup>;
}

const ON_CLOSE_LABELS = [['ask', 'Ask each time'], ['background', 'Keep them working in the background'], ['stop', 'Stop them and quit']];

// The window: what closing it does, notifications, sleep and sign-in.
// These also change while chats are working.
function WindowSettings({ values, commit }) {
  return <SettingsGroup title="Window">
    <SettingSelect setting="ON_CLOSE" label="When you close the window during a task"
      description="In the background they finish without a window, and Wingman closes when the last one ends."
      value={values.onClose} onChange={onClose => commit({ onClose })} choices={ON_CLOSE_LABELS} />
    <Toggle setting="NOTIFY_CHATS" label="Tell me when a bot finishes or needs me" description="When Wingman is in the background, flash the taskbar and show a notification."
      checked={values.notifyChats} onChange={value => commit({ notifyChats: value })} />
    <Toggle setting="KEEP_AWAKE" label="Keep the PC awake during tasks" disabled={values.keepAwakeFromEnvironment}
      description={values.keepAwakeFromEnvironment ? `Set by ${values.keepAwakeVariable || 'WINGMAN_KEEP_AWAKE'} in the environment Wingman was started with.` : 'Prevents sleep during active and scheduled tasks. The screen may still turn off and lock.'}
      checked={values.keepAwake} onChange={value => commit({ keepAwake: value })} />
    <BackgroundToggle />
  </SettingsGroup>;
}

// General (board M6): appearance, chats, the window, bots and dictation.
function GeneralSettings({ values, commit, onEditGuidance, preferences, onPreferences, onError }) {
  return <>
    <WorkSettings values={values} commit={commit} preferences={preferences} onPreferences={onPreferences} onError={onError} onEditGuidance={onEditGuidance} />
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
    {values.learningMode && <SettingSelect setting="LEARNING" label="Learn from my work"
      description="After multi-step tasks Wingman saves reusable skills and lasting facts as memories, and specialists update their notebooks from your messages."
      value={values.learningMode} onChange={learningMode => commit({ learningMode })} choices={Object.entries(LEARNING_MODE_LABELS)} />}
  </SettingsGroup>;
}

const MAX_WORKING_CHOICES = Array.from({ length: 16 }, (_, index) => [index + 1, index + 1]);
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
  const { animate, setAnimate } = useBotProfiles();
  if (!preferences || !onPreferences) return null;
  const between = textSize && !textSize.size ? ` Now ${textSize.percent}%.` : '';
  return <SettingsGroup title="Appearance">
    <SettingRow label="Theme" description={preferences.theme === 'system' ? 'Follows your computer’s light or dark setting.' : ''}>
      <Steps label="Theme" choices={THEMES} value={preferences.theme ?? 'system'} onChoose={theme => onPreferences({ theme }).catch(onError)} />
    </SettingRow>
    <Toggle id="animate-bots" label="Animate bot avatars" description="Eyes move while bots work. Reduced motion on your computer keeps them still."
      checked={animate} onChange={setAnimate} />
    {onTextSize && <SettingRow label="Text size" description={`Also Ctrl+= and Ctrl+-.${between}`}>
      <Steps label="Text size" choices={TEXT_SIZES} value={textSize?.size ?? ''} onChoose={size => onTextSize(size).catch(onError)} />
    </SettingRow>}
  </SettingsGroup>;
}

// When an idle chat becomes Done by itself (src/desktop/preferences.js AUTO_DONE_CHOICES).
const AUTO_DONE_LABELS = [[0, 'Never'], [1, 'After 1 day'], [3, 'After 3 days'], [7, 'After 7 days'], [14, 'After 14 days'], [30, 'After 30 days']];

function ContextSettings({ values, saved, commit }) {
  return <>
    <SettingsGroup title="Message history">
      <SettingSelect setting="COMPACTION" label="When messages fill the context window" description="How older messages are kept within the model's limit."
        value={values.compaction} onChange={compaction => commit({ compaction })}>
        <option value="model">Summarize with the model</option>
        <option value="deterministic">Keep a plain record</option>
      </SettingSelect>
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
    <SettingSelect setting="SEARCH_PROVIDER" label="Search provider" value={values.searchProvider} onChange={searchProvider => commit({ searchProvider })}>
      <option value="duckduckgo">DuckDuckGo (no key needed)</option>
      <option value="brave">Brave Search API</option>
      <option value="tavily">Tavily</option>
      <option value="searxng">SearXNG (your instance)</option>
    </SettingSelect>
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
      <IconButton label="Move up" disabled={first} onClick={() => onMove(index, 'up', detail.id)}>↑</IconButton>
      <IconButton label="Move down" disabled={last} onClick={() => onMove(index, 'down', detail.id)}>↓</IconButton>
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
    {data && !rules.length && !adding && <p className="settings-empty">No rules yet. The approval mode you choose below the message box applies until you add a rule.</p>}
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

export const SettingsPanel = memo(function SettingsPanel({ initial, tab, onTab, onSave, onEditGuidance, providers, onProvidersChanged, onUseModel, onStartTour, onBeforeRestart, updateStatus, onUpdateStatus, pending = [], error, onError, refresh,
  preferences = null, onPreferences = null, unknownWindows = [], textSize = null, onTextSize = null, configWarnings = [] }) {
  // Removing a rejected edit reveals the last saved value for that field.
  const saving = pending.length > 0;
  const values = initial && saving ? Object.assign({}, initial, ...pending) : initial;
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (saving || !saved) return undefined;
    const timer = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [saving, saved]);
  const commit = async changes => {
    setSaved(false);
    setSaved(await onSave(changes) !== false);
  };
  const [id, label] = settingsTab(tab) ?? SETTINGS_TABS[0];
  const page = useRef(null);
  useLayoutEffect(() => { page.current.scrollTop = 0; }, [id]);
  const settingsReady = Boolean(values);
  // The tabs whose settings come from the config (getSettings).
  const needsValues = ['general', 'safety', 'model-details', 'web', 'learning'].includes(id);

  return <main ref={page} className="page settings-page" aria-label="Settings">
    <div className="settings-layout">
      <SettingsTabs tab={id} onTab={onTab} />
      <div id={`settings-panel-${id}`} className="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${id}`}>
        <div className="settings-heading">
          <h2 className="settings-panel-title">{label}</h2>
          <SaveStatus saving={saving} error={error} saved={saved} />
        </div>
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
