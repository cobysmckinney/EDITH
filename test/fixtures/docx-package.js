import { deflateRawSync } from 'node:zlib';

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}
export const contentTypes = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
export const documentXml = (body) => `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
export const paragraph = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
// flags: general-purpose bits (Office writes 0x0006 for its deflate level).
// descriptor: write CRC and sizes after the data (bit 3), as streaming
// writers do; signature controls the optional descriptor signature.
export function docxZip(entries, { method = 8, trailing = Buffer.alloc(0), flags = 0, descriptor = false, signature = true,
  localExtra = Buffer.alloc(0), centralExtra = Buffer.alloc(0) } = {}) {
  let offset = 0;
  const locals = [], central = [];
  const allFlags = flags | (descriptor ? 0x0008 : 0);
  for (const [name, input] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const packed = method === 8 ? deflateRawSync(bytes) : bytes;
    const crc = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(allFlags, 6); local.writeUInt16LE(method, 8);
    if (!descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(bytes.length, 22);
    }
    local.writeUInt16LE(filename.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    locals.push(local, filename, localExtra, packed);
    let descriptorBytes = Buffer.alloc(0);
    if (descriptor) {
      descriptorBytes = Buffer.alloc(signature ? 16 : 12);
      let at = 0;
      if (signature) { descriptorBytes.writeUInt32LE(0x08074b50, 0); at = 4; }
      descriptorBytes.writeUInt32LE(crc, at); descriptorBytes.writeUInt32LE(packed.length, at + 4);
      descriptorBytes.writeUInt32LE(bytes.length, at + 8);
      locals.push(descriptorBytes);
    }
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6); header.writeUInt16LE(allFlags, 8); header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(packed.length, 20);
    header.writeUInt32LE(bytes.length, 24); header.writeUInt16LE(filename.length, 28);
    header.writeUInt32LE(offset, 42);
    header.writeUInt16LE(centralExtra.length, 30);
    central.push(header, filename, centralExtra);
    offset += local.length + filename.length + localExtra.length + packed.length + descriptorBytes.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end, trailing]);
}
export const basicDocx = (body) => docxZip({ '[Content_Types].xml': contentTypes, 'word/document.xml': documentXml(body) });
