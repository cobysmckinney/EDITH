// A Word document from the Markdown subset in ./markdown.js: headings,
// paragraphs with bold, italic, code and links, bullet and numbered lists,
// tables, quotes, code blocks and rules, styled with Word's own style names
// (Heading 1, List Paragraph, Table Grid...) so the user can restyle it.
// Element order inside every property element follows the WordprocessingML
// schema; Word refuses a file that gets it wrong.
import { parseMarkdown, runsText } from "./markdown.js";
import { zipPackage } from "./zip-writer.js";
import { xmlText, xmlAttribute } from "./xml.js";
import { CONTENT_TYPES_NS as CONTENT_TYPES, PACKAGE_RELATIONSHIPS_NS as PACKAGE_RELATIONSHIPS, RELATIONSHIPS_NS as RELATIONSHIPS } from "../ooxml-package.js";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml";
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// US Letter with one-inch margins, in twentieths of a point.
const TEXT_WIDTH = 9_360;
const BULLET_LIST = 1;

function runXml(run, link) {
  const properties = [
    run.code ? '<w:rStyle w:val="InlineCode"/>' : link ? '<w:rStyle w:val="Hyperlink"/>' : "",
    run.bold ? "<w:b/><w:bCs/>" : "",
    run.italic ? "<w:i/><w:iCs/>" : "",
  ].join("");
  const pieces = run.text.split("\t").map((piece) => (piece ? `<w:t xml:space="preserve">${xmlText(piece)}</w:t>` : ""));
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ""}${pieces.join("<w:tab/>")}</w:r>`;
}

// Runs of one line; consecutive runs with the same link share one hyperlink.
function lineXml(runs, links) {
  let xml = "";
  for (let at = 0; at < runs.length;) {
    const link = runs[at].link;
    if (!link) { xml += runXml(runs[at], null); at++; continue; }
    let inner = "";
    for (; at < runs.length && runs[at].link === link; at++) inner += runXml(runs[at], link);
    xml += `<w:hyperlink r:id="${links.id(link)}" w:history="1">${inner}</w:hyperlink>`;
  }
  return xml;
}

const linesXml = (lines, links) => lines.map((runs) => lineXml(runs, links)).join("<w:r><w:br/></w:r>");

// pPr children in schema order: pStyle, keepNext, numPr, pBdr, jc.
function paragraphXml({ style, numbering, border, align, content = "" }) {
  const properties = [
    style ? `<w:pStyle w:val="${style}"/>` : "",
    numbering ? `<w:numPr><w:ilvl w:val="${numbering.level}"/><w:numId w:val="${numbering.id}"/></w:numPr>` : "",
    border ? '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>' : "",
    align ? `<w:jc w:val="${align}"/>` : "",
  ].join("");
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${content}</w:p>`;
}

function tableXml(block, links) {
  const columns = block.header.length;
  const width = Math.floor(TEXT_WIDTH / columns);
  const cell = (runs, column, header) => {
    const content = lineXml(header ? runs.map((run) => ({ ...run, bold: true })) : runs, links);
    return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraphXml({ align: block.align[column], content })}</w:tc>`;
  };
  const row = (cells, header) =>
    `<w:tr>${header ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells.map((runs, column) => cell(runs, column, header)).join("")}</w:tr>`;
  return "<w:tbl><w:tblPr><w:tblStyle w:val=\"TableGrid\"/>" +
    `<w:tblW w:w="${width * columns}" w:type="dxa"/>` +
    '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>' +
    `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>` +
    row(block.header, true) + block.rows.map((cells) => row(cells, false)).join("") + "</w:tbl>";
}

// Each numbered list gets its own numbering instance, so it starts from its
// own first number instead of continuing the list before it.
class Numbering {
  constructor() { this.ordered = new Map(); }
  id(block) {
    if (!block.ordered) return BULLET_LIST;
    if (!this.ordered.has(block.list)) this.ordered.set(block.list, { id: BULLET_LIST + 1 + this.ordered.size, start: block.start });
    return this.ordered.get(block.list).id;
  }
}

class Links {
  constructor() { this.byUrl = new Map(); }
  // rId1 and rId2 are the styles and numbering parts.
  id(url) {
    if (!this.byUrl.has(url)) this.byUrl.set(url, `rId${this.byUrl.size + 3}`);
    return this.byUrl.get(url);
  }
}

function blockXml(block, context) {
  const { links, numbering } = context;
  if (block.type === "heading") return paragraphXml({ style: `Heading${block.level}`, content: linesXml(block.lines, links) });
  if (block.type === "paragraph") return paragraphXml({ content: linesXml(block.lines, links) });
  if (block.type === "quote") return paragraphXml({ style: "Quote", content: linesXml(block.lines, links) });
  if (block.type === "rule") return paragraphXml({ border: true });
  if (block.type === "code") return block.lines.map((line) => paragraphXml({ style: "Code", content: line ? runXml({ text: line }, null) : "" })).join("");
  if (block.type === "table") return tableXml(block, links);
  return paragraphXml({ style: "ListParagraph", numbering: { id: numbering.id(block), level: block.level }, content: linesXml(block.lines, links) });
}

const SECTION = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
  '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';

// Word shows two tables with nothing between them as one table, and ends a
// document with a paragraph: a table followed by a table or by nothing gets
// an empty paragraph after it.
const needsParagraphAfter = (block, next) => block.type === "table" && (!next || next.type === "table");

function documentXml(blocks, context) {
  const body = blocks.map((block, index) => blockXml(block, context) + (needsParagraphAfter(block, blocks[index + 1]) ? "<w:p/>" : "")).join("") ||
    "<w:p/>";
  return `${HEADER}<w:document xmlns:w="${WORD}" xmlns:r="${RELATIONSHIPS}"><w:body>${body}${SECTION}</w:body></w:document>`;
}

const FONT = '<w:rFonts w:ascii="Calibri" w:eastAsia="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>';
const MONOSPACE = '<w:rFonts w:ascii="Consolas" w:eastAsia="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>';
const HEADING_SIZES = [32, 26, 24, 22, 22, 22];

function headingStyle(level) {
  const size = HEADING_SIZES[level - 1];
  return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/>` +
    `<w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${level === 1 ? 360 : 240}" w:after="80"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>` +
    `<w:rPr><w:b/><w:bCs/>${level >= 4 ? "<w:i/><w:iCs/>" : ""}<w:color w:val="1F3864"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
}

const STYLES = `${HEADER}<w:styles xmlns:w="${WORD}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr>${FONT}<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>` +
  '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
  '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/>' +
  '<w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>' +
  '<w:style w:type="numbering" w:default="1" w:styleId="NoList"><w:name w:val="No List"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
  [1, 2, 3, 4, 5, 6].map(headingStyle).join("") +
  '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/>' +
  '<w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="29"/><w:qFormat/>' +
  '<w:pPr><w:ind w:left="720" w:right="720"/></w:pPr><w:rPr><w:i/><w:iCs/><w:color w:val="404040"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:customStyle="1" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
  `<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr>${MONOSPACE}<w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>` +
  '<w:style w:type="character" w:customStyle="1" w:styleId="InlineCode"><w:name w:val="Inline Code"/><w:basedOn w:val="DefaultParagraphFont"/>' +
  `<w:rPr>${MONOSPACE}</w:rPr></w:style>` +
  '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/>' +
  '<w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>' +
  '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/>' +
  '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:tblPr><w:tblBorders>' +
  ["top", "left", "bottom", "right", "insideH", "insideV"].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`).join("") +
  "</w:tblBorders></w:tblPr></w:style></w:styles>";

const BULLETS = ["•", "◦", "▪"];
const ORDERED_FORMATS = [["decimal", "."], ["lowerLetter", "."], ["lowerRoman", "."]];

function levelXml(level, format, text) {
  return `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>` +
    `<w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
}

const LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8];

function numberingXml(numbering) {
  const bullets = LEVELS.map((level) => levelXml(level, "bullet", BULLETS[level % 3])).join("");
  const ordered = LEVELS.map((level) => {
    const [format, suffix] = ORDERED_FORMATS[level % 3];
    return levelXml(level, format, `%${level + 1}${suffix}`);
  }).join("");
  const instances = [...numbering.ordered.values()].map(({ id, start }) =>
    `<w:num w:numId="${id}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${start}"/></w:lvlOverride></w:num>`).join("");
  return `${HEADER}<w:numbering xmlns:w="${WORD}">` +
    `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${bullets}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${ordered}</w:abstractNum>` +
    `<w:num w:numId="${BULLET_LIST}"><w:abstractNumId w:val="0"/></w:num>${instances}</w:numbering>`;
}

function relationshipsXml(links) {
  const hyperlinks = [...links.byUrl].map(([url, id]) =>
    `<Relationship Id="${id}" Type="${RELATIONSHIPS}/hyperlink" Target="${xmlAttribute(url)}" TargetMode="External"/>`).join("");
  return `${HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">` +
    `<Relationship Id="rId1" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId2" Type="${RELATIONSHIPS}/numbering" Target="numbering.xml"/>${hyperlinks}</Relationships>`;
}

const CONTENT_TYPES_XML = `${HEADER}<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  `<Override PartName="/word/document.xml" ContentType="${WORD_TYPE}.document.main+xml"/>` +
  `<Override PartName="/word/styles.xml" ContentType="${WORD_TYPE}.styles+xml"/>` +
  `<Override PartName="/word/numbering.xml" ContentType="${WORD_TYPE}.numbering+xml"/></Types>`;

const ROOT_RELATIONSHIPS = `${HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">` +
  `<Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="word/document.xml"/></Relationships>`;

// The text extract_document gives for each block: one item per paragraph
// that has text, in document order; table cells one by one.
function blockTexts(block) {
  const lines = (lines) => lines.map(runsText).join("\n");
  if (block.type === "rule") return [];
  if (block.type === "code") return block.lines;
  if (block.type === "table") return [block.header, ...block.rows].flatMap((cells) => cells.map(runsText));
  return [lines(block.lines)];
}

export const expectedTexts = (blocks) => blocks.flatMap(blockTexts).filter(Boolean);

// { bytes, blocks } for the Markdown; blocks are what was understood of it.
export function buildDocx(markdown, { date } = {}) {
  const blocks = parseMarkdown(markdown);
  const context = { links: new Links(), numbering: new Numbering() };
  const document = documentXml(blocks, context);
  const bytes = zipPackage({
    "[Content_Types].xml": CONTENT_TYPES_XML,
    "_rels/.rels": ROOT_RELATIONSHIPS,
    "word/document.xml": document,
    "word/_rels/document.xml.rels": relationshipsXml(context.links),
    "word/styles.xml": STYLES,
    "word/numbering.xml": numberingXml(context.numbering),
  }, { date });
  return { bytes, blocks };
}
