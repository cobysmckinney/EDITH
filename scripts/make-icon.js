// Draws the EDITH app icon and writes src/desktop/icons/edith.ico (Windows
// shortcut and window) and edith.png (Linux menu entry, window and macOS
// dock). It runs in the desktop runtime so the "E" is set in the app's own
// GFS Didot:
//
//   node src/desktop/launch.js scripts/make-icon.js
//
// The icon follows the app's dark theme: a bronze Didot capital on the Styx
// ground, with the meander band from the welcome page under it once the icon
// is large enough for the key pattern to read.
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const fontPath = join(root, 'src', 'desktop', 'renderer', 'fonts', 'gfs-didot-latin.woff2');
const outputDir = join(root, 'src', 'desktop', 'icons');
// Every size Windows asks a shortcut or taskbar button for, at 100-200% scaling.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const PNG_SIZE = 512;

const COLORS = { centre: '#1a2429', edge: '#0f1619', line: '#2a383e', bronze: '#d6a865' };

// Runs in the hidden page: draws one size and returns it as a PNG data URL.
function drawIcon(size, colors) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const s = size / 256;
  const small = size < 48;
  const banded = size >= 64;

  // Rounded tile with the splash screen's radial ground.
  const inset = small ? 0 : 8 * s;
  const tile = size - inset * 2;
  const ground = g.createRadialGradient(size / 2, size * 0.42, 0, size / 2, size / 2, tile * 0.75);
  ground.addColorStop(0, colors.centre);
  ground.addColorStop(1, colors.edge);
  g.beginPath();
  g.roundRect(inset, inset, tile, tile, tile * 0.22);
  g.fillStyle = ground;
  g.fill();
  if (!small) {
    g.lineWidth = Math.max(1, 3 * s);
    g.strokeStyle = colors.line;
    g.beginPath();
    g.roundRect(inset + g.lineWidth / 2, inset + g.lineWidth / 2, tile - g.lineWidth, tile - g.lineWidth, tile * 0.22);
    g.stroke();
  }

  // The capital, centred on its ink (not its em box). Below 64 px the band
  // would be noise, so the letter takes the tile; below 48 px the tile also
  // loses its margin and outline.
  const fontSize = (small ? 210 : banded ? 172 : 196) * s;
  g.font = `${fontSize}px 'GFS Didot'`;
  const box = g.measureText('E');
  const inkWidth = box.actualBoundingBoxLeft + box.actualBoundingBoxRight;
  const inkHeight = box.actualBoundingBoxAscent + box.actualBoundingBoxDescent;
  const centreY = banded ? 112 * s : size / 2;
  g.fillStyle = colors.bronze;
  g.fillText('E', size / 2 - inkWidth / 2 + box.actualBoundingBoxLeft, centreY + inkHeight / 2 - box.actualBoundingBoxDescent);

  if (banded) {
    // The welcome page's meander key, as a band across the foot of the tile.
    const tileUnits = 20;
    const unit = 30 * s / tileUnits;
    const bandWidth = 150 * s;
    const repeats = Math.round(bandWidth / (tileUnits * unit));
    const startX = size / 2 - (repeats * tileUnits * unit) / 2;
    const startY = 188 * s;
    g.save();
    g.beginPath();
    g.rect(startX, startY - unit, repeats * tileUnits * unit, (tileUnits + 2) * unit);
    g.clip();
    g.translate(startX, startY);
    g.scale(unit, unit);
    g.lineWidth = Math.max(1.5, 3.5 * s) / unit;
    g.lineCap = 'square';
    g.strokeStyle = colors.bronze;
    g.globalAlpha = 0.85;
    for (let i = 0; i < repeats; i++) {
      g.stroke(new Path2D('M0 19H20M19 19V1H3v14h12V5H7v6h4'));
      g.translate(tileUnits, 0);
    }
    g.restore();
  }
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
  const url = await page.webContents.executeJavaScript(`(${drawIcon})(${size}, ${JSON.stringify(COLORS)})`);
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

async function main() {
  await app.whenReady();
  const page = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const font = readFileSync(fontPath).toString('base64');
  const html = `<style>@font-face { font-family: 'GFS Didot'; src: url(data:font/woff2;base64,${font}) format('woff2'); }</style>`;
  await page.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  const loaded = await page.webContents.executeJavaScript(`document.fonts.load("100px 'GFS Didot'", 'E').then(faces => faces.length)`);
  if (!loaded) throw new Error('GFS Didot did not load');

  const pngs = [];
  for (const size of ICO_SIZES) pngs.push({ size, data: await render(page, size) });
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'edith.ico'), packIco(pngs));
  writeFileSync(join(outputDir, 'edith.png'), await render(page, PNG_SIZE));
  console.log(`Wrote ${join(outputDir, 'edith.ico')} (${ICO_SIZES.join(', ')} px) and edith.png (${PNG_SIZE} px)`);
}

main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
