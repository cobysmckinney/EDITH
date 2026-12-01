// Builds the website's live demo (site/demo) into site/public/demo:
//   npm run build:site
// The demo bundles the desktop renderer (src/desktop/renderer) unchanged. Its
// files keep hashed names for the site's immutable caching;
// site/demo-inputs.json records what they were built from.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { buildInputsPlugin } from '../scripts/build-inputs.js';

export default defineConfig({
  root: fileURLToPath(new URL('./demo/', import.meta.url)),
  base: './',
  publicDir: false,
  plugins: [buildInputsPlugin({ manifest: 'site/demo-inputs.json' })],
  build: { outDir: fileURLToPath(new URL('./public/demo/', import.meta.url)), emptyOutDir: true, target: 'es2022' },
});
