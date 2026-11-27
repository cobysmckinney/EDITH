import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('./src/desktop/', import.meta.url)),
  base: './',
  // Scripts loaded by URL (the dictation audio worklet) stay files: the
  // page's CSP allows scripts from 'self' only, not data: URLs.
  build: { outDir: 'dist', emptyOutDir: true, target: 'chrome132', assetsInlineLimit: file => (file.endsWith('.js') ? false : undefined) },
});
