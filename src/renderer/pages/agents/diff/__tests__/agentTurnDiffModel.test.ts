import { describe, expect, it, vi } from 'vitest'

import { DiffLane, getCanonicalDiffBlocks } from '@renderer/services/agentDiff'
import { getEditLineStats } from '@renderer/utils/diffStats'
import { PartOverrides, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { withCherryCallMeta } from '@shared/data/types/uiParts'

import {
  buildAgentSessionTurnDiffModel,
  createBuiltInSessionDiffSource,
  isAgentDiffToolPart,
  normalizeDiffDisplayPath,
  reconstructScopedFileContents,
  SESSION_ALL_SCOPE_ID,
  SessionChangeIndex,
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
  const computeHunkLineStats = (oldString: string, newString: string) =>
    getEditLineStats({ hunks: [{ oldString, newString }] })

  it('retracts replaced rows, merges older pages in order and drops abandoned branch contributions', () => {
    const edit = (toolCallId: string, path: string, text: string) =>
      makeToolPart({ toolName: 'Edit', toolCallId, input: { file_path: path, old_string: 'old', new_string: text } })
    const a = makeMessage('a', 'assistant', [edit('1', 'a.ts', 'first')])
    const b = makeMessage('b', 'assistant', [edit('2', 'b.ts', 'second')])
    const c = makeMessage('c', 'assistant', [edit('3', './sub/../a.ts', 'third')])
    const index = new SessionChangeIndex()
    const messages = [b, c]
    const base = {}
    const first = index.reconcile(messages, new PartOverrides(base, new Map()), true)
    expect(first.partial).toBe(true)
    const unchanged = vi.fn()
    const updated = vi.fn()
    const offTool = index.subscribeKey('tool-call:2', unchanged)
    const offTurn = index.subscribeKey('turn:c', updated)
    const membership = index.getTurnIds()
    const live = new PartOverrides(base, new Map([['c', [edit('3', 'a.ts', 'changed')]]]))
    const next = index.reconcile(messages, live, true)
    expect(index.getTurnIds()).toBe(membership)
    expect(unchanged).not.toHaveBeenCalled()
    expect(updated).toHaveBeenCalledTimes(1)
    offTool()
    offTurn()
    expect(next.fileTimeline.get('b.ts')).toBe(first.fileTimeline.get('b.ts'))
    expect(next.sessionFiles[0]).toBe(first.sessionFiles[0])
    expect(first.sessionFileHunks.get('a.ts')?.[0].newString).toBe('third')
    expect(next.sessionFileHunks.get('a.ts')?.[0].newString).toBe('changed')
    expect(index.reconcile(messages, live, true)).toBe(next)
    const paged = index.reconcile([a, b, c], live)
    expect(paged).toMatchObject({ partial: false, totalAdditions: 3, totalDeletions: 3 })
    expect(paged.fileTimeline.get('a.ts')?.map((step) => step.turnId)).toEqual(['a', 'c'])
    expect(paged.turnById.get('b')?.turnNumber).toBe(2)
    const branch = index.reconcile([c, a], { c: [] })
    expect(branch.toolDiffById.size).toBe(1)
    expect(branch.fileTimeline.has('b.ts')).toBe(false)
    expect(branch.totalAdditions).toBe(1)
    expect(index.reconcile([], {}).sessionFiles).toEqual([])
  })

  it('retains preview and context versions for other files in the same turn', () => {
    const edit = (path: string, text: string) =>
      makeToolPart({
        toolName: 'Edit',
        toolCallId: path,
        input: { file_path: path, old_string: 'old', new_string: text }
      })
    const a = edit('a', 'first')
    const messages = [makeMessage('t', 'assistant', [a, edit('b', 'second')])]
    const index = new SessionChangeIndex()
    const before = index.reconcile(messages, {})
    const after = index.reconcile(messages, { t: [a, edit('b', 'changed')] })
    expect(after.turnById.get('t')!.files[0]).toBe(before.turnById.get('t')!.files[0])
    expect(after.toolDiffById.get('a')).toBe(before.toolDiffById.get('a'))
    expect(after.fileTimeline.get('a')).toBe(before.fileTimeline.get('a'))
    expect(after.fileTimeline.get('b')).not.toBe(before.fileTimeline.get('b'))
  })

  it('replays a deletion from a known overwrite without reading a newer workspace', async () => {
    const write = makeToolPart({
      toolName: 'Write',
      toolCallId: 'w',
      input: { file_path: 'a', content: 'before X after' }
    })
    const edit = makeToolPart({
      toolName: 'Edit',
      toolCallId: 'e',
      input: { file_path: 'a', old_string: 'X ', new_string: '' }
    })
    const model = buildAgentSessionTurnDiffModel([makeMessage('m', 'assistant', [write, edit])], {})
    const readWorkspaceFile = vi.fn()
    const source = createBuiltInSessionDiffSource(
      model,
      { sessionAll: 'All', turnLabel: () => '', emptyMessage: '', partial: 'Partial' },
      { readWorkspaceFile }
    )
    const ctx = { scope: { sessionId: 's', workspaceId: 'w', workspacePath: '/ws', isStreaming: false } }
    expect(await source.loadFileContents?.(ctx, 'tool-call:e', model.sessionFiles[0])).toEqual({
      oldContents: 'before X after',
      newContents: 'before after'
    })
    expect(readWorkspaceFile).not.toHaveBeenCalled()
  })

  it('shares delayed counts between tool, turn and session and discards a replaced row', async () => {
    const pending = Promise.withResolvers<{ additions: number; deletions: number }>()
    const run = vi.spyOn(DiffLane.prototype, 'run').mockReturnValue(pending.promise)
    const index = new SessionChangeIndex()
    const listener = vi.fn()
    const off = index.subscribe(listener)
    const row = (id: string, text: string) =>
      makeMessage(id, 'assistant', [
        makeToolPart({
          toolName: 'Edit',
          toolCallId: id,
          input: { file_path: id + '.ts', old_string: 'old', new_string: text }
        })
      ])
    try {
      const first = row('a', 'line\n'.repeat(5000))
      const stale = row('b', 'line\n'.repeat(8000))
      expect(index.reconcile([first, stale], {}).partial).toBe(true)
      const replacement = row('b', 'replacement')
      index.reconcile([first, replacement], {})
      pending.resolve({ additions: 5000, deletions: 1 })
      await vi.waitFor(() => expect(index.getSnapshot()?.partial).toBe(false))
      expect(run).toHaveBeenCalledTimes(2)
      expect(index.getToolChanges('a')?.[0].stats?.additions).toBe(5000)
      expect(index.getSnapshot()?.turnById.get('a')?.totalAdditions).toBe(5000)
      expect(index.getSnapshot()?.totalAdditions).toBe(5001)
      expect(index.getToolChanges('b')?.[0].hunks[0].newString).toBe('replacement')
    } finally {
      off()
      run.mockRestore()
    }
  })

  it('counts a long nearly identical region with changes at both ends', () => {
    const middle = 'unchanged\n'.repeat(10000)
    expect(computeHunkLineStats('a\n' + middle + 'b', 'c\n' + middle + 'd')).toEqual({ additions: 2, deletions: 2 })
  })

  it('lists archived edits from summaries and reads just the selected file on demand', async () => {
    const read = vi.fn(async () => ({
      status: 'ready',
      purpose: 'full',
      output: { recordedEdits: [{ oldString: 'before', newString: 'after' }] }
    }))
    vi.doMock('@renderer/services/aiTransport', () => ({ toolResultService: { read } }))
    try {
      const parts = ['a', 'b'].map((id) =>
        makeToolPart({
          toolCallId: id,
          toolName: 'edit',
          input: {},
          output: { $deferredToolResult: { topicId: 'agent-session:s', messageId: 'm', toolCallId: id } },
          canonicalTool: {
            kind: 'multi_edit',
            filePath: id + '.ts',
            edits: [],
            editStats: { additions: 1, deletions: 1, inOutput: true }
          }
        })
      )
      const model = buildAgentSessionTurnDiffModel([makeMessage('m', 'assistant', parts)], {})
      const source = createBuiltInSessionDiffSource(model, {
        sessionAll: 'All',
        turnLabel: () => 'Turn',
        emptyMessage: 'Empty',
        partial: 'Partial'
      })
      const ctx = {
        scope: { sessionId: 's', workspaceId: 'w', workspacePath: '/ws', isStreaming: false },
        signal: new AbortController().signal
      }
      const files = await source.listFiles(ctx, SESSION_ALL_SCOPE_ID)
      expect(files).toMatchObject([
        { path: 'a.ts', additions: 1 },
        { path: 'b.ts', deletions: 1 }
      ])
      expect(read).not.toHaveBeenCalled()
      expect(await source.loadFileDiff(ctx, SESSION_ALL_SCOPE_ID, files[1])).toMatchObject({
        hunks: [{ oldString: 'before', newString: 'after' }]
      })
      expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolCallId: 'b' }), { purpose: 'full' })
    } finally {
      vi.doUnmock('@renderer/services/aiTransport')
    }
  })

  it('distinguishes a reverted edit from missing file context', () => {
    const parts = ['a', 'b'].map((text, index) =>
      makeToolPart({
        toolName: 'Edit',
        toolCallId: String(index),
        input: { file_path: 'f.txt', old_string: text, new_string: index ? 'a' : 'b' }
      })
    )
    const model = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', parts)], {})
    expect(model).toMatchObject({ totalAdditions: 2, totalDeletions: 2 })
    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'f.txt', 'a')).toEqual({
      oldContents: 'a',
      newContents: 'a'
    })
    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'f.txt', 'missing')).toBeNull()
  })

  it('does not report reordered lines as unchanged when exact counting exceeds budget', () => {
    const lines = Array.from({ length: 1415 }, (_, i) => String(i))
    expect(computeHunkLineStats(lines.join('\n'), lines.reverse().join('\n'))).toBeNull()
  })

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
          created: true,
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
      partial: 'Partial',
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

  it('aggregates Codex multi-file generic diff blocks and deletions across tool-call and turn scopes', async () => {
    const multiPart = makeToolPart({
      toolCallId: 'tc-codex-multi',
      toolName: 'fileChange',
      input: {},
      canonicalTool: {
        kind: 'generic',
        name: 'fileChange',
        title: 'Edit 2 files',
        category: 'file',
        status: 'completed',
        writtenPaths: ['/ws/src/updated.ts', '/ws/src/added.ts'],
        blocks: [
          { type: 'diff', path: '/ws/src/updated.ts', oldText: 'const v = 1', newText: 'const v = 2' },
          { type: 'diff', path: '/ws/src/added.ts', changeKind: 'added', newText: 'export const added = true\nline 2' }
        ]
      }
    })
    const deletePart = makeToolPart({
      toolCallId: 'tc-codex-delete',
      toolName: 'fileChange',
      input: {},
      canonicalTool: {
        kind: 'generic',
        name: 'fileChange',
        title: '/ws/src/obsolete.ts',
        category: 'file',
        status: 'completed',
        blocks: [
          { type: 'diff', path: '/ws/src/obsolete.ts', changeKind: 'deleted', oldText: 'old1\nold2', newText: '' }
        ]
      }
    })

    expect(isAgentDiffToolPart(multiPart)).toBe(true)
    expect(isAgentDiffToolPart(deletePart)).toBe(true)

    const messages = [makeMessage('a-codex', 'assistant', [multiPart, deletePart])]
    const model = buildAgentSessionTurnDiffModel(messages, {}, '/ws')

    expect(model.sessionFiles).toEqual([
      expect.objectContaining({ path: 'src/updated.ts', kind: 'modified', additions: 1, deletions: 1 }),
      expect.objectContaining({ path: 'src/added.ts', kind: 'added', additions: 2, deletions: 0 }),
      expect.objectContaining({ path: 'src/obsolete.ts', kind: 'deleted', additions: 0, deletions: 2 })
    ])
    expect(model.totalAdditions).toBe(3)
    expect(model.totalDeletions).toBe(3)

    const toolEntry = model.toolDiffById.get('tc-codex-multi')
    expect(toolEntry?.files.map((f) => f.path)).toEqual(['src/updated.ts', 'src/added.ts'])

    const source = createBuiltInSessionDiffSource(model, {
      partial: 'Partial',
      sessionAll: 'All changes',
      turnLabel: (n) => `Turn ${n}`,
      emptyMessage: 'Empty'
    })
    const ctx = {
      scope: { sessionId: 's', workspaceId: 'w', workspacePath: '/ws', isStreaming: false },
      signal: new AbortController().signal
    }
    const toolFiles = await source.listFiles(ctx, `${TOOL_CALL_SCOPE_PREFIX}tc-codex-multi`)
    expect(toolFiles.map((f) => f.path)).toEqual(['src/updated.ts', 'src/added.ts'])

    const secondFileDiff = await source.loadFileDiff(ctx, `${TOOL_CALL_SCOPE_PREFIX}tc-codex-multi`, toolFiles[1])
    expect(secondFileDiff).toMatchObject({
      path: 'src/added.ts',
      kind: 'added',
      hunks: [{ oldString: '', newString: 'export const added = true\nline 2' }]
    })
  })

  it('extracts structured Cursor edit hunks and ACP custom fallback diff blocks with line offsets', () => {
    const cursorPart = makeToolPart({
      toolCallId: 'tc-cursor',
      toolName: 'Edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/cursor.ts',
        oldString: 'const keep = true\nconst retries = 1\nexport { keep, retries }',
        newString: 'const keep = true\nconst retries = 3\nexport { keep, retries }',
        oldStartLine: 10,
        newStartLine: 10
      }
    })
    const customFallbackPart = makeToolPart({
      toolCallId: 'tc-custom-diff',
      toolName: 'acp_edit',
      input: {},
      canonicalTool: {
        kind: 'custom',
        customType: 'acme:patch',
        payload: {},
        fallback: {
          kind: 'generic',
          title: 'Patch',
          blocks: [
            {
              type: 'diff',
              path: '/ws/src/acp.ts',
              oldText: '',
              newText: 'added line',
              oldStartLine: 1,
              newStartLine: 1
            },
            { type: 'diff', path: '/ws/src/acp.ts', oldText: 'a', newText: 'b', oldStartLine: 20, newStartLine: 21 }
          ]
        }
      }
    })

    expect(getCanonicalDiffBlocks({ kind: 'edit' } as never)).toEqual([])
    expect(isAgentDiffToolPart(cursorPart)).toBe(true)
    expect(isAgentDiffToolPart(customFallbackPart)).toBe(true)

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('a1', 'assistant', [cursorPart, customFallbackPart])],
      {},
      '/ws'
    )
    expect(model.sessionFiles).toEqual([
      expect.objectContaining({ path: 'src/cursor.ts', kind: 'modified', additions: 1, deletions: 1 }),
      expect.objectContaining({ path: 'src/acp.ts', kind: 'modified', additions: 2, deletions: 1 })
    ])
    expect(model.sessionFileHunks.get('src/cursor.ts')).toEqual([
      {
        oldString: 'const keep = true\nconst retries = 1\nexport { keep, retries }',
        newString: 'const keep = true\nconst retries = 3\nexport { keep, retries }',
        oldStartLine: 10,
        newStartLine: 10
      }
    ])
    expect(model.sessionFileHunks.get('src/acp.ts')).toEqual([
      { oldString: '', newString: 'added line', oldStartLine: 1, newStartLine: 1 },
      { oldString: 'a', newString: 'b', oldStartLine: 20, newStartLine: 21 }
    ])
  })

  it('marks scopes partial without counting a replace-all snippet or an unknown overwrite', async () => {
    const edit = makeToolPart({
      toolName: 'Edit',
      toolCallId: 'edit',
      input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' }
    })
    const replace = makeToolPart({
      toolName: 'Edit',
      toolCallId: 'replace',
      input: { file_path: 'b.ts', old_string: 'a', new_string: 'b', replace_all: true }
    })
    const write = makeToolPart({
      toolName: 'Write',
      toolCallId: 'write',
      input: { file_path: 'c.ts', content: 'unknown' }
    })
    const model = buildAgentSessionTurnDiffModel([makeMessage('mixed', 'assistant', [edit, replace, write])], {})
    expect(model.turns[0]).toMatchObject({ partial: true, totalAdditions: 1, totalDeletions: 1 })
    expect(model.toolDiffById.get('replace')?.files).toMatchObject([
      { path: 'b.ts', partial: true, additions: 0, deletions: 0 }
    ])
    expect(model.toolDiffById.get('replace')?.hunks).toHaveLength(1)
    const source = createBuiltInSessionDiffSource(model, {
      sessionAll: 'All',
      turnLabel: () => 'Mixed',
      emptyMessage: 'Empty',
      partial: 'Partial'
    })
    const scopes = await source.listScopes({
      scope: { sessionId: 's', workspaceId: 'w', workspacePath: '/ws', isStreaming: false },
      signal: new AbortController().signal
    })
    expect(scopes.map((s) => s.badge)).toEqual(['Partial +1 -1', 'Partial +1 -1'])
  })

  it('counts only changed lines for a Write with a recorded patch', () => {
    const write = makeToolPart({
      toolName: 'Write',
      toolCallId: 'write',
      input: {},
      canonicalTool: {
        kind: 'write',
        filePath: 'a.ts',
        content: 'keep\nnew',
        hunks: [{ oldString: 'old', newString: 'new', oldStartLine: 2, newStartLine: 2 }]
      }
    })
    const model = buildAgentSessionTurnDiffModel([makeMessage('one', 'assistant', [write])], {})
    expect(model.turns).toMatchObject([{ partial: false, totalAdditions: 1, totalDeletions: 1 }])
  })

  it('lists an overwrite with a missing baseline as partial', () => {
    const edit = makeToolPart({
      toolName: 'Edit',
      toolCallId: 'patch',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: 'a.ts',
        replaceAll: true,
        hunks: [
          { oldString: 'a', newString: 'b' },
          { oldString: 'a', newString: 'b' }
        ]
      }
    })
    const write = makeToolPart({
      toolName: 'Write',
      toolCallId: 'write',
      input: { file_path: 'b.ts', content: 'unknown' }
    })
    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('one', 'assistant', [edit]), makeMessage('two', 'assistant', [write])],
      {}
    )
    expect(model.turns).toMatchObject([
      { partial: false, totalAdditions: 2, totalDeletions: 2 },
      { partial: true, files: [{ path: 'b.ts', partial: true }] }
    ])
    expect(model.partial).toBe(true)
  })

  it.each(['edit', 'multi_edit'])(
    'shows partial %s snippets without inventing ASCII quotes for a fuzzy match',
    (kind) => {
      const snippet = { oldString: '"old"', newString: 'TOKEN' }
      const part = makeToolPart({
        toolCallId: 'fuzzy',
        toolName: 'edit',
        input: { path: '/ws/f.txt' },
        canonicalTool: {
          kind,
          filePath: '/ws/f.txt',
          partial: true,
          ...(kind === 'edit' ? snippet : { edits: [snippet] })
        }
      })
      const model = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', [part])], {}, '/ws')
      expect(model.toolDiffById.get('fuzzy')?.files).toMatchObject([{ path: 'f.txt', partial: true }])
      expect(model.toolDiffById.get('fuzzy')?.hunks).toHaveLength(1)
      expect(
        reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'f.txt', 'a'.repeat(17000) + 'TOKEN\n')
      ).toBeNull()
    }
  )

  it.each([{ kind: 'multi_edit', edits: [] }, { kind: 'edit' }])(
    'stops reconstruction across an omitted $kind',
    (canonical) => {
      const step = (toolCallId: string, old_string: string, new_string: string) =>
        makeToolPart({
          toolCallId,
          toolName: 'Edit',
          input: { file_path: 'f.txt', old_string, new_string }
        })
      const omitted = makeToolPart({
        toolCallId: 'gap',
        toolName: 'edit',
        input: {},
        canonicalTool: { ...canonical, filePath: 'f.txt', partial: true }
      })
      const only = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', [omitted])], {})
      expect(only.sessionFiles).toMatchObject([{ path: 'f.txt', partial: true }])
      const parts = [step('first', 'old', 'middle'), omitted, step('last', 'middle', 'new')]
      const model = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', parts)], {})
      expect(reconstructScopedFileContents(model, TOOL_CALL_SCOPE_PREFIX + 'last', 'f.txt', 'new')).toEqual({
        oldContents: 'middle',
        newContents: 'new'
      })
      expect(reconstructScopedFileContents(model, TOOL_CALL_SCOPE_PREFIX + 'first', 'f.txt', 'new')).toBeNull()
    }
  )

  it('does not unwind edits across an overwrite with an unknown baseline', () => {
    const edit = makeToolPart({
      toolCallId: 'e',
      toolName: 'Edit',
      input: { file_path: '/ws/a.ts', old_string: 'old', new_string: 'new' }
    })
    const write = makeToolPart({
      toolCallId: 'w',
      toolName: 'Write',
      input: {},
      canonicalTool: { kind: 'write', filePath: '/ws/a.ts', content: 'new in unrelated text' }
    })
    const model = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', [edit, write])], {}, '/ws')
    expect(model.toolDiffById.get('w')?.files[0].partial).toBe(true)
    expect(
      reconstructScopedFileContents(model, TOOL_CALL_SCOPE_PREFIX + 'e', 'a.ts', 'new in unrelated text')
    ).toBeNull()
  })

  it('keeps emptied files editable and hides totals for ambiguous additions', () => {
    const edit = makeToolPart({
      toolCallId: 'e',
      toolName: 'fileChange',
      input: {},
      canonicalTool: {
        kind: 'generic',
        name: 'fileChange',
        title: 'Edit files',
        blocks: [
          { type: 'diff', path: '/ws/a.ts', oldText: 'before', newText: '' },
          { type: 'diff', path: '/ws/b.ts', changeKind: 'unknown', newText: 'replacement' }
        ]
      }
    })
    const model = buildAgentSessionTurnDiffModel([makeMessage('turn', 'assistant', [edit])], {}, '/ws')
    expect(model.sessionFiles).toMatchObject([{ path: 'a.ts', kind: 'modified', deletions: 1 }])
  })

  it('counts legacy edits without assuming an unqualified write created a file', () => {
    const legacyWrite = makeToolPart({
      toolCallId: 'tc-pi-write',
      toolName: 'write',
      input: { path: '/ws/src/new-pi.ts', content: 'line 1\nline 2' }
    })
    const legacyEdit = makeToolPart({
      toolCallId: 'tc-pi-edit',
      toolName: 'edit',
      input: {
        path: '/ws/src/edit-pi.ts',
        edits: [{ oldText: 'old line', newText: 'new line\nextra' }]
      }
    })

    expect(isAgentDiffToolPart(legacyWrite)).toBe(true)
    expect(isAgentDiffToolPart(legacyEdit)).toBe(true)

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('a-pi', 'assistant', [legacyWrite, legacyEdit])],
      {},
      '/ws'
    )
    expect(model.sessionFiles).toEqual([
      expect.objectContaining({ path: 'src/new-pi.ts', partial: true, kind: 'modified' }),
      expect.objectContaining({ path: 'src/edit-pi.ts', kind: 'modified', additions: 2, deletions: 1 })
    ])
  })

  it('preserves literal @@ unified-diff syntax inside write content and edit snippets without regex splitting', () => {
    const literalPatchFixture = ['@@ -1,2 +1,2 @@', '-const a = 1', '+const a = 2', ' export { a }'].join('\n')
    const writeFixturePart = makeToolPart({
      toolCallId: 'tc-write-diff-fixture',
      toolName: 'Write',
      input: {},
      canonicalTool: {
        kind: 'write',
        created: true,
        filePath: '/ws/src/diff.fixture.ts',
        content: literalPatchFixture
      }
    })
    const editFixturePart = makeToolPart({
      toolCallId: 'tc-edit-diff-fixture',
      toolName: 'Edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/other.ts',
        newString: literalPatchFixture
      }
    })

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('a-lit', 'assistant', [writeFixturePart, editFixturePart])],
      {},
      '/ws'
    )

    expect(model.sessionFileHunks.get('src/diff.fixture.ts')).toEqual([
      { oldString: '', newString: literalPatchFixture, newStartLine: 1 }
    ])
    expect(model.sessionFileHunks.get('src/other.ts')).toEqual([{ oldString: '', newString: literalPatchFixture }])
  })

  it('reconstructs scoped full-file contents across single, multi-hunk, turn, tool-call, and write steps', async () => {
    const turn1Multi = makeToolPart({
      toolCallId: 'tc-multi-1',
      toolName: 'edit',
      input: {},
      canonicalTool: {
        kind: 'multi_edit',
        filePath: '/ws/src/math.ts',
        edits: [
          {
            oldString: 'export function add(a: number, b: number) {\n  return a + b\n}',
            newString: 'export function add(a: number, b: number) {\n  return a + b + 0\n}'
          },
          {
            oldString: 'export function subtract(a: number, b: number) {\n  return a - b\n}',
            newString:
              'export function subtract(a: number, b: number) {\n  return a - b\n}\n\nexport function multiply(a: number, b: number) {\n  return a * b\n}'
          }
        ]
      }
    })
    const turn2Edit = makeToolPart({
      toolCallId: 'tc-edit-2',
      toolName: 'Edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/math.ts',
        oldString: 'export function multiply(a: number, b: number) {\n  return a * b\n}',
        newString: 'export function multiply(a: number, b: number): number {\n  return a * b\n}'
      }
    })
    const turn1Write = makeToolPart({
      toolCallId: 'tc-write-1',
      toolName: 'Write',
      input: {},
      canonicalTool: {
        kind: 'write',
        created: true,
        filePath: '/ws/src/version.ts',
        content: "export const VERSION = '1.0.0'\n"
      }
    })

    const initialMath = [
      'export function add(a: number, b: number) {',
      '  return a + b',
      '}',
      '',
      'const HELPER = 42',
      '',
      'export function subtract(a: number, b: number) {',
      '  return a - b',
      '}'
    ].join('\n')

    const afterTurn1Math = [
      'export function add(a: number, b: number) {',
      '  return a + b + 0',
      '}',
      '',
      'const HELPER = 42',
      '',
      'export function subtract(a: number, b: number) {',
      '  return a - b',
      '}',
      '',
      'export function multiply(a: number, b: number) {',
      '  return a * b',
      '}'
    ].join('\n')

    const finalMath = [
      'export function add(a: number, b: number) {',
      '  return a + b + 0',
      '}',
      '',
      'const HELPER = 42',
      '',
      'export function subtract(a: number, b: number) {',
      '  return a - b',
      '}',
      '',
      'export function multiply(a: number, b: number): number {',
      '  return a * b',
      '}'
    ].join('\n')

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('m1', 'assistant', [turn1Multi, turn1Write]), makeMessage('m2', 'assistant', [turn2Edit])],
      {},
      '/ws'
    )

    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'src/math.ts', finalMath)).toEqual({
      oldContents: initialMath,
      newContents: finalMath
    })
    expect(reconstructScopedFileContents(model, `${TURN_SCOPE_PREFIX}m1`, 'src/math.ts', finalMath)).toEqual({
      oldContents: initialMath,
      newContents: afterTurn1Math
    })
    expect(
      reconstructScopedFileContents(model, `${TOOL_CALL_SCOPE_PREFIX}tc-edit-2`, 'src/math.ts', finalMath)
    ).toEqual({
      oldContents: afterTurn1Math,
      newContents: finalMath
    })
    expect(
      reconstructScopedFileContents(model, `${TURN_SCOPE_PREFIX}m1`, 'src/version.ts', "export const VERSION = '1.0.0'")
    ).toEqual({
      oldContents: '',
      newContents: "export const VERSION = '1.0.0'"
    })

    const source = createBuiltInSessionDiffSource(
      model,
      { partial: 'Partial', sessionAll: 'All', turnLabel: (n) => `Turn ${n}`, emptyMessage: 'Empty' },
      {
        readWorkspaceFile: async (path) => (path === 'src/math.ts' ? finalMath : null)
      }
    )
    const ctx = {
      scope: { sessionId: 's', workspaceId: 'w', workspacePath: '/ws', isStreaming: false },
      signal: new AbortController().signal
    }
    const files = await source.listFiles(ctx, SESSION_ALL_SCOPE_ID)
    expect(await source.loadFileContents?.(ctx, `${TURN_SCOPE_PREFIX}m1`, files[0])).toEqual({
      oldContents: initialMath,
      newContents: afterTurn1Math,
      fromWorkspace: true
    })
  })

  it('returns null instead of guessing when disk file diverged, match is ambiguous, or replaceAll was used', () => {
    const uniqueEdit = makeToolPart({
      toolCallId: 'tc-ambiguous',
      toolName: 'Edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/dup.ts',
        oldString: 'const x = 1',
        newString: 'const x = 2'
      }
    })
    const replaceAllEdit = makeToolPart({
      toolCallId: 'tc-replace-all',
      toolName: 'Edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/all.ts',
        oldString: 'foo',
        newString: 'bar',
        replaceAll: true
      }
    })
    const writeFile = makeToolPart({
      toolCallId: 'tc-write',
      toolName: 'Write',
      input: {},
      canonicalTool: {
        kind: 'write',
        created: true,
        filePath: '/ws/src/written.ts',
        content: 'hello'
      }
    })

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('m1', 'assistant', [uniqueEdit, replaceAllEdit, writeFile])],
      {},
      '/ws'
    )

    // Diverged disk file
    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'src/dup.ts', 'completely different')).toBeNull()
    // Ambiguous repeated match on disk
    expect(
      reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'src/dup.ts', 'const x = 2\nconst x = 2')
    ).toBeNull()
    // replaceAll cannot be safely reversed
    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'src/all.ts', 'bar baz')).toBeNull()
    // Diverged added file returns null rather than partial slice
    expect(reconstructScopedFileContents(model, SESSION_ALL_SCOPE_ID, 'src/written.ts', 'hello\nextra')).toBeNull()
  })

  it('preserves coordinate provenance across offset-less edits, unified-diff edits, and full-file writes', () => {
    const plainEdit = makeToolPart({
      toolCallId: 'tc-plain-edit',
      toolName: 'Edit',
      input: {
        file_path: '/ws/src/plain.ts',
        old_string: 'const x = 1',
        new_string: 'const x = 2'
      }
    })
    const writeFile = makeToolPart({
      toolCallId: 'tc-write-file',
      canonicalTool: { kind: 'write', created: true, filePath: '/ws/src/created.ts', content: 'line 1\nline 2' },
      toolName: 'Write',
      input: {
        file_path: '/ws/src/created.ts',
        content: 'line 1\nline 2'
      }
    })
    const offsetEdit = makeToolPart({
      toolCallId: 'tc-offset-edit',
      toolName: 'edit',
      input: {},
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/shifted.ts',
        oldString: 'const y = 1',
        newString: 'const y = 2',
        oldStartLine: 120,
        newStartLine: 120
      }
    })
    const acpGenericOffset = makeToolPart({
      toolCallId: 'tc-generic-offset',
      toolName: 'edit',
      input: {},
      canonicalTool: {
        kind: 'generic',
        title: 'Edit shifted',
        blocks: [
          {
            type: 'diff',
            path: '/ws/src/block.ts',
            oldText: 'const z = 1',
            newText: 'const z = 2',
            oldStartLine: 45,
            newStartLine: 48
          }
        ]
      }
    })

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('m1', 'assistant', [plainEdit, writeFile, offsetEdit, acpGenericOffset])],
      {},
      '/ws'
    )

    expect(model.sessionFileHunks.get('src/plain.ts')).toEqual([{ oldString: 'const x = 1', newString: 'const x = 2' }])
    expect(model.sessionFileHunks.get('src/created.ts')).toEqual([
      { oldString: '', newString: 'line 1\nline 2', newStartLine: 1 }
    ])
    expect(model.sessionFileHunks.get('src/shifted.ts')).toEqual([
      { oldString: 'const y = 1', newString: 'const y = 2', oldStartLine: 120, newStartLine: 120 }
    ])
    expect(model.sessionFileHunks.get('src/block.ts')).toEqual([
      { oldString: 'const z = 1', newString: 'const z = 2', oldStartLine: 45, newStartLine: 48 }
    ])
  })

  it('invalidates contentDigest when a second deferred Pi edit lands on the same file', () => {
    const firstDeferred = makeToolPart({
      toolCallId: 'tc-pi-1',
      toolName: 'edit',
      input: { path: '/ws/src/big.ts' },
      output: {
        diff: '@@ -1 +1 @@\n-old1\n+new1'
      },
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/big.ts',
        editStats: {
          additions: 10,
          deletions: 2,
          inOutput: true
        }
      }
    })
    const secondDeferred = makeToolPart({
      toolCallId: 'tc-pi-2',
      toolName: 'edit',
      input: { path: '/ws/src/big.ts' },
      output: {
        diff: '@@ -2 +2 @@\n-old2\n+new2'
      },
      canonicalTool: {
        kind: 'edit',
        filePath: '/ws/src/big.ts',
        editStats: {
          additions: 15,
          deletions: 4,
          inOutput: true
        }
      }
    })

    const m1 = buildAgentSessionTurnDiffModel([makeMessage('m1', 'assistant', [firstDeferred])], {}, '/ws')
    const m2 = buildAgentSessionTurnDiffModel(
      [makeMessage('m1', 'assistant', [firstDeferred]), makeMessage('m2', 'assistant', [secondDeferred])],
      {},
      '/ws'
    )

    const digest1 = m1.sessionFiles.find((f) => f.path === 'src/big.ts')?.contentDigest
    const digest2 = m2.sessionFiles.find((f) => f.path === 'src/big.ts')?.contentDigest
    expect(digest1).toBeTruthy()
    expect(digest2).toBeTruthy()
    expect(digest2).not.toBe(digest1)
  })

  it('classifies workspace .gitignore paths in built-in session diff source without VCS plugin', async () => {
    const model = buildAgentSessionTurnDiffModel([], {}, '/ws')
    const source = createBuiltInSessionDiffSource(
      model,
      {
        partial: 'partial',
        sessionAll: 'All session changes',
        turnLabel: (n, c) => `Turn ${n} (${c})`,
        emptyMessage: 'Empty'
      },
      {
        readWorkspaceFile: async (p) => {
          if (p === '.gitignore') return '.context/\n*.tmp\n!keep.log\n'
          if (p === '.git/info/exclude') return '*.log\n'
          return null
        }
      }
    )

    const ignored = await source.classifyIgnoredPaths!(
      { scope: { sessionId: 's1', workspaceId: 'w1', workspacePath: '/ws', isStreaming: false } },
      ['.context/cherry-electron-dev/inspect.mjs', 'notes.tmp', 'keep.log', 'drop.log', 'src/app.ts']
    )
    expect([...ignored].sort()).toEqual(['.context/cherry-electron-dev/inspect.mjs', 'drop.log', 'notes.tmp'])
  })

  it('indexes deferredEdit summaries with zero IPC and lazily hydrates hunks and write replay without mutating message parts (AC3 & AC4)', async () => {
    const ipcSpy = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route !== 'ai.tool.get_result') throw new Error(`Unexpected route: ${route}`)
      const req = input as { toolCallId: string; section?: string; purpose?: string }
      expect(req.section).toBe('canonicalEdit')
      expect(req.purpose).toBe('full')
      if (req.toolCallId === 'tc-deferred-write') {
        return {
          ok: true,
          data: {
            status: 'ready',
            purpose: 'full',
            output: {
              filePath: '/ws/src/deferred.ts',
              changeKind: 'added',
              hunks: [{ oldString: '', newString: 'const a = 1\nconst b = 2\n', newStartLine: 1 }],
              fullContent: 'const a = 1\nconst b = 2\n'
            }
          }
        }
      }
      return {
        ok: true,
        data: {
          status: 'ready',
          purpose: 'full',
          output: {
            filePath: '/ws/src/deferred.ts',
            changeKind: 'modified',
            hunks: [{ oldString: 'const b = 2', newString: 'const b = 3' }]
          }
        }
      }
    })

    const writePart = withCherryCallMeta(
      {
        type: 'dynamic-tool',
        toolCallId: 'tc-deferred-write',
        toolName: 'Write',
        state: 'output-available',
        input: { file_path: '/ws/src/deferred.ts' },
        output: 'wrote'
      } as unknown as CherryMessagePart & { callProviderMetadata?: Record<string, unknown> },
      {
        canonicalTool: {
          kind: 'write',
          rawName: 'Write',
          filePath: '/ws/src/deferred.ts',
          created: true
        } as never,
        deferredEdit: {
          $deferredToolResult: {
            topicId: 'agent-session:s-def',
            messageId: 'm-write',
            partId: 'p-write',
            toolCallId: 'tc-deferred-write'
          },
          filePath: '/ws/src/deferred.ts',
          changeKind: 'added',
          stats: { additions: 2, deletions: 0 },
          byteLength: 32_768
        }
      }
    )

    const editPart = withCherryCallMeta(
      {
        type: 'dynamic-tool',
        toolCallId: 'tc-deferred-edit',
        toolName: 'Edit',
        state: 'output-available',
        input: { file_path: '/ws/src/deferred.ts' },
        output: 'edited'
      } as unknown as CherryMessagePart & { callProviderMetadata?: Record<string, unknown> },
      {
        canonicalTool: {
          kind: 'edit',
          rawName: 'Edit',
          filePath: '/ws/src/deferred.ts',
          editStats: { additions: 1, deletions: 1 }
        } as never,
        deferredEdit: {
          $deferredToolResult: {
            topicId: 'agent-session:s-def',
            messageId: 'm-edit',
            partId: 'p-edit',
            toolCallId: 'tc-deferred-edit'
          },
          filePath: '/ws/src/deferred.ts',
          changeKind: 'modified',
          stats: { additions: 1, deletions: 1 },
          byteLength: 24_576
        }
      }
    )

    const snapshotBefore = JSON.stringify([writePart, editPart])
    expect(isAgentDiffToolPart(writePart)).toBe(true)
    expect(isAgentDiffToolPart(editPart)).toBe(true)

    const model = buildAgentSessionTurnDiffModel(
      [makeMessage('m-write', 'assistant', [writePart]), makeMessage('m-edit', 'assistant', [editPart])],
      {},
      '/ws'
    )

    // Indexing & listing summaries fires zero IPC calls.
    expect(ipcSpy).not.toHaveBeenCalled()
    expect(model.sessionFiles).toHaveLength(1)
    expect(model.sessionFiles[0]).toMatchObject({
      path: 'src/deferred.ts',
      kind: 'added',
      additions: 3,
      deletions: 1
    })
    expect(model.sessionFileHunks.get('src/deferred.ts')).toEqual([])

    const source = createBuiltInSessionDiffSource(
      model,
      {
        partial: 'partial',
        sessionAll: 'All session changes',
        turnLabel: (n, c) => `Turn ${n} (${c})`,
        emptyMessage: 'Empty'
      },
      { readWorkspaceFile: async () => null }
    )

    const scopeFiles = await source.listFiles(
      { scope: { sessionId: 's-def', workspaceId: 'w1', workspacePath: '/ws', isStreaming: false } },
      SESSION_ALL_SCOPE_ID
    )
    expect(scopeFiles).toHaveLength(1)
    expect(ipcSpy).not.toHaveBeenCalled()

    // Explicit diff open lazily loads canonicalEdit hunks for the selected scope.
    const editFile = model.turnById.get('m-edit')!.files[0]
    const diff = await source.loadFileDiff(
      { scope: { sessionId: 's-def', workspaceId: 'w1', workspacePath: '/ws', isStreaming: false } },
      `${TURN_SCOPE_PREFIX}m-edit`,
      editFile
    )
    expect(diff.format).toBe('hunks')
    if (diff.format === 'hunks') {
      expect(diff.hunks).toEqual([{ oldString: 'const b = 2', newString: 'const b = 3' }])
    }
    expect(ipcSpy).toHaveBeenCalledTimes(1)

    // Replaying full file contents lazily hydrates the prior deferred Write anchor and Edit hunk.
    const fullContents = await source.loadFileContents!(
      { scope: { sessionId: 's-def', workspaceId: 'w1', workspacePath: '/ws', isStreaming: false } },
      `${TURN_SCOPE_PREFIX}m-edit`,
      editFile
    )
    expect(fullContents).toEqual({
      oldContents: 'const a = 1\nconst b = 2\n',
      newContents: 'const a = 1\nconst b = 3\n'
    })

    // Original cached message parts remain strictly unmutated (AC4).
    expect(JSON.stringify([writePart, editPart])).toBe(snapshotBefore)
    ipcSpy.mockRestore()
  })
})
