import { docxZip } from './docx-package.js';
const XML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKGREL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const WORKBOOK = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const SHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
export function xlsxZip(sheets = ['<row r="1"><c r="A1" t="inlineStr"><is><t>Hello</t></is></c></row>'], extra = {}, zipOptions = {}) {
  const overrides = [`<Override PartName="/xl/workbook.xml" ContentType="${WORKBOOK}"/>`,
    ...sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${SHEET}"/>`)];
  return docxZip({
    '[Content_Types].xml': `<Types xmlns="${TYPES}">${overrides.join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="${PKGREL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${XML}" xmlns:r="${REL}"><sheets>${sheets.map((_, i) => `<sheet name="${i ? 'Second' : 'First'}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PKGREL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    ...Object.fromEntries(sheets.map((body, i) => [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet xmlns="${XML}"><sheetData>${body}</sheetData></worksheet>`])),
    ...extra,
  }, zipOptions);
}
