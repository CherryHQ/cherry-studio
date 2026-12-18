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
  hasToolIntent,
  explorationKind,
  mergeToolGroupDigest
} from '../toolGroupDigest'

function t(key: string, options?: Record<string, unknown>): string {
  const count = Number(options?.count ?? 0)
  switch (key) {
    case 'message.tools.digest.readFiles':
      return count === 1 ? 'Read 1 file' : `Read ${count} files`
    case 'message.tools.digest.searches':
      return count === 1 ? '1 search' : `${count} searches`
    case 'message.tools.digest.webLookups':
      return count === 1 ? '1 web lookup' : `${count} web lookups`
    case 'message.tools.digest.exploredFiles':
      return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
    case 'message.tools.digest.failedCount':
      return `${count} failed`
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
    it('counts only known paths and never presents anonymous reads as files', () => {
      const digest = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'src\\app.ts' } }),
        makeToolItem('r2', { canonicalTool: { kind: 'read', filePath: 'src/app.ts' } }),
        makeToolItem('r3', { canonicalTool: { kind: 'read' } }),
        makeToolItem('e1', { canonicalTool: { kind: 'edit', filePath: 'src/app.ts' } }),
        makeToolItem('e2', { canonicalTool: { kind: 'multi_edit', filePath: 'src/app.ts', edits: [] } })
      ])

      expect(digest.readPaths).toEqual(['src/app.ts'])
      expect(formatExploreFoldTitle(digest, t)).toBe('5 tool calls')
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

  describe('formatExploreFoldTitle', () => {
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
    it('folds 2+ consecutive done read/search calls while breaking on edits, errors and distinct purposes', () => {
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

      const folds = foldToolItems(items)

      expect(folds.map((f) => f.key)).toEqual(['r1', 'e1', 'r2', 'r3', 'r4', 'i1', 'i2'])
      expect(folds[0].kind === 'explore' && folds[0].items.map((i) => i.id)).toEqual(['r1', 'g1'])
      expect(folds.slice(5).map((i) => i.key)).toEqual(['i1', 'i2'])
    })

    it('keeps one read as a single row and excludes annotated reads', () => {
      const intentRead = makeToolItem('i1', { arguments: { intent: 'Check package' } })
      expect(hasToolIntent(intentRead)).toBe(true)
      expect(explorationKind(intentRead)).toBeUndefined()

      const folds = foldToolItems([makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } })])
      expect(folds).toHaveLength(1)
      expect(folds[0].kind === 'explore' && folds[0].digest.total).toBe(1)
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
      const folds = foldToolItems(items)
      const elapsedMs = performance.now() - start

      const treeDigest = items.map(digestToolItem).reduce(mergeToolGroupDigest, EMPTY_TOOL_GROUP_DIGEST)

      expect(linearDigest).toEqual(treeDigest)
      expect(linearDigest.total).toBe(count)
      expect(linearDigest.searchCount).toBe(400)
      expect(linearDigest.readPaths.length).toBe(400) // indices % 5 !== 0 miss 1/5th of mod 500 = 400 unique paths
      expect(folds).toHaveLength(1)
      expect(folds[0].kind === 'explore' && folds[0].digest).toEqual(linearDigest)
      expect(elapsedMs).toBeLessThan(1000)
    })
  })
})

it('keeps live local exploration, web sources and late failures in source order', () => {
  const items = [
    makeToolItem('a', { arguments: { file_path: 'a.ts' } }),
    makeToolItem('b', { phase: 'running', arguments: { file_path: 'a.ts' } }),
    makeToolItem('c', { name: 'WebSearch' }),
    makeToolItem('d', { name: 'WebFetch' }),
    makeToolItem('e', { isError: true })
  ]
  const folds = foldToolItems(items)
  expect(folds.map((f) => f.key)).toEqual(['a', 'c', 'e'])
  expect(folds[0].kind === 'explore' && formatExploreFoldTitle(folds[0].digest, t)).toBe('Read 1 file')
  expect(folds[1].kind === 'explore' && formatExploreFoldTitle(folds[1].digest, t)).toBe('2 web lookups')
})
