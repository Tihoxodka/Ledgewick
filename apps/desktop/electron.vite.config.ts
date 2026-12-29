import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';

/** For tools/notices.mjs: what of node_modules is in the app */
const license = { fileName: 'licences.json' };

export default defineConfig({
  main: {
    build: {
      license,
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), 'ears-worker': resolve(__dirname, 'src/main/ears-worker.ts') },
      },
    },
  },
  preload: {
    build: {
      license,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          chat: resolve(__dirname, 'src/preload/chat.ts'),
          debug: resolve(__dirname, 'src/preload/debug.ts'),
          modal: resolve(__dirname, 'src/preload/modal.ts'),
          setup: resolve(__dirname, 'src/preload/setup.ts'),
          wording: resolve(__dirname, 'src/preload/wording.ts'),
        },
      },
    },
  },
  renderer: {
    build: {
      license,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          chat: resolve(__dirname, 'src/renderer/chat.html'),
          debug: resolve(__dirname, 'src/renderer/debug.html'),
          picture: resolve(__dirname, 'src/renderer/picture.html'),
          setup: resolve(__dirname, 'src/renderer/setup.html'),
        },
      },
    },
  },
});
