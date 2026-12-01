import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { buildInputsPlugin } from './scripts/build-inputs.js';

// The desktop build keeps fixed file names: Electron loads it from disk, so
// nothing is cached by URL, and a rebuild edits the same files instead of
// adding and deleting hashed ones (two renderer branches no longer conflict
// over renamed files). src/desktop/dist-inputs.json records what it was built
// from; test/build-inputs.test.js fails when the committed build is stale.
export default defineConfig({
  root: fileURLToPath(new URL('./src/desktop/', import.meta.url)),
  base: './',
  plugins: [buildInputsPlugin({ manifest: 'src/desktop/dist-inputs.json' })],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome132',
    // Scripts loaded by URL (the dictation audio worklet) stay files: the
    // page's CSP allows scripts from 'self' only, not data: URLs.
    assetsInlineLimit: file => (file.endsWith('.js') ? false : undefined),
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
