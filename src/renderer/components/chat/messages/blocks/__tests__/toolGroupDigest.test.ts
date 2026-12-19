import { describe, expect, it } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import {
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  PROVIDER_WEB_SEARCH_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME
} from '@shared/ai/builtinTools'

import type { ToolCallView, ToolExecutionState } from '../../tools/model/toolCallView'
import type { ToolRenderItem } from '../../tools/toolResponse'
import {
  classifyToolActivity,
  digestToolItem,
  digestToolItems,
  EMPTY_TOOL_GROUP_DIGEST,
  foldToolItems,
  formatExploreFoldTitle,
  formatToolGroupDigest,
  getDigestEditCount,
  getDigestReadCount,
  getToolIntent,
  hasToolIntent,
  isExploreFoldableTool,
  mergeToolGroupDigest
} from '../toolGroupDigest'

function t(key: string, options?: Record<string, unknown>): string {
  const count = Number(options?.count ?? 0)
  switch (key) {
    case 'message.tools.digest.editedFiles':
      return count === 1 ? 'Edited 1 file' : `Edited ${count} files`
    case 'message.tools.digest.ranCommands':
      return count === 1 ? 'Ran 1 command' : `Ran ${count} commands`
    case 'message.tools.digest.readFiles':
      return count === 1 ? 'Read 1 file' : `Read ${count} files`
    case 'message.tools.digest.searches':
      return count === 1 ? '1 search' : `${count} searches`
    case 'message.tools.digest.webLookups':
      return count === 1 ? '1 web lookup' : `${count} web lookups`
    case 'message.tools.digest.subagents':
      return count === 1 ? '1 subagent' : `${count} subagents`
    case 'message.tools.digest.extensions':
      return count === 1 ? '1 tool call' : `${count} tool calls`
    case 'message.tools.digest.exploredFiles':
      return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
    case 'message.tools.digest.updatedPlan':
      return 'Updated plan'
    case 'message.tools.digest.failedCount':
      return `${count} failed`
    case 'message.tools.digest.moreSteps':
      return `, +${count} more`
    case 'message.tools.digest.separator':
      return ', '
    case 'message.tools.groupHeader':
      return `${count} tool calls`
    default:
      return key
  }
}

function makeToolItem(
  id: string,
  overrides: {
    name?: string
    canonicalTool?: CanonicalToolCall
    arguments?: Record<string, unknown>
    phase?: ToolExecutionState['phase']
    isError?: boolean
  } = {}
): ToolRenderItem {
  const name = overrides.name ?? 'Read'
  const phase = overrides.phase ?? (overrides.isError ? 'error' : 'done')
  const execution: ToolExecutionState =
    phase === 'running'
      ? { phase: 'running' }
      : phase === 'awaiting-approval'
        ? { phase: 'awaiting-approval' }
        : phase === 'denied'
          ? { phase: 'denied' }
          : phase === 'error'
            ? {
                phase: 'error',
                errorText: 'failed',
                output: { storage: 'inline', raw: { isError: true }, isError: true }
              }
            : { phase: 'done', output: { storage: 'inline', raw: {}, isError: false } }

  const view: ToolCallView = {
    id,
    identity: {
      toolCallId: id,
      wireName: name,
      displayName: name,
      toolType: 'builtin'
    },
    ...(overrides.canonicalTool ? { canonical: overrides.canonicalTool } : {}),
    input: overrides.arguments ?? {},
    execution,
    turnEnded: false
  }
  return { id, view }
}

describe('toolGroupDigest', () => {
  describe('classifyToolActivity', () => {
    it('classifies canonical Tier 1, Tier 2, and Tier 3 tools into all 8 semantic buckets', () => {
      expect(
        classifyToolActivity(
          makeToolItem('1', {
            canonicalTool: { kind: 'write', filePath: 'src\\a.ts' }
          }).view
        )
      ).toEqual({ bucket: 'edit', paths: ['src/a.ts'] })

      expect(
        classifyToolActivity(
          makeToolItem('2', {
            canonicalTool: { kind: 'shell', command: 'pnpm test' }
          }).view
        )
      ).toEqual({ bucket: 'shell', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('3', {
            canonicalTool: { kind: 'read', filePath: 'src/b.ts' }
          }).view
        )
      ).toEqual({ bucket: 'read', paths: ['src/b.ts'] })

      expect(
        classifyToolActivity(
          makeToolItem('4', {
            canonicalTool: { kind: 'grep', pattern: 'foo' }
          }).view
        )
      ).toEqual({ bucket: 'search', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('5', {
            canonicalTool: { kind: 'web_fetch', url: 'https://example.com' }
          }).view
        )
      ).toEqual({ bucket: 'web', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('6', {
            canonicalTool: { kind: 'subagent', description: 'Explore repo' }
          }).view
        )
      ).toEqual({ bucket: 'subagent', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('7', {
            canonicalTool: { kind: 'skill', name: 'checks' }
          }).view
        )
      ).toEqual({ bucket: 'extension', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('8', {
            canonicalTool: { kind: 'todo_write', todos: [] }
          }).view
        )
      ).toEqual({ bucket: 'silent', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('9', {
            canonicalTool: {
              kind: 'generic',
              title: 'Inspect file',
              category: 'file',
              blocks: [{ type: 'diff', path: 'src/c.ts', newText: 'x' }]
            }
          }).view
        )
      ).toEqual({ bucket: 'edit', paths: ['src/c.ts'] })

      expect(
        classifyToolActivity(
          makeToolItem('10', {
            canonicalTool: {
              kind: 'custom',
              customType: 'cherry:custom-search',
              payload: {},
              fallback: { kind: 'generic', title: 'Custom search', category: 'search' }
            }
          }).view
        )
      ).toEqual({ bucket: 'search', paths: [] })
    })

    it('falls back cleanly for legacy and builtin tool names', () => {
      expect(
        classifyToolActivity(makeToolItem('l1', { name: READ_FILE_TOOL_NAME, arguments: { path: 'a.md' } }).view)
      ).toEqual({
        bucket: 'read',
        paths: ['a.md']
      })
      expect(classifyToolActivity(makeToolItem('l2', { name: KB_READ_TOOL_NAME }).view).bucket).toBe('read')
      expect(classifyToolActivity(makeToolItem('l3', { name: KB_LIST_TOOL_NAME }).view).bucket).toBe('search')
      expect(classifyToolActivity(makeToolItem('l4', { name: PROVIDER_WEB_SEARCH_TOOL_NAME }).view).bucket).toBe('web')
      expect(classifyToolActivity(makeToolItem('l5', { name: WEB_FETCH_TOOL_NAME }).view).bucket).toBe('web')
      expect(classifyToolActivity(makeToolItem('l6', { name: 'Bash' }).view).bucket).toBe('shell')
      expect(classifyToolActivity(makeToolItem('l7', { name: 'NotebookEdit' }).view).bucket).toBe('edit')
      expect(classifyToolActivity(makeToolItem('l8', { name: 'ExitPlanMode' }).view).bucket).toBe('silent')
    })
  })

  describe('Monoid digestToolItems & mergeToolGroupDigest', () => {
    it('deduplicates repeated reads and edits on the same normalized file path', () => {
      const digest = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'src\\app.ts' } }),
        makeToolItem('r2', { canonicalTool: { kind: 'read', filePath: 'src/app.ts' } }),
        makeToolItem('r3', { canonicalTool: { kind: 'read' } }),
        makeToolItem('e1', { canonicalTool: { kind: 'edit', filePath: 'src/app.ts' } }),
        makeToolItem('e2', { canonicalTool: { kind: 'multi_edit', filePath: 'src/app.ts', edits: [] } })
      ])

      expect(getDigestReadCount(digest)).toBe(2) // 1 deduped path + 1 anon
      expect(getDigestEditCount(digest)).toBe(1)
      expect(digest.visibleCount).toBe(5)
    })

    it('satisfies associativity and identity laws', () => {
      const a = digestToolItems([
        makeToolItem('a1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('a2', { canonicalTool: { kind: 'todo_write', todos: [] } })
      ])
      const b = digestToolItems([
        makeToolItem('b1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('b2', { canonicalTool: { kind: 'edit', filePath: 'b.ts' }, phase: 'error', isError: true }),
        makeToolItem('b3', { name: 'Bash', phase: 'awaiting-approval' })
      ])
      const c = digestToolItems([
        makeToolItem('c1', { canonicalTool: { kind: 'grep', pattern: 'foo' } }),
        makeToolItem('c2', { name: 'Bash', phase: 'running' })
      ])

      const leftAssoc = mergeToolGroupDigest(mergeToolGroupDigest(a, b), c)
      const rightAssoc = mergeToolGroupDigest(a, mergeToolGroupDigest(b, c))

      expect(leftAssoc).toEqual(rightAssoc)
      expect(mergeToolGroupDigest(EMPTY_TOOL_GROUP_DIGEST, leftAssoc)).toBe(leftAssoc)
      expect(mergeToolGroupDigest(leftAssoc, EMPTY_TOOL_GROUP_DIGEST)).toBe(leftAssoc)
    })
  })

  describe('formatToolGroupDigest & formatExploreFoldTitle', () => {
    it('leaves single visible tool without summary so specific tool title renders', () => {
      const digest = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'package.json' } }),
        makeToolItem('t1', { canonicalTool: { kind: 'todo_write', todos: [] } })
      ])
      expect(formatToolGroupDigest(digest, t)).toEqual({ summary: undefined, errorLabel: undefined })
    })

    it('formats silent-only tool calls as Updated plan', () => {
      const digest = digestToolItems([
        makeToolItem('t1', { canonicalTool: { kind: 'todo_write', todos: [] } }),
        makeToolItem('t2', { canonicalTool: { kind: 'task_control', action: 'update' } })
      ])
      expect(formatToolGroupDigest(digest, t)).toEqual({ summary: 'Updated plan', errorLabel: undefined })
    })

    it.each([
      { name: 'batch', buildDigest: digestToolItems },
      {
        name: 'merged',
        buildDigest: (items: ToolRenderItem[]) => items.map(digestToolItem).reduce(mergeToolGroupDigest)
      }
    ])('omits execution claims for denied writes and commands in a $name digest', ({ buildDigest }) => {
      const items = [
        makeToolItem('w1', { canonicalTool: { kind: 'write', filePath: 'qa-target.txt' }, phase: 'denied' }),
        makeToolItem('w2', { name: 'Write', arguments: { file_path: 'legacy-target.txt' }, phase: 'denied' }),
        ...['printf first', 'printf second', 'printf third'].map((command, index) =>
          makeToolItem(`s${index}`, { canonicalTool: { kind: 'shell', command }, phase: 'denied' })
        )
      ]

      expect(formatToolGroupDigest(buildDigest(items), t)).toEqual({ summary: undefined, errorLabel: undefined })
    })

    it('orders segments by semantic impact and keeps errors visible', () => {
      const digest = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('s1', { canonicalTool: { kind: 'shell', command: 'pnpm test' }, phase: 'error', isError: true }),
        makeToolItem('e1', { canonicalTool: { kind: 'edit', filePath: 'b.ts' } })
      ])
      expect(formatToolGroupDigest(digest, t)).toEqual({
        summary: 'Edited 1 file, Ran 1 command, Read 1 file',
        errorLabel: '1 failed'
      })
    })

    it('caps dense multi-bucket digests with +N more', () => {
      const digest = digestToolItems([
        makeToolItem('e1', { canonicalTool: { kind: 'edit', filePath: 'a.ts' } }),
        makeToolItem('s1', { canonicalTool: { kind: 'shell', command: 'ls' } }),
        makeToolItem('w1', { canonicalTool: { kind: 'web_search', query: 'docs' } }),
        makeToolItem('x1', { name: 'mcp_tool' }),
        makeToolItem('x2', { name: 'mcp_tool' })
      ])
      expect(formatToolGroupDigest(digest, t)).toEqual({
        summary: 'Edited 1 file, Ran 1 command, +3 more',
        errorLabel: undefined
      })
    })

    it('formats explore fold titles for reads, searches, and combined runs', () => {
      const readsOnly = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('r2', { canonicalTool: { kind: 'read', filePath: 'b.ts' } })
      ])
      const searchesOnly = digestToolItems([
        makeToolItem('g1', { canonicalTool: { kind: 'grep', pattern: 'a' } }),
        makeToolItem('g2', { canonicalTool: { kind: 'glob', pattern: '*.ts' } })
      ])
      const mixed = mergeToolGroupDigest(readsOnly, searchesOnly)

      expect(formatExploreFoldTitle(readsOnly, t)).toBe('Read 2 files')
      expect(formatExploreFoldTitle(searchesOnly, t)).toBe('2 searches')
      expect(formatExploreFoldTitle(mixed, t)).toBe('Explored 2 files, 2 searches')
    })
  })

  describe('foldToolItems & explore eligibility', () => {
    it('folds 2+ consecutive done read/search calls while breaking on edits, errors, running tools, and intents', () => {
      const items = [
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('g1', { canonicalTool: { kind: 'grep', pattern: 'x' } }),
        makeToolItem('e1', { canonicalTool: { kind: 'edit', filePath: 'a.ts' } }),
        makeToolItem('r2', { canonicalTool: { kind: 'read', filePath: 'b.ts' } }),
        makeToolItem('r3', { canonicalTool: { kind: 'read', filePath: 'c.ts' }, phase: 'error', isError: true }),
        makeToolItem('r4', { canonicalTool: { kind: 'read', filePath: 'd.ts' }, phase: 'running' }),
        makeToolItem('i1', { name: 'Read', arguments: { intent: 'Inspect diff', file_path: '1.ts' } }),
        makeToolItem('i2', { name: 'Read', arguments: { intent: 'Inspect diff', file_path: '2.ts' } })
      ]

      const folds = foldToolItems(items, {
        getIntentTitle: (item) => getToolIntent(item.view.input)
      })

      expect(folds.map((fold) => fold.kind)).toEqual(['explore', 'single', 'single', 'single', 'single', 'intent'])
      expect(folds[0].kind === 'explore' && folds[0].items.map((i) => i.id)).toEqual(['r1', 'g1'])
      expect(folds[5].kind === 'intent' && folds[5].items.map((i) => i.id)).toEqual(['i1', 'i2'])
    })

    it('does not fold single reads or intent-annotated reads into explore', () => {
      const intentRead = makeToolItem('i1', { arguments: { intent: 'Check package' } })
      expect(hasToolIntent(intentRead)).toBe(true)
      expect(isExploreFoldableTool(intentRead)).toBe(false)

      const folds = foldToolItems([makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } })], {
        getIntentTitle: () => undefined
      })
      expect(folds).toHaveLength(1)
      expect(folds[0].kind).toBe('single')
    })

    it('folds and digests 2,000 items with distinct and duplicate paths linearly and matches tree reduction', () => {
      const count = 2000
      const items = Array.from({ length: count }, (_, index) =>
        index % 5 === 0
          ? makeToolItem(`s-${index}`, { canonicalTool: { kind: 'grep', pattern: `q-${index}` } })
          : makeToolItem(`r-${index}`, {
              canonicalTool: { kind: 'read', filePath: `src/file-${index % 500}.ts` }
            })
      )

      const start = performance.now()
      const linearDigest = digestToolItems(items)
      const folds = foldToolItems(items, { getIntentTitle: () => undefined })
      const elapsedMs = performance.now() - start

      const treeDigest = items.map(digestToolItem).reduce(mergeToolGroupDigest, EMPTY_TOOL_GROUP_DIGEST)

      expect(linearDigest).toEqual(treeDigest)
      expect(linearDigest.total).toBe(count)
      expect(linearDigest.visibleCount).toBe(count)
      expect(linearDigest.searchCount).toBe(400)
      expect(linearDigest.readPaths.length).toBe(400) // indices % 5 !== 0 miss 1/5th of mod 500 = 400 unique paths
      expect(folds).toHaveLength(1)
      expect(folds[0].kind === 'explore' && folds[0].digest).toEqual(linearDigest)
      expect(elapsedMs).toBeLessThan(1000)
    })
  })
})

it.each(['error', 'denied'] as const)('does not report a plan update for a lone %s', (phase) => {
  const digest = digestToolItems([
    makeToolItem('plan', { name: 'TodoWrite', canonicalTool: { kind: 'todo_write', todos: [] }, phase })
  ])
  expect(formatToolGroupDigest(digest, t)).toEqual({
    summary: undefined,
    errorLabel: phase === 'error' ? '1 failed' : undefined
  })
})
