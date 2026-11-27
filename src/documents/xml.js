// Escaping for the XML parts write_document produces. Characters XML 1.0
// cannot hold at all (most control characters, unpaired surrogates) are
// refused before anything is built: escaping cannot represent them.
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// The first character XML cannot hold, as "U+0007", or "".
export function unsupportedCharacter(text) {
  const match = NOT_XML.exec(text);
  return match ? `U+${match[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}` : "";
}

export const xmlText = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const xmlAttribute = (text) => xmlText(text).replace(/"/g, "&quot;");
