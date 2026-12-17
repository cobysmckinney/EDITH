import { deflateSync } from 'node:zlib';

// Generate genuine cross-referenced PDF files with a text page and an image-only page.
export function pdfFixture({ pages = ['First page', 'Second page'], imageOnly = false, width = 200, unicode } = {}) {
  const objects = [];
  const add = value => { objects.push(value); return objects.length; };
  const catalog = add('');
  const pageTree = add('');
  let mapping = '';
  if (unicode) {
    // A glyph can stand for more than one Unicode character in the text layer.
    const entries = Object.entries(unicode).map(([glyph, text]) =>
      `<${Buffer.from(glyph).toString('hex')}> <${Buffer.from(text, 'utf16le').swap16().toString('hex')}>`);
    const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Glyphs def\n/CMapType 2 def\n' +
      `1 begincodespacerange\n<00> <FF>\nendcodespacerange\n${entries.length} beginbfchar\n${entries.join('\n')}\nendbfchar\n` +
      'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
    const id = add(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
    mapping = ` /ToUnicode ${id} 0 R`;
  }
  const font = add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica${mapping} >>`);
  const pageIds = [];
  for (const [index, text] of pages.entries()) {
    const onlyImage = imageOnly || text === null;
    let image = null;
    if (onlyImage) {
      const pixels = deflateSync(Buffer.from([255, 0, 0]));
      image = add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >>\nstream\n`), pixels, Buffer.from('\nendstream')]));
    }
    const safe = (text || '').replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)').replaceAll('\n', ') Tj 0 -24 Td (');
    const commands = onlyImage ? 'q 50 0 0 50 20 20 cm /Im1 Do Q' : `BT /F1 12 Tf 40 100 Td (${safe}) Tj ET`;
    const stream = add(`<< /Length ${Buffer.byteLength(commands)} >>\nstream\n${commands}\nendstream`);
    const resource = onlyImage ? `/XObject << /Im1 ${image} 0 R >>` : `/Font << /F1 ${font} 0 R >>`;
    pageIds.push(add(`<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 ${width} 200] /Resources << ${resource} >> /Contents ${stream} 0 R >>`));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pageTree} 0 R >>`;
  objects[pageTree - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.concat(chunks).length);
    chunks.push(Buffer.from(`${index + 1} 0 obj\n`), Buffer.isBuffer(object) ? object : Buffer.from(object), Buffer.from('\nendobj\n'));
  }
  const xref = Buffer.concat(chunks).length;
  chunks.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(chunks);
}
