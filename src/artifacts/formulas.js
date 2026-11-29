// Calculates the common spreadsheet formulas, so a workbook EDITH writes
// carries each formula's result as its cached value. Programs that do not
// calculate (a preview, a phone's file viewer) then show the number instead
// of nothing; Excel recalculates when it opens the file.
//
// Deliberately small: arithmetic, comparisons, text joining, cell and range
// references (also on other sheets) and the functions below. Anything else
// makes the formula "not calculated" (null) rather than a guess.

const MAX_RANGE_CELLS = 100_000;
const MAX_DEPTH = 64;

class NotCalculated extends Error {}
const giveUp = (reason) => { throw new NotCalculated(reason); };

export function columnNumber(letters) {
  let column = 0;
  for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return column;
}

export function columnLetters(column) {
  let letters = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return letters;
}

const TOKEN = new RegExp([
  "\\s+",
  "(?<number>\\d+\\.?\\d*(?:[eE][+-]?\\d+)?|\\.\\d+(?:[eE][+-]?\\d+)?)",
  "(?<string>\"(?:[^\"]|\"\")*\")",
  "(?<sheet>'(?:[^']|'')+'!|[A-Za-z_][A-Za-z0-9_.]*!)",
  "(?<cell>\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]{0,6}(?![A-Za-z0-9_(]))",
  "(?<name>[A-Za-z_][A-Za-z0-9_.]*)",
  "(?<operator><=|>=|<>|[-+*/^&=<>(),:%])",
].join("|"), "y");

function tokenize(text) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (!match) giveUp("unsupported syntax");
    const groups = match.groups;
    if (groups.number !== undefined) tokens.push({ type: "number", value: Number(groups.number) });
    else if (groups.string !== undefined) tokens.push({ type: "string", value: groups.string.slice(1, -1).replaceAll("\"\"", "\"") });
    else if (groups.sheet !== undefined) {
      const raw = groups.sheet.slice(0, -1);
      tokens.push({ type: "sheet", value: raw.startsWith("'") ? raw.slice(1, -1).replaceAll("''", "'") : raw });
    } else if (groups.cell !== undefined) {
      const [, letters, digits] = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(groups.cell);
      tokens.push({ type: "cell", column: columnNumber(letters), row: Number(digits) });
    } else if (groups.name !== undefined) tokens.push({ type: "name", value: groups.name.toUpperCase() });
    else if (groups.operator !== undefined) tokens.push({ type: "operator", value: groups.operator });
  }
  return tokens;
}

// --- Values ---------------------------------------------------------------------
// A value is a number, a string, a boolean or null (an empty cell). A range
// is { range: [values...] }.

const isRange = (value) => value !== null && typeof value === "object";
const single = (value) => (isRange(value) ? (value.range.length === 1 ? value.range[0] : giveUp("a range where one value is needed")) : value);

function toNumber(value) {
  const item = single(value);
  if (item === null) return 0;
  if (typeof item === "number") return item;
  if (typeof item === "boolean") return item ? 1 : 0;
  const text = item.trim();
  if (text !== "" && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) return Number(text);
  return giveUp("text where a number is needed");
}

function toText(value) {
  const item = single(value);
  if (item === null) return "";
  if (typeof item === "boolean") return item ? "TRUE" : "FALSE";
  return typeof item === "number" ? String(Number(item.toPrecision(15))) : item;
}

function toBoolean(value) {
  const item = single(value);
  if (typeof item === "boolean") return item;
  if (item === null) return false;
  if (typeof item === "number") return item !== 0;
  if (/^true$/i.test(item)) return true;
  if (/^false$/i.test(item)) return false;
  return giveUp("text where TRUE or FALSE is needed");
}

// The numbers among the arguments: in a range, text, booleans and empty
// cells are skipped; a direct argument is converted.
function numbersOf(args) {
  const numbers = [];
  for (const arg of args) {
    if (isRange(arg)) { for (const item of arg.range) if (typeof item === "number") numbers.push(item); }
    else numbers.push(toNumber(arg));
  }
  return numbers;
}

const flat = (args) => args.flatMap((arg) => (isRange(arg) ? arg.range : [arg]));
const finite = (value) => (Number.isFinite(value) ? value : giveUp("not a finite number"));

function compare(left, right) {
  const a = single(left) ?? (typeof single(right) === "string" ? "" : 0);
  const b = single(right) ?? (typeof a === "string" ? "" : 0);
  if (typeof a !== typeof b) {
    // Excel orders numbers before text before booleans.
    const rank = (item) => (typeof item === "number" ? 0 : typeof item === "string" ? 1 : 2);
    return rank(a) - rank(b);
  }
  if (typeof a === "string") { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return a < b ? -1 : a > b ? 1 : 0;
}

const roundTo = (value, digits, mode) => {
  const factor = 10 ** digits;
  const scaled = Number((Math.abs(value) * factor).toPrecision(15));
  const rounded = mode === "up" ? Math.ceil(scaled) : mode === "down" ? Math.floor(scaled) : Math.round(scaled);
  return Math.sign(value) * rounded / factor;
};

const arity = (args, min, max = min) => { if (args.length < min || args.length > max) giveUp("wrong number of arguments"); };

const FUNCTIONS = {
  SUM: (args) => numbersOf(args).reduce((sum, value) => sum + value, 0),
  AVERAGE: (args) => { const numbers = numbersOf(args); return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : giveUp("no numbers"); },
  MIN: (args) => { const numbers = numbersOf(args); return numbers.length ? Math.min(...numbers) : 0; },
  MAX: (args) => { const numbers = numbersOf(args); return numbers.length ? Math.max(...numbers) : 0; },
  COUNT: (args) => flat(args).filter((item) => typeof item === "number").length,
  COUNTA: (args) => flat(args).filter((item) => item !== null && item !== "").length,
  PRODUCT: (args) => numbersOf(args).reduce((product, value) => product * value, 1),
  ROUND: (args) => { arity(args, 2); return roundTo(toNumber(args[0]), Math.trunc(toNumber(args[1])), "half"); },
  ROUNDUP: (args) => { arity(args, 2); return roundTo(toNumber(args[0]), Math.trunc(toNumber(args[1])), "up"); },
  ROUNDDOWN: (args) => { arity(args, 2); return roundTo(toNumber(args[0]), Math.trunc(toNumber(args[1])), "down"); },
  INT: (args) => { arity(args, 1); return Math.floor(toNumber(args[0])); },
  ABS: (args) => { arity(args, 1); return Math.abs(toNumber(args[0])); },
  SQRT: (args) => { arity(args, 1); const value = toNumber(args[0]); return value < 0 ? giveUp("square root of a negative number") : Math.sqrt(value); },
  POWER: (args) => { arity(args, 2); return finite(toNumber(args[0]) ** toNumber(args[1])); },
  MOD: (args) => {
    arity(args, 2);
    const value = toNumber(args[0]), divisor = toNumber(args[1]);
    if (divisor === 0) giveUp("division by zero");
    return value - divisor * Math.floor(value / divisor);
  },
  AND: (args) => flat(args).filter((item) => item !== null).every((item) => toBoolean(item)),
  OR: (args) => flat(args).filter((item) => item !== null).some((item) => toBoolean(item)),
  NOT: (args) => { arity(args, 1); return !toBoolean(args[0]); },
  CONCATENATE: (args) => args.map(toText).join(""),
  CONCAT: (args) => flat(args).map(toText).join(""),
  LEN: (args) => { arity(args, 1); return toText(args[0]).length; },
  UPPER: (args) => { arity(args, 1); return toText(args[0]).toUpperCase(); },
  LOWER: (args) => { arity(args, 1); return toText(args[0]).toLowerCase(); },
  TRIM: (args) => { arity(args, 1); return toText(args[0]).trim().replace(/ {2,}/g, " "); },
};

// --- Parser and evaluator ----------------------------------------------------------

function evaluate(tokens, scope) {
  let position = 0;
  const peek = () => tokens[position];
  const isOperator = (value) => peek()?.type === "operator" && peek().value === value;
  const take = (value) => { if (!isOperator(value)) giveUp(`expected ${value}`); position++; };

  function reference(sheet) {
    const first = peek();
    if (first?.type !== "cell") giveUp("expected a cell");
    position++;
    if (!isOperator(":")) return scope.cell(sheet, first.column, first.row);
    position++;
    const last = peek();
    if (last?.type !== "cell") giveUp("expected a cell after :");
    position++;
    return { range: scope.range(sheet, first, last) };
  }

  function call(name) {
    take("(");
    // IF evaluates only the branch it returns.
    if (name === "IF") return lazyIf();
    const args = [];
    if (!isOperator(")")) { do { args.push(comparison()); } while (isOperator(",") && ++position); }
    take(")");
    const run = FUNCTIONS[name];
    if (!run) giveUp(`function ${name}`);
    return run(args);
  }

  // Skips one argument without evaluating it, and returns its tokens.
  function skipArgument() {
    const start = position;
    for (let depth = 0; position < tokens.length; position++) {
      const token = tokens[position];
      if (token.type !== "operator") continue;
      if (token.value === "(") depth++;
      else if (token.value === ")") { if (depth === 0) break; depth--; }
      else if (token.value === "," && depth === 0) break;
    }
    return tokens.slice(start, position);
  }

  function lazyIf() {
    const parts = [];
    if (!isOperator(")")) { do { parts.push(skipArgument()); } while (isOperator(",") && ++position); }
    take(")");
    if (parts.length < 2 || parts.length > 3) giveUp("wrong number of arguments");
    const value = (part) => (part.length ? single(evaluate(part, scope)) : null);
    return toBoolean(value(parts[0])) ? value(parts[1]) : parts.length === 3 ? value(parts[2]) : false;
  }

  function primary() {
    const token = peek();
    if (!token) giveUp("unexpected end");
    if (token.type === "number" || token.type === "string") { position++; return token.value; }
    if (token.type === "sheet") { position++; return reference(token.value); }
    if (token.type === "cell") return reference(null);
    if (token.type === "name") {
      position++;
      if (isOperator("(")) return call(token.value);
      if (token.value === "TRUE") return true;
      if (token.value === "FALSE") return false;
      return giveUp(`name ${token.value}`);
    }
    if (isOperator("(")) { position++; const value = comparison(); take(")"); return value; }
    return giveUp("unexpected token");
  }

  function postfix() {
    let value = primary();
    while (isOperator("%")) { position++; value = toNumber(value) / 100; }
    return value;
  }

  // Unary minus binds tighter than ^ in a spreadsheet: -2^2 is 4.
  function unary() {
    if (isOperator("-")) { position++; return -toNumber(unary()); }
    if (isOperator("+")) { position++; return toNumber(unary()); }
    return postfix();
  }

  function power() {
    let value = unary();
    while (isOperator("^")) { position++; value = finite(toNumber(value) ** toNumber(unary())); }
    return value;
  }

  function product() {
    let value = power();
    while (isOperator("*") || isOperator("/")) {
      const operator = tokens[position++].value;
      const right = toNumber(power());
      if (operator === "/" && right === 0) giveUp("division by zero");
      value = operator === "*" ? toNumber(value) * right : toNumber(value) / right;
    }
    return value;
  }

  function sum() {
    let value = product();
    while (isOperator("+") || isOperator("-")) {
      const operator = tokens[position++].value;
      const right = toNumber(product());
      value = operator === "+" ? toNumber(value) + right : toNumber(value) - right;
    }
    return value;
  }

  function join() {
    let value = sum();
    while (isOperator("&")) { position++; value = toText(value) + toText(sum()); }
    return value;
  }

  function comparison() {
    let value = join();
    while (["=", "<>", "<", ">", "<=", ">="].some(isOperator)) {
      const operator = tokens[position++].value;
      const order = compare(value, join());
      value = operator === "=" ? order === 0 : operator === "<>" ? order !== 0 : operator === "<" ? order < 0
        : operator === ">" ? order > 0 : operator === "<=" ? order <= 0 : order >= 0;
    }
    return value;
  }

  const result = comparison();
  if (position !== tokens.length) giveUp("unexpected text after the formula");
  return result;
}

// sheets: [{ name, cells: Map("column,row" -> { value } | { formula }) }].
// Returns calculate(sheetIndex, column, row) -> number | string | boolean |
// null (not calculated). Results are remembered; a circular reference is
// not calculated.
export function createCalculator(sheets) {
  const byName = new Map(sheets.map((sheet, index) => [sheet.name.toLowerCase(), index]));
  const results = new Map();
  const running = new Set();
  let depth = 0;

  function cellValue(sheetIndex, column, row) {
    const cell = sheets[sheetIndex].cells.get(`${column},${row}`);
    if (!cell) return null;
    if (cell.formula === undefined) return cell.value ?? null;
    const key = `${sheetIndex}:${column},${row}`;
    if (results.has(key)) { const known = results.get(key); return known === undefined ? giveUp("a cell that was not calculated") : known; }
    if (running.has(key)) giveUp("circular reference");
    if (++depth > MAX_DEPTH) { depth--; giveUp("formulas nested too deeply"); }
    running.add(key);
    let value;
    try {
      value = single(evaluate(tokenize(cell.formula), scopeFor(sheetIndex)));
      if (typeof value === "number") value = Number(finite(value).toPrecision(15));
      results.set(key, value);
      return value;
    } catch (error) {
      results.set(key, undefined);
      throw error instanceof NotCalculated ? error : new NotCalculated(error.message);
    } finally { running.delete(key); depth--; }
  }

  function scopeFor(current) {
    const indexOf = (sheet) => {
      if (sheet === null) return current;
      const index = byName.get(sheet.toLowerCase());
      return index === undefined ? giveUp(`sheet ${sheet}`) : index;
    };
    return {
      cell: (sheet, column, row) => cellValue(indexOf(sheet), column, row),
      range(sheet, first, last) {
        const index = indexOf(sheet);
        const [top, bottom] = [Math.min(first.row, last.row), Math.max(first.row, last.row)];
        const [left, right] = [Math.min(first.column, last.column), Math.max(first.column, last.column)];
        if ((bottom - top + 1) * (right - left + 1) > MAX_RANGE_CELLS) giveUp("range too large");
        const values = [];
        for (let row = top; row <= bottom; row++) for (let column = left; column <= right; column++) values.push(cellValue(index, column, row));
        return values;
      },
    };
  }

  return function calculate(sheetIndex, column, row) {
    try { const value = cellValue(sheetIndex, column, row); return value === undefined ? null : value; }
    catch { return null; }
  };
}
