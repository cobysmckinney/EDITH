// A PowerShell single-quoted literal for text that Wingman pastes into a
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

// A PowerShell expression whose value is text: its UTF-8 bytes travel as
// base64 (letters, digits, + / =, nothing special to PowerShell or cmd) and
// are decoded where the script runs. Base64 is transport encoding, not
// encryption.
export function psEmbeddedText(text) {
  return `[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(String(text), "utf8").toString("base64")}'))`;
}
