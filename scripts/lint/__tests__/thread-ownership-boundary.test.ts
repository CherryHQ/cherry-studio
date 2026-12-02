import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

it('enforces checkpoint schema and verified storage unlink import boundaries', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(tmpdir(), 'cherry-ownership-lint-'))
  const forbidden = [
    'src/renderer/pages/agents/ForbiddenProbe.tsx',
    'src/main/data/services/AgentSessionService.ts',
    'src/main/data/services/AgentSessionMessageService.ts',
    'src/main/ai/agents/UnauthorizedCleanup.ts'
  ]
  const files: Record<string, string> = {
    'src/renderer/pages/agents/ForbiddenProbe.tsx':
      "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'\nexport const x = agentSessionContextCheckpointTable\n",
    'src/main/data/services/AgentSessionService.ts':
      "import { agentSessionContextCheckpointTable } from '@data/db/schemas/agentSessionContextCheckpoint'\nexport const x = agentSessionContextCheckpointTable\n",
    'src/main/data/services/AgentSessionMessageService.ts':
      "import { runtimeDriverRegistry } from '@main/ai/runtime/registry'\nexport const x = runtimeDriverRegistry\n",
    'src/main/ai/agents/UnauthorizedCleanup.ts':
      "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'\nexport const x = unlinkVerifiedStorage\n",
    'src/main/ai/agents/agentOrphanSweep.ts':
      "import { unlinkVerifiedStorage } from '@main/ai/runtime/verifiedStorageUnlink'\nexport const x = unlinkVerifiedStorage\n"
  }
  try {
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'))
    symlinkSync(join(root, 'scripts'), join(directory, 'scripts'))
    writeFileSync(join(directory, '.oxlintrc.json'), readFileSync(join(root, '.oxlintrc.json')))
    for (const [file, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, file)), { recursive: true })
      writeFileSync(join(directory, file), contents)
    }
    const result = spawnSync(
      join(root, 'node_modules/.bin/oxlint'),
      ['--format', 'json', '--deny-warnings', ...Object.keys(files)],
      { cwd: directory, encoding: 'utf8' }
    )
    const { diagnostics } = JSON.parse(result.stdout) as {
      diagnostics: { filename: string; code: string; severity: string }[]
    }
    const restricted = diagnostics.filter((d) => d.code === 'eslint(no-restricted-imports)')
    expect([...new Set(restricted.map((d) => d.filename))].sort()).toEqual(forbidden.sort())
    expect(result.status).toBe(1)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})
