// Spreadsheet number formats, for the workbook preview: the built-in format
// ids and a formatter for the common format codes, so a cell shows roughly
// as Excel would show it. Uncommon codes fall back to the plain value.

export const BUILTIN_FORMATS = Object.freeze({
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss",
  22: "m/d/yyyy h:mm", 37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0", 49: "@",
});

// The code without quoted text, escaped characters and bracketed parts
// ([Red], [$-409], [h]), which may contain letters that are not date parts.
function bareCode(code) {
  return code.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[[^\]]*\]/g, (part) => (/^\[(h+|m+|s+)\]$/i.test(part) ? part.slice(1, -1) : ""));
}

export function isDateFormat(code) {
  if (!code || code === "General" || code === "@") return false;
  return /[ymdhs]/i.test(bareCode(code).replace(/AM\/PM|A\/P/gi, ""));
}

// The 1900 system reserves day 60 for February 29, even though 1900 was
// not a leap year. The 1904 system starts at zero and has no such gap.
function calendarDate(serial, date1904) {
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + Math.round(serial * 86_400_000));
  // Excel counts weekdays through the extra day, including before March.
  const weekday = date.getUTCDay();
  if (!date1904 && serial < 60) date.setUTCDate(date.getUTCDate() + (serial < 1 ? 2 : 1));
  let day = date.getUTCDate();
  if (!date1904 && serial < 1) day = 0;
  if (!date1904 && Math.floor(serial) === 60) day = 29;
  return { date, day, weekday };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (value, width = 2) => String(value).padStart(width, "0");

// An elapsed-time token, [h], [mm] or [ss]: the whole duration in that unit,
// as { unit, text }, or null for any other bracketed part.
const UNIT_MS = { h: 3_600_000, m: 60_000, s: 1_000 };
function elapsed(token, serial) {
  const letters = /^\[(h+|m+|s+)\]$/i.exec(token)?.[1].toLowerCase();
  if (!letters) return null;
  // Rounded as the clock parts are, so 36:00 is never 35 hours and 00 minutes.
  const whole = Math.floor(Math.round(serial * 86_400_000) / UNIT_MS[letters[0]]);
  return { unit: letters[0], text: pad(whole, letters.length) };
}

// A time is shown rounded to the smallest second it shows (1 s, or 0.1 s for
// "ss.0"), as Excel shows it: 10:30:59.6 is 10:31:00, and as h:mm it is
// 10:31, not 10:30. Minutes and hours are cut, not rounded. A code without
// time parts keeps the whole milliseconds.
function roundedToShown(serial, code) {
  const bare = bareCode(code).replace(/AM\/PM|A\/P/gi, "");
  if (!/[hs]/i.test(bare)) return serial;
  const perDay = 86_400 * 10 ** Math.min(3, /s+\.(0+)/i.exec(bare)?.[1].length ?? 0);
  return Math.round(serial * perDay) / perDay;
}

function formatDate(value, code, date1904) {
  if (!Number.isFinite(value) || value < 0 || value >= (date1904 ? 2_957_004 : 2_958_466)) return String(value);
  const serial = roundedToShown(value, code);
  const { date, day, weekday } = calendarDate(serial, date1904);
  const twelveHour = /AM\/PM|A\/P/i.test(code);
  const hours = date.getUTCHours();
  let out = "", previous = "";
  const tokens = code.match(/"[^"]*"|\\.|\[[^\]]*\]|AM\/PM|A\/P|y+|m+|d+|h+|s+|0+|./gi) ?? [];
  // For each token, the next one that starts with a letter or "[", found in one pass from the end.
  const nextWord = new Array(tokens.length);
  for (let at = tokens.length - 1, following = ""; at >= 0; at--) {
    nextWord[at] = following;
    if (/^[a-z\[]/i.test(tokens[at])) following = tokens[at].toLowerCase();
  }
  tokens.forEach((token, index) => {
    const lower = token.toLowerCase();
    if (token.startsWith("\"")) out += token.slice(1, -1);
    else if (token.startsWith("\\")) out += token.slice(1);
    else if (token.startsWith("[")) {
      // After [h] an "m" is minutes, as after "h".
      const duration = elapsed(token, serial);
      if (duration) { out += duration.text; previous = duration.unit; }
    }
    else if (lower === "am/pm" || lower === "a/p") out += hours < 12 ? (lower === "a/p" ? "A" : "AM") : (lower === "a/p" ? "P" : "PM");
    else if (/^y+$/.test(lower)) out += lower.length <= 2 ? pad(date.getUTCFullYear() % 100) : String(date.getUTCFullYear());
    else if (/^m+$/.test(lower)) {
      // "m" means minutes right after hours or right before seconds.
      const next = nextWord[index];
      const minutes = /^h/.test(previous) || /^s/.test(next);
      if (minutes) out += lower.length === 1 ? String(date.getUTCMinutes()) : pad(date.getUTCMinutes());
      else if (lower.length === 1) out += String(date.getUTCMonth() + 1);
      else if (lower.length === 2) out += pad(date.getUTCMonth() + 1);
      else if (lower.length === 3) out += MONTHS[date.getUTCMonth()].slice(0, 3);
      else if (lower.length === 5) out += MONTHS[date.getUTCMonth()][0];
      else out += MONTHS[date.getUTCMonth()];
    } else if (/^d+$/.test(lower)) {
      if (lower.length === 1) out += String(day);
      else if (lower.length === 2) out += pad(day);
      else out += lower.length === 3 ? DAYS[weekday].slice(0, 3) : DAYS[weekday];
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
// Return null to fall back to the original signed value.
function formatSection(value, section) {
  const literal = [];
  // Quoted text, escaped characters and currency markers ([$€-407]) are
  // literal. Ignore color markers.
  const pattern = section.replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|_.|\*./g, (_match, quoted, escaped, currency) => {
    const text = quoted ?? escaped ?? currency;
    if (text === undefined) return "";
    literal.push(text);
    // One private-use character stands for the literal until the end.
    return String.fromCharCode(0xe000 + literal.length - 1);
  });
  const restore = (text) => text.replace(/[-]/g, (mark) => literal[mark.charCodeAt(0) - 0xe000] ?? "");
  if (/general|@/i.test(pattern)) return null;
  const core = /[0#?][0#?,]*(?:\.[0#?]*)?,*|\.[0#?]+,*/.exec(pattern);
  if (!core) return restore(pattern) || null;
  // We format one group of digits. A second group (as in a phone number)
  // would otherwise appear as literal placeholder digits beside the value.
  if (/[0#?]/.test(pattern.slice(core.index + core[0].length))) return null;
  // Each comma after the last digit place scales the number by a thousand.
  const scaling = /,+$/.exec(core[0])?.[0].length ?? 0;
  const number = (pattern.includes("%") ? value * 100 : value) / 1000 ** scaling;
  const [integerPart, decimalPart = ""] = core[0].slice(0, core[0].length - scaling).split(".");
  const decimals = decimalPart.length;
  const required = (decimalPart.match(/0/g) ?? []).length;
  let [whole, fraction = ""] = Math.abs(number).toFixed(Math.min(decimals, 20)).split(".");
  while (fraction.length > required && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  const minimumDigits = (integerPart.match(/0/g) ?? []).length;
  if (whole === "0" && minimumDigits === 0) whole = "";
  whole = whole.padStart(minimumDigits, "0");
  if (/[0#?],[0#?]/.test(integerPart)) whole = withThousands(whole);
  const digits = `${whole}${fraction ? `.${fraction}` : ""}`;
  const around = (shown) => restore(pattern.slice(0, core.index) + shown + pattern.slice(core.index + core[0].length));
  if (digits || decimals) return around(digits || "0");
  // Only "#" and "?" places and a value that rounds to zero: Excel shows no
  // digit, so the zero of its Accounting formats, "-"??, is only the dash.
  // A section with nothing else to show keeps its 0: a cell is never emptied.
  const bare = around("");
  return bare.trim() ? bare : around("0");
}

// Excel refuses a format code longer than this.
const MAX_FORMAT_CODE_CHARS = 255;

// A number as the format code shows it. Unsupported codes (fractions,
// scientific notation, codes longer than Excel allows) show the plain number.
export function formatNumber(value, code = "General", { date1904 = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value ?? "");
  if (!code || code === "General" || code === "@" || code.length > MAX_FORMAT_CODE_CHARS) return formatGeneral(value);
  try {
    // A condition chooses sections by comparison, not by sign. Using the
    // wrong section can reverse a label or scale the value by a million.
    if (code.includes("[") && /\[\s*[<>=]/.test(code.replace(/"[^"]*"|\\./g, ""))) return formatGeneral(value);
    const sections = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    const negative = value < 0 && sections.length > 1;
    const section = negative ? sections[1] : value === 0 && sections.length > 2 ? sections[2] : sections[0];
    if (isDateFormat(section)) return formatDate(value, section, date1904);
    if (/e[+-]|\?\/|#\/|\/\d/i.test(bareCode(section))) return formatGeneral(value);
    const text = formatSection(Math.abs(value), section);
    if (text === null) return formatGeneral(value);
    return value < 0 && !negative ? `-${text}` : text;
  } catch { return formatGeneral(value); }
}
