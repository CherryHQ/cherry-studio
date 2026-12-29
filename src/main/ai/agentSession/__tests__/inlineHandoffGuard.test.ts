import { describe, expect, it } from 'vitest'

import { buildAgentUserContent, withAgentContext } from '@main/ai/runtime/agentUserContent'
import { buildLocalPromptContent } from '@main/ai/runtime/localContent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

import {
  applyInlineHandoffGuard,
  classifyInlineSlashCommand,
  defangInlineSlashCommands,
  sanitizeInlineHandoffParts
} from '../inlineHandoffGuard'

function makeMessage(parts: CherryMessagePart[]): AgentSessionMessageEntity {
  return {
    id: 'msg-1',
    sessionId: 'session-1',
    parentId: null,
    role: 'user',
    status: 'success',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    data: { parts }
  } as unknown as AgentSessionMessageEntity
}

describe('inlineHandoffGuard (AC5)', () => {
  it('defangs historical /command tokens with U+2060 while preserving POSIX paths, root dirs, and URLs', () => {
    const raw = [
      '/compact',
      'User asked to run /review and /clear on /Users/suyao/repo/app.ts',
      'Check /tmp, "/etc", `/home`, and /var for leftover files',
      'Binary is at /usr/bin/node and docs are at https://example.com/compact/guide',
      'Inline ratio a/b stays untouched'
    ].join('\n')

    const defanged = defangInlineSlashCommands(raw)
    expect(defanged).toContain('/\u2060compact')
    expect(defanged).toContain('/\u2060review')
    expect(defanged).toContain('/\u2060clear')
    expect(defanged).toContain('/Users/suyao/repo/app.ts')
    expect(defanged).toContain('/tmp')
    expect(defanged).toContain('"/etc"')
    expect(defanged).toContain('`/home`')
    expect(defanged).toContain('/var')
    expect(defanged).toContain('/usr/bin/node')
    expect(defanged).toContain('https://example.com/compact/guide')
    expect(defanged).toContain('a/b')
    expect(defanged).not.toContain('/\u2060Users')
    expect(defanged).not.toContain('/\u2060usr')
    expect(defanged).not.toContain('/\u2060tmp')
    expect(defanged).not.toContain('/\u2060etc')
    expect(defanged).not.toContain('/\u2060home')
    expect(defanged).not.toContain('/\u2060var')
  })

  it('classifies maintenance vs prompt slash commands and ignores paths, root dirs, or normal prose', () => {
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/compact' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '  /CLEAR now' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/cost' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/review src/app.ts' }])).toBe('prompt')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/Users/suyao/file.ts please read' }])).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/tmp is almost full' }])).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: 'Regular prompt with /compact later' }])).toBe('none')
  })

  it('suppresses inline handoff on maintenance commands and appends defanged context after prompt slash commands', () => {
    const historyContext: CherryMessagePart[] = [
      { type: 'text', text: 'Previous history:\n{"role":"user","parts":[{"type":"text","text":"/compact"}]}' },
      { type: 'file', url: 'file:///Users/suyao/img.png', mediaType: 'image/png', filename: 'img.png' }
    ]

    const maintenance = applyInlineHandoffGuard([{ type: 'text', text: '/compact' }], historyContext)
    expect(maintenance).toEqual({ context: undefined, placement: 'suppressed', suppressed: true })

    const promptCmd = applyInlineHandoffGuard([{ type: 'text', text: '/review src/index.ts' }], historyContext)
    expect(promptCmd.suppressed).toBe(false)
    expect(promptCmd.placement).toBe('append')
    expect(promptCmd.context).toHaveLength(2)
    expect((promptCmd.context![0] as { text: string }).text).toContain('/\u2060compact')
    // File part URL is never altered by slash-command defanging.
    expect(promptCmd.context![1]).toEqual(historyContext[1])

    const normal = applyInlineHandoffGuard([{ type: 'text', text: 'Continue work' }], historyContext)
    expect(normal.suppressed).toBe(false)
    expect(normal.placement).toBe('prepend')
    expect((normal.context![0] as { text: string }).text).toContain('/\u2060compact')

    // sanitizeInlineHandoffParts leaves file parts untouched.
    expect(sanitizeInlineHandoffParts(historyContext)[1]).toEqual(historyContext[1])
  })

  it('keeps prompt slash commands at byte 0 in withAgentContext, buildAgentUserContent, and buildLocalPromptContent', async () => {
    const promptMessage = makeMessage([{ type: 'text', text: '/review src/index.ts' }])
    const guarded = applyInlineHandoffGuard(promptMessage.data.parts, [
      { type: 'text', text: 'Previous history:\nRun /clear earlier on /usr/local/bin/node' },
      { type: 'file', url: 'file:///nonexistent/old-historical.png', mediaType: 'image/png', filename: 'old.png' }
    ])

    const merged = withAgentContext(promptMessage, guarded.context)
    expect(merged.data.parts?.[0]).toEqual({ type: 'text', text: '/review src/index.ts' })

    const content = buildAgentUserContent(promptMessage, guarded.context)
    expect(content.startsWith('/review src/index.ts\n')).toBe(true)
    expect(content).toContain('/\u2060clear')
    expect(content).toContain('/usr/local/bin/node')

    // buildLocalPromptContent still treats appended historical files as historical (missing file does not throw).
    const blocks = await buildLocalPromptContent(
      { message: promptMessage, context: guarded.context },
      { images: true, audio: false }
    )
    const textBlock = blocks.find((block) => block.type === 'text')
    expect(textBlock?.type === 'text' ? textBlock.text : '').toMatch(/^\/review src\/index\.ts\n/)
  })
})
