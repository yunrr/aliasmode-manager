import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import electronConfig from '../../../electron.vite.config.js'

const projectRoot = fileURLToPath(new URL('../../../', import.meta.url))

describe('Electron package entry', () => {
  it('points the packaged entry at the configured main-process build', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
    const config = await (typeof electronConfig === 'function'
      ? electronConfig({ command: 'build', mode: 'production' })
      : electronConfig)

    expect(config.main?.build?.rollupOptions?.input).toEqual({
      index: resolve(projectRoot, 'src/main/index.ts'),
    })
    expect(config.main?.build?.outDir ?? 'out/main').toBe('out/main')
    expect(manifest.main).toBe('out/main/index.js')
    expect(manifest.build.files).toEqual(expect.arrayContaining(['out/**', 'package.json']))
  })
})
