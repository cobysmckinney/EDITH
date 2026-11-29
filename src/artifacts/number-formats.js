// Spreadsheet number formats: the short names a workbook spec may use, the
// built-in format ids, and a formatter for the common format codes so a
// preview shows a cell roughly as Excel would. Uncommon codes fall back to
// the plain value; nothing here changes what is stored in a workbook.

export const FORMAT_KEYWORDS = Object.freeze({
  general: "General", text: "@", integer: "#,##0", number: "#,##0.00", currency: "\"$\"#,##0.00",
  percent: "0.0%", date: "yyyy-mm-dd", datetime: "yyyy-mm-dd hh:mm", time: "hh:mm",
});

export const BUILTIN_FORMATS = Object.freeze({
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss",
  22: "m/d/yyyy h:mm", 37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0", 49: "@",
});

const BUILTIN_IDS = new Map(Object.entries(BUILTIN_FORMATS).map(([id, code]) => [code, Number(id)]));
export const FIRST_CUSTOM_FORMAT_ID = 164;
export const MAX_FORMAT_CHARS = 100;

// The format code for a spec's `format`: a short name, or an Excel format code.
export function formatCodeOf(format) {
  if (format === undefined || format === null || format === "") return "General";
  if (typeof format !== "string" || format.length > MAX_FORMAT_CHARS || /[\x00-\x1f\x7f]/.test(format)) {
    throw new Error(`A number format is one of ${Object.keys(FORMAT_KEYWORDS).join(", ")} or an Excel format code of at most ${MAX_FORMAT_CHARS} characters.`);
  }
  return FORMAT_KEYWORDS[format.toLowerCase()] ?? format;
}

export const builtinFormatId = (code) => BUILTIN_IDS.get(code);

// The code without quoted text, escaped characters and bracketed parts
// ([Red], [$-409], [h]), which may contain letters that are not date parts.
function bareCode(code) {
  return code.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[[^\]]*\]/g, (part) => (/^\[(h+|m+|s+)\]$/i.test(part) ? part.slice(1, -1) : ""));
}

export function isDateFormat(code) {
  if (!code || code === "General" || code === "@") return false;
  return /[ymdhs]/i.test(bareCode(code).replace(/AM\/PM|A\/P/gi, ""));
}

// A date's serial number (days since 1899-12-30) and back, in UTC.
const EPOCH = Date.UTC(1899, 11, 30);
export function serialFromDate(date) { return (date.getTime() - EPOCH) / 86_400_000; }
export function dateFromSerial(serial) { return new Date(EPOCH + Math.round(serial * 86_400_000)); }

// "2026-11-26" or "2026-11-26T14:30[:05]" (also with a space) as a serial
// number; null when the text is not such a date.
export function serialFromIso(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:Z)?$/.exec(String(text).trim());
  if (!match) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0"] = match;
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  const date = new Date(time);
  if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  return serialFromDate(date);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (value, width = 2) => String(value).padStart(width, "0");

function formatDate(serial, code) {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return String(serial);
  const date = dateFromSerial(serial);
  const twelveHour = /AM\/PM|A\/P/i.test(code);
  const hours = date.getUTCHours();
  let out = "", previous = "";
  const tokens = code.match(/"[^"]*"|\\.|\[[^\]]*\]|AM\/PM|A\/P|y+|m+|d+|h+|s+|0+|./gi) ?? [];
  tokens.forEach((token, index) => {
    const lower = token.toLowerCase();
    if (token.startsWith("\"")) out += token.slice(1, -1);
    else if (token.startsWith("\\")) out += token.slice(1);
    else if (token.startsWith("[")) { if (/^\[h+\]$/i.test(token)) out += String(Math.floor(serial * 24)); }
    else if (lower === "am/pm" || lower === "a/p") out += hours < 12 ? (lower === "a/p" ? "A" : "AM") : (lower === "a/p" ? "P" : "PM");
    else if (/^y+$/.test(lower)) out += lower.length <= 2 ? pad(date.getUTCFullYear() % 100) : String(date.getUTCFullYear());
    else if (/^m+$/.test(lower)) {
      // "m" means minutes right after hours or right before seconds.
      const next = tokens.slice(index + 1).find((later) => /^[a-z\[]/i.test(later))?.toLowerCase() ?? "";
      const minutes = /^h/.test(previous) || /^s/.test(next);
      if (minutes) out += lower.length === 1 ? String(date.getUTCMinutes()) : pad(date.getUTCMinutes());
      else if (lower.length === 1) out += String(date.getUTCMonth() + 1);
      else if (lower.length === 2) out += pad(date.getUTCMonth() + 1);
      else if (lower.length === 3) out += MONTHS[date.getUTCMonth()].slice(0, 3);
      else if (lower.length === 5) out += MONTHS[date.getUTCMonth()][0];
      else out += MONTHS[date.getUTCMonth()];
    } else if (/^d+$/.test(lower)) {
      if (lower.length === 1) out += String(date.getUTCDate());
      else if (lower.length === 2) out += pad(date.getUTCDate());
      else out += lower.length === 3 ? DAYS[date.getUTCDay()].slice(0, 3) : DAYS[date.getUTCDay()];
    } else if (/^h+$/.test(lower)) {
      const shown = twelveHour ? (hours % 12 || 12) : hours;
      out += lower.length === 1 ? String(shown) : pad(shown);
    } else if (/^s+$/.test(lower)) out += lower.length === 1 ? String(date.getUTCSeconds()) : pad(date.getUTCSeconds());
    else if (/^0+$/.test(token) && out.endsWith(".")) out += pad(Math.floor(date.getUTCMilliseconds() / 10 ** (3 - Math.min(3, token.length))), Math.min(3, token.length));
    else out += token;
    if (/^[a-z]/i.test(token)) previous = lower;
  });
  return out;
}

// Up to 11 significant digits, as Excel's General format shows a number.
export function formatGeneral(value) {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
  const text = String(Number(value.toPrecision(11)));
  return /e/.test(text) ? value.toExponential(5).replace(/\.?0+e/, "e").toUpperCase() : text;
}

const withThousands = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// One section of a numeric format applied to a non-negative number.
function formatSection(value, section) {
  const literal = [];
  // Quoted text, escaped characters and currency markers ([$€-407]) are
  // literal; colors and conditions are dropped.
  let pattern = section.replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|_.|\*./g, (_match, quoted, escaped, currency) => {
    const text = quoted ?? escaped ?? currency;
    if (text === undefined) return "";
    literal.push(text);
    // One private-use character stands for the literal until the end.
    return String.fromCharCode(0xe000 + literal.length - 1);
  });
  const restore = (text) => text.replace(/[-]/g, (mark) => literal[mark.charCodeAt(0) - 0xe000] ?? "");
  const core = /[0#?][0#?,]*(?:\.[0#?]*)?,*|\.[0#?]+,*/.exec(pattern);
  if (!core) return restore(pattern);
  // Each comma after the last digit place scales the number by a thousand.
  const scaling = /,+$/.exec(core[0])?.[0].length ?? 0;
  const number = (pattern.includes("%") ? value * 100 : value) / 1000 ** scaling;
  const [integerPart, decimalPart = ""] = core[0].slice(0, core[0].length - scaling).split(".");
  const decimals = decimalPart.length;
  const required = (decimalPart.match(/0/g) ?? []).length;
  let [whole, fraction = ""] = Math.abs(number).toFixed(Math.min(decimals, 20)).split(".");
  while (fraction.length > required && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  const minimumDigits = (integerPart.match(/0/g) ?? []).length;
  if (whole === "0" && minimumDigits === 0 && (fraction || decimals)) whole = "";
  whole = whole.padStart(minimumDigits, "0");
  if (/[0#?],[0#?]/.test(integerPart)) whole = withThousands(whole);
  const shown = `${whole}${fraction ? `.${fraction}` : ""}` || "0";
  return restore(pattern.slice(0, core.index) + shown + pattern.slice(core.index + core[0].length));
}

// A number as the format code shows it. Unsupported codes (fractions,
// scientific notation) show the plain number.
export function formatNumber(value, code = "General") {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value ?? "");
  if (!code || code === "General" || code === "@") return formatGeneral(value);
  try {
    if (isDateFormat(code)) return formatDate(value, code.split(";")[0]);
    if (/E[+-]|\?\/|#\/|\/\d/.test(bareCode(code))) return formatGeneral(value);
    const sections = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    if (value < 0 && sections.length > 1) return formatSection(-value, sections[1]);
    if (value === 0 && sections.length > 2) return formatSection(0, sections[2]);
    const text = formatSection(Math.abs(value), sections[0]);
    return value < 0 ? `-${text}` : text;
  } catch { return formatGeneral(value); }
}
