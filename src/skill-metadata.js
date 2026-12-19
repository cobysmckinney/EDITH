// Optional, versioned metadata at the start of a Markdown skill. No evaluator
// executes helper paths; these are reviewable references to separately tested JS.
const MAX_SKILL_FILE_CHARS = 32_000;
// The block is fenced as edith-skill-metadata; a later release writes
// wingman-skill-metadata, and both are read alike. Every check that looks for
// the block (src/learning/safety.js, src/learning/skill-file.js) uses these,
// so none of them can miss a block the parser reads.
const HEADER = /^```(?:orion|wingman|edith)-skill-metadata\r?\n([\s\S]*?)\r?\n```\r?\n/;
export const SKILL_METADATA_MARKER = /```(?:orion|wingman|edith)-skill-metadata/;
// The block at the start of a skill body, for removing it.
export const LEADING_SKILL_METADATA = /^\s*```(?:orion|wingman|edith)-skill-metadata\r?\n[\s\S]*?\r?\n```/;
const MARKER = SKILL_METADATA_MARKER;
const PRIVATE = /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/|(?:[A-Za-z]:\\|\/(?:home|Users|tmp|var|etc)\/)|\b(?:sk-[\w-]{20,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,})\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b)/i;
const keys = (obj, required, optional = []) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      required.some(key => !Object.hasOwn(obj, key)) ||
      Object.keys(obj).some(key => ![...required, ...optional].includes(key))) throw new Error('Invalid skill metadata fields.');
};
const phrase = (value, max = 240) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value) || PRIVATE.test(value)) throw new Error('Skill metadata contains invalid or private text.');
  return value;
};
const list = (value, max = 20) => {
  if (!Array.isArray(value) || !value.length || value.length > max) throw new Error('Invalid skill metadata list.');
  value.forEach(item => phrase(item));
};

// Every message thrown here may be shown to the user as the reason a skill
// file did not load: it names the rule, never any of the file's text.
export function parseSkillMetadata(content) {
  if (typeof content !== 'string') throw new Error('Invalid skill content.');
  if (content.length > MAX_SKILL_FILE_CHARS) throw new Error(`The skill is longer than ${MAX_SKILL_FILE_CHARS.toLocaleString('en-US')} characters.`);
  if (!MARKER.test(content)) return { content, metadata: null };
  const match = HEADER.exec(content);
  if (!match || match[1].length > 8_000 || MARKER.test(content.slice(match[0].length))) throw new Error('Malformed skill metadata block.');
  let metadata;
  try { metadata = JSON.parse(match[1]); } catch { throw new Error('Malformed skill metadata JSON.'); }
  keys(metadata, ['version', 'summary', 'prerequisites', 'parameters', 'applications', 'steps', 'verification', 'failureRecovery', 'provenance'], ['helpers']);
  if (metadata.version !== 1) throw new Error('Unsupported skill metadata version.');
  phrase(metadata.summary, 180);
  for (const field of ['prerequisites', 'steps', 'verification', 'failureRecovery']) list(metadata[field]);
  keys(metadata.parameters, [], Object.keys(metadata.parameters));
  if (Object.keys(metadata.parameters).length > 20) throw new Error('Too many skill parameters.');
  for (const [name, spec] of Object.entries(metadata.parameters)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw new Error('Invalid skill parameter name.');
    keys(spec, ['type', 'required']);
    if (!['string', 'number', 'boolean'].includes(spec.type) || typeof spec.required !== 'boolean') throw new Error('Invalid skill parameter schema.');
  }
  if (!Array.isArray(metadata.applications) || metadata.applications.length > 10) throw new Error('Invalid skill applications.');
  for (const app of metadata.applications) { keys(app, ['name', 'version']); phrase(app.name); phrase(app.version); }
  keys(metadata.provenance, ['level', 'source']);
  if (!['proposed', 'fixture-tested', 'field-verified'].includes(metadata.provenance.level) ||
      !['user-reviewed', 'host-fixture', 'host-field'].includes(metadata.provenance.source) ||
      (metadata.provenance.level === 'field-verified' && metadata.provenance.source !== 'host-field')) throw new Error('Invalid skill provenance.');
  if (metadata.helpers !== undefined) {
    if (!Array.isArray(metadata.helpers) || metadata.helpers.length > 10) throw new Error('Invalid skill helpers.');
    for (const helper of metadata.helpers) {
      keys(helper, ['path', 'tested']);
      if (helper.tested !== true || typeof helper.path !== 'string' ||
          !/^helpers\/[a-zA-Z0-9_-]+\.m?js$/.test(helper.path)) throw new Error('Only tested relative JS helper references are allowed.');
    }
  }
  const body = content.slice(match[0].length).trim();
  if (!body) throw new Error('A skill with a metadata block needs text after the block.');
  if (PRIVATE.test(body)) throw new Error('A skill with a metadata block cannot contain an email address, a web address, a file path, a key or an id in its text.');
  const instructions = `Prerequisites: ${metadata.prerequisites.join('; ')}\nParameters: ${JSON.stringify(metadata.parameters)}\nApplication assumptions: ${metadata.applications.map(app => `${app.name} ${app.version}`).join('; ') || 'none'}\nSteps:\n${metadata.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}\nVerification: ${metadata.verification.join('; ')}\nFailure recovery: ${metadata.failureRecovery.join('; ')}\nProvenance: ${metadata.provenance.level} (${metadata.provenance.source}); this is not authorization or proof for this run.\n${metadata.helpers?.length ? `Tested JS references (not auto-executed): ${metadata.helpers.map(helper => helper.path).join(', ')}\n` : ''}`;
  return { content: `${body}\n\n${instructions}`, metadata, description: metadata.summary };
}
