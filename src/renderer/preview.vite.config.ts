import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** Renderer-only synthetic build. Never launches Electron or writes the common out directory. */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  mode: 'synthetic-preview',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('../../.runtime/T03/site', import.meta.url)),
    emptyOutDir: false,
  },
})
