import { describe, expect, it, vi } from 'vitest'

import type { AgentDiffSourceContext } from '@renderer/utils/agentPluginSlots'

import { createVcsDiffSource } from '../vcsDiffSource'

const events = ['changes.example', 'comparison.example', 'history.example']
const vcsDiffSource = createVcsDiffSource([...events, events[1]])

const scope = { sessionId: 'sess-1', workspaceId: 'ws-1', workspacePath: '/repo', isStreaming: false }

describe('version control diff adapter', () => {
  it('needs a workspace and an active provider', async () => {
    expect(await vcsDiffSource.listScopes({ scope })).toEqual([])
    const createRpcClient = vi.fn()
    expect(
      await vcsDiffSource.listHistoryScopes!({ scope: { ...scope, workspacePath: null }, createRpcClient })
    ).toEqual([])
    expect(createRpcClient).not.toHaveBeenCalled()
  })

  it('translates the package labels and forwards opaque selections and file metadata without interpreting them', async () => {
    const file = {
      path: 'lib/to.ts',
      previousPath: 'lib/from.ts',
      kind: 'renamed' as const,
      additions: 1,
      deletions: 1,
      binary: false
    }
    const descriptor = {
      id: 'opaque/🌲:a+b',
      kind: 'comparison',
      group: 'workspace',
      comparisonRef: { value: 'base', label: 'current release' }
    }
    const content = { format: 'patch', ...file, patch: '@@ -1 +1 @@', truncated: false }
    const changes = {
      scopes: vi
        .fn()
        .mockResolvedValueOnce([
          { ...descriptor, labelKey: 'compare', emptyKey: 'none', triggerKey: 'short', values: { ref: 'release' } }
        ])
        .mockResolvedValueOnce([]),
      summary: vi.fn().mockResolvedValue([file]),
      fileDiff: vi.fn().mockResolvedValue(content),
      checkIgnored: vi.fn().mockResolvedValue(['.cache/step.mjs'])
    }
    const signal = new AbortController().signal
    const ctx: AgentDiffSourceContext = {
      scope,
      signal,
      createRpcClient: () => ({ changes }) as never,
      t: (key, values) => key + ' ' + values?.ref
    }
    const [item] = await vcsDiffSource.listScopes(ctx)
    expect(item).toEqual({
      ...descriptor,
      label: 'compare release',
      emptyMessage: 'none release',
      triggerLabel: 'short release'
    })
    expect(changes.scopes).toHaveBeenCalledWith(
      { workspacePath: '/repo', sessionId: 'sess-1', history: false },
      { signal }
    )
    await vcsDiffSource.listHistoryScopes!(ctx)
    expect(changes.scopes).toHaveBeenLastCalledWith(
      { workspacePath: '/repo', sessionId: 'sess-1', history: true },
      { signal }
    )
    const [selected] = await vcsDiffSource.listFiles(ctx, item.id)
    expect(changes.summary).toHaveBeenCalledWith({ workspacePath: '/repo', scopeId: item.id }, { signal })
    expect(await vcsDiffSource.loadFileDiff(ctx, item.id, selected, { full: true })).toEqual(content)
    expect(changes.fileDiff).toHaveBeenCalledWith(
      {
        workspacePath: '/repo',
        scopeId: item.id,
        filePath: file.path,
        kind: 'renamed',
        previousPath: file.previousPath,
        full: true
      },
      { signal }
    )
    expect(await vcsDiffSource.classifyIgnoredPaths!(ctx, ['.cache/step.mjs', 'lib/to.ts'])).toEqual(
      new Set(['.cache/step.mjs'])
    )
  })

  it('refreshes working files, comparisons and saved turns even without a mounted header, and unsubscribes', () => {
    const listeners = new Map<string, () => void>()
    const refresh = vi.fn()
    const stop = vcsDiffSource.subscribe!(
      {
        scope,
        subscribeEvent(event, listener) {
          listeners.set(event, listener)
          return () => listeners.delete(event)
        }
      },
      refresh
    )
    for (const name of events) listeners.get(name)?.()
    expect(refresh).toHaveBeenCalledTimes(3)
    stop()
    expect(listeners.size).toBe(0)
  })
})
