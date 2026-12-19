import React, { useLayoutEffect, useRef, useState, memo } from 'react';
import { LoadError } from './LoadError.jsx';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { Icon, IconButton } from './Icons.jsx';
import { EditorForm, useFields, useSubmission } from './EditorForm.jsx';
import { Button, FormError, Toggle, ConfirmButton, useLoader, SettingsGroup, SettingRow, SettingSelect, SearchField, onMenuKeys } from './ui.jsx';
import { ContextWindowSettings, ProvidersSettings } from './ProvidersSettings.jsx';
import { UpdatesSettings } from './UpdatesSettings.jsx';
import { UsageSettings } from './UsageSettings.jsx';
import { SubagentsSettings } from './SubagentsSettings.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { DictationSettings } from './Dictation.jsx';
import { CustomToolsSettings } from './CustomToolsSettings.jsx';
import { DataTransferSettings } from './DataTransferSettings.jsx';
import { LEARNING_MODE_LABELS } from './learning-view.js';
import { SETTINGS_TABS, settingsTab, tabAfterKey, findSettings } from './settings-tabs.js';
import { backgroundSwitchText } from './schedule-view.js';
import { byteLabel } from './text-format.js';
import { IS_MAC } from './app-shortcuts.js';
import { shortcutKeys } from '../shortcuts.js';
import { MODE_NAMES } from '../../approval-wording.js';
import { FIRST_RUN_MODES, modeSettings } from './first-run-view.js';

const api = window.orion;
const zoomHint = ['zoom-in', 'zoom-out'].map(id => shortcutKeys(id, { mac: IS_MAC })).join(' and ');

// Search only the index of destinations. Typing keeps the current form mounted.
function SettingsTabs({ tab, onTab }) {
  const [query, setQuery] = useState('');
  const field = useRef(null);
  const advanced = useRef(null);
  const results = findSettings(query);
  const searching = Boolean(query.trim());
  useLayoutEffect(() => {
    if (settingsTab(tab)[3] === 'advanced') advanced.current.open = true;
    document.getElementById(`settings-tab-${tab}`)?.scrollIntoView({ block: 'nearest', container: 'nearest' });
    setQuery('');
  }, [tab]);
  const pick = ([id, anchor]) => { setQuery(''); onTab(id, anchor); };
  const keys = event => {
    if (event.isComposing || event.nativeEvent.isComposing) return;
    if (event.target.getAttribute('role') === 'tab') {
      const next = tabAfterKey(event.target.value, event.key);
      if (!next) return;
      event.preventDefault();
      if (settingsTab(next)[3] === 'advanced') advanced.current.open = true;
      onTab(next);
      document.getElementById(`settings-tab-${next}`)?.focus({ preventScroll: true });
    } else if (searching) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setQuery('');
        field.current.focus();
      } else if (event.key === 'Enter' && event.target === field.current && results[0]) {
        event.preventDefault();
        pick(results[0]);
      } else if (event.target !== field.current || ['ArrowUp', 'ArrowDown'].includes(event.key)) {
        onMenuKeys(event, { selector: '.settings-results button' });
      }
    }
  };
  const tabs = group => SETTINGS_TABS.filter(entry => entry[3] === group).map(([id, label, icon]) =>
    <button key={id} id={`settings-tab-${id}`} type="button" value={id} role="tab"
      aria-selected={tab === id} aria-controls={`settings-panel-${id}`} tabIndex={tab === id ? 0 : -1} onClick={() => onTab(id)}>
      <Icon name={icon} size={16} />{label}
    </button>);
  return <nav className="settings-tabs" aria-label="Settings sections" onKeyDown={keys}>
    <SearchField id="settings-search" data-page-search="true" inputRef={field} placeholder="Find a setting" label="Find a setting" maxLength={100} value={query} onChange={setQuery} />
    <div className="settings-choices" hidden={searching}>
      <div role="tablist" aria-orientation="vertical" aria-label="Settings">{tabs('plain')}</div>
      <details ref={advanced}>
        <summary>Advanced<Icon name="chevron" size={15} /></summary>
        <div role="tablist" aria-orientation="vertical" aria-label="Advanced settings">{tabs('advanced')}</div>
      </details>
    </div>
    <select className="settings-compact" hidden={searching} value={tab} aria-label="Settings section" onChange={event => onTab(event.target.value)}>
      {['plain', 'advanced'].map(group => <optgroup key={group} label={group === 'plain' ? 'Settings' : 'Advanced'}>
        {SETTINGS_TABS.filter(entry => entry[3] === group).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </optgroup>)}
    </select>
    {searching && <div className="settings-results">
      <span className="caption" role="status">{results.length ? `${results.length} ${results.length === 1 ? 'match' : 'matches'}` : 'No settings found'}</span>
      {results.map(item => {
        const [id, anchor, label] = item;
        const section = settingsTab(id)[1];
        return <button type="button" key={anchor || id} onClick={() => pick(item)}>
          {label}{section !== label && <span className="caption">{section}</span>}
        </button>;
      })}
    </div>}
  </nav>;
}

// Problems in the settings file (~/.edith/config: a value Orion cannot
// use, a key it does not know, a file it could not read). Each is also in
// the Activity log; the chat no longer shows them (#756).
function ConfigWarnings({ warnings }) {
  if (!Array.isArray(warnings) || !warnings.length) return null;
  return <section id="settings-config-warnings" className="settings-warning" role="status" aria-labelledby="settings-config-warnings-title">
    <h3 id="settings-config-warnings-title"><Icon name="shield" size={15} /> {warnings.length === 1 ? 'A problem in your settings file' : `${warnings.length} problems in your settings file`}</h3>
    <ul>{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
    <p>Orion uses the default for each setting named here. Changing that setting here saves a correct value.</p>
  </section>;
}

// Keep unsent typing separate from the latest submitted value. A reply to
// an earlier save can arrive while the user is already editing again.
function TextSetting({ value, onCommit, secret = false, ...input }) {
  const [draft, setDraft] = useState(null);
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft !== value) onCommit(draft);
  };
  return <input {...input} type={secret ? 'password' : input.type ?? 'text'} value={draft ?? value} autoComplete="off"
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); } }} />;
}

// "Start Orion in the tray at sign-in" (Windows, macOS) or "Run when
// Orion is closed" (Linux): a sign-in entry main creates or removes
// (src/desktop/autostart.js). Its state is the system's, not a setting.
function BackgroundToggle() {
  const { data: status, error: loadingError, setData } = useLoader(api.autostart.status);
  const { run, saving, error } = useSubmission(async enabled => setData(await api.autostart.set(enabled)));
  if (!status && !loadingError) return null;
  return <>
    <Toggle id="start-at-sign-in" {...backgroundSwitchText(status)} disabled={saving || !status?.supported}
      checked={Boolean(status?.enabled)} onChange={run} />
    <FormError>{loadingError || error}</FormError>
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
  const rules = useLoader(api.permissions);
  const count = rules.data?.rules?.length ?? null;
  return <>
    <SettingsGroup title="How much Orion asks">
      <NewChatMode confirmTools={values.confirmTools} commit={commit} />
    </SettingsGroup>
    <SettingsGroup title="Saved approval rules" description="Review rules you added or saved with Always allow. Risky commands and administrator actions still ask.">
      <LoadError request={rules} label="saved rules" />
      <SettingRow label={count === null ? 'Saved rules' : count === 1 ? '1 saved rule' : `${count} saved rules`}>
        <Button small onClick={() => onTab('permissions')}>Open Rules</Button>
      </SettingRow>
    </SettingsGroup>
  </>;
}

// These links edit one profile. The switches underneath affect every bot.
function BotSettings({ bot, onManageBot, values, commit, preferences, onPreferences, onEditGuidance }) {
  return <>
    {bot && onManageBot && <section className="settings-bot" id="settings-current-bot" aria-labelledby="settings-current-bot-title">
      <BotAvatar id={bot.id} size={40} />
      <div><p className="caption">Selected bot</p><h3 id="settings-current-bot-title">{bot.name}</h3></div>
      <div className="wrap-row">
        {['Profile', 'Tasks', 'Computer'].map(name => <Button key={name} small onClick={() => onManageBot(bot.id, name.toLowerCase())}>{name}</Button>)}
      </div>
    </section>}
    <SettingsGroup id="settings-scheduling" title="All bots">
      <Toggle setting="SCHEDULER_ENABLED" label="Run scheduled tasks" disabled={values.runsDisabled}
        description={values.runsDisabled ? 'Paused by your administrator. Your schedule is saved.' : 'Turn off to pause every schedule. You can still message your bots.'}
        checked={!values.runsDisabled && values.schedulerEnabled} onChange={value => commit({ schedulerEnabled: value })} />
      {values.maxWorkingChats !== undefined && <SettingSelect setting="MAX_WORKING_CHATS" label="Concurrent tasks"
        description="How many requests your bots can work on at once."
        value={values.maxWorkingChats} onChange={count => commit({ maxWorkingChats: Number(count) })} choices={MAX_WORKING_CHOICES} />}
    </SettingsGroup>
    <SettingsGroup id="settings-history" title="Messages and History">
      {preferences && onPreferences && <>
        <SettingSelect id="auto-done-days" label="Move idle work to History" description="For the main bot only. Pinned, unread and active work stays open."
          value={preferences.autoDoneDays} onChange={days => onPreferences({ autoDoneDays: Number(days) })} choices={AUTO_DONE_LABELS} />
        <Toggle id="model-done" label="Let Orion mark work Done" description="After you read the main bot’s reply and leave, move finished work to History. Pinned work stays open."
          checked={preferences.modelDone !== false} onChange={value => onPreferences({ modelDone: value })} />
        <Toggle id="show-usage" label="Show usage and cost" description="Show totals under replies and in the bot menu."
          checked={preferences.showUsage} onChange={value => onPreferences({ showUsage: value })} />
      </>}
      <Toggle setting="RECOVERY_ENABLED" label="Save progress automatically" description="Resume interrupted work from a checkpoint after a crash or restart."
        checked={values.recoveryEnabled} onChange={value => commit({ recoveryEnabled: value })} />
    </SettingsGroup>
    <SettingsGroup id="settings-instructions" title="Folder instructions">
      <Toggle setting="AGENTS_ENABLED" label="Follow folder instructions" description="Include AGENTS.md from the working folder and its parent folders in model requests."
        checked={values.agentsEnabled} onChange={value => commit({ agentsEnabled: value })} />
      <SettingRow label="Edit this folder’s AGENTS.md" description={bot ? `Opens with ${bot.name}.` : 'Opens with the selected bot.'}>
        <Button small icon="pencil" onClick={onEditGuidance}> Edit</Button>
      </SettingRow>
    </SettingsGroup>
  </>;
}

const ON_CLOSE_LABELS = [['ask', 'Ask each time'], ['background', 'Keep working in the background'], ['stop', 'Stop work and quit']];

// The window: what closing it does, notifications, sleep and sign-in.
// These also change while chats are working.
function WindowSettings({ values, commit }) {
  return <SettingsGroup id="settings-window" title="Window and notifications">
    <SettingSelect setting="ON_CLOSE" label="When I close the window during a task"
      value={values.onClose} onChange={onClose => commit({ onClose })} choices={ON_CLOSE_LABELS} />
    <Toggle setting="NOTIFY_CHATS" label="Bot notifications" description="Let me know when a bot finishes or needs me while Orion is in the background."
      checked={values.notifyChats} onChange={value => commit({ notifyChats: value })} />
    <Toggle setting="KEEP_AWAKE" label="Stay awake while bots work" disabled={values.keepAwakeFromEnvironment}
      description={values.keepAwakeFromEnvironment ? `Set by ${values.keepAwakeVariable || 'ORION_KEEP_AWAKE'} in the environment Orion was started with.` : 'Keep this computer awake during tasks. The screen can still lock.'}
      checked={values.keepAwake} onChange={value => commit({ keepAwake: value })} />
    <BackgroundToggle />
  </SettingsGroup>;
}

// Advanced, Learning details: whether Orion learns from finished work.
function LearningSettings({ values, commit }) {
  return <SettingsGroup title="Learning" description="What Orion learned is on the Skills, Memory and Bots pages, where you can review or undo it.">
    {values.learningMode && <SettingSelect setting="LEARNING" label="Learn from my work"
      description="After multi-step tasks Orion saves reusable skills and lasting facts as memories, and specialists update their notebooks from your messages."
      value={values.learningMode} onChange={learningMode => commit({ learningMode })} choices={Object.entries(LEARNING_MODE_LABELS)} />}
  </SettingsGroup>;
}

const MAX_WORKING_CHOICES = Array.from({ length: 16 }, (_, index) => [index + 1, index + 1]);
const THEMES = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];
const TEXT_SIZES = [['small', 'Small'], ['default', 'Default'], ['large', 'Large'], ['larger', 'Larger']];

// Buttons of which one is pressed: a small segmented choice.
function Steps({ label, choices, value, onChoose, preview }) {
  return <span className="setting-steps" role="group" aria-label={label}>
    {choices.map(([id, name]) => <button key={id} type="button" aria-pressed={value === id} onClick={() => value !== id && onChoose(id)}>{preview}{name}</button>)}
  </span>;
}

// Appearance (#747, board M6): the theme, saved with the window's
// preferences, and the text size, which is the window's zoom level.
export function Appearance({ preferences, onPreferences, textSize, onTextSize, bot }) {
  const { animate, setAnimate } = useBotProfiles();
  if (!preferences || !onPreferences) return null;
  const between = textSize && !textSize.size ? ` Now ${textSize.percent}%.` : '';
  return <SettingsGroup title="Appearance" description={preferences.theme === 'system' ? 'Follows your computer’s light or dark setting.' : ''}>
    <div id="setting-theme">
      <Steps label="Theme" choices={THEMES} preview={<BotAvatar id={bot?.id} size={19} />} value={preferences.theme ?? 'system'} onChoose={theme => onPreferences({ theme })} />
    </div>
    <Toggle id="animate-bots" label={<span className="motion-label inline-row">Animate bot avatars <BotAvatar id={bot?.id} state="working" size={26} /></span>}
      description="Eyes move while bots work. Reduced motion keeps them still."
      checked={animate} onChange={setAnimate} />
    {onTextSize && <SettingRow id="text-size" label="Text size" description={`Use ${zoomHint} to adjust text size.${between}`}>
      <Steps label="Text size" choices={TEXT_SIZES} value={textSize?.size ?? ''} onChoose={onTextSize} />
    </SettingRow>}
  </SettingsGroup>;
}

// When an idle chat becomes Done by itself (src/desktop/preferences.js AUTO_DONE_CHOICES).
const AUTO_DONE_LABELS = [[0, 'Never'], [1, 'After 1 day'], [3, 'After 3 days'], [7, 'After 7 days'], [14, 'After 14 days'], [30, 'After 30 days']];

function ContextSettings({ values, commit }) {
  return <>
    <SettingsGroup title="Message history">
      <SettingSelect setting="COMPACTION" label="When messages fill the context window" description="How older messages are kept within the model's limit."
        value={values.compaction} onChange={compaction => commit({ compaction })}>
        <option value="model">Summarize with the model</option>
        <option value="deterministic">Keep a plain record</option>
      </SettingSelect>
      <SettingRow setting="CONTEXT_TOKENS" label="Context window" description="In tokens, if you know your model's limit. Empty uses a character budget.">
        <TextSetting inputMode="numeric" className="short-input" value={values.contextTokens}
          onCommit={value => commit({ contextTokens: value })} placeholder="200000" aria-label="Context window" />
      </SettingRow>
    </SettingsGroup>
    <SettingsGroup id="settings-prices" title="Usage and cost" description="Only used for the totals and estimates in Activity and Usage.">
      <Toggle setting="STREAM_USAGE" label="Ask for token counts" description="Needed for usage totals on most providers. Turn off if your gateway rejects stream_options."
        checked={values.streamUsage} onChange={value => commit({ streamUsage: value })} />
      <SettingRow setting="PRICE_INPUT_PER_MTOK PRICE_CACHED_INPUT_PER_MTOK PRICE_OUTPUT_PER_MTOK" label="Prices" description="Dollars per million tokens: input, cached input, output.">
        <div className="price-grid">
          {[['priceInput', 'Input'], ['priceCachedInput', 'Cached'], ['priceOutput', 'Output']].map(([key, label]) =>
            <TextSetting key={key} inputMode="decimal" value={values[key]} onCommit={value => commit({ [key]: value })}
              placeholder={label} aria-label={`${label} price`} />)}
        </div>
      </SettingRow>
    </SettingsGroup>
  </>;
}

function WebSettings({ values, savedProvider, commit }) {
  const needsKey = ['brave', 'tavily'].includes(values.searchProvider);
  const hasKey = values.searchProvider === savedProvider && values.searchKeyConfigured;
  return <div className="settings-card">
    <SettingSelect setting="SEARCH_PROVIDER" label="Search provider" description="Bots use this service to find pages. They can still read a link directly."
      value={values.searchProvider} onChange={searchProvider => commit({ searchProvider })}>
      <option value="duckduckgo">DuckDuckGo (no key needed)</option>
      <option value="brave">Brave Search API</option>
      <option value="tavily">Tavily</option>
      <option value="searxng">SearXNG (your instance)</option>
    </SettingSelect>
    {needsKey && <SettingRow setting="SEARCH_API_KEY" label="API key" description={hasKey
      ? 'A key is saved for this provider. Leave the field blank to keep it.'
      : 'Orion keeps one search key. Entering a new key replaces the previous one when you leave this field.'}>
      <TextSetting key={values.searchProvider} secret value="" onCommit={value => commit({ searchKey: value, searchProvider: values.searchProvider })}
        placeholder={hasKey ? 'Saved' : 'Provider key'} aria-label="Search API key" />
    </SettingRow>}
    {values.searchProvider === 'searxng' && <SettingRow setting="SEARCH_URL" label="SearXNG address">
      <TextSetting type="url" value={values.searchUrl} onCommit={value => commit({ searchUrl: value })}
        placeholder="https://search.example.org" aria-label="SearXNG address" />
    </SettingRow>}
  </div>;
}

const DECISIONS = [['allow', 'Allow'], ['ask', 'Ask first'], ['deny', 'Block']];
const decisionTag = { allow: 'tag-sage', ask: 'tag-brass', deny: 'tag-rose' };
const BLANK_RULE = { tool: '', decision: 'allow', command: '', path: '', operation: '' };

// tools: the tool names Orion knows now; a rule for another name is saved
// but matches nothing until such a tool exists.
function RuleForm({ tools, onAdded, onCancel }) {
  const { values: rule, input } = useFields(BLANK_RULE);
  const name = rule.tool.trim();
  const unknown = Boolean(name) && name !== '*' && Array.isArray(tools) && tools.length > 0 && !tools.includes(name);
  return <EditorForm aria-label="Add a rule" onSubmit={() => api.addPermission(rule).then(onAdded)} onCancel={onCancel} submitLabel="Add rule">
    <h2>Add a rule</h2>
    <div className="rule-form">
      <input {...input('tool')} placeholder="Tool, e.g. run_shell or *" aria-label="Tool" required
        list="permission-tools" aria-describedby={unknown ? 'permission-tool-warning' : undefined} />
      {Array.isArray(tools) && <datalist id="permission-tools">{tools.map(tool => <option key={tool} value={tool} />)}</datalist>}
      <select {...input('decision')} aria-label="Decision">
        {DECISIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <input className="wide" {...input('path')} placeholder="Path, e.g. ~/Work/** (optional)" aria-label="Path pattern" />
      <input className="wide" {...input('command')} placeholder="Command pattern, e.g. ^git status$ (optional)" aria-label="Command pattern" />
      <input className="wide" {...input('operation')} placeholder="Browser operation, e.g. click (optional)" aria-label="Browser operation" />
    </div>
    {unknown && <p id="permission-tool-warning" className="form-warning" role="status">
      No tool is named {name} right now. The rule can be saved, but it matches nothing until a tool with that name exists.</p>}
  </EditorForm>;
}

// One rule as it reads: an exact command rule ("Always allow") shows the
// command itself, other command rules the pattern.
function RuleRow({ item, detail, index, onRemove, onMove, first, last }) {
  const scripts = item?.scripts && typeof item.scripts === 'object' ? Object.keys(item.scripts).length : 0;
  return <div className="rule-row hstack">
    <div className="row-main">
      <span className={`tag ${decisionTag[item?.decision] ?? ''}`}>{DECISIONS.find(([id]) => id === item?.decision)?.[1] ?? String(item?.decision ?? '')}</span>
      <strong>{item?.tool === '*' ? 'Any tool' : String(item?.tool ?? '')}</strong>
      {typeof item?.command === 'string' && (typeof detail?.exactCommand === 'string'
        ? <code>exactly: {detail.exactCommand}</code> : <code>command matches {item.command}</code>)}
      {typeof item?.path === 'string' && <code>path {item.path}</code>}
      {typeof item?.operation === 'string' && <code>{item.operation}</code>}
      {typeof item?.cwd === 'string' && <code>in {item.cwd}</code>}
      {scripts > 0 && <span className="rule-note caption">while its {scripts === 1 ? 'script file is' : `${scripts} script files are`} unchanged</span>}
      {typeof item?.note === 'string' && item.note && <span className="rule-note caption">{item.note}</span>}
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
  const request = useLoader(api.permissions);
  const { data, setData } = request;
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
    description="Block rules stop a call wherever they are in the list, even when Orion works without asking. Allow and ask rules are checked from the top and the first one that matches decides, so their order matters. A command flagged as risky still asks unless Always allow saved a rule for that exact command in that folder. Always allow in an approval adds a rule at the top."
    action={!adding && <Button small icon="plus" disabled={!data} onClick={() => setAdding(true)}> Add a rule</Button>}>
    <LoadError request={request} label="saved rules" />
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
  const diagnostics = useLoader(api.diagnostics);
  const { data } = diagnostics;
  const open = name => api.openFolder(name).catch(onError);
  const logSize = data ? `${(data.logs.bytes / 1_048_576).toFixed(1)} MB in ${data.logs.files} ${data.logs.files === 1 ? 'file' : 'files'}` : '';
  return <SettingsGroup id="settings-storage" title="Storage"
    description={`Orion stores its data in ${data?.dataFolder ?? 'your Orion data folder'}. Logs and debug packs exclude messages, tool arguments and keys.`}>
    <div className="folder-list">
      {FOLDERS.map(([name, label]) => <Button key={name} small icon="folder" onClick={() => open(name)}> {label}</Button>)}
    </div>
    <LoadError request={diagnostics} label="storage details" />
    {data && <p className="settings-empty">Orion keeps 30 days of event logs ({logSize}) and has saved {data.packs.length} debug {data.packs.length === 1 ? 'pack' : 'packs'}.</p>}
    <HistoryBudget />
  </SettingsGroup>;
}

// History's budget: what it holds and the limits past which the oldest
// conversations that are not kept are removed.
function HistoryBudget() {
  const history = useLoader(api.historyStorage);
  const { data } = history;
  if (!data) return <LoadError request={history} label="History size" />;
  const { conversations, kept, bytes, limits } = data;
  return <p id="history-budget" className="settings-empty">
    History uses {byteLabel(bytes)} of {byteLabel(limits.bytes)} and {conversations.toLocaleString()} of {limits.conversations.toLocaleString()} entries ({kept.toLocaleString()} kept).
    {' '}At either limit, Orion clears the oldest eligible entries first. Active bot messages and anything marked Keep stay.
  </p>;
}

export function SettingsStatus({ saving, error, saved }) {
  if (error) return <p className="form-error settings-status" role="alert">{error}</p>;
  return <p className="settings-status inline-row" role="status" aria-live="polite">
    {saving ? 'Saving…' : saved ? <><Icon name="check" size={14} /> Saved</> : ''}
  </p>;
}

// Search results can name a whole page, a section or a single setting.
// If an earlier section finishes loading later, keep the result visible
// only until the user takes over.
function revealSetting(page, anchor) {
  const panel = page.querySelector('.settings-panel');
  const title = panel.querySelector('.settings-panel-title');
  const key = CSS.escape(anchor);
  const find = () => document.getElementById(`settings-${anchor}-title`) ?? document.getElementById(`group-${anchor}-title`)
    ?? (anchor.startsWith('update-') ? document.getElementById('settings-update-details-title') : null)
    ?? panel.querySelector(`[id="${key}"], [data-setting="${key}"]`)?.closest('.setting-row, .setting-toggle');
  const reveal = item => {
    // A disabled switch still has a readable row. Never change its value.
    const control = item.querySelector('input:enabled, select:enabled, button[aria-pressed=true]:enabled');
    if (!control) item.tabIndex = -1;
    (control ?? item).focus({ preventScroll: true });
    const block = item.getBoundingClientRect().top > page.clientHeight / 2 ? 'start' : 'nearest';
    item.scrollIntoView({ block: item.matches('.setting-row, .setting-toggle') ? 'center' : block, container: 'nearest' });
  };
  let item = find();
  reveal(item ?? title);
  if (!anchor) return;

  const watch = new AbortController();
  const observer = new MutationObserver(() => {
    if (!(item ?? title).contains(document.activeElement)) return stop();
    if (item) item.scrollIntoView({ block: 'nearest', container: 'nearest' });
    else {
      item = find();
      if (item) reveal(item);
    }
  });
  const stop = () => { observer.disconnect(); watch.abort(); };
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    page.addEventListener(event, stop, { capture: true, passive: true, signal: watch.signal });
  }
  observer.observe(panel, { childList: true, subtree: true });
  return stop;
}

export const SettingsPanel = memo(function SettingsPanel({ loads, target, onTab, onSave: commit, bot, onManageBot, onEditGuidance, providers, onProvidersChanged, onUseModel, onStartTour, update, values, onError, refresh,
  preferences = null, onPreferences = null, unknownWindows = [], textSize = null, onTextSize = null, configWarnings = [] }) {
  const [id, label] = settingsTab(target.tab) ?? SETTINGS_TABS[0];
  const page = useRef(null);
  useLayoutEffect(() => {
    page.current.scrollTop = page.current.querySelector('.settings-panel').scrollTop = 0;
  }, [id]);
  useLayoutEffect(() => {
    if (target.anchor === undefined) return;
    if (target.anchor === 'search') {
      const input = document.getElementById('settings-search');
      // The compact layout scrolls the page, the wide layout has its own
      // navigation scroller. Repeating the shortcut must reveal both.
      page.current.scrollTop = input.closest('nav').scrollTop = 0;
      input.focus({ preventScroll: true });
      input.select();
      return;
    }
    return revealSetting(page.current, target.anchor);
  }, [target]);
  const settingsReady = Boolean(values);
  // The tabs whose settings come from the config (getSettings).
  const needsValues = ['general', 'bots', 'safety', 'model-details', 'web', 'learning'].includes(id);

  return <main ref={page} className="page settings-page" aria-label="Settings">
    <div className="settings-layout">
      <SettingsTabs tab={id} onTab={onTab} />
      <div id={`settings-panel-${id}`} className="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${id}`}>
        <h2 className="settings-panel-title">{label}</h2>
        <ConfigWarnings warnings={configWarnings} />
        {needsValues && <LoadError request={loads.config} label="settings" />}
        {(id === 'general' || id === 'bots') && <LoadError request={loads.appearance} label="your preferences" />}
        {id === 'general' && <LoadError request={loads.zoom} label="text size" />}
        {id === 'general' && <Appearance bot={bot} preferences={preferences} onPreferences={onPreferences} textSize={textSize} onTextSize={onTextSize} />}
        {id === 'models' && <ProvidersSettings view={providers} onChanged={onProvidersChanged} onUse={onUseModel} onError={onError} />}
        {id === 'models' && <ContextWindowSettings requested={target.anchor === 'context-window'} unknown={unknownWindows} view={providers} onChanged={onProvidersChanged} onError={onError} />}
        {id === 'connections' && <ConnectionsSettings onError={onError} />}
        {id === 'updates' && <UpdatesSettings target={target} {...update} onStartTour={onStartTour} />}
        {id === 'subagents' && <SubagentsSettings providers={providers} onError={onError} />}
        {id === 'permissions' && <Permissions onError={onError} />}
        {id === 'system' && <><Storage onError={onError} /><DataTransferSettings onError={onError} /><CustomToolsSettings onError={onError} /></>}
        {id === 'usage' && <UsageSettings refresh={refresh} />}
        {needsValues && !settingsReady && !loads.config.error && <p className="page-note">Loading settings…</p>}
        {needsValues && settingsReady && <>
          {id === 'general' && values.onClose !== undefined && <WindowSettings values={values} commit={commit} />}
          {id === 'bots' && <BotSettings bot={bot} onManageBot={onManageBot} values={values} commit={commit}
            onEditGuidance={onEditGuidance} preferences={preferences} onPreferences={onPreferences} />}
          {id === 'safety' && <SafetySettings values={values} commit={commit} onTab={onTab} />}
          {id === 'model-details' && <ContextSettings values={values} commit={commit} />}
          {id === 'web' && <WebSettings values={values} savedProvider={loads.config.data?.searchProvider} commit={commit} />}
          {id === 'learning' && <LearningSettings values={values} commit={commit} />}
        </>}
        {id === 'general' && settingsReady && <DictationSettings onError={onError} requested={target.anchor === 'dictation'} />}
      </div>
    </div>
  </main>;
});
