import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

const HANDLER = 'src/main/data/api/handlers/agentSessionMessages.ts'
const forkModules = {
  'src/main/ai/agentSession/fork/index.ts':
    "export { AgentSessionForkOperations } from './AgentSessionForkOperations'\nexport { readHistoryActions } from './readHistoryActions'\n",
  'src/main/ai/agentSession/fork/readHistoryActions.ts': 'export const readHistoryActions = 1\n',
  'src/main/ai/agentSession/fork/AgentSessionForkOperations.ts': 'export const AgentSessionForkOperations = 1\n'
}

function boundaryErrors(files: Record<string, string>) {
  return lintSources({ ...forkModules, ...files }, { denyWarnings: true }).diagnostics.filter(
    (d) => d.code === 'import-boundaries(no-restricted-paths)' || d.code === 'eslint(no-restricted-imports)'
  )
}

it('lets the history handler import only readHistoryActions from ai/', () => {
  expect(
    boundaryErrors({
      [HANDLER]:
        "import { readHistoryActions } from '@main/ai/agentSession/fork'\nexport const x = readHistoryActions\n"
    })
  ).toEqual([])
})

it('rejects other ai/ imports from data/', () => {
  const errors = boundaryErrors({
    [HANDLER]:
      "import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'\nimport { AgentSessionForkOperations as Barrel } from '@main/ai/agentSession/fork'\nexport const x = [AgentSessionForkOperations, Barrel]\n",
    'src/main/data/services/Probe.ts':
      "import { readHistoryActions } from '@main/ai/agentSession/fork'\nexport const x = readHistoryActions\n"
  })
  expect(errors.map((d) => [d.filename, d.code, d.line]).sort()).toEqual(
    [
      [HANDLER, 'import-boundaries(no-restricted-paths)', 1],
      [HANDLER, 'eslint(no-restricted-imports)', 2],
      ['src/main/data/services/Probe.ts', 'import-boundaries(no-restricted-paths)', 1]
    ].sort()
  )
})
