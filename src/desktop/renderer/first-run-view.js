// First run in three screens (#755, board M5): Welcome, Connect, and how
// much Wingman should ask. What the screens offer and send, apart from
// React. Pure; unit-tested in Node.
import { PROVIDER_PRESETS, OTHER_PRESET, DEFAULT_TOOL_MODE, findPreset, hasResource, presetAddress, presetConnection, formKey } from '../../provider-presets.js';
import { MODE_NAMES } from '../../approval-wording.js';

export const FIRST_RUN_SCREENS = Object.freeze(['welcome', 'connect', 'ask']);

// The services Connect offers, in order: the API presets (Google-compatible
// servers among them), any other OpenAI-compatible server, then the two
// local sign-ins.
//   kind: the provider's connection ('api', 'codex' or 'claude').
export const FIRST_RUN_SERVICES = Object.freeze([
  ...PROVIDER_PRESETS.map(preset => Object.freeze({ id: preset.id, name: preset.name, kind: 'api' })),
  Object.freeze({ id: OTHER_PRESET, name: 'Other server', kind: 'api' }),
  Object.freeze({ id: 'codex', name: 'Codex', kind: 'codex' }),
  Object.freeze({ id: 'claude', name: 'Claude Code', kind: 'claude' }),
]);

export const serviceOf = id => FIRST_RUN_SERVICES.find(service => service.id === id) ?? FIRST_RUN_SERVICES[0];

// The form's starting values: the first preset, nothing typed.
export const BLANK_CONNECTION = Object.freeze({ service: FIRST_RUN_SERVICES[0].id, apiUrl: '', resource: '', apiKey: '', model: '' });

// The address a connection reaches: a preset's (with its resource), what was
// typed for another server, nothing for a local sign-in.
export function connectionAddress(values) {
  const service = serviceOf(values.service);
  if (service.kind !== 'api') return '';
  const preset = findPreset(service.id);
  if (service.id === OTHER_PRESET || service.id === 'envision' || preset?.customAddress) return String(values.apiUrl ?? '').trim();
  return presetAddress(preset, values.resource);
}

// What still has to be filled before Test can run, in words, or '' when
// nothing does.
export function missingForCheck(values) {
  const service = serviceOf(values.service);
  if (service.kind !== 'api') return '';
  const preset = findPreset(service.id);
  if (hasResource(preset) && !connectionAddress(values)) return 'Enter the resource name.';
  if (service.id === 'envision' && !connectionAddress(values)) return 'Enter the complete Envision query URL.';
  if ((service.id === OTHER_PRESET || preset?.customAddress) && !connectionAddress(values)) return 'Enter the server address.';
  if (!preset?.keyless && !String(values.apiKey ?? '').trim()) return service.id === 'palantir' || service.id === 'envision-google' ? 'Paste the Foundry token.' : 'Paste the key.';
  return '';
}

// The fields a connection check takes (src/desktop/providers-controller.js):
// never a field only a save takes. A keyless local server is sent the
// placeholder key.
export function checkFields(values, model = '') {
  const service = serviceOf(values.service);
  const fields = { kind: service.kind, name: providerName(service), model: String(model ?? '').trim() };
  if (service.kind === 'api') {
    const preset = findPreset(service.id);
    const apiUrl = connectionAddress(values);
    Object.assign(fields, presetConnection(preset, apiUrl), { apiKey: formKey(String(values.apiKey ?? ''), { preset, provider: null, apiUrl }) });
  }
  return fields;
}

// The fields Continue saves: the checked ones, with the model and what the
// newest check of that model found (its tool mode, and whether the provider
// takes system messages, #791).
//   check: the newest check result for this model ({ toolMode, instructionRole }), or null.
export function saveFields(values, check) {
  const service = serviceOf(values.service);
  const model = String(values.model ?? '').trim();
  const fields = { ...checkFields(values, model) };
  if (service.kind === 'api') {
    fields.dialect ??= 'openai';
    fields.toolMode = check?.toolMode ?? findPreset(service.id)?.toolMode ?? DEFAULT_TOOL_MODE;
    if (typeof check?.instructionRole === 'string') fields.instructionRole = check.instructionRole;
  } else {
    fields.toolMode = 'bridge';
  }
  return fields;
}

// How the provider is named in the model picker. "Other server" has no
// name of its own: its address's host stands in (src/providers.js).
function providerName(service) {
  if (service.kind === 'codex') return 'Codex';
  if (service.kind === 'claude') return 'Claude Code';
  return service.id === OTHER_PRESET || findPreset(service.id)?.customAddress ? '' : service.name;
}

// Whether a check result lets Continue go on: the address answered and the
// key was not refused.
export function checkPassed(check) {
  return Boolean(check && !check.running && !check.error && check.reachable !== false && check.auth !== 'rejected');
}

// "I don't have a key": what to ask whoever runs the model server for,
// ready to copy into a message.
export const NO_KEY_REQUEST = [
  "I'd like to use Wingman, a general-purpose AI agent, on my computer.",
  'It needs access to an AI model service that you approve:',
  '• the service\'s address (an OpenAI-compatible endpoint, for example an Azure OpenAI resource)',
  '• a key for it',
  '• which model to use',
  'Wingman keeps the key on this computer and sends my requests only to that service.',
].join('\n');

// How much Wingman asks, chosen on the third screen: the same two choices as
// The default approval mode in Settings. Asks first is chosen for you (#751).
// Plans first is a chat's mode, chosen in each chat's message box, not a
// default (PLANS_FIRST_NOTE says so on the screen).
export const FIRST_RUN_MODES = Object.freeze(['ask', 'auto'].map(id => Object.freeze({
  id, label: MODE_NAMES[id].label, description: id === 'ask' ? `${MODE_NAMES[id].description} Recommended.` : MODE_NAMES[id].description,
})));
export const DEFAULT_FIRST_RUN_MODE = 'ask';
export const PLANS_FIRST_NOTE = `${MODE_NAMES.plan.label}, where Wingman looks around and shows a plan before it changes anything, is available below the message box.`;

// What the third screen saves: new chats start in Asks first unless
// Works on its own was chosen (CONFIRM_TOOLS, as Settings, Asking and
// safety saves it). No other setting.
export function modeSettings(mode) {
  return { confirmTools: mode !== 'auto' };
}
