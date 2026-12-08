import { describe, expect, it } from 'vitest'

import { CanonicalToolCallSchema, ToolApprovalPromptSchema } from '@cherrystudio/agent-runtime/tools'
import { normalizeStoredMessagePart, normalizeStoredMessageParts } from '@shared/ai/legacyPartNormalizer'
import { updatedPartValue } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

describe('normalizeStoredMessagePart', () => {
  it('converts historical data-acp-content and data-acp-session-message parts into standard parts', () => {
    const content = normalizeStoredMessagePart({
      type: 'data-acp-content',
      id: 'c1',
      data: { kind: 'text', text: 'hello' }
    } as unknown as CherryMessagePart)
    expect(content).toEqual({
      type: 'text',
      text: 'hello',
      state: 'done'
    })

    const sessionMsg = normalizeStoredMessagePart({
      type: 'data-acp-session-message',
      id: 's1',
      data: { sessionId: 'sess-1', role: 'assistant', text: 'hi' }
    } as unknown as CherryMessagePart)
    expect(sessionMsg).toEqual({
      type: 'text',
      text: 'hi',
      state: 'done',
      providerMetadata: {
        cherry: {
          subagentMessage: {
            messageId: 's1',
            senderSessionId: 'sess-1'
          }
        }
      }
    })
  })

  it('extracts localPermissionOptions from input into callProviderMetadata.cherry.approval', () => {
    const part = {
      type: 'dynamic-tool' as const,
      toolCallId: 'tc-1',
      toolName: 'Bash',
      state: 'approval-requested' as const,
      approval: { id: 'ap-1' },
      input: {
        command: 'git status',
        localPermissionOptions: [
          { optionId: 'allow-once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
          { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
        ]
      }
    }

    const normalized = normalizeStoredMessagePart(part)
    expect((normalized as { input: Record<string, unknown> }).input).toEqual({ command: 'git status' })

    const cherry = (normalized as { callProviderMetadata?: { cherry?: Record<string, unknown> } }).callProviderMetadata
      ?.cherry
    expect(ToolApprovalPromptSchema.parse(cherry?.approval)).toEqual({
      options: [
        { optionId: 'allow-once', decision: 'accept', label: 'allow_once', name: 'Allow once' },
        { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
      ]
    })
    expect(CanonicalToolCallSchema.parse(cherry?.canonicalTool)).toMatchObject({
      kind: 'shell',
      command: 'git status'
    })
  })

  it('normalizes historical v2.2.5–v2.2.6 localAcpTool envelopes including AskUserQuestion', () => {
    const askPart = {
      type: 'dynamic-tool' as const,
      toolCallId: 'tc-ask',
      toolName: 'ACP: Tool',
      state: 'output-available' as const,
      input: {
        localAcpTool: {
          title: 'Ask User Question',
          name: 'AskUserQuestion',
          kind: 'other',
          status: 'completed',
          rawInput: {
            questions: [
              {
                id: 'q1',
                header: 'Mode',
                question: 'Which mode?',
                options: [{ label: 'Fast' }, { label: 'Thorough' }]
              }
            ]
          },
          rawOutput: { answers: { q1: 'Fast' } }
        }
      },
      output: undefined
    }

    const normalizedAsk = normalizeStoredMessagePart(askPart) as {
      toolName: string
      input: Record<string, unknown>
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(normalizedAsk.toolName).toBe('AskUserQuestion')
    expect(normalizedAsk.input).toMatchObject({
      answers: { q1: 'Fast' },
      questions: [{ id: 'q1', header: 'Mode', question: 'Which mode?' }]
    })
    expect(CanonicalToolCallSchema.parse(normalizedAsk.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'ask_user_question',
      answers: { q1: 'Fast' }
    })

    const localAcpExecPart = {
      type: 'dynamic-tool' as const,
      toolCallId: 'tc-ext',
      toolName: 'ACP: Run tests',
      state: 'output-available' as const,
      input: {
        localAcpTool: {
          title: 'Run tests',
          kind: 'execute',
          status: 'completed',
          content: [{ type: 'terminal', terminalId: 't1' }],
          rawInput: { command: 'pnpm test' },
          terminals: { t1: 'all passed\n' },
          terminalDetails: { t1: { truncated: false, exitCode: 0 } }
        }
      },
      output: undefined
    }
    const normalizedExec = normalizeStoredMessagePart(localAcpExecPart) as {
      toolName: string
      input: unknown
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(normalizedExec.toolName).toBe('Run tests')
    expect(normalizedExec.input).toEqual({ command: 'pnpm test' })
    expect(CanonicalToolCallSchema.parse(normalizedExec.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'shell',
      command: 'pnpm test',
      terminal: { id: 't1', output: 'all passed\n', exitCode: 0 }
    })
  })

  it('normalizes historical ACP: Terminal and ACP: Write parts', () => {
    const termPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-t',
      toolName: 'ACP: Terminal',
      state: 'input-available',
      input: { command: 'ls -la', cwd: '/tmp', env: [{ name: 'FOO', value: 'bar' }] }
    } as unknown as CherryMessagePart) as {
      toolName: string
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(termPart.toolName).toBe('Terminal')
    expect(CanonicalToolCallSchema.parse(termPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'shell',
      command: 'ls -la'
    })

    const writePart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-w',
      toolName: 'ACP: Write',
      state: 'output-available',
      input: { path: '/repo/a.ts', content: 'export const x = 1\n' },
      output: { ok: true }
    } as unknown as CherryMessagePart) as {
      toolName: string
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(writePart.toolName).toBe('Write')
    expect(CanonicalToolCallSchema.parse(writePart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'write',
      filePath: '/repo/a.ts',
      content: 'export const x = 1\n'
    })
  })

  it('projects builtin_*, pi-agent, claude-agent, and codex fileChange parts cleanly and is idempotent', () => {
    const builtinPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-bi',
      toolName: 'builtin_web_search',
      state: 'output-available',
      input: { query: 'cherry studio' },
      output: [{ title: 'Cherry' }]
    } as unknown as CherryMessagePart) as { callProviderMetadata?: { cherry?: { canonicalTool?: unknown } } }
    expect(CanonicalToolCallSchema.parse(builtinPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'web_search',
      query: 'cherry studio'
    })

    const piPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-pi',
      toolName: 'bash',
      state: 'output-available',
      input: { command: 'pwd' },
      output: '/repo',
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    } as unknown as CherryMessagePart) as {
      toolName: string
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(piPart.toolName).toBe('bash')
    expect(CanonicalToolCallSchema.parse(piPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'shell',
      command: 'pwd'
    })

    const codexPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-cx',
      toolName: 'fileChange',
      state: 'output-available',
      input: { changes: [{ path: '/repo/x.ts', diff: '+hello' }] },
      output: undefined
    } as unknown as CherryMessagePart) as { callProviderMetadata?: { cherry?: { canonicalTool?: unknown } } }
    expect(CanonicalToolCallSchema.parse(codexPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'edit',
      filePath: '/repo/x.ts'
    })

    const legacyKbPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-kb-old',
      toolName: 'knowledge_search',
      state: 'output-available',
      input: { query: 'auth flow' },
      output: []
    } as unknown as CherryMessagePart) as { callProviderMetadata?: { cherry?: { canonicalTool?: unknown } } }
    expect(CanonicalToolCallSchema.parse(legacyKbPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'custom',
      customType: 'cherry:kb_search',
      fallback: { title: 'auth flow' }
    })

    // Idempotent second pass returns same reference
    const second = normalizeStoredMessageParts([builtinPart as unknown as CherryMessagePart])
    expect(second[0]).toBe(builtinPart)
  })

  it('never copies deferred or inline part.output into canonicalTool.output', () => {
    const deferredRef = {
      $deferredToolResult: {
        topicId: 'agent-session:sess-1',
        messageId: 'msg-1',
        partId: 'part-1',
        toolCallId: 'tc-deferred'
      }
    }
    const deferredPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-deferred',
      toolName: 'Read',
      state: 'output-available',
      input: { file_path: '/repo/large.txt' },
      output: deferredRef
    } as unknown as CherryMessagePart) as {
      output: unknown
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(deferredPart.output).toEqual(deferredRef)
    expect(deferredPart.callProviderMetadata?.cherry?.canonicalTool).toMatchObject({
      kind: 'read',
      filePath: '/repo/large.txt'
    })
    expect(deferredPart.callProviderMetadata?.cherry?.canonicalTool).not.toHaveProperty('output')

    const largeText = 'x'.repeat(40_000)
    const oversizedPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-large',
      toolName: 'Read',
      state: 'output-available',
      input: { file_path: '/repo/big.txt' },
      output: { content: largeText }
    } as unknown as CherryMessagePart) as {
      output: unknown
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(oversizedPart.output).toEqual({ content: largeText })
    expect(oversizedPart.callProviderMetadata?.cherry?.canonicalTool).not.toHaveProperty('output')
  })
})

describe('updatedPartValue part-tool-terminal', () => {
  it('patches canonicalTool terminal state via patchCanonicalTerminalDelta', () => {
    const before = {
      type: 'dynamic-tool' as const,
      toolCallId: 'call-1',
      toolName: 'Bash',
      state: 'input-available' as const,
      input: { command: 'pnpm test' },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'shell' as const,
            command: 'pnpm test',
            terminal: { id: 'term-1', output: 'abc' }
          }
        }
      }
    }

    const after = updatedPartValue(before, {
      partId: 'part-1',
      type: 'part-tool-terminal',
      delta: {
        toolCallId: 'call-1',
        terminalId: 'term-1',
        drop: 1,
        append: 'def',
        truncated: false
      }
    }) as typeof before | undefined

    expect(after?.callProviderMetadata.cherry.canonicalTool).toEqual({
      kind: 'shell',
      command: 'pnpm test',
      terminal: { id: 'term-1', output: 'bcdef', truncated: false }
    })
  })
})
