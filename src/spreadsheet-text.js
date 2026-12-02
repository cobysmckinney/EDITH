// Text as a workbook's XML stores it (SpreadsheetML's ST_Xstring), for every
// reader and writer of workbooks. A character may be written as _xHHHH_, its
// UTF-16 code unit in hexadecimal: Excel stores a carriage return as
// _x000D_. Text that only looks like such an escape is written with its
// underscore escaped, _x005F_xHHHH_, or Excel would show the character.

const ESCAPE = /_x([0-9A-Fa-f]{4})_/g;
const ESCAPE_START = /_(?=x[0-9A-Fa-f]{4}_)/g;

// Characters XML text can hold. An escape for any other (most control
// characters, half of a surrogate pair, U+FFFE, U+FFFF) is left as written,
// so text read from a workbook holds only what its XML could.
const xmlCanHold = (code) => code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code < 0xd800) || (code >= 0xe000 && code < 0xfffe);

// The text of one <t> as Excel shows it.
export function decodeCellText(text) {
  if (!text.includes("_x")) return text;
  return text.replace(ESCAPE, (escape, hex) => {
    const code = Number.parseInt(hex, 16);
    return xmlCanHold(code) ? String.fromCharCode(code) : escape;
  });
}

// Text for a <t>, so that decodeCellText (and Excel) give it back unchanged.
export const encodeCellText = (text) => (text.includes("_x") ? text.replace(ESCAPE_START, "_x005F_") : text);
