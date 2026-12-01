// Writes a PowerPoint presentation (.pptx) from a plain description of its
// slides. Wingman lays each slide out (title, text, one visual) in a clean
// 16:9 design, so the model describes content, not coordinates.
//
//   { theme: { accent, dark, font }, slides: [{ layout, title, subtitle,
//     bullets, text, columns, image, table, chart, notes }] }
//
// The package is written by pptxgenjs. Images are embedded from bytes the
// caller read (never fetched), and nothing in a slide can link outside it.
import { repackWithoutFolders } from "./package.js";
import { unsupportedCharacter } from "../documents/xml.js";

export const PPTX_LIMITS = Object.freeze({
  slides: 100, bullets: 40, columns: 3, titleChars: 300, textChars: 6_000, bulletChars: 1_000, notesChars: 8_000,
  tableRows: 40, tableColumns: 12, cellChars: 500, chartSeries: 12, chartPoints: 60, images: 40, imageBytes: 12 * 1024 * 1024,
  // All pictures of one deck together: what the preview shows (pptx-preview.js MAX_IMAGES_TOTAL).
  imagesTotalBytes: 48 * 1024 * 1024,
});
export const CHART_TYPES = Object.freeze(["bar", "bar_horizontal", "stacked_bar", "line", "area", "pie", "doughnut"]);
const LAYOUTS = ["title", "section", "content"];
const SLIDE_KEYS = ["layout", "title", "subtitle", "bullets", "text", "columns", "image", "table", "chart", "notes"];

// Slide geometry, in inches (13.333 x 7.5: PowerPoint's widescreen).
export const SLIDE = Object.freeze({ width: 13.333, height: 7.5 });
const MARGIN_X = 0.75;
const CONTENT = Object.freeze({ x: MARGIN_X, y: 1.8, w: SLIDE.width - 2 * MARGIN_X, h: 4.85 });
const GAP = 0.45;
const FONT_SIZES = [22, 20, 18, 16, 14, 12];

const invalid = (message) => { throw new Error(message); };
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const clean = (value) => String(value).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

function textOf(value, limit, where, { required = false } = {}) {
  if (value === undefined || value === null || value === "") { if (required) invalid(`${where} is required.`); return ""; }
  if (typeof value !== "string" && typeof value !== "number") invalid(`${where} must be text.`);
  const text = clean(value).trim();
  // As write_document does: a character XML cannot hold (U+FFFE, U+FFFF, an unpaired surrogate) is refused, not written.
  const bad = unsupportedCharacter(text);
  if (bad) invalid(`${where} contains ${bad}, a character a presentation cannot hold.`);
  if (text.length > limit) invalid(`${where} is at most ${limit.toLocaleString("en-US")} characters (it has ${text.length.toLocaleString("en-US")}).`);
  return text;
}

// --- Theme ----------------------------------------------------------------------

const HEX = /^#?([0-9a-fA-F]{6})$/;
function colorOf(value, where) {
  const match = typeof value === "string" ? HEX.exec(value.trim()) : null;
  if (!match) invalid(`${where} must be a color such as "#2563EB".`);
  return match[1].toUpperCase();
}

// Relative luminance of an RRGGBB color (0 black to 1 white).
function luminance(hex) {
  const channel = (at) => { const value = parseInt(hex.slice(at, at + 2), 16) / 255; return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function mix(hex, other, share) {
  const part = (at) => Math.round(parseInt(hex.slice(at, at + 2), 16) * (1 - share) + parseInt(other.slice(at, at + 2), 16) * share);
  return [0, 2, 4].map((at) => part(at).toString(16).padStart(2, "0")).join("").toUpperCase();
}

const SERIES_COLORS = ["2563EB", "F59E0B", "10B981", "EF4444", "8B5CF6", "14B8A6", "F97316", "64748B", "EC4899", "84CC16", "0EA5E9", "A855F7"];

function themeOf(raw) {
  if (raw !== undefined && !isRecord(raw)) invalid("theme must be an object: { accent, dark, font }.");
  const dark = raw?.dark === true;
  const accent = raw?.accent === undefined ? (dark ? "38BDF8" : "2563EB") : colorOf(raw.accent, "theme.accent");
  const font = raw?.font === undefined ? "Calibri" : textOf(raw.font, 60, "theme.font", { required: true });
  if (!/^[A-Za-z0-9 ._-]+$/.test(font)) invalid("theme.font is a font name such as \"Calibri\" or \"Georgia\".");
  const onAccent = luminance(accent) > 0.45 ? "111827" : "FFFFFF";
  const base = dark
    ? { background: "0F172A", title: "F8FAFC", body: "CBD5E1", muted: "94A3B8", line: "334155", band: "1E293B" }
    : { background: "FFFFFF", title: "111827", body: "374151", muted: "6B7280", line: "E5E7EB", band: "F8FAFC" };
  return { ...base, dark, accent, font, onAccent, onAccentSoft: mix(onAccent, accent, 0.25),
    palette: [accent, ...SERIES_COLORS.filter((color) => color !== accent)] };
}

// --- The description, checked ---------------------------------------------------

function bulletsOf(value, where) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${where} must be a list of texts.`);
  if (value.length > PPTX_LIMITS.bullets) invalid(`${where}: at most ${PPTX_LIMITS.bullets} bullets on a slide. Split the slide.`);
  return value.map((item, index) => {
    const at = `${where}[${index + 1}]`;
    if (isRecord(item)) {
      const level = item.level ?? 0;
      if (!Number.isInteger(level) || level < 0 || level > 2) invalid(`${at}.level must be 0, 1 or 2.`);
      return { text: textOf(item.text, PPTX_LIMITS.bulletChars, `${at}.text`, { required: true }), level };
    }
    // A text that starts with "- " is a sub-point, with "-- " a point below that.
    const marked = typeof item === "string" ? /^\s*(-{1,2})\s+(?=\S)/.exec(item) : null;
    return { text: textOf(marked ? item.slice(marked[0].length) : item, PPTX_LIMITS.bulletChars, at, { required: true }), level: marked ? marked[1].length : 0 };
  });
}

const paragraphsOf = (value, where) => textOf(value, PPTX_LIMITS.textChars, where).split(/\n+/).map((line) => line.trim()).filter(Boolean);

function imageOf(value, where) {
  if (value === undefined || value === null) return null;
  const image = typeof value === "string" ? { path: value } : value;
  if (!isRecord(image) || typeof image.path !== "string" || !image.path.trim()) invalid(`${where} must be a file path or { path, caption }.`);
  return { path: image.path.trim(), caption: textOf(image.caption, 300, `${where}.caption`) };
}

function tableOf(value, where) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || !Array.isArray(value.rows)) invalid(`${where} must be { columns, rows } with rows as a list of lists.`);
  if (value.columns !== undefined && !Array.isArray(value.columns)) invalid(`${where}.columns must be a list of header texts.`);
  const columns = (value.columns ?? []).map((header, index) => textOf(header, PPTX_LIMITS.cellChars, `${where}.columns[${index + 1}]`));
  if (value.rows.length > PPTX_LIMITS.tableRows) invalid(`${where}: at most ${PPTX_LIMITS.tableRows} rows fit a slide. Use fewer rows or an Excel workbook.`);
  const rows = value.rows.map((row, rowIndex) => {
    if (!Array.isArray(row)) invalid(`${where}.rows[${rowIndex + 1}] must be a list of cells.`);
    return row.map((cell, at) => {
      if (cell === null || cell === undefined) return { text: "", number: false };
      if (!["string", "number", "boolean"].includes(typeof cell)) invalid(`${where}.rows[${rowIndex + 1}][${at + 1}] must be text or a number.`);
      return { text: textOf(String(cell), PPTX_LIMITS.cellChars, `${where}.rows[${rowIndex + 1}][${at + 1}]`), number: typeof cell === "number" };
    });
  });
  const width = Math.max(columns.length, ...rows.map((row) => row.length), 0);
  if (!width) invalid(`${where} has no cells.`);
  if (width > PPTX_LIMITS.tableColumns) invalid(`${where}: at most ${PPTX_LIMITS.tableColumns} columns fit a slide.`);
  const padded = (row) => [...row, ...new Array(width - row.length).fill({ text: "", number: false })];
  return { columns: columns.length ? padded(columns.map((text) => ({ text, number: false }))) : null, rows: rows.map(padded), width };
}

function chartOf(value, where) {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) invalid(`${where} must be { type, categories, series }.`);
  const type = value.type ?? "bar";
  if (!CHART_TYPES.includes(type)) invalid(`${where}.type must be one of ${CHART_TYPES.join(", ")}.`);
  if (!Array.isArray(value.categories) || !value.categories.length) invalid(`${where}.categories must be a list of labels.`);
  if (value.categories.length > PPTX_LIMITS.chartPoints) invalid(`${where}: at most ${PPTX_LIMITS.chartPoints} categories.`);
  const categories = value.categories.map((label, index) => textOf(String(label ?? ""), 100, `${where}.categories[${index + 1}]`) || `${index + 1}`);
  if (!Array.isArray(value.series) || !value.series.length) invalid(`${where}.series must be a list of { name, values }.`);
  if (value.series.length > PPTX_LIMITS.chartSeries) invalid(`${where}: at most ${PPTX_LIMITS.chartSeries} series.`);
  const series = value.series.map((item, index) => {
    const at = `${where}.series[${index + 1}]`;
    if (!isRecord(item) || !Array.isArray(item.values)) invalid(`${at} must be { name, values }.`);
    if (item.values.length !== categories.length) invalid(`${at}.values has ${item.values.length} numbers for ${categories.length} categories; they must match.`);
    const values = item.values.map((number, position) => {
      if (typeof number !== "number" || !Number.isFinite(number)) invalid(`${at}.values[${position + 1}] must be a number.`);
      return number;
    });
    return { name: textOf(item.name, 100, `${at}.name`) || `Series ${index + 1}`, values };
  });
  if (["pie", "doughnut"].includes(type) && series.length !== 1) invalid(`${where}: a ${type} chart shows one series.`);
  return { type, title: textOf(value.title, 200, `${where}.title`), categories, series };
}

function columnsOf(value, where) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length < 2 || value.length > PPTX_LIMITS.columns) invalid(`${where} must be a list of 2 or ${PPTX_LIMITS.columns} columns: [{ heading, bullets, text }].`);
  return value.map((column, index) => {
    const at = `${where}[${index + 1}]`;
    if (!isRecord(column)) invalid(`${at} must be { heading, bullets, text }.`);
    const block = { heading: textOf(column.heading, 200, `${at}.heading`), paragraphs: paragraphsOf(column.text, `${at}.text`), bullets: bulletsOf(column.bullets, `${at}.bullets`) };
    if (!block.heading && !block.paragraphs.length && !block.bullets.length) invalid(`${at} is empty.`);
    return block;
  });
}

function slideOf(raw, index) {
  const where = `Slide ${index + 1}`;
  if (!isRecord(raw)) invalid(`${where} must be an object.`);
  const unknown = Object.keys(raw).filter((key) => !SLIDE_KEYS.includes(key));
  if (unknown.length) invalid(`${where}: unknown field ${unknown.map((key) => `"${key}"`).join(", ")}. A slide has ${SLIDE_KEYS.join(", ")}.`);
  const slide = {
    title: textOf(raw.title, PPTX_LIMITS.titleChars, `${where} title`), subtitle: textOf(raw.subtitle, 600, `${where} subtitle`),
    bullets: bulletsOf(raw.bullets, `${where} bullets`), paragraphs: paragraphsOf(raw.text, `${where} text`),
    columns: columnsOf(raw.columns, `${where} columns`), image: imageOf(raw.image, `${where} image`),
    table: tableOf(raw.table, `${where} table`), chart: chartOf(raw.chart, `${where} chart`),
    notes: textOf(raw.notes, PPTX_LIMITS.notesChars, `${where} notes`),
  };
  const visuals = ["image", "table", "chart"].filter((key) => slide[key]);
  if (visuals.length > 1) invalid(`${where} has ${visuals.join(" and ")}: a slide shows one of image, table or chart. Put the other on its own slide.`);
  const hasBody = slide.bullets.length > 0 || slide.paragraphs.length > 0;
  if (slide.columns.length && (hasBody || visuals.length)) invalid(`${where}: columns cannot be combined with bullets, text, an image, a table or a chart.`);
  const hasContent = hasBody || visuals.length > 0 || slide.columns.length > 0;
  if (raw.layout !== undefined && !LAYOUTS.includes(raw.layout)) invalid(`${where} layout must be one of ${LAYOUTS.join(", ")}.`);
  slide.layout = raw.layout ?? (hasContent ? "content" : index === 0 ? "title" : "section");
  if (slide.layout !== "content" && hasContent) invalid(`${where}: a ${slide.layout} slide has only a title and subtitle. Use layout "content" (or leave layout out) for slides with text or visuals.`);
  if (!slide.title && !hasContent && !slide.subtitle) invalid(`${where} is empty.`);
  return slide;
}

// Throws an Error that says what to change when the description is not a deck.
export function validateDeckSpec(spec) {
  if (!isRecord(spec) || !Array.isArray(spec.slides) || !spec.slides.length) invalid("slides must be a list with at least one slide: [{ title, bullets }].");
  if (spec.slides.length > PPTX_LIMITS.slides) invalid(`At most ${PPTX_LIMITS.slides} slides.`);
  const slides = spec.slides.map(slideOf);
  const imagePaths = [...new Set(slides.map((slide) => slide.image?.path).filter(Boolean))];
  if (imagePaths.length > PPTX_LIMITS.images) invalid(`At most ${PPTX_LIMITS.images} different images.`);
  return { theme: themeOf(spec.theme), slides, imagePaths };
}

// --- Layout ---------------------------------------------------------------------

// The largest font size at which the lines fit the box, estimating how the
// text wraps (PowerPoint shrinks text only once a slide is edited).
function fitFontSize(lines, box, sizes = FONT_SIZES) {
  for (const size of sizes) {
    let height = 0;
    for (const line of lines) {
      const width = Math.max(1, box.w - 0.1 - (line.bullet ? 0.35 + line.level * 0.4 : 0));
      const perLine = Math.max(8, Math.floor((width * 72) / (size * 0.5)));
      height += Math.max(1, Math.ceil(line.text.length / perLine)) * size * 1.25 + size * 0.45;
    }
    if (height / 72 <= box.h) return size;
  }
  return sizes.at(-1);
}

const bodyLines = (block) => [
  ...block.paragraphs.map((text) => ({ text, bullet: false, level: 0 })),
  ...block.bullets.map((bullet) => ({ text: bullet.text, bullet: true, level: bullet.level })),
];

function addBody(slide, theme, block, box, sizes = FONT_SIZES) {
  const lines = bodyLines(block);
  if (!lines.length) return;
  const size = fitFontSize(lines, box, sizes);
  const runs = lines.map((line, index) => ({ text: line.text, options: {
    breakLine: index < lines.length - 1, paraSpaceAfter: Math.round(size * 0.45),
    ...(line.bullet ? { bullet: { indent: Math.round(size * 0.95) }, indentLevel: line.level, fontSize: size - line.level * 2 } : {}),
  } }));
  slide.addText(runs, { ...box, fontFace: theme.font, fontSize: size, color: theme.body, valign: "top", margin: 0, lineSpacingMultiple: 1.08 });
}

// The largest box of the picture's proportions inside `box`, centered.
function containBox(box, image) {
  const scale = Math.min(box.w / image.width, box.h / image.height);
  const w = image.width * scale, h = image.height * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

function addImage(slide, theme, spec, image, box) {
  const captionHeight = spec.caption ? 0.45 : 0;
  const area = { ...box, h: box.h - captionHeight };
  const placed = containBox(area, image);
  slide.addImage({ data: `${image.mime};base64,${image.bytes.toString("base64")}`, ...placed });
  if (spec.caption) {
    slide.addText(spec.caption, { x: box.x, y: placed.y + placed.h + 0.08, w: box.w, h: 0.35, fontFace: theme.font, fontSize: 12, italic: true,
      color: theme.muted, align: "center", valign: "top", margin: 0 });
  }
}

function addTable(slide, theme, table, box) {
  const rowCount = table.rows.length + (table.columns ? 1 : 0);
  const fontSize = rowCount <= 7 ? 14 : rowCount <= 12 ? 12 : rowCount <= 20 ? 10 : 8;
  const rowHeight = Math.min(0.5, box.h / rowCount);
  // Columns share the width by how much text they hold, within bounds.
  const weights = Array.from({ length: table.width }, (_unused, at) => {
    const lengths = [table.columns?.[at], ...table.rows.map((row) => row[at])].filter(Boolean).map((cell) => cell.text.length);
    return Math.min(40, Math.max(6, ...lengths));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const border = { type: "solid", pt: 0.75, color: theme.line };
  const cellOf = (cell, { header = false, band = false } = {}) => ({ text: cell.text, options: {
    bold: header, color: header ? theme.onAccent : theme.body, align: cell.number ? "right" : "left", valign: "middle",
    fill: { color: header ? theme.accent : band ? theme.band : theme.background }, border, fontFace: theme.font, fontSize,
    margin: [0.04, 0.1, 0.04, 0.1],
  } });
  const rows = [
    ...(table.columns ? [table.columns.map((cell) => cellOf(cell, { header: true }))] : []),
    ...table.rows.map((row, index) => row.map((cell) => cellOf(cell, { band: index % 2 === 1 }))),
  ];
  slide.addTable(rows, { x: box.x, y: box.y, w: box.w, colW: weights.map((weight) => (box.w * weight) / total), rowH: rowHeight, autoPage: false });
}

function addChart(pptx, slide, theme, chart, box) {
  const round = chart.type === "pie" || chart.type === "doughnut";
  const kind = { bar: "bar", bar_horizontal: "bar", stacked_bar: "bar", line: "line", area: "area", pie: "pie", doughnut: "doughnut" }[chart.type];
  const data = chart.series.map((series) => ({ name: series.name, labels: chart.categories, values: series.values }));
  const text = { fontFace: theme.font, color: theme.body };
  slide.addChart(pptx.ChartType[kind], data, {
    ...box, chartColors: theme.palette.slice(0, Math.max(round ? chart.categories.length : chart.series.length, 1)),
    showTitle: Boolean(chart.title), title: chart.title || undefined, titleFontFace: theme.font, titleFontSize: 14, titleColor: theme.title,
    showLegend: round || chart.series.length > 1, legendPos: round ? "r" : "b", legendFontFace: theme.font, legendFontSize: 11, legendColor: theme.body,
    ...(round ? { showPercent: true, showValue: false, dataLabelColor: "FFFFFF", dataLabelFontSize: 11, ...(chart.type === "doughnut" ? { holeSize: 55 } : {}) } : {
      catAxisLabelColor: text.color, valAxisLabelColor: text.color, catAxisLabelFontFace: text.fontFace, valAxisLabelFontFace: text.fontFace,
      catAxisLabelFontSize: 11, valAxisLabelFontSize: 11, valGridLine: { color: theme.line, size: 0.75 }, catGridLine: { style: "none" },
      ...(kind === "bar" ? { barDir: chart.type === "bar_horizontal" ? "bar" : "col", barGapWidthPct: 60, ...(chart.type === "stacked_bar" ? { barGrouping: "stacked" } : {}) } : {}),
      ...(kind === "line" ? { lineSize: 2.25, lineDataSymbolSize: 6 } : {}),
    }),
  });
}

function titleSlide(pptx, slide, theme, spec) {
  slide.background = { color: theme.accent };
  const section = spec.layout === "section";
  const size = spec.title.length > 90 ? 30 : spec.title.length > 50 ? 36 : section ? 38 : 44;
  slide.addText(spec.title || " ", { x: MARGIN_X, y: 1.7, w: SLIDE.width - 2 * MARGIN_X, h: 2.2, fontFace: theme.font, fontSize: size, bold: true,
    color: theme.onAccent, valign: "bottom", margin: 0 });
  slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 4.12, w: 1.1, h: 0.07, fill: { color: theme.onAccent }, line: { type: "none" } });
  if (spec.subtitle) {
    slide.addText(spec.subtitle, { x: MARGIN_X, y: 4.4, w: SLIDE.width - 2 * MARGIN_X, h: 1.5, fontFace: theme.font, fontSize: 20,
      color: theme.onAccentSoft, valign: "top", margin: 0 });
  }
}

function contentSlide(pptx, slide, theme, spec, images, number) {
  slide.background = { color: theme.background };
  const titleSize = spec.title.length > 110 ? 20 : spec.title.length > 60 ? 24 : 30;
  if (spec.title) {
    slide.addText(spec.title, { x: MARGIN_X, y: 0.45, w: SLIDE.width - 2 * MARGIN_X, h: 0.95, fontFace: theme.font, fontSize: titleSize, bold: true,
      color: theme.title, valign: "middle", margin: 0 });
    slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 1.45, w: 0.9, h: 0.06, fill: { color: theme.accent }, line: { type: "none" } });
  }
  let box = spec.title ? { ...CONTENT } : { ...CONTENT, y: 0.6, h: CONTENT.h + 1.2 };
  if (spec.subtitle) {
    slide.addText(spec.subtitle, { x: box.x, y: box.y - 0.1, w: box.w, h: 0.5, fontFace: theme.font, fontSize: 16, color: theme.muted, valign: "top", margin: 0 });
    box = { ...box, y: box.y + 0.55, h: box.h - 0.55 };
  }
  const hasBody = spec.bullets.length > 0 || spec.paragraphs.length > 0;
  const visual = spec.image ? "image" : spec.table ? "table" : spec.chart ? "chart" : null;
  let bodyBox = box, visualBox = box;
  if (hasBody && visual === "table") {
    // Text above, the table below it.
    const lines = bodyLines(spec);
    const share = Math.min(0.42, 0.12 + lines.length * 0.08);
    bodyBox = { ...box, h: box.h * share };
    visualBox = { ...box, y: box.y + bodyBox.h + 0.2, h: box.h - bodyBox.h - 0.2 };
  } else if (hasBody && visual) {
    // Text on the left, the picture or chart on the right.
    const left = (box.w - GAP) * 0.45;
    bodyBox = { ...box, w: left };
    visualBox = { ...box, x: box.x + left + GAP, w: box.w - left - GAP };
  }
  if (hasBody) addBody(slide, theme, spec, bodyBox);
  if (spec.columns.length) {
    const width = (box.w - GAP * (spec.columns.length - 1)) / spec.columns.length;
    spec.columns.forEach((column, index) => {
      const x = box.x + index * (width + GAP);
      let top = box.y;
      if (column.heading) {
        slide.addText(column.heading, { x, y: top, w: width, h: 0.5, fontFace: theme.font, fontSize: 18, bold: true, color: theme.accent, valign: "top", margin: 0 });
        top += 0.6;
      }
      addBody(slide, theme, column, { x, y: top, w: width, h: box.y + box.h - top }, [18, 16, 14, 12]);
    });
  }
  if (visual === "image") addImage(slide, theme, spec.image, images.get(spec.image.path), visualBox);
  if (visual === "table") addTable(slide, theme, spec.table, visualBox);
  if (visual === "chart") addChart(pptx, slide, theme, spec.chart, visualBox);
  slide.addText(String(number), { x: SLIDE.width - MARGIN_X - 0.8, y: 6.93, w: 0.8, h: 0.3, fontFace: theme.font, fontSize: 10, color: theme.muted, align: "right", valign: "middle", margin: 0 });
}

// deck: the result of validateDeckSpec. images: Map(path -> { bytes, mime,
// width, height }) for every path in deck.imagePaths. Resolves { bytes,
// slides, charts, tables, images }.
export async function writeDeck(deck, { title = "Presentation", images = new Map() } = {}) {
  for (const path of deck.imagePaths) if (!images.has(path)) throw new Error(`Image not loaded: ${path}`);
  // Loaded on first use: only writing a deck needs it, not every process that lists the tool.
  const { default: PptxGenJS } = await import("pptxgenjs");
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "Wingman";
  pptx.company = "";
  pptx.title = title;
  pptx.theme = { headFontFace: deck.theme.font, bodyFontFace: deck.theme.font };
  deck.slides.forEach((spec, index) => {
    const slide = pptx.addSlide();
    if (spec.layout === "content") contentSlide(pptx, slide, deck.theme, spec, images, index + 1);
    else titleSlide(pptx, slide, deck.theme, spec);
    if (spec.notes) slide.addNotes(spec.notes);
  });
  const bytes = await repackWithoutFolders(await pptx.write({ outputType: "nodebuffer" }));
  const count = (key) => deck.slides.filter((slide) => slide[key]).length;
  return { bytes, slides: deck.slides.length, charts: count("chart"), tables: count("table"), images: count("image") };
}
