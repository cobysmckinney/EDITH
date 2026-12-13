// Draws the Wingman app icon from the logo's SVG masters and writes
// src/desktop/icons/wingman.ico (Windows shortcut and window) and wingman.png
// (Linux menu entry, window and macOS dock). The file names stay as they
// were so installers and shortcuts made by earlier versions find them.
// It runs in the desktop runtime so Chromium rasterises the SVG:
//
//   node src/desktop/launch.js scripts/make-icon.js
//
// The mark is an attitude indicator banked into a climb, its aircraft symbol
// (the "waterline") a W. At 24 px and below the dial ring would be noise, so
// those sizes use wingman-small.svg: no ring and a heavier W.
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const iconDir = join(root, 'src', 'desktop', 'icons');
// Every size Windows asks a shortcut or taskbar button for, at 100-200% scaling.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const PNG_SIZE = 512;
const SMALL_UP_TO = 24;

const svgUrl = (name) => `data:image/svg+xml;base64,${readFileSync(join(iconDir, name)).toString('base64')}`;

// Runs in the hidden page: draws one size and returns it as a PNG data URL.
// From 48 px up the tile keeps a small margin, as Windows' own icons do.
async function drawIcon(size, url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  g.imageSmoothingQuality = 'high';
  const inset = size >= 48 ? Math.round(size / 32) : 0;
  g.drawImage(image, inset, inset, size - inset * 2, size - inset * 2);
  return canvas.toDataURL('image/png');
}

// An .ico whose entries are PNG images (Windows Vista and later).
function packIco(pngs) {
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach(({ size, data }, index) => {
    const entry = 6 + index * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...pngs.map(({ data }) => data)]);
}

async function render(page, size) {
  const url = svgUrl(size <= SMALL_UP_TO ? 'wingman-small.svg' : 'wingman.svg');
  const png = await page.webContents.executeJavaScript(`(${drawIcon})(${size}, ${JSON.stringify(url)})`);
  return Buffer.from(png.slice(png.indexOf(',') + 1), 'base64');
}

async function main() {
  await app.whenReady();
  const page = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await page.loadURL('data:text/html,<meta charset="utf-8">');
  const pngs = [];
  for (const size of ICO_SIZES) pngs.push({ size, data: await render(page, size) });
  mkdirSync(iconDir, { recursive: true });
  writeFileSync(join(iconDir, 'wingman.ico'), packIco(pngs));
  writeFileSync(join(iconDir, 'wingman.png'), await render(page, PNG_SIZE));
  console.log(`Wrote ${join(iconDir, 'wingman.ico')} (${ICO_SIZES.join(', ')} px) and wingman.png (${PNG_SIZE} px)`);
}

main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
