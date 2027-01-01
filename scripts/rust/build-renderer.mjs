import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

await build({
  configFile: false,
  root: fileURLToPath(new URL('../../src/renderer/tauri/', import.meta.url)),
  base: './',
  publicDir: false,
  plugins: [react(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('../../.runtime/rust-full/renderer/', import.meta.url)),
    emptyOutDir: true,
    license: { fileName: 'THIRD_PARTY_RENDERER.md' },
  },
})
