import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig(({ command }) => ({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: {
      'process.env.ELECTRON_RENDERER_URL': JSON.stringify(process.env.ELECTRON_RENDERER_URL ?? ''),
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer'),
        '@shared': resolve('src/shared'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'renderer-content-security-policy',
        transformIndexHtml(html) {
          const localHmr = command === 'serve' ? "'self' ws://127.0.0.1:5173" : "'none'"
          return html.replace("connect-src 'none'", `connect-src ${localHmr}`)
        },
      },
    ],
    build: {
      license: { fileName: 'THIRD_PARTY_RENDERER.md' },
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
        },
      },
    },
  },
}))
