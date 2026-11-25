// Builds the website's live demo (site/demo) into site/public/demo:
//   npm run build:site
// The demo bundles the desktop renderer (src/desktop/renderer) unchanged.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('./demo/', import.meta.url)),
  base: './',
  publicDir: false,
  build: { outDir: fileURLToPath(new URL('./public/demo/', import.meta.url)), emptyOutDir: true, target: 'es2022' },
});
