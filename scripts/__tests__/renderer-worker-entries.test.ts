import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'vite'
import { expect, it } from 'vitest'

import { rendererWorkerEntriesPlugin } from '../../electron.vite.config'

it('shares a module with the page and preserves lazy import errors in a worker without a DOM', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cherry-renderer-worker-'))
  try {
    await writeFile(join(root, 'shared.js'), 'export const url = import.meta.url')
    await writeFile(join(root, 'language.js'), "export { url } from './shared.js'")
    await writeFile(join(root, 'broken.js'), "throw new Error('grammar failed to load')")
    await writeFile(
      join(root, 'loader.js'),
      `export const load = () => import('./language.js')
       export const fail = () => import('./broken.js')`
    )
    await writeFile(
      join(root, 'editor.worker.ts'),
      `const { load, fail } = await import('./loader.js')
       console.log((await load()).url)
       await fail().catch(error => console.log(error.message))`
    )
    await writeFile(
      join(root, 'page.js'),
      `import { Worker } from 'node:worker_threads'
       import workerUrl from './editor.worker.ts?worker&url'
       import { url } from './shared.js'
       console.log(url)
       new Worker(new URL(workerUrl))`
    )
    await build({
      root,
      base: './',
      configFile: false,
      logLevel: 'silent',
      plugins: [rendererWorkerEntriesPlugin()],
      build: {
        target: 'esnext',
        minify: 'oxc',
        rolldownOptions: {
          input: join(root, 'page.js'),
          external: ['node:worker_threads'],
          output: { entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' }
        }
      }
    })

    const output = execFileSync(process.execPath, [join(root, 'dist/page.mjs')], { encoding: 'utf8', timeout: 10_000 })
    const [pageUrl, workerUrl, workerError] = output.trim().split(/\r?\n/)
    expect(pageUrl).toMatch(/^file:/)
    expect(workerUrl).toBe(pageUrl)
    expect(workerError).toBe('grammar failed to load')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
