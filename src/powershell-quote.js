// A PowerShell single-quoted literal for text that EDITH pastes into a
// script: a folder, a file, a pipe name.
//
// PowerShell ends a single-quoted string at the typographic single quotes
// (‘ ’ ‚ ‛) as well as at the ASCII one. Doubling only the ASCII quote leaves
// a folder such as "John’s Files" unusable, and lets a folder name carry code
// into the script. Every quote character is doubled here.
const SINGLE_QUOTES = /['‘’‚‛]/g;

export function psQuote(text) {
  return `'${String(text).replace(SINGLE_QUOTES, "$&$&")}'`;
}
