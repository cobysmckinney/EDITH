// Package the supplied Orion artwork for Windows, the app and the web.
// From the source checkout: node src/desktop/launch.js scripts/make-icon.js
// The original stays in design/, outside the release archive.
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const iconDir = join(root, 'src', 'desktop', 'icons');
// Every size Windows asks a shortcut or taskbar button for, at 100-200% scaling.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const original = readFileSync(join(root, 'design', 'orion.png')).toString('base64');

// The app tile occupies this square inside the original black canvas.
// Use the same rounded frame at every size, with a small desktop margin
// from 48 px up. The renderer and site handle their own spacing.
async function drawAssets(source, sizes) {
  const image = new Image();
  image.src = 'data:image/png;base64,' + source;
  await image.decode();
  if (image.width !== 1241 || image.height !== 1268) throw new Error('Check the Orion tile bounds for this artwork.');
  const icons = sizes.map(([size, desktop]) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const g = canvas.getContext('2d');
    const inset = desktop && size >= 48 ? Math.round(size / 32) : 0;
    const edge = size - 2 * inset;
    g.imageSmoothingQuality = 'high';
    g.roundRect(inset, inset, edge, edge, edge * .264);
    g.clip();
    g.drawImage(image, 85, 97, 1073, 1070, inset, inset, edge, edge);
    return canvas.toDataURL('image/png').split(',')[1];
  });

  // Link previews use the original tile at its native aspect ratio.
  const card = document.createElement('canvas');
  card.width = 1200;
  card.height = 630;
  const g = card.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, card.width, card.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, 104, 98, 425, 434);
  g.fillStyle = '#f7f8ff';
  g.font = '600 156px "Segoe UI Variable Display", "Segoe UI", sans-serif';
  g.letterSpacing = '-6px';
  g.fillText('Orion', 561, 334);
  g.fillStyle = '#b3b9cf';
  g.font = '400 45px "Segoe UI", sans-serif';
  g.letterSpacing = '-1px';
  g.fillText('One bot or a whole team.', 569, 410);
  return [...icons, card.toDataURL('image/png').split(',')[1]];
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

async function main() {
  await app.whenReady();
  const page = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await page.loadURL('data:text/html,<meta charset="utf-8">');
  const outputs = [
    [join(iconDir, 'orion.png'), 512, true],
    [join(iconDir, 'orion-mark.png'), 192, false],
    [join(root, 'site', 'public', 'favicon.png'), 96, false],
  ];
  const sizes = [...ICO_SIZES.map(size => [size, true]), ...outputs.map(([, size, desktop]) => [size, desktop])];
  const data = await page.webContents.executeJavaScript(`(${drawAssets})('${original}', ${JSON.stringify(sizes)})`);
  const pngs = data.map(base64 => Buffer.from(base64, 'base64'));
  mkdirSync(iconDir, { recursive: true });
  writeFileSync(join(iconDir, 'orion.ico'), packIco(ICO_SIZES.map((size, i) => ({ size, data: pngs[i] }))));
  outputs.forEach(([path], i) => writeFileSync(path, pngs[ICO_SIZES.length + i]));
  writeFileSync(join(root, 'site', 'public', 'og.png'), pngs.at(-1));
  console.log('Wrote the Orion desktop icons, app mark, favicon and link preview.');
}

main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
