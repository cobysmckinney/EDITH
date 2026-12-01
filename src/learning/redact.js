// Credential scrubbing for everything the learning loop sends to a model or
// writes to disk: task digests, learned skills and the session search index.
// Redaction replaces the secret value and keeps the surrounding text, so a
// step such as "Connect-Server -Password <redacted>" stays readable.
export const REDACTED = "<redacted>";

// Values that name where a secret comes from rather than being one:
// placeholders, variables, prompts. Left in place so procedures stay usable.
// "your_password", "YOUR-API-KEY-HERE", "example_token": a stand-in names the
// kind of secret it stands for. "yourMomsMaidenName1" is a real password.
const STAND_IN = String.raw`(?:your|example|sample|my)[_-]?(?:[a-z]+[_-]?)*?(?:password|passwd|passphrase|pwd|pass|secret|token|key|credential|value)s?(?:[_-]?here)?`;
const PLACEHOLDER = new RegExp(String.raw`^["']?(?:<[^>]*>|\$[\w:{}.()-]*|%\w+%|\{\{?[\w. -]+\}?\}|\*+|x{3,}|\.{3}|\(.*|get-credential\b.*|read-host\b.*|redacted|null|none|true|false|${STAND_IN}|placeholder[a-z_-]*)["']?$`, "i");
const keepPlaceholder = (match, prefix, secret) => (PLACEHOLDER.test(secret) ? match : `${prefix}${REDACTED}`);
// "The password is in 1Password", "the token: they keep it in Bitwarden":
// prose that says where a secret is kept. A common word is not the value.
const PROSE_WORD = new Set(("a an the in on at from under inside within with by via through it its they them their "
  + "this that these those there here which who not never no stored kept saved held located available managed "
  + "required needed set changed expired reset provided given entered shown listed empty blank missing same "
  + "manager managers authentication prompt field box policy protection and or of for to is as you your we "
  + "user users ask see check use default valid invalid correct wrong still now also only used sent returned "
  + "rotated revoked").split(" "));
const keepProse = (match, prefix, secret) => (PROSE_WORD.has(secret.toLowerCase()) ? match : keepPlaceholder(match, prefix, secret));
// "max_tokens = 2000", "tokens: 1500": a count of tokens, not a token.
const keepTokenCounts = (match, prefix, secret) => (/tokens["']?\s*[:=]\s*$/i.test(prefix) && /^["']?\d+["']?$/.test(secret)
  ? match : keepProse(match, prefix, secret));

// The run of non-space characters just before offset, bounded.
function wordBefore(text, offset) {
  let start = offset;
  while (start > 0 && offset - start < 2_000 && !/\s/.test(text[start - 1])) start -= 1;
  return text.slice(start, offset);
}

// A long identifier that names something rather than unlocking it: part of a
// URL's host or path (a Google Docs or Notion page, not its query), or right
// after "commit", "sha", "id", "hash" or "checksum".
function isReference(text, offset) {
  const word = wordBefore(text, offset);
  const url = word.search(/https?:\/\//i);
  if (url !== -1 && !/[?#]/.test(word.slice(url))) return true;
  return /\b(?:commit|sha(?:-?1|-?256)?|id|hash|checksum)\s*[:#=]?\s*$/i.test(text.slice(Math.max(0, offset - 24), offset));
}

// A secret value: quoted, an <angle placeholder>, or a bare word.
const VALUE = String.raw`("[^"\n]*"|'[^'\n]*'|<[^>\n]*>|[^\s;|)"',}]+)`;
const rule = (prefix, flags = "gi") => new RegExp(`${prefix}${VALUE}`, flags);
// The rest of one command, up to the option that carries the secret. Short
// option letters mean different things to different programs ("-p" is a
// port, a profile or a password), so those rules name the program.
const SAME_COMMAND = String.raw`\b[^\n;|&]{0,400}?`;
const SECRET_WORD = "password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential";

// [pattern, replacement]. Order matters: whole structures (private keys,
// connection strings) go before the generic key=value rules.
//
// Every pattern starts at something literal (a keyword, "://", a token
// prefix). A pattern that begins with an unbounded character class is tried
// from every position of a long unbroken string and takes quadratic time.
const RULES = [
  // PEM private keys, whole block.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Credentials inside URLs: scheme://user:password@host
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, `$1${REDACTED}@`],
  // Shared access signatures: ...&sig=<signature>
  [/([?&;]sig=)[A-Za-z0-9%+/=_-]{16,}/gi, `$1${REDACTED}`],
  // Cookie headers carry sessions: Cookie: name=value; other=value
  [/\b((?:set-)?cookie\s*:[ \t]*)[^\s=;]+=[^\r\n]*/gi, `$1${REDACTED}`],
  // curl -u user:password, curl --user user:password
  [rule(String.raw`(\bcurl(?:\.exe)?${SAME_COMMAND}\s(?:-u|--user)(?:=|[ \t]+)["']?[^\s:"']+:)`), keepPlaceholder],
  // Programs whose -p / -pw is a password: psexec -p x, sshpass -p x, docker login -p x, plink -pw x
  [rule(String.raw`(\b(?:psexec(?:64)?|sshpass|plink|pscp|psftp|(?:docker|podman)\s+login)(?:\.exe)?${SAME_COMMAND}\s-pw?[ \t]+)`), keepPlaceholder],
  // mysql -pPASSWORD (no space: with a space the next word is a database name)
  [rule(String.raw`(\b(?:mysql|mysqldump|mysqladmin|mariadb)(?:\.exe)?${SAME_COMMAND}\s-p)(?=[^\s-])`), keepPlaceholder],
  // Windows: cmdkey /pass:x, schtasks /rp x, schtasks /p x
  [rule(String.raw`((?<![\w/])\/pass(?:word)?:)`), keepPlaceholder],
  [rule(String.raw`(\bschtasks(?:\.exe)?${SAME_COMMAND}\s\/r?p[ \t]+)`), keepPlaceholder],
  // net use \\server\share PASSWORD /user:x and net user NAME PASSWORD /add.
  // An option (/delete, /user:x) in that position is not a password.
  [rule(String.raw`(\bnet(?:\.exe)?[ \t]+use[ \t]+(?:[a-z*]:[ \t]+)?\\\\[^\s]+[ \t]+)(?!\/)`), keepPlaceholder],
  [rule(String.raw`(\bnet(?:\.exe)?[ \t]+user[ \t]+(?!\/)[^\s]+[ \t]+)(?!\/)`), keepPlaceholder],
  // net use \\server\share /user:DOMAIN\name PASSWORD
  [rule(String.raw`(\bnet(?:\.exe)?[ \t]+use\b[^\n;|&]{0,200}?[ \t]\/user:[^\s]+[ \t]+)(?!\/)`), keepPlaceholder],
  // Connection-string fields: Password=...; Pwd=...; AccountKey=...; SharedAccessKey=...
  [rule(String.raw`\b((?:password|pwd|passwd|account\s*key|shared\s*access\s*key|sharedaccesskey|accountkey|client\s*secret)\s*=\s*)`), keepPlaceholder],
  // Well-known token formats.
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Authorization headers.
  [/\b((?:authorization|proxy-authorization)\s*[:=]\s*["']?(?:bearer|basic|token)?\s*)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, `$1${REDACTED}`],
  // PowerShell: -Password 'x', -Token x, ConvertTo-SecureString 'x' -AsPlainText
  // A parameter starts at a word boundary: "the Windows-key then" and
  // "public-key authentication" are prose, not -Key <value>.
  [rule(String.raw`(?<!\w)(-(?:password|passwd|passphrase|pwd|token|apikey|api_key|secret|clientsecret|accesstoken|key)\s+)`), keepPlaceholder],
  [rule(String.raw`(ConvertTo-SecureString\s+(?:-String\s+)?)`), keepPlaceholder],
  // CLI flags: --password=x, --token x.
  [rule(String.raw`(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token)(?:=|\s+))`), keepPlaceholder],
  // Assignments: password = "x", $apiKey = 'x', API_KEY=x, "token": "x".
  // The match starts at the keyword; the name before it stays as it is.
  [rule(String.raw`((?:${SECRET_WORD})s?["']?\s*[:=]\s*)`), keepTokenCounts],
  // "pass: X", "passcode: X", "API key: X".
  [rule(String.raw`\b((?:pass(?:code)?|api\s+key|access\s+key)\s*[:=]\s*)`), keepProse],
  // Query parameters: ?key=X&..., &access_token=X
  [/([?&](?:key|api[_-]?key|apikey|access[_-]?token|auth|code|password|pwd|secret)=)([^\s&#"'<>]+)/gi, keepPlaceholder],
  // "the password is X", "set the password to X", "the API key is X" prose.
  [rule(String.raw`\b((?:password|passcode)\s+(?:is|was|to|of)\s+)`), keepProse],
  [rule(String.raw`\b(api\s+key\s+(?:is|was)\s+)`), keepProse],
  // "log in with password X", "the password for the NAS is X".
  [rule(String.raw`\b(with\s+(?:the\s+)?(?:password|passcode)\s+)`), keepProse],
  [rule(String.raw`\b((?:password|passcode)\s+for\s+[^.\n:]{1,60}?\s+(?:is|was)\s+)`), keepProse],
  // Long opaque tokens: 32+ hex characters or 40+ base64-like characters,
  // unless they name a page, a commit or an item.
  [/\b[a-f0-9]{32,}\b/gi, (match, offset, text) => (isReference(text, offset) ? match : REDACTED)],
  // A URL or file path is short words joined by "/" and "-", not a token.
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/g, (match, offset, text) => (/[0-9]/.test(match) && /[A-Za-z]/.test(match) &&
    match.split(/[/-]/).some((part) => part.length >= 16) && !isReference(text, offset) ? REDACTED : match)],
];

export function redactText(value) {
  let text = String(value ?? "");
  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);
  return text;
}

// True when the text carries something redaction would remove. Used to
// reject learned skills outright rather than store a scrubbed copy.
export function containsSecret(value) {
  const text = String(value ?? "");
  return redactText(text) !== text;
}

// Deep copy of a JSON-like value with every string redacted and bounded.
export function redactValue(value, maxString = 400, depth = 0) {
  if (typeof value === "string") {
    const text = redactText(value);
    return text.length > maxString ? `${text.slice(0, maxString)}…` : text;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, maxString, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value).slice(0, 30)) {
    out[key] = /password|passwd|secret|token|api[_-]?key|credential|cookie/i.test(key) && typeof item === "string" && !PLACEHOLDER.test(item)
      ? REDACTED : redactValue(item, maxString, depth + 1);
  }
  return out;
}
