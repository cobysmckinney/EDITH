import { docxZip } from './docx-package.js';
export const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
export const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
export const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const prefix = 'application/vnd.openxmlformats-officedocument.presentationml.';
export const slide = body => `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;
export const shape = text => `<p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
export const table = text => `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
export function pptxZip(slides = [slide(shape('Hello'))], { notes = {}, extra = {}, presentation, rels, types, zip = {} } = {}) {
  const names = slides.map((_, i) => i + 1);
  const overrides = [`<Override PartName="/ppt/presentation.xml" ContentType="${prefix}presentation.main+xml"/>`,
    ...names.map(i => `<Override PartName="/ppt/slides/slide${i}.xml" ContentType="${prefix}slide+xml"/>`),
    ...Object.keys(notes).map(i => `<Override PartName="/ppt/notesSlides/notesSlide${i}.xml" ContentType="${prefix}notesSlide+xml"/>`)];
  return docxZip({
    '[Content_Types].xml': types ?? `<Types xmlns="${CT}">${overrides.join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="${PR}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    'ppt/presentation.xml': presentation ?? `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst>${names.map((i) => `<p:sldId id="${255 + i}" r:id="rId${i}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels ?? `<Relationships xmlns="${PR}">${names.map(i => `<Relationship Id="rId${i}" Type="${R}/slide" Target="slides/slide${i}.xml"/>`).join('')}</Relationships>`,
    ...Object.fromEntries(slides.map((body, i) => [`ppt/slides/slide${i + 1}.xml`, body])),
    ...Object.fromEntries(Object.entries(notes).flatMap(([i, body]) => [
      [`ppt/notesSlides/notesSlide${i}.xml`, `<p:notes xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:notes>`],
      [`ppt/slides/_rels/slide${i}.xml.rels`, `<Relationships xmlns="${PR}"><Relationship Id="rNote" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${i}.xml"/></Relationships>`],
    ])),
    ...extra,
  }, zip);
}
