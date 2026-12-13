// Settings: models and providers, the settings form, permission rules,
// subagents and custom tools. Main re-validates every field it is sent.
import { arg, chat, method, v } from './declare.js';

export default [
  method('getSettings', 'get-settings'),
  method('saveSettings', 'save-settings', { params: [arg('values')] }),
  method('providers', 'providers'),
  method('saveProvider', 'provider-save', { params: [arg('fields')] }),
  method('deleteProvider', 'provider-delete', { params: [arg('id')] }),
  method('enableProvider', 'provider-enable', { params: [arg('id')] }),
  // One model's context window in tokens (a whole number), or null to clear it.
  method('setModelWindow', 'provider-window', {
    params: [arg('id', v.string()), arg('model', v.string()), arg('tokens', v.nullOr(v.integer()))],
    invalid: 'Invalid context window.',
  }),
  method('providerModels', 'provider-models', { params: [arg('id')] }),
  method('checkProvider', 'provider-check', { params: [arg('fields')] }),
  method('setBalancing', 'provider-balance', { params: [arg('enabled')] }),
  method('refreshProviderCatalogs', 'provider-refresh-catalogs'),
  // With a chat id: that chat's model (and the default for new chats).
  method('useModel', 'use-model', { params: [arg('providerId'), arg('model'), chat({ optional: true })] }),
  method('permissions', 'permissions'),
  method('addPermission', 'permission-add', { params: [arg('rule')] }),
  // Removes a rule; id is the rule's id as listed. Main re-validates.
  method('removePermission', 'permission-remove', {
    params: [arg('index', v.integer()), arg('id', v.string({ pattern: 'PERMISSION_RULE_ID' }))],
    invalid: 'Invalid rule removal.',
  }),
  // Moves an allow or ask rule up or down; id is the rule's id as listed. Main re-validates.
  method('movePermission', 'permission-move', {
    params: [arg('index', v.integer()), arg('direction', v.oneOf('up', 'down')), arg('id', v.string({ pattern: 'PERMISSION_RULE_ID' }))],
    invalid: 'Invalid rule move.',
  }),
  method('subagents.view', 'subagents', {
    doc: {
      table: 'subagents',
      returns: '`{ enabled, profiles, warnings, limits }`',
      notes: 'Every built-in and personal subagent with its effective model and budget, its defaults, and whether it is on.',
    },
  }),
  method('subagents.save', 'subagents-save', {
    params: [arg('settings')],
    doc: {
      table: 'subagents',
      returns: '`view()` result',
      notes: '`{ enabled, profiles: { name: { enabled, model, maxRounds, maxToolCalls } } }`. Values equal to a subagent\'s defaults are dropped.',
    },
  }),
  method('subagents.create', 'subagent-create', {
    params: [arg('fields')],
    doc: {
      table: 'subagents',
      returns: '`view()` result',
      notes: '`{ name, description, access: \'read-only\'\\|\'act\', tools: \'read-only\'\\|\'all\'\\|\'list\', toolList, instructions }`; writes `{dataDir}/subagents/<name>.md`, never over an existing file.',
    },
  }),
  method('subagents.remove', 'subagent-delete', {
    params: [arg('name', v.string())],
    invalid: 'Invalid subagent.',
    doc: {
      table: 'subagents',
      returns: '`view()` result',
      notes: 'Personal subagents only; built-in ones can only be switched off.',
    },
  }),
  method('customTools', 'custom-tools'),
];
