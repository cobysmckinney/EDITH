// Reads a PowerPoint file into a plain description of its slides, for the
// artifact preview: where each text box, shape, picture, table and chart
// sits, and what it holds. Read-only and bounded; nothing in the file is
// run or followed (links, embedded workbooks and media are left alone).
//
// It follows what a slide inherits from its layout and master (placeholder
// positions, text sizes, colors, background), but it is a simplified view:
// effects, gradients, SmartArt and animations are not drawn.
import { zipParts } from "../ooxml-package.js";
import { xmlTree, child, children, path, descendants, textOf, relationshipsOf, integer } from "./xml-tree.js";
import { OFFICE_THEME_COLORS } from "./office-colors.js";

const MAX_PREVIEW_SLIDES = 300;
const MAX_ELEMENTS = 400;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES_TOTAL = 48 * 1024 * 1024;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", webp: "image/webp" };
const DEFAULT_SIZE = Object.freeze({ width: 12_192_000, height: 6_858_000 });

// --- Colors ---------------------------------------------------------------------

const PRESET_COLORS = { black: "000000", white: "FFFFFF", red: "FF0000", green: "008000", blue: "0000FF", yellow: "FFFF00", gray: "808080", grey: "808080",
  orange: "FFA500", purple: "800080", navy: "000080", teal: "008080", silver: "C0C0C0", maroon: "800000", lime: "00FF00", aqua: "00FFFF" };
const COLOR_MAP_DEFAULT = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };

const channels = (hex) => [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
const hexOf = (rgb) => rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")).join("").toUpperCase();

function toHsl([r, g, b]) {
  const [x, y, z] = [r / 255, g / 255, b / 255];
  const max = Math.max(x, y, z), min = Math.min(x, y, z), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === x ? ((y - z) / d) % 6 : max === y ? (z - x) / d + 2 : (x - y) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function fromHsl([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

// A color element's adjustments (lumMod, tint, shade, ...), applied in order.
function adjust(hex, node) {
  let rgb = channels(hex);
  for (const change of node.children) {
    const amount = integer(change.attrs.val, 100_000) / 100_000;
    if (change.name === "lumMod") { const hsl = toHsl(rgb); rgb = fromHsl([hsl[0], hsl[1], Math.min(1, hsl[2] * amount)]); }
    else if (change.name === "lumOff") { const hsl = toHsl(rgb); rgb = fromHsl([hsl[0], hsl[1], Math.max(0, Math.min(1, hsl[2] + amount))]); }
    else if (change.name === "tint") rgb = rgb.map((value) => value * amount + 255 * (1 - amount));
    else if (change.name === "shade") rgb = rgb.map((value) => value * amount);
  }
  return hexOf(rgb);
}

// The color named by one of srgbClr, schemeClr, sysClr or prstClr below `holder`.
function colorIn(holder, look) {
  for (const node of holder?.children ?? []) {
    let hex = null;
    if (node.name === "srgbClr" && /^[0-9a-fA-F]{6}$/.test(node.attrs.val ?? "")) hex = node.attrs.val.toUpperCase();
    else if (node.name === "sysClr") hex = /^[0-9a-fA-F]{6}$/.test(node.attrs.lastClr ?? "") ? node.attrs.lastClr.toUpperCase() : node.attrs.val === "window" ? "FFFFFF" : "000000";
    else if (node.name === "prstClr") hex = PRESET_COLORS[node.attrs.val] ?? null;
    else if (node.name === "schemeClr") {
      const name = node.attrs.val === "phClr" ? look.placeholderColor : node.attrs.val;
      hex = look.theme[look.colorMap[name] ?? name] ?? null;
    }
    if (hex) return adjust(hex, node);
  }
  return null;
}

// The fill described directly under `properties`: a color, "none", or
// undefined when it says nothing (the caller then looks further).
function fillIn(properties, look) {
  if (!properties) return undefined;
  if (child(properties, "noFill")) return "none";
  const solid = child(properties, "solidFill");
  if (solid) return colorIn(solid, look) ?? undefined;
  const gradient = path(properties, "gradFill", "gsLst");
  if (gradient) return colorIn(child(gradient, "gs"), look) ?? undefined;
  return undefined;
}

function lineIn(properties, look) {
  const line = child(properties, "ln");
  if (!line) return undefined;
  if (child(line, "noFill")) return null;
  const color = colorIn(child(line, "solidFill"), look);
  return color ? { color, width: integer(line.attrs.w, 9525) } : undefined;
}

// --- Text -----------------------------------------------------------------------

const present = (value) => value !== undefined && value !== null;

// What a run-properties element (rPr, defRPr) says, and nothing it does not.
function runProps(node, look) {
  if (!node) return {};
  const props = {};
  if (present(node.attrs.sz)) props.size = integer(node.attrs.sz, 1800) / 100;
  if (present(node.attrs.b)) props.bold = node.attrs.b === "1" || node.attrs.b === "true";
  if (present(node.attrs.i)) props.italic = node.attrs.i === "1" || node.attrs.i === "true";
  if (present(node.attrs.u)) props.underline = node.attrs.u !== "none";
  if (present(node.attrs.strike)) props.strike = node.attrs.strike !== "noStrike";
  const color = colorIn(child(node, "solidFill"), look);
  if (color) props.color = color;
  const face = child(node, "latin")?.attrs.typeface;
  if (face) props.font = face === "+mj-lt" ? look.fonts.major : face === "+mn-lt" ? look.fonts.minor : face;
  return props;
}

// What a paragraph-properties element (pPr, lvlNpPr) says.
function paragraphProps(node, look) {
  if (!node) return {};
  const props = {};
  if (present(node.attrs.algn)) props.align = node.attrs.algn;
  if (present(node.attrs.marL)) props.marginLeft = integer(node.attrs.marL);
  if (present(node.attrs.indent)) props.indent = integer(node.attrs.indent);
  if (child(node, "buNone")) props.bullet = null;
  const character = child(node, "buChar");
  if (character) props.bullet = { char: (character.attrs.char ?? "•").slice(0, 2) };
  const numbered = child(node, "buAutoNum");
  if (numbered) props.bullet = { number: true, start: integer(numbered.attrs.startAt, 1) };
  const bulletColor = colorIn(child(node, "buClr"), look);
  if (bulletColor) props.bulletColor = bulletColor;
  const spacing = (name) => {
    const points = path(node, name, "spcPts");
    return points ? integer(points.attrs.val) / 100 : undefined;
  };
  if (present(spacing("spcBef"))) props.spaceBefore = spacing("spcBef");
  if (present(spacing("spcAft"))) props.spaceAfter = spacing("spcAft");
  const percent = path(node, "lnSpc", "spcPct");
  if (percent) props.lineSpacing = integer(percent.attrs.val, 100_000) / 100_000;
  const run = runProps(child(node, "defRPr"), look);
  if (Object.keys(run).length) props.run = run;
  return props;
}

// The nine level styles of a list-style element (lstStyle, titleStyle, ...).
function levelStyles(node, look) {
  const levels = [];
  for (let level = 0; level < 9; level++) levels.push(paragraphProps(child(node, `lvl${level + 1}pPr`), look));
  return levels;
}

const mergeParagraph = (base, extra) => ({ ...base, ...extra, run: { ...base.run, ...extra.run } });

// Paragraphs of a text body. styles: lists of level styles, weakest first.
function paragraphsOf(body, styles, look, scale = 1) {
  const paragraphs = [];
  const counters = new Map();
  for (const node of children(body, "p")) {
    const direct = child(node, "pPr");
    const level = Math.max(0, Math.min(8, integer(direct?.attrs.lvl)));
    let style = { run: {} };
    for (const levels of styles) style = mergeParagraph(style, levels[level] ?? {});
    style = mergeParagraph(style, paragraphProps(direct, look));
    const runs = [];
    for (const item of node.children) {
      if (item.name === "br") { runs.push({ break: true }); continue; }
      if (item.name !== "r" && item.name !== "fld") continue;
      const text = textOf(child(item, "t"));
      if (!text) continue;
      const props = { ...style.run, ...runProps(child(item, "rPr"), look) };
      runs.push({ text, size: (props.size ?? 18) * scale, bold: props.bold === true, italic: props.italic === true, underline: props.underline === true,
        strike: props.strike === true, color: props.color ?? look.textColor, font: props.font ?? look.fonts.minor });
    }
    let bullet = null;
    if (style.bullet && runs.some((run) => run.text)) {
      if (style.bullet.number) {
        const count = (counters.get(level) ?? style.bullet.start - 1) + 1;
        counters.set(level, count);
        bullet = `${count}.`;
      } else bullet = style.bullet.char;
    }
    if (!style.bullet?.number) counters.delete(level);
    // The size an empty paragraph takes: its end properties, or the style's.
    const emptySize = (runProps(child(node, "endParaRPr"), look).size ?? style.run.size ?? 18) * scale;
    paragraphs.push({ align: style.align ?? "l", level, marginLeft: style.marginLeft ?? 0, indent: style.indent ?? 0, bullet,
      bulletColor: style.bulletColor ?? null, spaceBefore: style.spaceBefore ?? 0, spaceAfter: style.spaceAfter ?? 0,
      lineSpacing: style.lineSpacing ?? 1, emptySize, runs });
  }
  return paragraphs;
}

function bodyProps(body) {
  const props = child(body, "bodyPr");
  const inset = (name, fallback) => (present(props?.attrs[name]) ? integer(props.attrs[name], fallback) : fallback);
  const fit = child(props, "normAutofit");
  return { anchor: props?.attrs.anchor, insets: { left: inset("lIns", 91_440), top: inset("tIns", 45_720), right: inset("rIns", 91_440), bottom: inset("bIns", 45_720) },
    scale: fit && present(fit.attrs.fontScale) ? integer(fit.attrs.fontScale, 100_000) / 100_000 : 1 };
}

// --- Shapes ---------------------------------------------------------------------

function frameOf(transform) {
  const off = child(transform, "off"), ext = child(transform, "ext");
  if (!off || !ext) return null;
  return { x: integer(off.attrs.x), y: integer(off.attrs.y), w: integer(ext.attrs.cx), h: integer(ext.attrs.cy),
    rotation: integer(transform.attrs.rot) / 60_000, flipH: transform.attrs.flipH === "1", flipV: transform.attrs.flipV === "1" };
}

// A frame inside a group, in the coordinates of the group's parent.
function inGroup(frame, group) {
  if (!group) return frame;
  const scaleX = group.childW ? group.w / group.childW : 1, scaleY = group.childH ? group.h / group.childH : 1;
  return { ...frame, x: group.x + (frame.x - group.childX) * scaleX, y: group.y + (frame.y - group.childY) * scaleY, w: frame.w * scaleX, h: frame.h * scaleY };
}

const placeholderOf = (shape) => descendants(child(shape, "nvSpPr") ?? child(shape, "nvPicPr") ?? child(shape, "nvGraphicFramePr"), "ph")[0] ?? null;
const TITLE_TYPES = new Set(["title", "ctrTitle"]);
const BODY_TYPES = new Set(["body", "subTitle", "obj", undefined]);
const placeholderKind = (ph) => (TITLE_TYPES.has(ph.attrs.type) ? "title" : BODY_TYPES.has(ph.attrs.type) ? "body" : "other");

// The placeholder of a layout or master that a slide's placeholder inherits from.
function inherited(placeholders, ph) {
  if (!ph) return null;
  const byIndex = present(ph.attrs.idx) ? placeholders.find((item) => item.ph.attrs.idx === ph.attrs.idx) : null;
  if (byIndex) return byIndex;
  const kind = placeholderKind(ph);
  return placeholders.find((item) => item.ph.attrs.type === ph.attrs.type && present(ph.attrs.type))
    ?? placeholders.find((item) => kind !== "other" && placeholderKind(item.ph) === kind) ?? null;
}

function tableOf(table, frame, look, styles) {
  const columns = children(child(table, "tblGrid"), "gridCol").map((column) => integer(column.attrs.w));
  const rows = children(table, "tr").map((row) => ({
    height: integer(row.attrs.h),
    cells: children(row, "tc").map((cell) => {
      const properties = child(cell, "tcPr");
      const body = child(cell, "txBody");
      const fill = fillIn(properties, look);
      const border = (name) => { const line = child(properties, name); if (!line || child(line, "noFill")) return null; const color = colorIn(child(line, "solidFill"), look); return color ? { color, width: integer(line.attrs.w, 12_700) } : null; };
      const margin = (name, fallback) => (present(properties?.attrs[name]) ? integer(properties.attrs[name], fallback) : fallback);
      return { span: integer(cell.attrs.gridSpan, 1), rowSpan: integer(cell.attrs.rowSpan, 1), merged: cell.attrs.hMerge === "1" || cell.attrs.vMerge === "1",
        fill: fill && fill !== "none" ? fill : null, anchor: properties?.attrs.anchor ?? "t",
        margins: { left: margin("marL", 91_440), right: margin("marR", 91_440), top: margin("marT", 45_720), bottom: margin("marB", 45_720) },
        borders: { left: border("lnL"), right: border("lnR"), top: border("lnT"), bottom: border("lnB") },
        paragraphs: body ? paragraphsOf(body, styles, look) : [] };
    }),
  }));
  return { type: "table", ...frame, columns, rows };
}

const CHART_KINDS = { barChart: "bar", bar3DChart: "bar", lineChart: "line", line3DChart: "line", areaChart: "area", area3DChart: "area",
  pieChart: "pie", pie3DChart: "pie", doughnutChart: "doughnut", scatterChart: "scatter", radarChart: "line" };

// A chart shows at most this many points per series; a point index the file
// states past it (or past the cache's own ptCount) is skipped.
const MAX_CHART_POINTS = 10_000;

// A series can hold literal points or the cached values of a reference.
// Both forms use the same point indexes and bounds.
const chartPoints = (holder) => {
  const cache = child(holder, "strLit") ?? child(holder, "numLit") ??
    descendants(holder, "strCache")[0] ?? descendants(holder, "numCache")[0] ?? descendants(holder, "multiLvlStrCache")[0];
  const stated = child(cache, "ptCount")?.attrs.val;
  const limit = present(stated) ? Math.min(Math.max(integer(stated), 0), MAX_CHART_POINTS) : MAX_CHART_POINTS;
  const points = [];
  for (const point of descendants(cache, "pt")) {
    const index = integer(point.attrs.idx, -1);
    if (Number.isInteger(index) && index >= 0 && index < limit) points[index] = textOf(child(point, "v"));
  }
  return Array.from(points, (value) => value ?? "");
};

const numericPoint = (text) => text?.trim() && Number.isFinite(Number(text)) ? Number(text) : null;

// The first plot of a chart part: its kind, categories and series.
export function chartOf(xml, look, check) {
  const space = xmlTree(xml, check);
  const plotArea = path(space, "chart", "plotArea");
  const plot = plotArea?.children.find((item) => CHART_KINDS[item.name]);
  if (!plot) return null;
  const kind = CHART_KINDS[plot.name];
  const series = children(plot, "ser").slice(0, 24).map((item, index) => {
    const values = chartPoints(child(item, kind === "scatter" ? "yVal" : "val")).map(numericPoint);
    const axis = child(item, kind === "scatter" ? "xVal" : "cat");
    const properties = child(item, "spPr");
    const color = fillIn(properties, look);
    const stroke = colorIn(path(properties, "ln", "solidFill"), look);
    const points = new Map(children(item, "dPt").map((point) => [integer(path(point, "idx")?.attrs.val), fillIn(child(point, "spPr"), look)]));
    return { name: textOf(descendants(child(item, "tx"), "v")[0]) || `Series ${index + 1}`,
      categories: chartPoints(axis), hasAxis: !!axis,
      values,
      color: (["line", "scatter"].includes(kind) ? stroke : null) ?? (color && color !== "none" ? color : null),
      pointColors: Array.from({ length: values.length }, (_unused, at) => { const fill = points.get(at); return fill && fill !== "none" ? fill : null; }) };
  });
  if (!series.length) return null;
  const longest = series.reduce((best, item) => (item.categories.length > best.length ? item.categories : best), []);
  const count = Math.min(Math.max(longest.length, ...series.map((item) => item.values.length)), MAX_CHART_POINTS);
  const title = path(space, "chart", "title");
  return { kind, horizontal: child(plot, "barDir")?.attrs.val === "bar", stacked: /stacked/i.test(child(plot, "grouping")?.attrs.val ?? ""),
    hole: integer(child(plot, "holeSize")?.attrs.val, kind === "doughnut" ? 50 : 0), title: title ? descendants(title, "t").map(textOf).join("") : "",
    legend: path(space, "chart", "legend") ? (path(space, "chart", "legend", "legendPos")?.attrs.val ?? "r") : null,
    categories: Array.from({ length: count }, (_unused, at) => longest[at] ?? String(at + 1)),
    series: series.map((item) => {
      const length = kind === "scatter" ? Math.max(item.categories.length, item.values.length) : count;
      const values = Array.from({ length }, (_unused, at) => item.values[at] ?? null);
      const result = { name: item.name, values, color: item.color, pointColors: item.pointColors };
      if (kind === "scatter") {
        // Each series has its own x values. Only a missing axis uses ordinals.
        result.xValues = values.map((_value, at) => item.hasAxis ? numericPoint(item.categories[at]) : at + 1);
      }
      return result;
    }) };
}

// --- A part's shapes ------------------------------------------------------------

// part: { tree, relationships, look, placeholders (of what it inherits from), styles }
function elementsOf(tree, context, { skipPlaceholders = false } = {}) {
  const { zip, check, look, relationships, budget, warnings } = context;
  const elements = [];

  function shape(node, group) {
    const ph = placeholderOf(node);
    if (ph && skipPlaceholders) return;
    const layoutPh = inherited(context.layoutPlaceholders, ph);
    const masterPh = inherited(context.masterPlaceholders, layoutPh?.ph ?? ph);
    const properties = child(node, "spPr");
    const own = frameOf(child(properties, "xfrm"));
    const frame = own ? inGroup(own, group) : layoutPh?.frame ?? masterPh?.frame ?? null;
    if (!frame) return;
    const style = child(node, "style");
    const shapeLook = { ...look, placeholderColor: null };
    let fill = fillIn(properties, shapeLook) ?? layoutPh?.fill ?? masterPh?.fill;
    if (fill === undefined && style && integer(child(style, "fillRef")?.attrs.idx) > 0) fill = colorIn(child(style, "fillRef"), look) ?? undefined;
    let line = lineIn(properties, shapeLook);
    if (line === undefined && style && integer(child(style, "lnRef")?.attrs.idx) > 0) {
      const color = colorIn(child(style, "lnRef"), look);
      line = color ? { color, width: 12_700 } : undefined;
    }
    const geometry = child(properties, "prstGeom")?.attrs.prst ?? (node.name === "cxnSp" ? "line" : "rect");
    const body = child(node, "txBody");
    const kind = ph ? placeholderKind(ph) : "other";
    const bodyLook = { ...look, textColor: colorIn(child(style, "fontRef"), look) ?? look.textColor };
    const styles = [context.defaultStyles, context.masterStyles[kind] ?? context.masterStyles.other,
      masterPh?.levels, layoutPh?.levels, body ? levelStyles(child(body, "lstStyle"), bodyLook) : null].filter(Boolean);
    const text = body ? bodyProps(body) : null;
    const paragraphs = body ? paragraphsOf(body, styles, bodyLook, text.scale) : [];
    const hasText = paragraphs.some((paragraph) => paragraph.runs.some((run) => run.text));
    const drawn = (fill && fill !== "none") || line;
    // An empty placeholder shows nothing outside the editor.
    if (!hasText && (!drawn || ph)) return;
    elements.push({ type: "shape", ...frame, geometry, fill: fill && fill !== "none" ? fill : null, line: line ?? null,
      anchor: text?.anchor ?? layoutPh?.anchor ?? masterPh?.anchor ?? "t", insets: text?.insets ?? null, paragraphs: hasText ? paragraphs : [] });
  }

  function picture(node, group) {
    const own = frameOf(path(node, "spPr", "xfrm"));
    if (!own) return;
    const frame = inGroup(own, group);
    const target = relationships.get(path(node, "blipFill", "blip")?.attrs["r:embed"])?.target;
    const extension = target?.split(".").at(-1).toLowerCase();
    const mime = IMAGE_TYPES[extension];
    const size = target ? zip.size(target) : null;
    if (!mime || size === null || size > MAX_IMAGE_BYTES || budget.imageBytes + size > MAX_IMAGES_TOTAL) {
      elements.push({ type: "placeholder", ...frame, label: mime ? "Picture (too large to preview)" : `Picture${extension ? ` (${extension.slice(0, 5).toUpperCase()})` : ""}` });
      if (!mime) warnings.add("Some pictures are in a format the preview cannot show.");
      return;
    }
    budget.imageBytes += size;
    elements.push({ type: "image", ...frame, mime, data: zip.bytes(target, MAX_IMAGE_BYTES).toString("base64") });
  }

  function graphic(node, group) {
    const own = frameOf(child(node, "xfrm"));
    if (!own) return;
    const frame = inGroup(own, group);
    const data = path(node, "graphic", "graphicData");
    const table = child(data, "tbl");
    if (table) { elements.push(tableOf(table, frame, look, [context.defaultStyles, context.masterStyles.other])); return; }
    const chartTarget = relationships.get(child(data, "chart")?.attrs["r:id"])?.target;
    if (chartTarget && zip.names.includes(chartTarget)) {
      let chart = null;
      try { chart = chartOf(zip.read(chartTarget), look, check); } catch { /* shown as a placeholder */ }
      if (chart) { elements.push({ type: "chart", ...frame, chart }); return; }
    }
    elements.push({ type: "placeholder", ...frame, label: chartTarget ? "Chart" : "Diagram or embedded object" });
    if (!chartTarget) warnings.add("Diagrams and embedded objects are not drawn in the preview.");
  }

  function walk(tree_, group) {
    for (const node of tree_.children) {
      check();
      if (elements.length >= MAX_ELEMENTS) { warnings.add("A slide has more shapes than the preview draws."); return; }
      if (node.name === "sp" || node.name === "cxnSp") shape(node, group);
      else if (node.name === "pic") picture(node, group);
      else if (node.name === "graphicFrame") graphic(node, group);
      else if (node.name === "grpSp") {
        const transform = path(node, "grpSpPr", "xfrm");
        const frame = frameOf(transform);
        const childOff = child(transform, "chOff"), childExt = child(transform, "chExt");
        const inner = frame && childOff && childExt ? { ...inGroup(frame, group), childX: integer(childOff.attrs.x), childY: integer(childOff.attrs.y),
          childW: integer(childExt.attrs.cx), childH: integer(childExt.attrs.cy) } : group;
        walk(node, inner);
      } else if (node.name === "AlternateContent") {
        // Newer content with an older fallback: draw the fallback.
        const option = child(node, "Fallback") ?? child(node, "Choice");
        if (option) walk(option, group);
      }
    }
  }

  const spTree = path(tree, "cSld", "spTree");
  if (spTree) walk(spTree, null);
  return elements;
}

// The placeholders a layout or master offers: frame, fill, anchor, level styles.
function placeholdersOf(tree, look) {
  return descendants(path(tree, "cSld", "spTree"), "sp").map((node) => {
    const ph = placeholderOf(node);
    if (!ph) return null;
    const properties = child(node, "spPr");
    const body = child(node, "txBody");
    const fill = fillIn(properties, look);
    return { ph, frame: frameOf(child(properties, "xfrm")), fill, anchor: child(body, "bodyPr")?.attrs.anchor, levels: body ? levelStyles(child(body, "lstStyle"), look) : null };
  }).filter(Boolean);
}

function backgroundOf(tree, look) {
  const background = path(tree, "cSld", "bg");
  if (!background) return undefined;
  const fill = fillIn(child(background, "bgPr"), look);
  if (fill && fill !== "none") return fill;
  return colorIn(child(background, "bgRef"), look) ?? undefined;
}

function themeOf(zip, part, check) {
  const theme = { ...OFFICE_THEME_COLORS }, fonts = { major: "Calibri", minor: "Calibri" };
  if (!part || !zip.names.includes(part)) return { theme, fonts };
  const elements = path(xmlTree(zip.read(part), check), "themeElements");
  for (const node of child(elements, "clrScheme")?.children ?? []) {
    const color = colorIn(node, { theme: {}, colorMap: {} });
    if (color) theme[node.name] = color;
  }
  const scheme = child(elements, "fontScheme");
  fonts.major = path(scheme, "majorFont", "latin")?.attrs.typeface || fonts.major;
  fonts.minor = path(scheme, "minorFont", "latin")?.attrs.typeface || fonts.minor;
  return { theme, fonts };
}

const paragraphText = (paragraph) => `${"  ".repeat(paragraph.level)}${paragraph.bullet ? "- " : ""}${paragraph.runs.map((run) => (run.break ? "\n" : run.text)).join("")}`;

// The words of a parsed presentation, slide by slide: text boxes, tables,
// chart data and speaker notes. For reading a deck back, not for display.
// Returns { text, truncated } with text of at most `limit` characters.
export function presentationOutline(deck, limit = 20_000) {
  const lines = [];
  deck.slides.forEach((slide, index) => {
    lines.push(`Slide ${index + 1}${slide.hidden ? " (hidden)" : ""}`);
    for (const element of slide.elements) {
      if (element.type === "shape") for (const paragraph of element.paragraphs) { const text = paragraphText(paragraph); if (text.trim()) lines.push(text); }
      else if (element.type === "table") for (const row of element.rows) lines.push(`| ${row.cells.map((cell) => cell.paragraphs.map(paragraphText).join(" ")).join(" | ")} |`);
      else if (element.type === "chart") {
        const { chart } = element;
        const heading = `Chart (${chart.kind})${chart.title ? `: ${chart.title}` : ""}`;
        if (chart.kind === "scatter") {
          lines.push(`${heading}. Points (x, y)`);
          for (const series of chart.series) {
            const points = series.values.map((value, at) => `(${series.xValues[at] ?? ""}, ${value ?? ""})`);
            lines.push(`  ${series.name}: ${points.join(", ")}`);
          }
        } else {
          lines.push(`${heading}. Categories: ${chart.categories.join(", ")}`);
          for (const series of chart.series) lines.push(`  ${series.name}: ${series.values.map((value) => value ?? "").join(", ")}`);
        }
      } else if (element.type === "image") lines.push("[picture]");
    }
    if (slide.notes) lines.push(`Notes: ${slide.notes}`);
    lines.push("");
  });
  const text = lines.join("\n").trimEnd();
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false };
}

// bytes: the file. Resolves nothing asynchronous; throws when the file is
// not a readable presentation.
export function parsePresentation(bytes, { check = () => {} } = {}) {
  const zip = zipParts(bytes, check, "PPTX");
  const main = "ppt/presentation.xml";
  if (!zip.names.includes(main)) throw new Error("This is not a PowerPoint presentation.");
  const presentation = xmlTree(zip.read(main), check);
  const mainRelationships = relationshipsOf(zip, main, check);
  const size = child(presentation, "sldSz");
  const width = integer(size?.attrs.cx, DEFAULT_SIZE.width) || DEFAULT_SIZE.width, height = integer(size?.attrs.cy, DEFAULT_SIZE.height) || DEFAULT_SIZE.height;
  const warnings = new Set();
  const budget = { imageBytes: 0 };
  const themes = new Map(), masters = new Map(), layouts = new Map();
  const targetOfType = (relationships, type) => [...relationships.values()].find((item) => item.type === type && !item.external)?.target ?? null;

  function master(part) {
    if (masters.has(part)) return masters.get(part);
    const tree = xmlTree(zip.read(part), check);
    const relationships = relationshipsOf(zip, part, check);
    const themePart = targetOfType(relationships, "theme") ?? targetOfType(mainRelationships, "theme");
    if (!themes.has(themePart)) themes.set(themePart, themeOf(zip, themePart, check));
    const { theme, fonts } = themes.get(themePart);
    const colorMap = { ...COLOR_MAP_DEFAULT, ...(child(tree, "clrMap")?.attrs ?? {}) };
    const look = { theme, fonts, colorMap, placeholderColor: null, textColor: theme[colorMap.tx1] ?? "000000" };
    const styles = child(tree, "txStyles");
    const entry = { tree, relationships, look, background: backgroundOf(tree, look) ?? theme[colorMap.bg1] ?? "FFFFFF", placeholders: placeholdersOf(tree, look),
      styles: { title: levelStyles(child(styles, "titleStyle"), look), body: levelStyles(child(styles, "bodyStyle"), look), other: levelStyles(child(styles, "otherStyle"), look) },
      defaultStyles: levelStyles(child(presentation, "defaultTextStyle"), look) };
    masters.set(part, entry);
    return entry;
  }

  function layout(part) {
    if (layouts.has(part)) return layouts.get(part);
    const tree = xmlTree(zip.read(part), check);
    const relationships = relationshipsOf(zip, part, check);
    const parent = master(targetOfType(relationships, "slideMaster"));
    const entry = { tree, relationships, master: parent, background: backgroundOf(tree, parent.look), placeholders: placeholdersOf(tree, parent.look),
      showMasterShapes: tree.attrs.showMasterSp !== "0" };
    layouts.set(part, entry);
    return entry;
  }

  const contextFor = (relationships, parent, layoutEntry) => ({ zip, check, look: parent.look, relationships, budget, warnings,
    layoutPlaceholders: layoutEntry?.placeholders ?? [], masterPlaceholders: parent.placeholders, masterStyles: parent.styles, defaultStyles: parent.defaultStyles });

  const slideParts = children(child(presentation, "sldIdLst"), "sldId").map((item) => mainRelationships.get(item.attrs["r:id"])?.target).filter((part) => part && zip.names.includes(part));
  if (slideParts.length > MAX_PREVIEW_SLIDES) warnings.add(`Showing the first ${MAX_PREVIEW_SLIDES} of ${slideParts.length} slides.`);
  const slides = slideParts.slice(0, MAX_PREVIEW_SLIDES).map((part) => {
    check();
    const tree = xmlTree(zip.read(part), check);
    const relationships = relationshipsOf(zip, part, check);
    const layoutPart = targetOfType(relationships, "slideLayout");
    if (!layoutPart || !zip.names.includes(layoutPart)) throw new Error("The presentation is damaged: a slide has no layout.");
    const layoutEntry = layout(layoutPart), parent = layoutEntry.master;
    const elements = [
      ...(layoutEntry.showMasterShapes && tree.attrs.showMasterSp !== "0" ? elementsOf(parent.tree, contextFor(parent.relationships, parent, null), { skipPlaceholders: true }) : []),
      ...elementsOf(layoutEntry.tree, contextFor(layoutEntry.relationships, parent, null), { skipPlaceholders: true }),
      ...elementsOf(tree, contextFor(relationships, parent, layoutEntry)),
    ];
    const notesPart = targetOfType(relationships, "notesSlide");
    let notes = "";
    if (notesPart && zip.names.includes(notesPart)) {
      const body = descendants(xmlTree(zip.read(notesPart), check), "sp").find((node) => placeholderOf(node)?.attrs.type === "body");
      notes = children(child(body, "txBody"), "p").map((paragraph) => descendants(paragraph, "t").map(textOf).join("")).join("\n").trim();
    }
    return { background: backgroundOf(tree, parent.look) ?? layoutEntry.background ?? parent.background, hidden: tree.attrs.show === "0", elements, notes };
  });
  if (!slides.length) throw new Error("The presentation has no slides.");
  return { width, height, slides, warnings: [...warnings] };
}
