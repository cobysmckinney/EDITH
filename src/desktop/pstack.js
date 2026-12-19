// Only fetch Markdown from the public Cursor plugin. Keep the reviewed
// copy in main so a save cannot fetch newer instructions or change owners.
import { randomUUID } from 'node:crypto';
import { firstProseParagraph } from '../plain-text.js';
import { readLimited } from '../http-body.js';
import { checkSourceSkill } from '../learning/from-source.js';
import { saveSkillText } from '../learning/skill-store.js';
import { botKnowledge } from '../bot-knowledge.js';

const CATALOG = 'https://api.github.com/repos/cursor/plugins/contents/pstack/skills?ref=main';
const ROOT = 'https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/';
const NAME = /^[a-z0-9][a-z0-9-]{0,56}$/;

async function download(url, limit, request) {
  const response = await request(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub could not return the pstack files (HTTP ${response.status}). Try again later.`);
  }
  const { bytes, truncated } = await readLimited(response, limit);
  if (truncated) throw new Error('This pstack file is too large to review here.');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export async function pstackCatalog(request = fetch) {
  const entries = JSON.parse(await download(CATALOG, 512 * 1024, request));
  if (!Array.isArray(entries)) throw new Error('Unexpected pstack catalog from GitHub.');
  const names = entries.filter(row => row?.type === 'dir' && typeof row.name === 'string' && NAME.test(row.name)).map(row => row.name);
  if (!names.length) throw new Error('No pstack skills found.');
  return [...new Set(names)].sort();
}

// Discard plugin permissions, hooks and model choices. No plugin code or
// supporting files are installed. Use the directory name as the identifier.
function procedure(name, raw) {
  const text = raw.replace(/\r\n?/g, '\n').trim();
  const metadata = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!metadata || !new RegExp(`^name: *["']?${name}["']? *$`, 'm').test(metadata[1])) {
    throw new Error('The pstack skill name does not match the selected folder.');
  }
  const body = text.slice(metadata[0].length).trim();
  if (!body) throw new Error('The pstack skill has no instructions.');
  return { summary: firstProseParagraph(body, 240), content: `# pstack · ${name}\n\nUse this workflow only when explicitly requested. Follow Orion’s approval rules. Use only available tools and report any unsupported steps.\n\n${body}` };
}

export function createPstackImporter(request = fetch) {
  let pending;
  async function preview(name) {
    if (typeof name !== 'string' || !NAME.test(name)) throw new Error('Invalid pstack skill.');
    const source = ROOT + name + '/SKILL.md';
    const { content, summary } = procedure(name, await download(source, 128 * 1024, request));
    const fields = { name: 'pstack-' + name, content };
    const checked = checkSourceSkill(fields, { source });
    const problem = checked.error || (checked.existing ? 'This bot already has this skill. Edit or archive that copy first.' : '');
    const id = randomUUID();
    pending = problem ? null : { id, owner: botKnowledge().id, fields, source, summary };
    return { id, name: fields.name, content, source, problem };
  }
  function install(id) {
    if (!pending || pending.id !== id || pending.owner !== botKnowledge().id) {
      throw new Error('Review this skill again for the selected bot.');
    }
    const { fields, source, summary } = pending;
    pending = null;
    const checked = checkSourceSkill(fields, { source });
    if (checked.error) throw new Error(checked.error);
    const { name, content, description } = checked;
    const saved = saveSkillText({ name, body: content, description: summary || description, source, mode: 'create' });
    return { name, version: saved.version };
  }
  return { preview, install };
}
