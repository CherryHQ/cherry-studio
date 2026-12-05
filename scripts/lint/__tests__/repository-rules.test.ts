import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

it('rejects a cycle through a literal dynamic import in the renderer', () => {
  const a = 'src/renderer/utils/cycle/a.js'
  const b = 'src/renderer/utils/cycle/b.js'
  const files = {
    [a]: "export const value = 1; export const load = () => import('./b.js')",
    [b]: "import { value } from './a.js'; export const result = value + 1"
  }

  const cycle = lintSources(files, { denyWarnings: true })
  expect(cycle.status).toBe(1)
  expect(cycle.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ filename: a, message: expect.stringMatching(/dependency cycle/i) })
    ])
  )

  const acyclic = lintSources({ ...files, [b]: 'export const result = 2' }, { denyWarnings: true })
  expect(acyclic.status).toBe(0)
  expect(acyclic.diagnostics).toEqual([])
})

it('enforces the architecture rules from the unified Oxlint config', () => {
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

  const { diagnostics, status } = lintSources(files, {
    denyWarnings: true,
    env: { ...process.env, CI: '', RENDERER_PAGE_SIBLING_ERROR: '' }
  })
  expect(status).toBe(1)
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
})

it('rejects a repository warning on its own with --deny-warnings', () => {
  const files = {
    'src/renderer/pages/first/feature.ts': "export { value } from '../second/feature'",
    'src/renderer/pages/second/feature.ts': 'export const value = 1'
  }
  const { diagnostics, status } = lintSources(files, {
    denyWarnings: true,
    env: { ...process.env, CI: '', RENDERER_PAGE_SIBLING_ERROR: '' }
  })
  expect(status).toBe(1)
  expect(diagnostics).toMatchObject([{ filename: 'src/renderer/pages/first/feature.ts', severity: 'warning' }])
})
