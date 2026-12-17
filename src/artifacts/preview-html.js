// Pages the artifact view shows for files it cannot display itself: a
// workbook as a grid with sheet tabs, a presentation as its slides, and a
// plain message. Each page is one self-contained document without scripts.
// Every value from a file is escaped as text, or checked (colors, numbers)
// before it reaches a style.
import { formatGeneral } from "./number-formats.js";
import { luminance } from "./office-colors.js";
import { columnLetters } from "../cell-reference.js";

export const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&#39;");
}

const hex = (value) => (typeof value === "string" && /^[0-9a-fA-F]{6}$/.test(value) ? `#${value}` : null);
const number = (value, digits = 3) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : 0);
// A font family from a file, as a safe quoted name (or nothing).
const fontName = (value) => (typeof value === "string" && /^[A-Za-z0-9 ._-]{1,60}$/.test(value) ? `"${value}",` : "");

// Colors follow the app: dark unless the system asks for light.
const BASE_STYLE = `
:root{color-scheme:dark;--ground:#131b1f;--panel:#1a2429;--raised:#223036;--line:#2a383e;--line-strong:#3c4d54;--ink:#ece6d6;--muted:#b1b4ab;--faint:#8a9593;--accent:#8db8a6}
@media (prefers-color-scheme: light){:root{color-scheme:light;--ground:#f6f3ec;--panel:#fffdf8;--raised:#efe9dd;--line:#dbd3c3;--line-strong:#b9af9c;--ink:#1c2226;--muted:#444d50;--faint:#5f686b;--accent:#2c6b56}}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--ground);color:var(--ink);font:13px/1.45 "Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif}
.notice{margin:0;padding:7px 14px;border-bottom:1px solid var(--line);background:var(--panel);color:var(--muted);font-size:12px}
`;

function page(title, style, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${BASE_STYLE}${style}</style></head><body>${body}</body></html>`;
}

const notices = (warnings) => (warnings ?? []).map((text) => `<p class="notice">${escapeHtml(text)}</p>`).join("");

// A short message in place of a preview (a file that cannot be shown).
export function renderMessageHtml(title, text) {
  return page(title, ".message{display:grid;place-items:center;height:100%;padding:32px;text-align:center}.message div{max-width:36em}.message h1{margin:0 0 8px;font-size:16px;font-weight:600}.message p{margin:0;color:var(--muted)}",
    `<div class="message"><div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></div></div>`);
}

// --- Workbook -------------------------------------------------------------------

const WORKBOOK_STYLE = `
body{display:flex;flex-direction:column;overflow:hidden}
.sheet-pick{position:absolute;opacity:0;pointer-events:none}
.sheets{flex:1;min-height:0;position:relative}
.sheet{display:none;position:absolute;inset:0;overflow:auto;background:var(--panel)}
.sheet-note{padding:24px;color:var(--muted)}
table{border-collapse:separate;border-spacing:0;table-layout:fixed;font:12.5px/1.35 Calibri,"Segoe UI",system-ui,sans-serif}
th,td{border-right:1px solid var(--line);border-bottom:1px solid var(--line);padding:3px 6px;height:22px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;vertical-align:bottom}
td.w{white-space:pre-wrap;overflow-wrap:anywhere}
td.r{text-align:right;font-variant-numeric:tabular-nums}td.c{text-align:center}td.b{font-weight:700}td.i{font-style:italic}
td.f{color:var(--faint);font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px}
td.e{color:#d9534f}
thead th,th.n{background:var(--raised);color:var(--faint);font-weight:500;text-align:center;font-size:11px;position:sticky;z-index:2}
thead th{top:0;border-bottom:1px solid var(--line-strong)}
th.n{left:0;min-width:44px;width:44px;border-right:1px solid var(--line-strong)}
thead th.n{z-index:4}
tr.z td{position:sticky;z-index:1;background:var(--panel)}
tr.z th.n{z-index:3}
.tabs{flex:none;display:flex;gap:2px;overflow-x:auto;padding:0 8px;background:var(--ground);border-top:1px solid var(--line)}
.tabs label{flex:none;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:7px 14px;color:var(--muted);cursor:pointer;border-top:2px solid transparent;font-size:12.5px}
.tabs label:hover{color:var(--ink)}
.sheet-pick:focus-visible ~ .tabs{outline:2px solid var(--accent);outline-offset:-2px}
`;

// Cells that a merged range covers (and so are not drawn), by "row,column".
// Merged ranges never overlap, so together they cover at most the shown grid:
// a range larger than what is left of it overlaps another and is skipped,
// which keeps the work within the grid's size whatever the file states.
function mergeMaps(sheet) {
  const spans = new Map(), covered = new Set();
  let free = sheet.lastRow * sheet.lastColumn;
  for (const merge of sheet.merges) {
    if (merge.row > sheet.lastRow || merge.column > sheet.lastColumn) continue;
    const lastRow = Math.min(merge.lastRow, sheet.lastRow), lastColumn = Math.min(merge.lastColumn, sheet.lastColumn);
    const area = (lastRow - merge.row + 1) * (lastColumn - merge.column + 1);
    if (lastRow < merge.row || lastColumn < merge.column || area > free) continue;
    free -= area;
    spans.set(`${merge.row},${merge.column}`, { rows: lastRow - merge.row + 1, columns: lastColumn - merge.column + 1 });
    for (let row = merge.row; row <= lastRow; row++) for (let column = merge.column; column <= lastColumn; column++) {
      if (row !== merge.row || column !== merge.column) covered.add(`${row},${column}`);
    }
  }
  return { spans, covered };
}

function cellHtml(cell, span) {
  const classes = [cell.align === "right" ? "r" : cell.align === "center" ? "c" : "", cell.bold ? "b" : "", cell.italic ? "i" : "",
    cell.wrap ? "w" : "", cell.kind === "formula" ? "f" : cell.kind === "error" ? "e" : ""].filter(Boolean).join(" ");
  // On a filled cell the text is the file's color (Excel's default is black).
  // Without a fill the sheet takes the app's colors, so a near-black text
  // color, the usual default, gives way to the app's own text color.
  const color = hex(cell.fill) ? hex(cell.color) ?? "#1c2226" : hex(cell.color) && luminance(cell.color) > 0.05 ? hex(cell.color) : null;
  const styles = [hex(cell.fill) ? `background:${hex(cell.fill)}` : "", color ? `color:${color}` : ""].filter(Boolean).join(";");
  return `<td${classes ? ` class="${classes}"` : ""}${styles ? ` style="${styles}"` : ""}${span?.columns > 1 ? ` colspan="${span.columns}"` : ""}${span?.rows > 1 ? ` rowspan="${span.rows}"` : ""}` +
    `${cell.kind === "formula" ? " title=\"Calculated when the workbook opens in Excel\"" : ""}>${escapeHtml(cell.text)}</td>`;
}

// One budget for the whole preview, so that no workbook becomes a page too
// large to build or show (#919): the cells drawn, and the characters of the
// rows that hold them. A sheet of 2,000 rows by 100 short values fits.
export const MAX_PREVIEW_CELLS = 400_000;
export const MAX_PREVIEW_GRID_CHARS = 8_000_000;

const gridArea = (sheet) => (sheet.note ? 0 : sheet.lastRow * Math.max(sheet.lastColumn, 1));

// The rows from the top, and the columns they use, that fit in `cells`: the
// whole grid, or else one that ends at the last row and column with something
// in them.
function shownExtent(sheet, cells) {
  if (gridArea(sheet) <= cells) return { rows: sheet.lastRow, columns: Math.max(sheet.lastColumn, 1) };
  let rows = 0, columns = 1;
  for (const row of sheet.rows) {
    const bottom = Math.max(rows, row.index);
    const right = row.cells.reduce((widest, cell) => Math.max(widest, cell.column), columns);
    if (bottom * right <= cells) { rows = bottom; columns = right; }
  }
  return { rows, columns };
}

const NOT_DRAWN = "<p class=\"sheet-note\">This sheet is too large for the preview. Open the file to see it.</p>";

// A sheet's panel within its share of the budget: { html, cells, chars } of
// what it used.
function sheetHtml(sheet, share) {
  const message = (html) => ({ html, cells: 0, chars: 0 });
  if (sheet.note) return message(`<p class="sheet-note">${escapeHtml(sheet.note)}</p>`);
  if (!sheet.lastRow) return message("<p class=\"sheet-note\">This sheet is empty.</p>");
  const { rows, columns } = shownExtent(sheet, share.cells);
  if (!rows) return message(NOT_DRAWN);
  const widthOf = (at) => Math.round(Math.max(3, Math.min(sheet.columns[at] ?? sheet.defaultWidth ?? 9, 80)) * 7 + 12);
  const cols = `<col style="width:44px">${Array.from({ length: columns }, (_unused, at) => `<col style="width:${widthOf(at)}px">`).join("")}`;
  const head = `<tr><th class="n"></th>${Array.from({ length: columns }, (_unused, at) => `<th>${columnLetters(at + 1)}</th>`).join("")}</tr>`;
  const { spans, covered } = mergeMaps({ merges: sheet.merges, lastRow: rows, lastColumn: columns });
  const byIndex = new Map(sheet.rows.map((row) => [row.index, row]));
  const lines = [];
  let chars = 0;
  for (let index = 1; index <= rows; index++) {
    const cells = new Map((byIndex.get(index)?.cells ?? []).map((cell) => [cell.column, cell]));
    let line = "";
    for (let column = 1; column <= columns; column++) {
      const key = `${index},${column}`;
      if (covered.has(key)) continue;
      const cell = cells.get(column);
      line += cell ? cellHtml(cell, spans.get(key)) : spans.has(key) ? cellHtml({ text: "", align: "left" }, spans.get(key)) : "<td></td>";
    }
    // Frozen rows stay in view below the column letters (each row is 23px high).
    const frozen = index <= sheet.frozenRows ? ` class="z" style="--top:${23 + (index - 1) * 23}px"` : "";
    const drawn = `<tr${frozen}><th class="n">${index}</th>${line}</tr>`;
    if (chars + drawn.length > share.chars) break;
    chars += drawn.length;
    lines.push(drawn);
  }
  if (!lines.length) return message(NOT_DRAWN);
  const many = (count, word) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
  const cut = lines.length < sheet.lastRow || columns < sheet.lastColumn
    ? `<p class="notice">This preview shows the first ${many(lines.length, "row")} and ${many(columns, "column")} of this sheet. Open the file to see the rest.</p>` : "";
  return { html: `${cut}<table><colgroup>${cols}</colgroup><thead>${head}</thead><tbody>${lines.join("")}</tbody></table>`,
    cells: lines.length * columns, chars };
}

// Every sheet's panel, within the preview's one budget: the smallest first,
// each given an equal share of what is left, so that small sheets are shown
// whole and large ones share the rest.
function sheetPanels(sheets) {
  const panels = new Array(sheets.length);
  let cells = MAX_PREVIEW_CELLS, chars = MAX_PREVIEW_GRID_CHARS;
  const smallestFirst = sheets.map((sheet, index) => ({ sheet, index })).sort((a, b) => gridArea(a.sheet) - gridArea(b.sheet));
  smallestFirst.forEach(({ sheet, index }, done) => {
    const waiting = sheets.length - done;
    const drawn = sheetHtml(sheet, { cells: Math.floor(cells / waiting), chars: Math.floor(chars / waiting) });
    cells -= drawn.cells;
    chars -= drawn.chars;
    panels[index] = drawn.html;
  });
  return panels;
}

export function renderWorkbookHtml(workbook, { title = "Workbook" } = {}) {
  // The checked radio button decides which sheet and tab show: no script.
  const rules = workbook.sheets.map((_sheet, index) =>
    `#pick${index}:checked ~ .sheets .sheet:nth-child(${index + 1}){display:block}` +
    `#pick${index}:checked ~ .tabs label:nth-child(${index + 1}){color:var(--ink);border-top-color:var(--accent);background:var(--panel)}`).join("");
  const picks = workbook.sheets.map((_sheet, index) => `<input class="sheet-pick" type="radio" name="sheet" id="pick${index}"${index === 0 ? " checked" : ""}>`).join("");
  const panels = sheetPanels(workbook.sheets).map((panel) => `<div class="sheet">${panel}</div>`).join("");
  const tabs = workbook.sheets.map((sheet, index) => `<label for="pick${index}" title="${escapeHtml(sheet.name)}">${escapeHtml(sheet.name)}</label>`).join("");
  return page(title, `${WORKBOOK_STYLE}tr.z td,tr.z th.n{top:var(--top)}${rules}`,
    `${notices(workbook.warnings)}${picks}<div class="sheets">${panels}</div><nav class="tabs" aria-label="Sheets">${tabs}</nav>`);
}

// --- Charts ---------------------------------------------------------------------

const CHART_COLORS = ["4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47", "264478", "9E480E", "636363", "997300", "255E91", "43682B"];

// The extremes of a list of numbers and a starting value. A loop, not
// Math.min(...values): a chart may hold 240,000 cached points, more
// arguments than one call takes.
function smallest(values, start) { let low = start; for (const value of values) if (value < low) low = value; return low; }
function largest(values, start) { let high = start; for (const value of values) if (value > high) high = value; return high; }

// Axis ticks covering low..high with a round step.
function ticksFor(low, high) {
  if (low === high) { low = Math.min(0, low); high = Math.max(1, high); }
  const rough = (high - low) / 5, power = 10 ** Math.floor(Math.log10(rough)), unit = rough / power;
  const step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
  const first = Math.floor(low / step), last = Math.ceil(high / step);
  // At the limits of floating point, a rounded step may not exist.
  if (!step || !Number.isFinite(first * step) || !Number.isFinite(last * step)) return [low, high];
  const ticks = [];
  for (let i = 0; i <= last - first && i < 14; i++) ticks.push(Number(((first + i) * step).toPrecision(12)));
  return ticks;
}

function axisScale(ticks) {
  const low = ticks[0], high = ticks.at(-1);
  if (!Number.isFinite(high - low)) return (value) => (value / 2 - low / 2) / (high / 2 - low / 2);
  return (value) => (value - low) / (high - low || 1);
}

// Positive and negative stacks grow away from zero independently. Use the
// same running totals to size the axis and to position the bars or areas.
function stackValues(count) {
  const positive = new Array(count).fill(0), negative = new Array(count).fill(0);
  return (at, value) => {
    const totals = value < 0 ? negative : positive;
    totals[at] += value;
    return totals[at];
  };
}

function valueTicks(chart, stacked) {
  const stack = stacked ? stackValues(chart.categories.length) : null;
  let low = 0, high = 0;
  for (const series of chart.series) series.values.forEach((value, at) => {
    if (value === null) return;
    const shown = stack ? stack(at, value) : value;
    low = Math.min(low, shown);
    high = Math.max(high, shown);
  });
  return ticksFor(low, high);
}

const shortNumber = (value) => {
  const size = Math.abs(value);
  if (size >= 1e9) return `${formatGeneral(Number((value / 1e9).toPrecision(3)))}B`;
  if (size >= 1e6) return `${formatGeneral(Number((value / 1e6).toPrecision(3)))}M`;
  if (size >= 1e4) return `${formatGeneral(Number((value / 1e3).toPrecision(3)))}K`;
  return formatGeneral(Number(value.toPrecision(4)));
};
const clip = (text, length) => (text.length > length ? `${text.slice(0, Math.max(1, length - 1))}…` : text);

// A scatter plot uses a numeric x axis shared by the series, each of
// which can have different x coordinates and gaps.
function scatterAxis(chart, plot, width, ink) {
  const coordinates = chart.series.map((series) => series.xValues ?? chart.categories.map(Number));
  let low = Infinity, high = -Infinity;
  for (const values of coordinates) {
    const valid = values.filter(Number.isFinite);
    low = smallest(valid, low);
    high = largest(valid, high);
  }
  const ticks = low <= high ? ticksFor(low, high) : [0, 1];
  const scale = axisScale(ticks);
  const x = (value) => plot.left + scale(value) * width;
  const labels = ticks.map((tick, index) => {
    const anchor = index === 0 ? "start" : index === ticks.length - 1 ? "end" : "middle";
    return `<text x="${number(x(tick))}" y="${plot.bottom + 16}" font-size="11" text-anchor="${anchor}" fill="${ink}">${escapeHtml(shortNumber(tick))}</text>`;
  }).join("");
  return { labels, position(index, at) {
    const value = coordinates[index][at];
    return Number.isFinite(value) ? x(value) : null;
  } };
}

function legendSvg(entries, x, y, width, ink) {
  let out = "", at = x, line = y;
  for (const entry of entries.slice(0, 16)) {
    const label = clip(entry.name, 28), needed = 22 + label.length * 6.2 + 14;
    if (at + needed > x + width && at > x) { at = x; line += 18; }
    out += `<rect x="${number(at)}" y="${number(line - 9)}" width="10" height="10" rx="2" fill="${entry.color}"/>` +
      `<text x="${number(at + 15)}" y="${number(line)}" font-size="11" fill="${ink}">${escapeHtml(label)}</text>`;
    at += needed;
  }
  return { svg: out, height: line - y + 18 };
}

// An SVG drawing of a chart's cached values. width and height are in pixels
// of the drawing's own coordinate space; it scales to its box.
export function chartSvg(chart, width = 640, height = 400) {
  const ink = "#374151", grid = "#E5E7EB";
  const colorAt = (index, given) => hex(given) ?? `#${CHART_COLORS[index % CHART_COLORS.length]}`;
  let top = 12;
  let body = "";
  if (chart.title) { body += `<text x="${width / 2}" y="24" font-size="14" font-weight="600" text-anchor="middle" fill="${ink}">${escapeHtml(clip(chart.title, 80))}</text>`; top = 40; }
  const round = chart.kind === "pie" || chart.kind === "doughnut";
  const entries = round
    ? chart.categories.map((name, index) => ({ name, color: colorAt(index, chart.series[0].pointColors?.[index]) }))
    : chart.series.map((series, index) => ({ name: series.name, color: colorAt(index, series.color) }));
  let bottom = height - 10;
  if (chart.legend && (round || chart.series.length > 1)) {
    // Measured first, so its last line ends just above the bottom edge.
    const needed = legendSvg(entries, 16, 0, width - 32, ink).height;
    body += legendSvg(entries, 16, height - needed + 8, width - 32, ink).svg;
    bottom = height - needed - 8;
  }
  if (round) {
    const values = chart.series[0].values.map((value) => Math.max(0, value ?? 0));
    const total = values.reduce((sum, value) => sum + value, 0);
    const cx = width / 2, cy = (top + bottom) / 2, radius = Math.max(10, Math.min(width / 2 - 20, (bottom - top) / 2 - 4));
    const inner = chart.kind === "doughnut" ? radius * Math.min(0.9, Math.max(0.1, (chart.hole || 50) / 100)) : 0;
    let angle = -Math.PI / 2;
    values.forEach((value, index) => {
      if (!total || !value) return;
      const sweep = (value / total) * Math.PI * 2, end = angle + sweep, large = sweep > Math.PI ? 1 : 0;
      const point = (r, a) => `${number(cx + r * Math.cos(a))} ${number(cy + r * Math.sin(a))}`;
      // A full circle cannot be drawn as one arc.
      const slice = sweep >= Math.PI * 2 - 1e-9
        ? `<circle cx="${cx}" cy="${cy}" r="${number((radius + inner) / 2)}" fill="none" stroke="${entries[index].color}" stroke-width="${number(radius - inner)}"/>`
        : `<path d="M ${point(radius, angle)} A ${number(radius)} ${number(radius)} 0 ${large} 1 ${point(radius, end)} ` +
          `${inner ? `L ${point(inner, end)} A ${number(inner)} ${number(inner)} 0 ${large} 0 ${point(inner, angle)}` : `L ${cx} ${cy}`} Z" fill="${entries[index].color}" stroke="#fff" stroke-width="1"/>`;
      body += slice;
      const share = value / total;
      if (share >= 0.05) {
        const middle = angle + sweep / 2, labelRadius = inner ? (radius + inner) / 2 : radius * 0.65;
        body += `<text x="${number(cx + labelRadius * Math.cos(middle))}" y="${number(cy + labelRadius * Math.sin(middle) + 4)}" font-size="11" text-anchor="middle" fill="#fff">${Math.round(share * 100)}%</text>`;
      }
      angle = end;
    });
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">${body}</svg>`;
  }

  const count = chart.categories.length;
  const stacked = chart.stacked && chart.kind !== "line" && chart.kind !== "scatter";
  const ticks = valueTicks(chart, stacked);
  const horizontal = chart.kind === "bar" && chart.horizontal;
  const labelWidth = horizontal ? Math.min(160, largest(chart.categories.map((label) => label.length), 3) * 6.4 + 12) : Math.max(...ticks.map((tick) => shortNumber(tick).length)) * 6.6 + 14;
  const plot = { left: 12 + labelWidth, right: width - 16, top, bottom: bottom - (horizontal ? 20 : 24) };
  const plotWidth = Math.max(10, plot.right - plot.left), plotHeight = Math.max(10, plot.bottom - plot.top);
  const scale = axisScale(ticks);
  for (const tick of ticks) {
    if (horizontal) {
      const x = plot.left + scale(tick) * plotWidth;
      body += `<line x1="${number(x)}" y1="${plot.top}" x2="${number(x)}" y2="${plot.bottom}" stroke="${grid}"/><text x="${number(x)}" y="${plot.bottom + 15}" font-size="11" text-anchor="middle" fill="${ink}">${escapeHtml(shortNumber(tick))}</text>`;
    } else {
      const y = plot.bottom - scale(tick) * plotHeight;
      body += `<line x1="${plot.left}" y1="${number(y)}" x2="${plot.right}" y2="${number(y)}" stroke="${grid}"/><text x="${plot.left - 6}" y="${number(y + 4)}" font-size="11" text-anchor="end" fill="${ink}">${escapeHtml(shortNumber(tick))}</text>`;
    }
  }
  const band = (horizontal ? plotHeight : plotWidth) / Math.max(count, 1);
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor((horizontal ? plotHeight : plotWidth) / (horizontal ? 16 : 56)))));
  const scatter = chart.kind === "scatter" ? scatterAxis(chart, plot, plotWidth, ink) : null;
  if (scatter) body += scatter.labels;
  else chart.categories.forEach((label, at) => {
    if (at % every) return;
    if (horizontal) body += `<text x="${plot.left - 6}" y="${number(plot.top + band * (at + 0.5) + 4)}" font-size="11" text-anchor="end" fill="${ink}">${escapeHtml(clip(label, 24))}</text>`;
    else body += `<text x="${number(plot.left + band * (at + 0.5))}" y="${plot.bottom + 16}" font-size="11" text-anchor="middle" fill="${ink}">${escapeHtml(clip(label, Math.max(4, Math.floor((band * every) / 6.4))))}</text>`;
  });
  const zero = scale(0);
  const stack = stacked ? stackValues(count) : null;
  if (chart.kind === "bar") {
    const groups = stacked ? 1 : chart.series.length;
    const thickness = (band * 0.72) / groups;
    chart.series.forEach((series, index) => series.values.forEach((value, at) => {
      if (value === null) return;
      const end = stack ? stack(at, value) : value;
      const from = stack ? scale(end - value) : zero, to = scale(end);
      const offset = band * at + band * 0.14 + (stacked ? 0 : thickness * index);
      const [start, length] = [Math.min(from, to), Math.abs(to - from)];
      body += horizontal
        ? `<rect x="${number(plot.left + start * plotWidth)}" y="${number(plot.top + offset)}" width="${number(length * plotWidth)}" height="${number(thickness)}" fill="${entries[index].color}"/>`
        : `<rect x="${number(plot.left + offset)}" y="${number(plot.bottom - (start + length) * plotHeight)}" width="${number(thickness)}" height="${number(length * plotHeight)}" fill="${entries[index].color}"/>`;
    }));
  } else {
    chart.series.forEach((series, index) => {
      const points = [];
      series.values.forEach((value, at) => {
        if (value === null) return;
        const x = scatter ? scatter.position(index, at) : plot.left + band * (at + 0.5);
        if (x === null) return;
        const shown = stack ? stack(at, value) : value;
        points.push([x, plot.bottom - scale(shown) * plotHeight]);
      });
      if (!points.length) return;
      if (scatter && points.length > 60) {
        // Tiny round-ended strokes draw the dots in one path, without a
        // separate SVG element for each of up to 240,000 observations.
        const dots = points.map(([x, y]) => `M${number(x)} ${number(y)}h0.01`).join("");
        body += `<path d="${dots}" fill="none" stroke="${entries[index].color}" stroke-width="4" stroke-linecap="round"/>`;
        return;
      }
      const line = points.map(([x, y]) => `${number(x)},${number(y)}`).join(" ");
      if (chart.kind === "area") {
        const base = plot.bottom - zero * plotHeight;
        body += `<polygon points="${number(points[0][0])},${number(base)} ${line} ${number(points.at(-1)[0])},${number(base)}" fill="${entries[index].color}" fill-opacity="0.35"/>`;
      }
      if (chart.kind !== "scatter") body += `<polyline points="${line}" fill="none" stroke="${entries[index].color}" stroke-width="2.25" stroke-linejoin="round"/>`;
      if (chart.kind !== "area" && points.length <= 60) body += points.map(([x, y]) => `<circle cx="${number(x)}" cy="${number(y)}" r="3" fill="${entries[index].color}"/>`).join("");
    });
  }
  const axis = horizontal
    ? `<line x1="${number(plot.left + zero * plotWidth)}" y1="${plot.top}" x2="${number(plot.left + zero * plotWidth)}" y2="${plot.bottom}" stroke="${ink}" stroke-opacity="0.5"/>`
    : `<line x1="${plot.left}" y1="${number(plot.bottom - zero * plotHeight)}" x2="${plot.right}" y2="${number(plot.bottom - zero * plotHeight)}" stroke="${ink}" stroke-opacity="0.5"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">${body}${axis}</svg>`;
}

// --- Presentation ---------------------------------------------------------------

const DECK_STYLE = `
body{overflow-y:auto}
.deck{max-width:1040px;margin:0 auto;padding:18px 18px 40px}
.slide-wrap{margin:0 0 22px}
.slide-label{display:flex;gap:8px;align-items:baseline;margin:0 2px 6px;color:var(--faint);font-size:11.5px}
.slide{position:relative;width:100%;container-type:inline-size;overflow:hidden;border-radius:6px;box-shadow:0 0 0 1px var(--line),0 6px 22px rgba(0,0,0,.28);background:#fff}
.el{position:absolute;overflow:visible}
.tx{display:flex;flex-direction:column;overflow:hidden}
.tx p{margin:0;white-space:pre-wrap;overflow-wrap:break-word}
.tx .bu{display:inline-block;text-indent:0}
.el img,.el svg{display:block;width:100%;height:100%}
.el table{width:100%;height:100%;border-collapse:collapse;table-layout:fixed}
.el td{overflow:hidden;padding:0}
.ph{display:grid;place-items:center;border:1px dashed #9aa4b2;color:#6b7280;background:rgba(148,163,184,.12);font-size:1.4cqw;text-align:center}
details{margin:6px 2px 0;color:var(--muted);font-size:12.5px}
summary{cursor:pointer;color:var(--faint);font-size:11.5px}
details p{margin:6px 0 0;white-space:pre-wrap}
`;

const ALIGN = { l: "left", ctr: "center", r: "right", just: "justify", dist: "justify" };
const ANCHOR = { t: "flex-start", ctr: "center", b: "flex-end" };

function paragraphsHtml(paragraphs, unit) {
  return paragraphs.map((paragraph) => {
    const hanging = paragraph.bullet && paragraph.indent < 0 ? -paragraph.indent : 0;
    const first = paragraph.runs.find((run) => run.text);
    const size = first?.size ?? paragraph.emptySize;
    const styles = [`text-align:${ALIGN[paragraph.align] ?? "left"}`, `line-height:${number(1.2 * (paragraph.lineSpacing || 1), 2)}`,
      paragraph.marginLeft ? `padding-left:${unit.emu(paragraph.marginLeft)}` : "", paragraph.indent ? `text-indent:${unit.emu(paragraph.indent)}` : "",
      paragraph.spaceBefore ? `margin-top:${unit.pt(paragraph.spaceBefore)}` : "", paragraph.spaceAfter ? `margin-bottom:${unit.pt(paragraph.spaceAfter)}` : "",
      `font-size:${unit.pt(size)}`].filter(Boolean).join(";");
    const bullet = paragraph.bullet ? `<span class="bu" style="${hanging ? `width:${unit.emu(hanging)};` : "margin-right:.4em;"}` +
      `${hex(paragraph.bulletColor ?? first?.color) ? `color:${hex(paragraph.bulletColor ?? first.color)}` : ""}">${escapeHtml(paragraph.bullet)}</span>` : "";
    const runs = paragraph.runs.map((run) => {
      if (run.break) return "<br>";
      const style = [`font-size:${unit.pt(run.size)}`, run.bold ? "font-weight:700" : "", run.italic ? "font-style:italic" : "",
        run.underline || run.strike ? `text-decoration:${[run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" ")}` : "",
        hex(run.color) ? `color:${hex(run.color)}` : "", `font-family:${fontName(run.font)}Calibri,"Segoe UI",system-ui,sans-serif`].filter(Boolean).join(";");
      return `<span style="${style}">${escapeHtml(run.text)}</span>`;
    }).join("");
    return `<p style="${styles}">${bullet}${runs || "&nbsp;"}</p>`;
  }).join("");
}

function tableHtml(element, unit) {
  const total = element.columns.reduce((sum, width) => sum + width, 0) || 1;
  const cols = element.columns.map((width) => `<col style="width:${number((width / total) * 100)}%">`).join("");
  const rows = element.rows.map((row) => {
    const cells = row.cells.filter((cell) => !cell.merged).map((cell) => {
      const border = (side, line) => (line && hex(line.color) ? `border-${side}:${unit.emu(Math.max(line.width, 6_350))} solid ${hex(line.color)}` : "");
      const style = [hex(cell.fill) ? `background:${hex(cell.fill)}` : "", `vertical-align:${cell.anchor === "ctr" ? "middle" : cell.anchor === "b" ? "bottom" : "top"}`,
        `padding:${unit.emu(cell.margins.top)} ${unit.emu(cell.margins.right)} ${unit.emu(cell.margins.bottom)} ${unit.emu(cell.margins.left)}`,
        border("left", cell.borders.left), border("right", cell.borders.right), border("top", cell.borders.top), border("bottom", cell.borders.bottom)].filter(Boolean).join(";");
      return `<td style="${style}"${cell.span > 1 ? ` colspan="${Math.min(cell.span, 100)}"` : ""}${cell.rowSpan > 1 ? ` rowspan="${Math.min(cell.rowSpan, 100)}"` : ""}><div class="tx">${paragraphsHtml(cell.paragraphs, unit)}</div></td>`;
    }).join("");
    return `<tr${row.height ? ` style="height:${unit.emu(row.height)}"` : ""}>${cells}</tr>`;
  }).join("");
  return `<table><colgroup>${cols}</colgroup>${rows}</table>`;
}

function elementHtml(element, deck, unit) {
  const box = `left:${number((element.x / deck.width) * 100)}%;top:${number((element.y / deck.height) * 100)}%;width:${number((element.w / deck.width) * 100)}%;height:${number((element.h / deck.height) * 100)}%`;
  const turn = [element.rotation ? `rotate(${number(element.rotation, 2)}deg)` : "", element.flipH ? "scaleX(-1)" : "", element.flipV ? "scaleY(-1)" : ""].filter(Boolean).join(" ");
  const place = `${box}${turn ? `;transform:${turn}` : ""}`;
  if (element.type === "image") return `<div class="el" style="${place}"><img alt="" src="data:${element.mime};base64,${element.data}"></div>`;
  if (element.type === "placeholder") return `<div class="el ph" style="${place}">${escapeHtml(element.label)}</div>`;
  if (element.type === "table") return `<div class="el" style="${place}">${tableHtml(element, unit)}</div>`;
  if (element.type === "chart") {
    const width = 640, height = Math.max(120, Math.round((640 * element.h) / Math.max(element.w, 1)));
    return `<div class="el" style="${place}">${chartSvg(element.chart, width, height)}</div>`;
  }
  const line = element.line && hex(element.line.color) ? element.line : null;
  if (["line", "straightConnector1"].includes(element.geometry)) {
    // A line runs between two corners of its box.
    const stroke = line ? hex(line.color) : "#6b7280";
    return `<div class="el" style="${place}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" style="overflow:visible"><line x1="0" y1="0" x2="100" y2="${element.h ? 100 : 0}" ` +
      `stroke="${stroke}" stroke-width="${unit.emuPx(line?.width ?? 9_525)}" vector-effect="non-scaling-stroke"/></svg></div>`;
  }
  const insets = element.insets ?? { left: 91_440, top: 45_720, right: 91_440, bottom: 45_720 };
  const radius = element.geometry === "ellipse" ? "border-radius:50%" : /round/i.test(element.geometry) ? "border-radius:1.2cqw" : "";
  const style = [place, hex(element.fill) ? `background:${hex(element.fill)}` : "", line ? `border:${unit.emu(Math.max(line.width, 6_350))} solid ${hex(line.color)}` : "", radius,
    `justify-content:${ANCHOR[element.anchor] ?? "flex-start"}`,
    `padding:${unit.emu(insets.top)} ${unit.emu(insets.right)} ${unit.emu(insets.bottom)} ${unit.emu(insets.left)}`].filter(Boolean).join(";");
  return `<div class="el tx" style="${style}">${paragraphsHtml(element.paragraphs, unit)}</div>`;
}

export function renderPresentationHtml(deck, { title = "Presentation" } = {}) {
  // Lengths are fractions of the slide's width, so slides scale with the panel.
  const unit = {
    emu: (value) => `${number((value / deck.width) * 100, 4)}cqw`,
    pt: (value) => `${number(((value * 12_700) / deck.width) * 100, 4)}cqw`,
    emuPx: (value) => number(Math.max(1, value / 9_525), 2),
  };
  const ratio = `${deck.width} / ${deck.height}`;
  const slides = deck.slides.map((slide, index) => {
    const elements = slide.elements.map((element) => elementHtml(element, deck, unit)).join("");
    const notes = slide.notes ? `<details><summary>Speaker notes</summary><p>${escapeHtml(slide.notes)}</p></details>` : "";
    return `<section class="slide-wrap"><div class="slide-label"><span>Slide ${index + 1}</span>${slide.hidden ? "<span>Hidden</span>" : ""}</div>` +
      `<div class="slide" style="aspect-ratio:${ratio};background:${hex(slide.background) ?? "#FFFFFF"}">${elements}</div>${notes}</section>`;
  }).join("");
  return page(title, DECK_STYLE, `${notices(deck.warnings)}<main class="deck">${slides}</main>`);
}
