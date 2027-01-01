import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { CodexSession, listCodexBuiltinCommands } from '@cherrystudio/agent-runtime-codex'
import { connectCodexAppServer, type CodexClientHandlers } from '@cherrystudio/agent-runtime-codex/app-server-client'
import { buildAgentUserContent, withAgentContext } from '@main/ai/runtime/agentUserContent'
import { buildLocalPromptContent, localContent } from '@main/ai/runtime/localContent'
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

function createCodexTestPeer() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })[Symbol.asyncIterator]()
  async function read(): Promise<Record<string, unknown>> {
    const { value, done } = await lines.next()
    if (done) throw new Error('Codex client closed before writing frame')
    return JSON.parse(value) as Record<string, unknown>
  }
  function send(message: object) {
    stdout.write(JSON.stringify(message) + '\n')
  }
  let wire: ReturnType<typeof connectCodexAppServer> | undefined
  function connect(handlers?: CodexClientHandlers) {
    wire = connectCodexAppServer(stdin, stdout, { name: 'test', title: null, version: '1' }, handlers)
    return { ready: wire.ready, close: async () => close() }
  }
  async function handshake() {
    const init = await read()
    expect(init.method).toBe('initialize')
    send({ id: init.id, result: { userAgent: 'codex-test-server' } })
    expect(await read()).toEqual({ method: 'initialized' })
  }
  function close() {
    wire?.close()
    stdin.end()
    stdout.end()
  }
  return { connect, handshake, read, send, close }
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

  it('preserves /private and arbitrary single-segment absolute paths while defanging known and runtime-declared commands', () => {
    const raw = [
      'Working directory is /private, "/private", `/private`, (/private)',
      'Other single-segment dirs: /data, "/data", `/scratch`, /build, /app, /work',
      'Existing root dirs: /tmp, /etc, /home, /workspace, /var',
      'Multi-segment and dotted: /Users/dev/project, /usr/bin/node, /my.app/config.yaml',
      'URL: https://example.com/compact/guide',
      'Windows: C:\\Users\\dev\\private',
      'plain text without slashes',
      'Commands: /compact, /clear, /review, "/compact", `/review`'
    ].join('\n')

    const defanged = defangInlineSlashCommands(raw)
    expect(defanged).toContain('/private, "/private", `/private`, (/private)')
    expect(defanged).toContain('/data, "/data", `/scratch`, /build, /app, /work')
    expect(defanged).toContain('/tmp, /etc, /home, /workspace, /var')
    expect(defanged).toContain('/Users/dev/project, /usr/bin/node, /my.app/config.yaml')
    expect(defanged).toContain('https://example.com/compact/guide')
    expect(defanged).toContain('C:\\Users\\dev\\private')
    expect(defanged).toContain('plain text without slashes')
    expect(defanged).toContain('/\u2060compact')
    expect(defanged).toContain('/\u2060clear')
    expect(defanged).toContain('/\u2060review')
    expect(defanged).toContain('"/\u2060compact"')
    expect(defanged).toContain('`/\u2060review`')
    expect(defanged).not.toContain('/\u2060private')
    expect(defanged).not.toContain('/\u2060data')
    expect(defanged).not.toContain('/\u2060scratch')
    expect(defanged).not.toContain('/\u2060build')
    expect(defanged).not.toContain('/\u2060app')
    expect(defanged).not.toContain('/\u2060work')
    expect(defanged).not.toContain('/\u2060tmp')

    const withDeclared = defangInlineSlashCommands(
      'Run /custom-cmd on /private, /tmp, /data; also /compact and /review',
      new Set(['custom-cmd', 'private', 'tmp'])
    )
    expect(withDeclared).toContain('/\u2060custom-cmd')
    expect(withDeclared).toContain('/private')
    expect(withDeclared).toContain('/tmp')
    expect(withDeclared).toContain('/data')
    expect(withDeclared).toContain('/\u2060compact')
    expect(withDeclared).toContain('/\u2060review')
    expect(withDeclared).not.toContain('/\u2060private')
    expect(withDeclared).not.toContain('/\u2060tmp')
    expect(withDeclared).not.toContain('/\u2060data')

    const historyWithFile: CherryMessagePart[] = [
      {
        type: 'text',
        text: 'History:\n{"role":"user","parts":[{"type":"text","text":"cwd=/private /data /tmp /compact /review /custom-cmd"}]}'
      },
      { type: 'file', url: 'file:///private/tmp/a.txt', mediaType: 'text/plain', filename: 'a.txt' }
    ]
    const sanitizedWithDeclared = sanitizeInlineHandoffParts(historyWithFile, new Set(['custom-cmd']))
    const sanitizedText = (sanitizedWithDeclared[0] as { text: string }).text
    expect(sanitizedText).toContain('/private')
    expect(sanitizedText).toContain('/data')
    expect(sanitizedText).toContain('/tmp')
    expect(sanitizedText).not.toContain('/\u2060private')
    expect(sanitizedText).not.toContain('/\u2060data')
    expect(sanitizedText).not.toContain('/\u2060tmp')
    expect(sanitizedText).toContain('/\u2060compact')
    expect(sanitizedText).toContain('/\u2060review')
    expect(sanitizedText).toContain('/\u2060custom-cmd')
    expect(sanitizedWithDeclared[1]).toEqual(historyWithFile[1])

    const pathsOnlyPart: CherryMessagePart = { type: 'text', text: 'Use /private and /data' }
    expect(sanitizeInlineHandoffParts([pathsOnlyPart])[0]).toBe(pathsOnlyPart)

    const coldLocalContext: CherryMessagePart[] = [
      {
        type: 'text',
        text: 'Previous history:\n{"role":"user","parts":[{"type":"text","text":"Use /private and /data after /compact and /review"}]}'
      }
    ]
    const coldGuarded = applyInlineHandoffGuard(
      [{ type: 'text', text: 'Read files in the working directory mentioned earlier' }],
      coldLocalContext,
      { supportedCommands: new Set() }
    )
    expect(coldGuarded.suppressed).toBe(false)
    expect(coldGuarded.placement).toBe('prepend')
    const coldText = (coldGuarded.context![0] as { text: string }).text
    expect(coldText).toContain('/private')
    expect(coldText).toContain('/data')
    expect(coldText).not.toContain('/\u2060private')
    expect(coldText).not.toContain('/\u2060data')
    expect(coldText).toContain('/\u2060compact')
    expect(coldText).toContain('/\u2060review')

    const declaredGuarded = applyInlineHandoffGuard(
      [{ type: 'text', text: 'Continue' }],
      [{ type: 'text', text: 'Run /custom-cmd on /private and /data' }],
      { supportedCommands: new Set(['custom-cmd']) }
    )
    const declaredText = (declaredGuarded.context![0] as { text: string }).text
    expect(declaredText).toContain('/\u2060custom-cmd')
    expect(declaredText).toContain('/private')
    expect(declaredText).toContain('/data')
    expect(declaredText).not.toContain('/\u2060private')
    expect(declaredText).not.toContain('/\u2060data')

    expect(classifyInlineSlashCommand([{ type: 'text', text: '/private is the working directory' }])).toBe('none')
  })

  it('classifies maintenance vs prompt slash commands using supportedCommands, arguments, and attachments', () => {
    expect(classifyInlineSlashCommand([{ type: 'text', text: '/compact' }])).toBe('maintenance')
    expect(classifyInlineSlashCommand([{ type: 'text', text: '  /CLEAR  ' }])).toBe('maintenance')
    // `/clear` with arguments or file attachments is NOT a bare context reset (falls through on Codex).
    expect(classifyInlineSlashCommand([{ type: 'text', text: '  /CLEAR now' }])).toBe('none')
    expect(
      classifyInlineSlashCommand([
        { type: 'text', text: '/clear' },
        { type: 'file', url: 'file:///tmp/notes.txt', mediaType: 'text/plain', filename: 'notes.txt' }
      ])
    ).toBe('none')
    expect(
      classifyInlineSlashCommand([
        { type: 'text', text: '/compact' },
        { type: 'file', url: 'file:///tmp/notes.txt', mediaType: 'text/plain', filename: 'notes.txt' }
      ])
    ).toBe('none')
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
    // On a one-shot full handoff (`allowCompactSuppress: false`), `/compact` prepends full history so
    // drivers whose native `/compact` discards arguments (e.g. Codex) never swallow the handoff.
    expect(
      classifyInlineSlashCommand([{ type: 'text', text: '/compact focus on tests' }], {
        supportedCommands: new Set(['compact', 'clear']),
        allowCompactSuppress: false
      })
    ).toBe('none')
  })

  it('suppresses inline handoff only on bare /clear or attachment-free delta /compact and preserves full handoffs, attachments, and prompt commands', () => {
    const historyContext: CherryMessagePart[] = [
      { type: 'text', text: 'Previous history:\n{"role":"user","parts":[{"type":"text","text":"/compact"}]}' },
      { type: 'file', url: 'file:///Users/suyao/img.png', mediaType: 'image/png', filename: 'img.png' }
    ]

    const maintenance = applyInlineHandoffGuard([{ type: 'text', text: '/compact' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear'])
    })
    expect(maintenance).toEqual({ context: undefined, placement: 'suppressed', suppressed: true, command: 'compact' })

    // On a brand-new pending full handoff (`allowCompactSuppress: false`), `/compact` prepends defanged history
    // so Codex/ACP/Claude never discard it as ignored `/compact` args, while bare `/clear` still suppresses history.
    const fullCompact = applyInlineHandoffGuard([{ type: 'text', text: '/compact focus' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear']),
      allowCompactSuppress: false
    })
    expect(fullCompact.suppressed).toBe(false)
    expect(fullCompact.placement).toBe('prepend')
    expect(fullCompact.context).toHaveLength(2)

    const fullClear = applyInlineHandoffGuard([{ type: 'text', text: '/clear' }], historyContext, {
      supportedCommands: new Set(['compact', 'clear']),
      allowCompactSuppress: false
    })
    expect(fullClear).toEqual({ context: undefined, placement: 'suppressed', suppressed: true, command: 'clear' })

    // Attachment-bearing `/compact` and `/clear` always prepend defanged history so neither history nor file is lost.
    const attachedClear = applyInlineHandoffGuard(
      [
        { type: 'text', text: '/clear' },
        { type: 'file', url: 'file:///tmp/spec.txt', mediaType: 'text/plain', filename: 'spec.txt' }
      ],
      historyContext,
      { supportedCommands: new Set(['compact', 'clear']), allowCompactSuppress: true }
    )
    expect(attachedClear.suppressed).toBe(false)
    expect(attachedClear.placement).toBe('prepend')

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

  it('delivers full handoff history and file attachment through the real CodexSession dispatcher for /compact and /clear with attachments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-handoff-guard-'))
    const attachmentPath = join(dir, 'design-notes.txt')
    writeFileSync(attachmentPath, 'Important design notes for Codex handoff.')

    const peer = createCodexTestPeer()
    const codexSupported = new Set(
      listCodexBuiltinCommands().flatMap((cmd) => [
        cmd.name.toLowerCase(),
        ...(cmd.aliases ?? []).map((alias) => alias.toLowerCase())
      ])
    )
    const historyContext: CherryMessagePart[] = [
      {
        type: 'text',
        text: 'Previous conversation history:\n{"role":"user","parts":[{"type":"text","text":"MIGRATE_TOKEN_123"}]}'
      }
    ]

    try {
      const opened = CodexSession.open(
        { cwd: dir, headless: false, signal: new AbortController().signal },
        {
          connect: (_args, handlers) => peer.connect(handlers),
          approve: async () => ({ approved: false }),
          emit: () => {}
        }
      )
      await peer.handshake()
      const models = await peer.read()
      peer.send({ id: models.id, result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] } })
      const thread = await peer.read()
      peer.send({ id: thread.id, result: { thread: { id: 'codex-thread-1' }, model: 'gpt-5-codex' } })
      const session = await opened

      // 1. Fresh full handoff with `/compact` + regular non-image file attachment must reach Codex `turn/start`
      // with BOTH prior conversation history and attachment manifest (never swallowed by Codex's arg-ignoring `/compact`).
      const compactMsg = makeMessage([
        { type: 'text', text: '/compact' },
        { type: 'file', url: pathToFileURL(attachmentPath).href, mediaType: 'text/plain', filename: 'design-notes.txt' }
      ])
      const compactGuard = applyInlineHandoffGuard(compactMsg.data.parts, historyContext, {
        supportedCommands: codexSupported,
        allowCompactSuppress: false
      })
      expect(compactGuard.suppressed).toBe(false)
      expect(compactGuard.placement).toBe('prepend')
      const compactBlocks = await localContent(
        { message: compactMsg, context: compactGuard.context, contextPlacement: 'prepend' },
        false
      )
      const compactSent = session.send(compactBlocks)
      const compactRpc = await peer.read()
      expect(compactRpc.method).toBe('turn/start')
      const compactParams = compactRpc.params as { input: Array<{ type: string; text?: string }> }
      const compactWireText = compactParams.input.map((item) => item.text ?? '').join('\n')
      expect(compactWireText).toContain('MIGRATE_TOKEN_123')
      expect(compactWireText).toContain(attachmentPath)
      peer.send({ id: compactRpc.id, result: { turn: { id: 'turn-compact-1' } } })
      await compactSent
      peer.send({
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-compact-1', status: 'completed' } }
      })

      // 2. Handoff with `/clear` + file attachment must NOT suppress history because Codex's arg-free `/clear`
      // falls through to ordinary `turn/start` when attachment manifests are present.
      const clearMsg = makeMessage([
        { type: 'text', text: '/clear' },
        { type: 'file', url: pathToFileURL(attachmentPath).href, mediaType: 'text/plain', filename: 'design-notes.txt' }
      ])
      const clearGuard = applyInlineHandoffGuard(clearMsg.data.parts, historyContext, {
        supportedCommands: codexSupported,
        allowCompactSuppress: true
      })
      expect(clearGuard.suppressed).toBe(false)
      expect(clearGuard.placement).toBe('prepend')
      const clearBlocks = await localContent(
        { message: clearMsg, context: clearGuard.context, contextPlacement: 'prepend' },
        false
      )
      const clearSent = session.send(clearBlocks)
      const clearRpc = await peer.read()
      expect(clearRpc.method).toBe('turn/start')
      const clearParams = clearRpc.params as { input: Array<{ type: string; text?: string }> }
      const clearWireText = clearParams.input.map((item) => item.text ?? '').join('\n')
      expect(clearWireText).toContain('MIGRATE_TOKEN_123')
      expect(clearWireText).toContain(attachmentPath)
      peer.send({ id: clearRpc.id, result: { turn: { id: 'turn-clear-1' } } })
      await clearSent
    } finally {
      peer.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
