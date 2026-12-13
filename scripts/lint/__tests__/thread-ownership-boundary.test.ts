import { expect, it } from 'vitest'

import { lintSources } from './lint-fixture'

it('enforces checkpoint schema and verified storage unlink import boundaries', () => {
  const forbidden = [
    'src/renderer/pages/agents/ForbiddenProbe.tsx',
    'src/main/data/services/AgentSessionService.ts',
    'src/main/data/services/AgentSessionMessageService.ts',
    'src/main/ai/agents/UnauthorizedCleanup.ts'
  ]
  const files: Record<string, string> = {
    'src/renderer/pages/agents/ForbiddenProbe.tsx':
      "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'\nimport { schema } from '@shared/ipc/schemas'\nexport const x = [agentSessionContextCheckpointTable, schema]\n",
    'src/main/data/services/AgentSessionService.ts':
      "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'\nexport const x = agentSessionContextCheckpointTable\n",
    'src/main/data/services/AgentSessionMessageService.ts':
      "import { runtimeDriverRegistry } from '@main/ai/runtime/registry'\nexport const x = runtimeDriverRegistry\n",
    'src/main/ai/agents/UnauthorizedCleanup.ts':
      "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'\nexport const x = unlinkVerifiedStorage\n",
    'src/main/ai/agents/agentOrphanSweep.ts':
      "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'\nexport const x = unlinkVerifiedStorage\n"
  }
  const { diagnostics, status } = lintSources(files, { denyWarnings: true })
  const restricted = diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)')
  expect([...new Set(restricted.map((d) => d.filename))].sort()).toEqual([...forbidden].sort())
  expect(restricted.filter((d) => d.filename === forbidden[0])).toHaveLength(2)
  expect(status).toBe(1)
})
