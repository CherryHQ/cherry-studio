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
  it('defangs historical /command tokens with U+2060 while preserving POSIX paths, dotted paths, root dirs, and URLs', () => {
    const raw = [
      '/compact',
      'User asked to run /review, (/clear), and "/compact" on /Users/suyao/repo/app.ts',
      'Check /tmp, "/etc", `/home`, /workspace, and /var for leftover files',
      'Dotted paths /my.app/config.yaml, /v1.0/users, and /next.js/docs stay intact',
      'Binary is at /usr/bin/node and docs are at https://example.com/compact/guide',
      'Inline ratio a/b stays untouched'
    ].join('\n')

    const defanged = defangInlineSlashCommands(raw)
    expect(defanged).toContain('/\u2060compact')
    expect(defanged).toContain('/\u2060review,')
    expect(defanged).toContain('(/\u2060clear)')
    expect(defanged).toContain('"/\u2060compact"')
    expect(defanged).toContain('/Users/suyao/repo/app.ts')
    expect(defanged).toContain('/tmp')
    expect(defanged).toContain('"/etc"')
    expect(defanged).toContain('`/home`')
    expect(defanged).toContain('/workspace')
    expect(defanged).toContain('/var')
    expect(defanged).toContain('/my.app/config.yaml')
    expect(defanged).toContain('/v1.0/users')
    expect(defanged).toContain('/next.js/docs')
    expect(defanged).toContain('/usr/bin/node')
    expect(defanged).toContain('https://example.com/compact/guide')
    expect(defanged).toContain('a/b')
    expect(defanged).not.toContain('/\u2060Users')
    expect(defanged).not.toContain('/\u2060usr')
    expect(defanged).not.toContain('/\u2060tmp')
    expect(defanged).not.toContain('/\u2060etc')
    expect(defanged).not.toContain('/\u2060home')
    expect(defanged).not.toContain('/\u2060workspace')
    expect(defanged).not.toContain('/\u2060var')
    expect(defanged).not.toContain('/\u2060my')
    expect(defanged).not.toContain('/\u2060v1')
    expect(defanged).not.toContain('/\u2060next')
  })

  it('classifies maintenance vs prompt slash commands using supportedCommands and ignores paths, root dirs, or unrecognized slash chat', () => {
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/compact' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '  /CLEAR now' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/review src/app.ts' }])).toBe('prompt')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/status' }])).toBe('prompt')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/Users/suyao/file.ts please read' }])).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/tmp is almost full' }])).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/workspace has changes' }])).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: 'Regular prompt with /compact later' }])).toBe('none')

    // With supportedCommands (e.g. Local Codex advertising no /model command), unrecognized `/model`
    // stays an ordinary chat turn ('none') so cross-agent handoff is never discarded.
    const codexSupported = new Set(['review', 'status'])
    expect(
      classifyInlineSlashCommand([{ type: 'text', text: '/model gpt-5' }], { supportedCommands: codexSupported })
    ).toBe('none')
    expect(
      classifyInlineSlashCommand([{ type: 'text', text: '/compact' }], { supportedCommands: codexSupported })
    ).toBe('none')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/status' }], { supportedCommands: codexSupported })).toBe(
      'prompt'
    )
    expect(
      classifyInlineSlashCommand([{ type: 'text', text: '/compact' }], {
        supportedCommands: new Set(['compact', 'clear'])
      })
    ).toBe('maintenance')
    // On a one-shot full handoff (`allowCompactSuppress: false`), `/compact` stays at byte 0 with appended context.
    expect(
      classifyInlineSlashCommand([{ type: 'text', text: '/compact focus on tests' }], {
        supportedCommands: new Set(['compact', 'clear']),
        allowCompactSuppress: false
      })
    ).toBe('prompt')
  })

  it('suppresses inline handoff only on recognized /clear or delta /compact and preserves handoff on full /compact, unrecognized slash text, or prompt commands', () => {
    const historyContext: CherryMessagePart[] = [
      { type: 'text', text: 'Previous history:\n{"role":"user","parts":[{"type":"text","text":"/compact"}]}' },
      { type: 'file', url: 'file:///Users/suyao/img.png', mediaType: 'image/png', filename: 'img.png' }
    ]

    const maintenance = applyInlineHandoffGuard([{ type: 'text', text: '/compact' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear'])
    })
    expect(maintenance).toEqual({ context: undefined, placement: 'suppressed', suppressed: true, command: 'compact' })

    // On a brand-new pending full handoff (`allowCompactSuppress: false`), `/compact` appends defanged history
    // instead of suppressing it, while `/clear` still suppresses prior history.
    const fullCompact = applyInlineHandoffGuard([{ type: 'text', text: '/compact focus' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear']),
      allowCompactSuppress: false
    })
    expect(fullCompact.suppressed).toBe(false)
    expect(fullCompact.placement).toBe('append')
    expect(fullCompact.context).toHaveLength(2)

    const fullClear = applyInlineHandoffGuard([{ type: 'text', text: '/clear' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear']),
      allowCompactSuppress: false
    })
    expect(fullClear).toEqual({ context: undefined, placement: 'suppressed', suppressed: true, command: 'clear' })

    // Unrecognized /model on a runtime that does not advertise /model keeps full handoff prepended.
    const unrecognizedModel = applyInlineHandoffGuard([{ type: 'text', text: '/model explain this' }], historyContext, {
      supportedCommands: new Set(['review'])
    })
    expect(unrecognizedModel.suppressed).toBe(false)
    expect(unrecognizedModel.placement).toBe('prepend')
    expect(unrecognizedModel.context).toHaveLength(2)

    // Recognized non-reset ACP command (/status) keeps byte 0 and appends defanged context instead of dropping handoff.
    const acpStatus = applyInlineHandoffGuard([{ type: 'text', text: '/status' }], historyContext, {
      supportedCommands: new Set(['status'])
    })
    expect(acpStatus.suppressed).toBe(false)
    expect(acpStatus.placement).toBe('append')
    expect(acpStatus.context).toHaveLength(2)

    const promptCmd = applyInlineHandoffGuard([{ type: 'text', text: '/review src/index.ts' }], historyContext, {
      supportedCommands: new Set(['review'])
    })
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

  it('obeys explicit contextPlacement in withAgentContext, buildAgentUserContent, and buildLocalPromptContent', async () => {
    const promptMessage = makeMessage([{ type: 'text', text: '/review src/index.ts' }])
    const guarded = applyInlineHandoffGuard(promptMessage.data.parts, [
      { type: 'text', text: 'Previous history:\nRun /clear earlier on /usr/local/bin/node' },
      { type: 'file', url: 'file:///nonexistent/old-historical.png', mediaType: 'image/png', filename: 'old.png' }
    ])

    const merged = withAgentContext(promptMessage, guarded.context, 'append')
    expect(merged.data.parts?.[0]).toEqual({ type: 'text', text: '/review src/index.ts' })

    const content = buildAgentUserContent(promptMessage, guarded.context, 'append')
    expect(content.startsWith('/review src/index.ts\n')).toBe(true)
    expect(content).toContain('/\u2060clear')
    expect(content).toContain('/usr/local/bin/node')

    // buildLocalPromptContent still treats appended historical files as historical (missing file does not throw).
    const blocks = await buildLocalPromptContent(
      { message: promptMessage, context: guarded.context, contextPlacement: 'append' },
      { images: true, audio: false }
    )
    const textBlock = blocks.find((block) => block.type === 'text')
    expect(textBlock?.type === 'text' ? textBlock.text : '').toMatch(/^\/review src\/index\.ts\n/)

    // Explicit `prepend` overrides heuristic slash classification for unrecognized slash-shaped chat like `/model`.
    const unrecognizedMessage = makeMessage([{ type: 'text', text: '/model explain this' }])
    const prependedMerged = withAgentContext(unrecognizedMessage, guarded.context, 'prepend')
    expect(prependedMerged.data.parts?.[0]).toEqual(guarded.context![0])
    const prependedBlocks = await buildLocalPromptContent(
      { message: unrecognizedMessage, context: guarded.context, contextPlacement: 'prepend' },
      { images: true, audio: false }
    )
    const prependedText = prependedBlocks.find((block) => block.type === 'text')
    expect(prependedText?.type === 'text' ? prependedText.text : '').toMatch(/^Previous history:/)
    expect(prependedText?.type === 'text' ? prependedText.text : '').toContain('/model explain this')
  })
})
