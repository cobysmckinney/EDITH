// Strict read-only PPTX subset: exact slide relationships, bounded text and notes.
import { zipParts, parseXml, grouped } from './docx-extraction.js';
// Going over one of these is reported by name; it does not mean the deck is damaged.
const MAX_ITEMS = 10_000, MAX_TEXT = 8_000, MAX_SLIDES = 256;
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const BASE = 'application/vnd.openxmlformats-officedocument.presentationml.';
const fail = () => { throw new Error('Malformed or unsafe PPTX package.'); };
const unsupported = () => { throw new Error('Unsupported PPTX package parts or relationships; no content extracted.'); };
const attr = (tag, name) => tag.attributes[name]?.value;
const relId = tag => tag.attributes[`${R}/id`]?.value ?? tag.attributes['r:id']?.value;
function walk(xml, check, open, text, close) {
  const stack = [];
  parseXml(xml, {
    open(tag) { open?.(tag, stack); stack.push([tag.uri, tag.local]); },
    text(value) { text?.(value, stack); },
    close(tag) { close?.(tag, stack); stack.pop(); },
  }, check, 'PPTX');
}
const HYPERLINK = `${R}/hyperlink`;
// Hyperlinks (web addresses, other slides, ppaction jumps) are never followed;
// their visible text is extracted like any other run.
function relationships(xml, check) {
  const rels = new Map(); let root = false;
  walk(xml, check, (tag, stack) => {
    if (!stack.length) { if (tag.uri !== PR || tag.local !== 'Relationships') fail(); root = true; }
    else if (stack.length === 1 && tag.uri === PR && tag.local === 'Relationship') {
      const id = attr(tag, 'Id'), type = attr(tag, 'Type'), target = attr(tag, 'Target');
      if (!id || !type || target === undefined || rels.has(id)) fail();
      if (type === HYPERLINK) { rels.set(id, { type, target, hyperlink: true }); return; }
      if (!target || attr(tag, 'TargetMode') || /[:\\?#]/.test(target) || target.startsWith('/')) fail();
      rels.set(id, { type, target });
    } else fail();
  });
  if (!root) fail();
  return rels;
}
function contentTypes(xml, names, check) {
  const types = new Map(); let root = false; const defaults = new Map();
  walk(xml, check, (tag, stack) => {
    if (!stack.length) { if (tag.uri !== CT || tag.local !== 'Types') fail(); root = true; }
    else if (stack.length === 1 && tag.uri === CT && tag.local === 'Override') {
      const part = attr(tag, 'PartName'), type = attr(tag, 'ContentType');
      if (!part?.startsWith('/') || !names.has(part.slice(1)) || !type || types.has(part.slice(1))) fail();
      types.set(part.slice(1), type);
    } else if (stack.length === 1 && tag.uri === CT && tag.local === 'Default') {
      const ext = attr(tag, 'Extension'), type = attr(tag, 'ContentType');
      if (!['xml', 'rels', 'png', 'jpeg', 'jpg'].includes(ext)) unsupported();
      if (!type || defaults.has(ext)) fail();
      if ((ext === 'png' && type !== 'image/png') || (['jpeg', 'jpg'].includes(ext) && type !== 'image/jpeg') ||
        (ext === 'rels' && type !== 'application/vnd.openxmlformats-package.relationships+xml') ||
        (ext === 'xml' && type !== 'application/xml')) fail();
      defaults.set(ext, type);
    } else fail();
  });
  if (!root) fail();
  return { types, defaults };
}
function extractPart(xml, kind, slide, slideId, items, warnings, check) {
  let root = false, shape = 0, table = 0, row = 0, cell = 0, paragraph = 0, capture = false, value = '';
  const frames = [];
  const expected = kind === 'note' ? 'notes' : 'sld';
  walk(xml, check, (tag, stack) => {
    const n = tag.uri === P ? tag.local : tag.uri === A ? `a:${tag.local}` : '';
    if (!stack.length) { if (tag.uri !== P || tag.local !== expected) fail(); root = true; }
    if (n === 'sp' && stack.at(-1)?.[1] === 'spTree') { shape++; paragraph = 0; }
    if (n === 'graphicFrame') frames.push(false);
    if (n === 'a:tbl') { table++; row = 0; if (frames.length) frames[frames.length - 1] = true; }
    if (n === 'a:tr' && stack.some(([uri, name]) => uri === A && name === 'tbl')) { row++; cell = 0; }
    if (n === 'a:tc' && row) { cell++; paragraph = 0; }
    if (n === 'a:p' && (stack.some(([uri, name]) => uri === P && name === 'sp') ||
      stack.some(([uri, name]) => uri === A && name === 'tc'))) { paragraph++; value = ''; }
    if (n === 'a:t' && (stack.some(([uri, name]) => uri === P && name === 'sp') ||
      stack.some(([uri, name]) => uri === A && name === 'tc'))) capture = true;
    // A line break inside a paragraph (Shift+Enter) separates its words.
    if (n === 'a:br' && value && stack.some(([uri, name]) => uri === A && name === 'p')) value += '\n';
    if (n === 'pic' || n === 'blip') warnings.add('Images omitted; inspect original slides.');
    if (tag.local === 'hlinkClick' || tag.local === 'hlinkHover') warnings.add('Hyperlink targets are not extracted; their link text is kept.');

    if (n === 'oleObj' || n === 'contentPart' || n === 'externalData') fail();
  }, (text) => {
    if (!capture) return;
    value += text;
    if (value.length > MAX_TEXT) throw new Error(`PPTX paragraph on slide ${slide} exceeds the extraction item limit of ${grouped(MAX_TEXT)} characters.`);
  }, (tag, stack) => {
    if (tag.uri === A && tag.local === 'p') {
      value = value.replace(/\n+$/, '');
      if (value && (stack.some(([uri, name]) => uri === P && name === 'sp') ||
        stack.some(([uri, name]) => uri === A && name === 'tc'))) {
        if (items.length >= MAX_ITEMS) throw new Error(`PPTX text item limit exceeded: more than ${grouped(MAX_ITEMS)} paragraphs and table cells with text.`);
        const isCell = stack.some(([uri, name]) => uri === A && name === 'tc');
        items.push(isCell ? { slide, slide_id: slideId, kind: 'table_cell', table, row, cell, paragraph, text: value } :
          { slide, slide_id: slideId, kind, shape, paragraph, text: value });
      }
      value = '';
    }
    if (tag.uri === A && tag.local === 't') capture = false;
    if (tag.uri === P && tag.local === 'graphicFrame' && !frames.pop()) warnings.add('Charts and unsupported graphics omitted.');
  });
  if (!root) fail();
}
const kind = name => {
  if (name === 'ppt/presentation.xml') return 'presentation';
  if (/^ppt\/slides\/slide[1-9]\d*\.xml$/.test(name)) return 'slide';
  if (/^ppt\/notesSlides\/notesSlide[1-9]\d*\.xml$/.test(name)) return 'notesSlide';
  if (/^ppt\/slideLayouts\/slideLayout[1-9]\d*\.xml$/.test(name)) return 'slideLayout';
  if (/^ppt\/slideMasters\/slideMaster[1-9]\d*\.xml$/.test(name)) return 'slideMaster';
  if (/^ppt\/notesMasters\/notesMaster[1-9]\d*\.xml$/.test(name)) return 'notesMaster';
  if (/^ppt\/theme\/theme[1-9]\d*\.xml$/.test(name)) return 'theme';
  if (/^ppt\/media\/image[1-9]\d*\.(?:png|jpeg|jpg)$/.test(name)) return 'image';
  if (name === 'ppt/presProps.xml') return 'presProps';
  if (name === 'ppt/viewProps.xml') return 'viewProps';
  if (name === 'ppt/tableStyles.xml') return 'tableStyles';
  if (name === 'docProps/core.xml') return 'core';
  if (name === 'docProps/app.xml') return 'app';
  if (name === 'docProps/thumbnail.jpeg') return 'thumbnail';
  return null;
};
const allowed = {
  root: { officeDocument: 'presentation', 'metadata/thumbnail': 'thumbnail', 'metadata/core-properties': 'core', 'extended-properties': 'app' },
  presentation: { slide: 'slide', slideMaster: 'slideMaster', notesMaster: 'notesMaster', theme: 'theme', presProps: 'presProps', viewProps: 'viewProps', tableStyles: 'tableStyles' },
  slide: { slideLayout: 'slideLayout', notesSlide: 'notesSlide', image: 'image', slide: 'slide' },
  notesSlide: { notesMaster: 'notesMaster', slide: 'slide', image: 'image' },
  slideLayout: { slideMaster: 'slideMaster', image: 'image' },
  slideMaster: { slideLayout: 'slideLayout', theme: 'theme', image: 'image' },
  notesMaster: { theme: 'theme', image: 'image' },
};
const expectedType = {
  presentation: `${BASE}presentation.main+xml`, slide: `${BASE}slide+xml`, notesSlide: `${BASE}notesSlide+xml`,
  slideLayout: `${BASE}slideLayout+xml`, slideMaster: `${BASE}slideMaster+xml`, notesMaster: `${BASE}notesMaster+xml`,
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  presProps: `${BASE}presProps+xml`, viewProps: `${BASE}viewProps+xml`, tableStyles: `${BASE}tableStyles+xml`,
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
};
function relFile(part) {
  if (!part) return '_rels/.rels';
  const i = part.lastIndexOf('/');
  return `${part.slice(0, i)}/_rels/${part.slice(i + 1)}.rels`;
}
function resolveTarget(source, target) {
  const segments = (source ? source.slice(0, source.lastIndexOf('/') + 1) : '').split('/').filter(Boolean);
  for (const segment of target.split('/')) {
    if (segment === '..') { if (!segments.length) fail(); segments.pop(); }
    else if (segment === '.' || !segment || !/^[A-Za-z0-9_.-]+$/.test(segment)) fail();
    else segments.push(segment);
  }
  return segments.join('/');
}
function packageGraph(zip, names, content, check) {
  const { types, defaults } = content;
  const seen = new Set(), edges = new Map(), referenced = new Map();
  const visit = part => {
    check();
    if (seen.has(part)) return;
    seen.add(part);
    const category = part ? kind(part) : 'root';
    if (!category || (part && !names.has(part))) fail();
    if (part) {
      const ext = part.split('.').at(-1);
      const expected = expectedType[category] ?? (category === 'image' || category === 'thumbnail' ? defaults.get(ext) : defaults.get('xml'));
      if (!expected || (types.get(part) ?? defaults.get(ext)) !== expected ||
        (category === 'image' && expected !== (ext === 'png' ? 'image/png' : 'image/jpeg')) ||
        (category === 'thumbnail' && expected !== 'image/jpeg')) fail();
      if (category !== 'image' && category !== 'thumbnail') {
        const refs = [];
        walk(zip.read(part), check, (tag, stack) => {
          if (tag.local === 'extLst' || stack.some(([uri, name]) => uri === P && (name === 'extLst' || name === 'ext'))) {
            const inert = ['presProps', 'slideMaster', 'slideLayout', 'notesMaster'].includes(category);
            const extension = tag.uri === P && ['extLst', 'ext'].includes(tag.local) ||
              tag.uri === 'http://schemas.microsoft.com/office/powerpoint/2010/main' &&
              (category === 'presProps' ? ['discardImageEditData', 'defaultImageDpi'] : ['creationId']).includes(tag.local);
            if (!inert || !extension) unsupported();
          }
          if (['oleObj', 'contentPart', 'externalData', 'video', 'audio', 'snd', 'alternateContent', 'AlternateContent'].includes(tag.local)) fail();
          const link = tag.local === 'hlinkClick' || tag.local === 'hlinkHover';
          for (const value of Object.values(tag.attributes)) {
            if (value.uri !== R) continue;
            if (value.local === 'link') fail();
            // An action without a target (ppaction://hlinkshowjump) has r:id="".
            if (link && value.local === 'id' && value.value === '') continue;
            if (value.local === 'id' || value.local === 'embed') refs.push({ id: value.value, embed: value.local === 'embed', link });
          }
        });
        referenced.set(part, refs);
      }
    }
    const relationshipPart = relFile(part);
    const rels = names.has(relationshipPart) ? relationships(zip.read(relationshipPart), check) : new Map();
    if (!part && !rels.size) fail();
    if (names.has(relationshipPart)) seen.add(relationshipPart);
    const mapped = new Map();
    for (const [id, rel] of rels) {
      if (rel.hyperlink) { mapped.set(id, { ...rel, part: null }); continue; }
      const relKind = rel.type.startsWith(`${R}/`) ? rel.type.slice(R.length + 1) :
        rel.type === `${PR}/metadata/thumbnail` ? 'metadata/thumbnail' :
        rel.type === `${PR}/metadata/core-properties` ? 'metadata/core-properties' : '';
      const target = resolveTarget(part, rel.target);
      if (!allowed[category]?.[relKind] || kind(target) !== allowed[category][relKind]) unsupported();
      mapped.set(id, { ...rel, part: target });
      visit(target);
    }
    edges.set(part ?? '', mapped);
    for (const ref of referenced.get(part) ?? []) {
      const target = mapped.get(ref.id);
      // Links name hyperlink relationships or another slide (slide jumps);
      // nothing else may refer to a hyperlink relationship.
      const badLink = ref.link ? !target?.hyperlink && kind(target?.part ?? '') !== 'slide' : target?.hyperlink;
      if (!target || badLink || (ref.embed && kind(target.part) !== 'image')) fail();
    }
  };
  visit(null);
  for (const name of names) if (name !== '[Content_Types].xml' && !seen.has(name)) unsupported();
  for (const name of types.keys()) if (!seen.has(name)) fail();
  return edges;
}
export function parsePptx(bytes, check) {
  const zip = zipParts(bytes, check, 'PPTX'), names = new Set(zip.names);
  const { types, defaults } = contentTypes(zip.read('[Content_Types].xml'), names, check);
  const graph = packageGraph(zip, names, { types, defaults }, check);
  const rootRels = graph.get('');
  if ([...rootRels.values()].filter(r => r.type === `${R}/officeDocument` && r.part === 'ppt/presentation.xml').length !== 1) fail();
  const rels = graph.get('ppt/presentation.xml') ?? new Map();
  const slides = []; const ids = new Set(); let root = false, list = false;
  walk(zip.read('ppt/presentation.xml'), check, (tag, stack) => {
    if (!stack.length) { if (tag.uri !== P || tag.local !== 'presentation') fail(); root = true; }
    if (tag.uri === P && tag.local === 'sldIdLst') { if (list || stack.at(-1)?.[1] !== 'presentation') fail(); list = true; }
    if (tag.uri === P && tag.local === 'sldId') {
      if (stack.at(-1)?.[1] !== 'sldIdLst') fail();
      const id = attr(tag, 'id'), rid = relId(tag);
      if (!/^(?:[1-9]\d*)$/.test(id ?? '') || !rid || ids.has(id)) fail();
      if (slides.length >= MAX_SLIDES) throw new Error(`PPTX slide limit exceeded: the presentation has more than ${MAX_SLIDES} slides.`);
      ids.add(id); slides.push({ id, rid });
    }
    if (tag.local === 'extLst' || tag.local === 'custShowLst') fail();
  });
  if (!root || !list || slides.length !== [...rels.values()].filter(r => r.type === `${R}/slide`).length) fail();
  const items = [], warnings = new Set(), used = new Set(), emptySlides = [];
  if ([...names].some(n => ['slideLayout', 'slideMaster', 'notesMaster', 'theme', 'presProps', 'viewProps', 'tableStyles', 'core', 'app', 'thumbnail'].includes(kind(n))))
    warnings.add('Presentation layouts, masters, themes and metadata are omitted; formatting and inherited text are not extracted.');
  if ([...names].some(n => kind(n) === 'image')) warnings.add('Images omitted; inspect original slides.');
  for (const [index, entry] of slides.entries()) {
    check();
    const rel = rels.get(entry.rid);
    if (!rel || rel.type !== `${R}/slide`) fail();
    const part = rel.part;
    if (used.has(part) || types.get(part) !== `${BASE}slide+xml`) fail();
    used.add(part);
    const before = items.length;
    extractPart(zip.read(part), 'text', index + 1, entry.id, items, warnings, check);
    if (items.length === before) emptySlides.push(index + 1);
    const slideRels = graph.get(part) ?? new Map();
    const notes = [...slideRels.values()].filter(r => r.type === `${R}/notesSlide`);
    if (notes.length > 1) fail();
    if (notes.length) {
      const notePart = notes[0].part;
      if (used.has(notePart) || types.get(notePart) !== `${BASE}notesSlide+xml`) fail();
      if (graph.get(notePart)?.size && ![...graph.get(notePart).values()].some(r => r.type === `${R}/slide` && r.part === part)) fail();
      used.add(notePart);
      extractPart(zip.read(notePart), 'note', index + 1, entry.id, items, warnings, check);
    }
  }
  if ([...names].some(n => kind(n) === 'slide' && !used.has(n)) ||
    [...names].some(n => kind(n) === 'notesSlide' && !used.has(n))) fail();
  if (emptySlides.length) warnings.add(`Empty slide${emptySlides.length === 1 ? '' : 's'} ${emptySlides.slice(0, 20).join(', ')}${emptySlides.length > 20 ? ` and ${emptySlides.length - 20} more` : ''}; no extractable slide text.`);
  if (!items.length) warnings.add('No extractable content.');
  warnings.add('Slide visual order, layout formatting, animations, hidden state and speaker attribution are not inferred.');
  return { items, header: null, complete: ![...warnings].some(w => /omitted/i.test(w)), warnings: [...warnings] };
}
