import { describe, expect, it } from 'vitest'

import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { withCherryCallMeta } from '@shared/data/types/uiParts'

import {
  buildAgentSessionTurnDiffModel,
  computeHunkLineStats,
  createBuiltInSessionDiffSource,
  isAgentDiffToolPart,
  normalizeDiffDisplayPath,
  SESSION_ALL_SCOPE_ID,
  TOOL_CALL_SCOPE_PREFIX,
  TURN_SCOPE_PREFIX
} from '../agentTurnDiffModel'

function makeToolPart({
  toolCallId,
  toolName,
  state = 'output-available',
  input,
  output = 'ok',
  canonicalTool
}: {
  toolCallId: string
  toolName: string
  state?: 'output-available' | 'output-error' | 'input-available' | 'output-denied'
  input: Record<string, unknown>
  output?: unknown
  canonicalTool?: Record<string, unknown>
}): CherryMessagePart {
  const basePart = {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    output
  } as unknown as CherryMessagePart & { callProviderMetadata?: Record<string, unknown> }
  return canonicalTool ? withCherryCallMeta(basePart, { canonicalTool: canonicalTool as never }) : basePart
}

function makeMessage(id: string, role: 'user' | 'assistant', parts: CherryMessagePart[]): CherryUIMessage {
  return {
    id,
    role,
    parts
  }
}

describe('agentTurnDiffModel helpers', () => {
  it('computes accurate line additions and deletions across edits and writes', () => {
    expect(computeHunkLineStats('', 'a\nb\n')).toEqual({ additions: 2, deletions: 0 })
    expect(computeHunkLineStats('a\nb\nc', 'a\nx\nc')).toEqual({ additions: 1, deletions: 1 })
    expect(computeHunkLineStats('a\nb', 'a\nb\nc')).toEqual({ additions: 1, deletions: 0 })
    expect(computeHunkLineStats('same', 'same')).toEqual({ additions: 0, deletions: 0 })
  })

  it('normalizes paths relative to workspacePath and avoids sibling prefix false positives', () => {
    expect(normalizeDiffDisplayPath('/repo/app/src/index.ts', '/repo/app')).toBe('src/index.ts')
    expect(normalizeDiffDisplayPath('/repo/app/', '/repo/app')).toBe('/repo/app/')
    expect(normalizeDiffDisplayPath('/repo/app-other/file.ts', '/repo/app')).toBe('/repo/app-other/file.ts')
    expect(normalizeDiffDisplayPath('C:\\Repo\\src\\a.ts', 'c:\\Repo\\')).toBe('src/a.ts')
  })

  it('identifies edit/write tool parts quickly for useAgentToolParts filtering', () => {
    expect(isAgentDiffToolPart(makeToolPart({ toolCallId: '1', toolName: 'Edit', input: {} }))).toBe(true)
    expect(isAgentDiffToolPart(makeToolPart({ toolCallId: '2', toolName: 'Write', input: {} }))).toBe(true)
    expect(isAgentDiffToolPart(makeToolPart({ toolCallId: '3', toolName: 'Bash', input: {} }))).toBe(false)
    expect(isAgentDiffToolPart({ type: 'text', text: 'hello' } as unknown as CherryMessagePart)).toBe(false)
  })
})

describe('buildAgentSessionTurnDiffModel', () => {
  it('aggregates canonical and legacy edits across turns, skipping errored/denied/streaming calls', () => {
    const turn1Parts = [
      makeToolPart({
        toolCallId: 'tc-legacy-edit',
        toolName: 'Edit',
        input: {
          file_path: '/ws/src/foo.ts',
          old_string: 'const x = 1\nconst y = 2',
          new_string: 'const x = 10\nconst y = 2'
        }
      }),
      makeToolPart({
        toolCallId: 'tc-canonical-write',
        toolName: 'write_file',
        input: {},
        canonicalTool: {
          kind: 'write',
          filePath: '/ws/src/new.ts',
          content: 'line1\nline2',
          status: 'completed'
        }
      }),
      makeToolPart({
        toolCallId: 'tc-failed',
        toolName: 'Edit',
        state: 'output-error',
        input: { file_path: '/ws/src/ignored.ts', old_string: 'a', new_string: 'b' }
      }),
      makeToolPart({
        toolCallId: 'tc-denied',
        toolName: 'Write',
        state: 'output-denied',
        input: { file_path: '/ws/src/denied.ts', content: 'nope' }
      })
    ]

    const turn2Parts = [
      makeToolPart({
        toolCallId: 'tc-canonical-multi',
        toolName: 'multi_edit',
        input: {},
        canonicalTool: {
          kind: 'multi_edit',
          filePath: '/ws/src/foo.ts',
          edits: [
            { oldString: 'const z = 0', newString: 'const z = 1\nconst w = 2' },
            { oldString: 'return 1', newString: 'return 2' }
          ],
          status: 'completed'
        }
      }),
      makeToolPart({
        toolCallId: 'tc-outside',
        toolName: 'MultiEdit',
        input: {
          file_path: '/tmp/notes.txt',
          edits: [{ old_string: 'hi', new_string: 'hello' }]
        }
      }),
      makeToolPart({
        toolCallId: 'tc-running',
        toolName: 'Write',
        state: 'input-available',
        input: { file_path: '/ws/src/streaming.ts', content: 'wip' }
      })
    ]

    const messages = [
      makeMessage('u1', 'user', []),
      makeMessage('turn-1', 'assistant', []),
      makeMessage('u2', 'user', []),
      makeMessage('turn-2', 'assistant', [])
    ]
    const partsByMessageId: MessagePartRows = {
      'turn-1': turn1Parts,
      'turn-2': turn2Parts
    }

    const model = buildAgentSessionTurnDiffModel(messages, partsByMessageId, '/ws')

    expect(model.turns).toHaveLength(2)
    expect(model.turns[0].turnNumber).toBe(1)
    expect(model.turns[0].files.map((f) => f.path)).toEqual(['src/foo.ts', 'src/new.ts'])
    expect(model.turns[0].totalAdditions).toBe(3)
    expect(model.turns[0].totalDeletions).toBe(1)

    expect(model.turns[1].turnNumber).toBe(2)
    expect(model.turns[1].files.map((f) => f.path)).toEqual(['src/foo.ts', '/tmp/notes.txt'])
    expect(model.turns[1].totalAdditions).toBe(4)
    expect(model.turns[1].totalDeletions).toBe(3)

    expect(model.sessionFiles).toHaveLength(3)
    expect(model.sessionFileHunks.get('src/foo.ts')).toHaveLength(3)
    expect(model.toolDiffById.has('tc-failed')).toBe(false)
    expect(model.toolDiffById.has('tc-denied')).toBe(false)
    expect(model.toolDiffById.has('tc-running')).toBe(false)
    expect(model.toolDiffById.get('tc-canonical-multi')?.displayPath).toBe('src/foo.ts')
  })

  it('exposes scopes, files, and hunks via createBuiltInSessionDiffSource', async () => {
    const messages = [
      makeMessage('a1', 'assistant', [
        makeToolPart({
          toolCallId: 'tc-1',
          toolName: 'Edit',
          input: { file_path: '/ws/a.ts', old_string: 'old', new_string: 'new\nline2' }
        })
      ])
    ]
    const model = buildAgentSessionTurnDiffModel(messages, {}, '/ws')
    const source = createBuiltInSessionDiffSource(model, {
      sessionAll: 'All session changes',
      turnLabel: (n, count) => `Turn ${n} (${count})`,
      emptyMessage: 'No changes'
    })

    const ctx = {
      scope: {
        sessionId: 's1',
        workspaceId: 'w1',
        workspacePath: '/ws',
        isStreaming: false
      },
      signal: new AbortController().signal
    }
    const scopes = await source.listScopes(ctx)
    expect(scopes.map((s) => s.id)).toEqual([SESSION_ALL_SCOPE_ID, `${TURN_SCOPE_PREFIX}a1`])

    const turnFiles = await source.listFiles(ctx, `${TURN_SCOPE_PREFIX}a1`)
    expect(turnFiles).toHaveLength(1)
    expect(turnFiles[0]).toMatchObject({ path: 'a.ts', additions: 2, deletions: 1 })

    const diffContent = await source.loadFileDiff(ctx, `${TOOL_CALL_SCOPE_PREFIX}tc-1`, turnFiles[0])
    expect(diffContent).toEqual({
      format: 'hunks',
      path: 'a.ts',
      previousPath: null,
      kind: 'modified',
      binary: false,
      hunks: [{ oldString: 'old', newString: 'new\nline2' }],
      truncated: false
    })
  })
})
