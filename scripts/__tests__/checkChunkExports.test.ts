import { build } from 'vite'
import { describe, expect, it } from 'vitest'

import { chunkExportGuardPlugin } from '../checkChunkExports'

// Let Rolldown emit the actual importer. Replacing just the target models the
// merged facade bug, where the emitted exports differed from the source module.
const run = (minify: false | 'oxc', target?: string) =>
  build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'facade-fixture',
        resolveId(id) {
          return id === 'facade.js' || id === 'target.js' ? id : null
        },
        load(id) {
          if (id === 'facade.js') return 'export { createOpenAI } from "target.js"'
          if (id === 'target.js') return 'export function createOpenAI() {}'
          return null
        },
        renderChunk(_, chunk) {
          return chunk.fileName === 'target.js' ? target : null
        }
      },
      chunkExportGuardPlugin()
    ],
    build: {
      write: false,
      minify,
      rolldownOptions: {
        input: ['facade.js', 'target.js'],
        preserveEntrySignatures: 'strict',
        output: { format: 'cjs', entryFileNames: '[name].js' }
      }
    }
  })

describe.each([false, 'oxc'] as const)('chunkExportGuardPlugin (minify: %s)', (minify) => {
  it('rejects a facade that reads a missing export', async () => {
    const target = 'Object.defineProperty(exports, "default", { get() { return null } });'
    await expect(run(minify, target)).rejects.toThrow(
      'facade.js reads "createOpenAI" from target.js, which does not export it'
    )
  })

  it('accepts a direct export assignment', async () => {
    await run(minify)
  })

  it('accepts an export getter', async () => {
    await run(minify, 'Object.defineProperty(exports, "createOpenAI", { get() { return null } });')
  })
})
