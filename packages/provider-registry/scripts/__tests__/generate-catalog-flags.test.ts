import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const generator = fileURLToPath(new URL('../generate-catalog.ts', import.meta.url))

describe('generate-catalog scoped flags', () => {
  it.each([
    ['--model', 'deepseek-v4-pro'],
    ['--provider', 'cysuo']
  ])('rejects --providers-only combined with %s before generating', (flag, value) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', generator, '--providers-only', flag, value], {
      encoding: 'utf8',
      timeout: 20_000
    })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('--providers-only cannot be combined with --model or --provider')
  })
})
