import { describe, expect, it } from 'vitest'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import {
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  PROVIDER_WEB_SEARCH_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME
} from '@shared/ai/builtinTools'

import type { ToolRenderItem } from '../../tools/toolResponse'
import {
  classifyToolActivity,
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
  mergeToolGroupDigest,
  type DigestTranslateFn
} from '../toolGroupDigest'

const t: DigestTranslateFn = (key, options) => {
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
    status?: ToolRenderItem['toolResponse']['status']
    isError?: boolean
    partState?: string
  } = {}
): ToolRenderItem {
  const name = overrides.name ?? 'Read'
  const status = overrides.status ?? 'done'
  return {
    id,
    part: overrides.partState
      ? ({
          type: `tool-${name}`,
          toolCallId: id,
          state: overrides.partState,
          input: overrides.arguments ?? {}
        } as unknown as ToolRenderItem['part'])
      : undefined,
    toolResponse: {
      id,
      toolCallId: id,
      tool: { id, name, type: 'builtin' },
      arguments: overrides.arguments ?? {},
      status,
      ...(overrides.canonicalTool ? { canonicalTool: overrides.canonicalTool } : {}),
      response: overrides.isError ? { isError: true } : status === 'done' ? {} : undefined
    }
  }
}

describe('toolGroupDigest', () => {
  describe('classifyToolActivity', () => {
    it('classifies canonical Tier 1, Tier 2, and Tier 3 tools into all 8 semantic buckets', () => {
      expect(
        classifyToolActivity(
          makeToolItem('1', {
            canonicalTool: { kind: 'write', filePath: 'src\\a.ts' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'edit', paths: ['src/a.ts'] })

      expect(
        classifyToolActivity(
          makeToolItem('2', {
            canonicalTool: { kind: 'shell', command: 'pnpm test' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'shell', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('3', {
            canonicalTool: { kind: 'read', filePath: 'src/b.ts' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'read', paths: ['src/b.ts'] })

      expect(
        classifyToolActivity(
          makeToolItem('4', {
            canonicalTool: { kind: 'grep', pattern: 'foo' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'search', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('5', {
            canonicalTool: { kind: 'web_fetch', url: 'https://example.com' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'web', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('6', {
            canonicalTool: { kind: 'subagent', description: 'Explore repo' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'subagent', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('7', {
            canonicalTool: { kind: 'skill', name: 'checks' }
          }).toolResponse
        )
      ).toEqual({ bucket: 'extension', paths: [] })

      expect(
        classifyToolActivity(
          makeToolItem('8', {
            canonicalTool: { kind: 'todo_write', todos: [] }
          }).toolResponse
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
          }).toolResponse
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
          }).toolResponse
        )
      ).toEqual({ bucket: 'search', paths: [] })
    })

    it('falls back cleanly for legacy and builtin tool names', () => {
      expect(
        classifyToolActivity(
          makeToolItem('l1', { name: READ_FILE_TOOL_NAME, arguments: { path: 'a.md' } }).toolResponse
        )
      ).toEqual({
        bucket: 'read',
        paths: ['a.md']
      })
      expect(classifyToolActivity(makeToolItem('l2', { name: KB_READ_TOOL_NAME }).toolResponse).bucket).toBe('read')
      expect(classifyToolActivity(makeToolItem('l3', { name: KB_LIST_TOOL_NAME }).toolResponse).bucket).toBe('search')
      expect(
        classifyToolActivity(makeToolItem('l4', { name: PROVIDER_WEB_SEARCH_TOOL_NAME }).toolResponse).bucket
      ).toBe('web')
      expect(classifyToolActivity(makeToolItem('l5', { name: WEB_FETCH_TOOL_NAME }).toolResponse).bucket).toBe('web')
      expect(classifyToolActivity(makeToolItem('l6', { name: 'Bash' }).toolResponse).bucket).toBe('shell')
      expect(classifyToolActivity(makeToolItem('l7', { name: 'NotebookEdit' }).toolResponse).bucket).toBe('edit')
      expect(classifyToolActivity(makeToolItem('l8', { name: 'ExitPlanMode' }).toolResponse).bucket).toBe('silent')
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
        makeToolItem('b2', { canonicalTool: { kind: 'edit', filePath: 'b.ts' }, status: 'error', isError: true }),
        makeToolItem('b3', { name: 'Bash', status: 'pending', partState: 'approval-requested' })
      ])
      const c = digestToolItems([
        makeToolItem('c1', { canonicalTool: { kind: 'grep', pattern: 'foo' } }),
        makeToolItem('c2', { name: 'Bash', status: 'invoking' })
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

    it('orders segments by semantic impact and keeps errors visible', () => {
      const digest = digestToolItems([
        makeToolItem('r1', { canonicalTool: { kind: 'read', filePath: 'a.ts' } }),
        makeToolItem('s1', { canonicalTool: { kind: 'shell', command: 'pnpm test' }, status: 'error', isError: true }),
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
        makeToolItem('r3', { canonicalTool: { kind: 'read', filePath: 'c.ts' }, status: 'error', isError: true }),
        makeToolItem('r4', { canonicalTool: { kind: 'read', filePath: 'd.ts' }, status: 'invoking' }),
        makeToolItem('i1', { name: 'Read', arguments: { intent: 'Inspect diff', file_path: '1.ts' } }),
        makeToolItem('i2', { name: 'Read', arguments: { intent: 'Inspect diff', file_path: '2.ts' } })
      ]

      const folds = foldToolItems(items, {
        getIntentTitle: (item) => getToolIntent(item.toolResponse.arguments)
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
  })
})
