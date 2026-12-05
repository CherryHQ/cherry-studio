import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

it('keeps architecture errors blocking and page sibling imports advisory', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(tmpdir(), 'cherry-repository-lint-'))
  const files = {
    'src/renderer/pages/first/feature.ts': "export { value } from '../second/feature'",
    'src/renderer/pages/second/feature.ts': 'export const value = 1',
    'src/renderer/hooks/probe.ts': "export { value } from '../pages/second/feature'",
    'src/renderer/services/topic/index.ts': "export { value } from './internals'",
    'src/renderer/services/topic/internals.ts': 'export const value = 1',
    'src/renderer/hooks/allowed.ts': "export { value } from '../services/topic'",
    'src/renderer/hooks/forbidden.ts': "export { value } from '../services/topic/internals'",
    'src/main/data/services/ModelService.ts':
      'declare const db: { getDb(): unknown }; export function writeTx() { return db.getDb() }',
    'src/main/data/db/seeding/seeders/probe.ts':
      'declare const row: { onConflictDoUpdate(): unknown }; export const result = row.onConflictDoUpdate()'
  }

  try {
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'))
    for (const file of [
      'oxlint.repository.config.mjs',
      'scripts/lint/repository-rules.mjs',
      'scripts/lint/react-rules.mjs',
      'tsconfig.web.json',
      'tsconfig.node.json',
      'packages/agent-runtime/package.json',
      'packages/agent-behavior/package.json',
      'packages/agent-runtime-pi-durable/package.json',
      'packages/agent-runtime-claude-code/package.json'
    ]) {
      const destination = join(directory, file)
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(join(root, file), destination)
    }
    for (const [file, source] of Object.entries(files)) {
      const destination = join(directory, file)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, source)
    }

    const result = spawnSync(
      join(root, 'node_modules/.bin/oxlint'),
      ['-c', 'oxlint.repository.config.mjs', '-f', 'json', ...Object.keys(files)],
      { cwd: directory, encoding: 'utf8', env: { ...process.env, CI: '', RENDERER_PAGE_SIBLING_ERROR: '' } }
    )
    expect(result.stderr).toBe('')
    expect(result.status).toBe(1)
    expect(result.stdout, result.stdout).toMatch(/^\s*\{/u)
    const { diagnostics } = JSON.parse(result.stdout) as {
      diagnostics: { filename: string; code: string; severity: string }[]
    }
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ filename: 'src/renderer/pages/first/feature.ts', severity: 'warning' }),
        expect.objectContaining({ filename: 'src/renderer/hooks/probe.ts', severity: 'error' }),
        expect.objectContaining({ filename: 'src/renderer/hooks/forbidden.ts', severity: 'error' }),
        expect.objectContaining({
          filename: 'src/main/data/services/ModelService.ts',
          code: 'repository(tx-boundary-no-ambient-db-in-tx)',
          severity: 'error'
        }),
        expect.objectContaining({
          filename: 'src/main/data/db/seeding/seeders/probe.ts',
          code: 'repository(no-restricted-syntax)',
          severity: 'warning'
        })
      ])
    )
    expect(diagnostics.some(({ filename }) => filename === 'src/renderer/hooks/allowed.ts')).toBe(false)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})
