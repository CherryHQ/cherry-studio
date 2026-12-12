import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { evaluateToolGuards } from '@main/ai/toolApproval/toolGuards'

import { CLAUDE_TOOL_GUARD_RULES } from '../guardRules'

describe.skipIf(process.platform === 'win32')('Claude Read named pipes', { tags: ['native/macos'] }, () => {
  it.each(['pipe', 'pipe.png'])(
    'does not block on a named pipe with no writer (%s)',
    { timeout: 2000 },
    async (file) => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'guard-fifo-'))
      try {
        const filePath = path.join(cwd, file)
        execFileSync('mkfifo', [filePath])
        await expect(
          evaluateToolGuards(CLAUDE_TOOL_GUARD_RULES, {
            toolName: 'Read',
            input: { file_path: filePath },
            permissionMode: 'default',
            builtinRole: undefined,
            mountedServers: new Set(),
            pluginDirectories: new Map(),
            cwd,
            agentDataPath: cwd,
            interaction: { currentTurn: 'interactive', userResponse: 'stream' },
            isDisabled: () => false,
            supportsImages: true
          })
        ).resolves.toBeUndefined()
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    }
  )
})
