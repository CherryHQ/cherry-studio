import type { TFunction } from 'i18next'
import { afterEach, describe, expect, it } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'

import type { ToolCallIdentity, ToolCallView, ToolExecutionState } from '../../tools/model/toolCallView'
import type { ToolRenderItem } from '../../tools/toolResponse'
import { clearShellCommandProgramCache, seedShellCommandProgramCache } from '../shellCommandProgram'
import {
  canMergeToolSubFolds,
  collectAdjacentShellInputs,
  foldToolItems,
  formatToolSubFoldDisplay,
  mergeToolSubFoldSummary,
  summarizeToolSubFoldItem
} from '../toolGroupFold'

const t = ((key: string, params?: Record<string, unknown>) => {
  const count = Number(params?.count ?? 0)
  if (key === 'message.tools.digest.readFiles') return count === 1 ? 'Read 1 file' : `Read ${count} files`
  if (key === 'message.tools.digest.readFileSections')
    return count === 1 ? `Read ${params?.file} (1 section)` : `Read ${params?.file} (${count} sections)`
  if (key === 'message.tools.digest.searches') return count === 1 ? '1 search' : `${count} searches`
  if (key === 'message.tools.digest.webLookups') return count === 1 ? '1 web lookup' : `${count} web lookups`
  if (key === 'message.tools.digest.shellProgramCommands')
    return count === 1 ? `Ran 1 ${params?.program} command` : `Ran ${count} ${params?.program} commands`
  if (key === 'message.tools.digest.mcpServerCalls')
    return count === 1 ? `${params?.server} · 1 call` : `${params?.server} · ${count} calls`
  if (key === 'message.tools.digest.mcpToolCalls') return `${params?.server} · ${params?.tool} ×${count}`
  if (key === 'message.tools.digest.separator') return ', '
  if (key === 'message.tools.groupHeader') return `${count} tool calls`
  return key
}) as unknown as TFunction

function makeItem(
  id: string,
  overrides: {
    name?: string
    toolType?: ToolCallIdentity['toolType']
    phase?: ToolExecutionState['phase']
    input?: Record<string, unknown>
    canonical?: CanonicalToolCall
    mcp?: ToolCallIdentity['mcp']
  } = {}
): ToolRenderItem {
  const name = overrides.name ?? 'Read'
  const phase = overrides.phase ?? 'done'
  const execution: ToolExecutionState =
    phase === 'running'
      ? { phase: 'running' }
      : phase === 'streaming-input'
        ? { phase: 'streaming-input' }
        : phase === 'awaiting-approval'
          ? { phase: 'awaiting-approval' }
          : phase === 'error'
            ? { phase: 'error', errorText: 'failed' }
            : phase === 'denied' || phase === 'aborted'
              ? { phase }
              : { phase: 'done', output: { storage: 'inline', raw: {}, isError: false } }

  const view: ToolCallView = {
    id,
    identity: {
      toolCallId: id,
      wireName: name,
      displayName: name,
      toolType: overrides.toolType ?? (overrides.mcp ? 'mcp' : 'builtin'),
      ...(overrides.mcp ? { mcp: overrides.mcp } : {})
    },
    ...(overrides.canonical ? { canonical: overrides.canonical } : {}),
    input: overrides.input ?? {},
    execution,
    turnEnded: false
  }
  return { id, view }
}

describe('toolGroupFold', () => {
  afterEach(() => clearShellCommandProgramCache())

  it('keeps singletons ungrouped and merges adjacent explore, web, same-server MCP, and same-program Bash calls', () => {
    seedShellCommandProgramCache([
      { command: 'git status', result: { program: 'git', detail: 'status' } },
      { command: 'cd /repo && git diff', result: { program: 'git', detail: 'diff' } },
      { command: 'pnpm test', result: { program: 'pnpm', detail: 'test' } }
    ])
    const folds = foldToolItems([
      makeItem('r1', { canonical: { kind: 'read', filePath: 'src/a.ts' } }),
      makeItem('g1', { canonical: { kind: 'grep', pattern: 'foo' } }),
      makeItem('r2', { canonical: { kind: 'read', filePath: 'src/b.ts' } }),
      makeItem('e1', { canonical: { kind: 'edit', filePath: 'src/a.ts' } }),
      makeItem('s1', { name: 'Bash', canonical: { kind: 'shell', command: 'git status' } }),
      makeItem('s2', { name: 'Bash', canonical: { kind: 'shell', command: 'cd /repo && git diff' } }),
      makeItem('s3', { name: 'Bash', canonical: { kind: 'shell', command: 'pnpm test' } }),
      makeItem('m1', {
        name: 'gh_issue',
        mcp: { serverId: 'github', serverName: 'GitHub', toolName: 'get_issue', title: 'Get issue' }
      }),
      makeItem('m2', {
        name: 'gh_pr',
        mcp: { serverId: 'github', serverName: 'GitHub', toolName: 'get_pr', title: 'Get PR' }
      })
    ])

    expect(folds.map((f) => f.kind)).toEqual(['subfold', 'single', 'subfold', 'single', 'subfold'])

    if (folds[0].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[0].summary, t)).toEqual({
        primary: 'Read 2 files, 1 search',
        preview: 'a.ts, b.ts, foo'
      })
    }
    if (folds[2].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[2].summary, t)).toEqual({
        primary: 'Ran 2 git commands',
        preview: 'status, diff'
      })
    }
    if (folds[4].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[4].summary, t)).toEqual({
        primary: 'GitHub · 2 calls',
        preview: 'Get issue, Get PR'
      })
    }
  })

  it('deduplicates repeated reads of the same file into a section count', () => {
    const folds = foldToolItems([
      makeItem('r1', { canonical: { kind: 'read', filePath: 'src/MessagePartsRenderer.tsx' } }),
      makeItem('r2', { canonical: { kind: 'read', filePath: 'src/MessagePartsRenderer.tsx' } }),
      makeItem('r3', { canonical: { kind: 'read', filePath: 'src/MessagePartsRenderer.tsx' } })
    ])
    expect(folds).toHaveLength(1)
    expect(folds[0].kind).toBe('subfold')
    if (folds[0].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[0].summary, t)).toEqual({
        primary: 'Read MessagePartsRenderer.tsx (3 sections)'
      })
    }
  })

  it('uses compact tool multiplier format when an MCP fold invokes the same tool repeatedly', () => {
    const items = [
      makeItem('m1', {
        name: 'get_doc',
        mcp: { serverId: 'lark', serverName: 'Lark', toolName: 'get_doc', title: 'get_doc' }
      }),
      makeItem('m2', {
        name: 'get_doc',
        mcp: { serverId: 'lark', serverName: 'Lark', toolName: 'get_doc', title: 'get_doc' }
      })
    ]
    const folds = foldToolItems(items)
    expect(folds).toHaveLength(1)
    if (folds[0].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[0].summary, t, items[0])).toEqual({
        primary: 'Lark · get_doc ×2'
      })
    }
  })

  it('never folds errors, approvals, denials, aborts, background shells, running shells, or mixed shell chains', () => {
    seedShellCommandProgramCache([
      { command: 'git status', result: { program: 'git', detail: 'status' } },
      { command: 'git diff', result: { program: 'git', detail: 'diff' } },
      { command: 'pnpm lint && git status', result: null }
    ])
    const backgroundItem = makeItem('bg1', { name: 'Bash', canonical: { kind: 'shell', command: 'git status' } })
    const folds = foldToolItems(
      [
        makeItem('r1', { canonical: { kind: 'read', filePath: 'a.ts' } }),
        makeItem('r2', { canonical: { kind: 'read', filePath: 'b.ts' }, phase: 'error' }),
        makeItem('r3', { canonical: { kind: 'read', filePath: 'c.ts' }, phase: 'awaiting-approval' }),
        makeItem('s1', { name: 'Bash', canonical: { kind: 'shell', command: 'git status' } }),
        backgroundItem,
        makeItem('s2', { name: 'Bash', canonical: { kind: 'shell', command: 'git diff' }, phase: 'running' }),
        makeItem('s3', { name: 'Bash', canonical: { kind: 'shell', command: 'pnpm lint && git status' } })
      ],
      (item) => item.id === 'bg1'
    )

    expect(folds.every((f) => f.kind === 'single')).toBe(true)
  })

  it('satisfies associative monoid merge across incremental partitions', () => {
    const items = [
      makeItem('r1', { canonical: { kind: 'read', filePath: 'src/a.ts' } }),
      makeItem('r2', { canonical: { kind: 'read', filePath: 'src/b.ts' } }),
      makeItem('g1', { canonical: { kind: 'grep', pattern: 'alpha' } }),
      makeItem('r3', { canonical: { kind: 'read', filePath: 'src/a.ts' } })
    ]
    const summaries = items.map((item) => summarizeToolSubFoldItem(item)!)
    expect(summaries.every((s) => canMergeToolSubFolds(summaries[0], s))).toBe(true)
    const left = mergeToolSubFoldSummary(
      mergeToolSubFoldSummary(mergeToolSubFoldSummary(summaries[0], summaries[1]), summaries[2]),
      summaries[3]
    )
    const right = mergeToolSubFoldSummary(
      mergeToolSubFoldSummary(summaries[0], summaries[1]),
      mergeToolSubFoldSummary(summaries[2], summaries[3])
    )
    expect(left).toEqual(right)
    expect(left.readPaths).toEqual(['src/a.ts', 'src/b.ts'])
    expect(left.readCount).toBe(3)
    expect(left.searchCount).toBe(1)
  })

  it('deduplicates identical basenames from different directories in explore previews', () => {
    const folds = foldToolItems([
      makeItem('r1', { canonical: { kind: 'read', filePath: 'src/a/index.ts' } }),
      makeItem('r2', { canonical: { kind: 'read', filePath: 'src/b/index.ts' } })
    ])
    expect(folds).toHaveLength(1)
    if (folds[0].kind === 'subfold') {
      expect(formatToolSubFoldDisplay(folds[0].summary, t)).toEqual({
        primary: 'Read 2 files',
        preview: 'index.ts +1'
      })
    }
  })

  it('only collects contiguous 2+ single-line bounded shell commands for IPC classification', () => {
    const oversized = `echo ${'x'.repeat(17 * 1024)}`
    const inputs = collectAdjacentShellInputs([
      makeItem('s-solo', { name: 'Bash', canonical: { kind: 'shell', command: 'git status' } }),
      makeItem('e1', { canonical: { kind: 'edit', filePath: 'src/a.ts' } }),
      makeItem('s-multi', { name: 'Bash', canonical: { kind: 'shell', command: 'git status\ngit diff' } }),
      makeItem('s-big', { name: 'Bash', canonical: { kind: 'shell', command: oversized } }),
      makeItem('s-bg', { name: 'Bash', canonical: { kind: 'shell', command: 'sleep 10 &' } }),
      makeItem('s1', { name: 'Bash', canonical: { kind: 'shell', command: 'git status' } }),
      makeItem('s2', { name: 'Bash', canonical: { kind: 'shell', command: 'git diff' } }),
      makeItem('s3', { name: 'Bash', canonical: { kind: 'shell', command: 'git log -n 5' } })
    ])
    expect(inputs).toEqual([
      { command: 'git status', dialect: 'bash' },
      { command: 'git diff', dialect: 'bash' },
      { command: 'git log -n 5', dialect: 'bash' }
    ])
  })
})
