import { describe, expect, it } from 'vitest'

import { CanonicalToolCallSchema, ToolApprovalPromptSchema } from '@cherrystudio/agent-runtime/tools'
import {
  normalizeStoredMessagePart,
  normalizeStoredMessageParts,
  normalizeStoredMessagePartsWithIds
} from '@main/utils/legacyPartNormalizer'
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

  it('converts PR #26669 data-external-content and multi-block data-agent-session-message parts while keeping IDs aligned', () => {
    const externalText = normalizeStoredMessagePart({
      type: 'data-external-content',
      data: {
        reasoning: false,
        messageId: 'ext-1',
        parentToolCallId: 'sub-1',
        content: { type: 'text', text: 'external body' }
      }
    } as unknown as CherryMessagePart)
    expect(externalText).toEqual({
      type: 'text',
      text: 'external body',
      state: 'done',
      providerMetadata: {
        cherry: { parentToolCallId: 'sub-1' },
        acp: { messageId: 'ext-1' }
      }
    })

    const externalReasoning = normalizeStoredMessagePart({
      type: 'data-external-content',
      data: {
        reasoning: true,
        content: { type: 'text', text: 'thinking step' }
      }
    } as unknown as CherryMessagePart)
    expect(externalReasoning).toEqual({
      type: 'reasoning',
      text: 'thinking step',
      state: 'done'
    })

    const externalImage = normalizeStoredMessagePart({
      type: 'data-external-content',
      data: {
        reasoning: false,
        content: { type: 'image', mimeType: 'image/png', data: 'AQID' }
      }
    } as unknown as CherryMessagePart)
    expect(externalImage).toEqual({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AQID'
    })

    const followingTool = {
      type: 'dynamic-tool' as const,
      toolCallId: 'tc-after',
      toolName: 'Read',
      state: 'output-available' as const,
      input: { file_path: '/repo/a.ts' },
      output: { $deferredToolResult: { topicId: 't1', messageId: 'm1', partId: 'p-tail', toolCallId: 'tc-after' } }
    } as unknown as CherryMessagePart

    const expanded = normalizeStoredMessagePartsWithIds(
      [
        {
          type: 'data-agent-session-message',
          data: {
            messageId: 'msg-multi',
            senderSessionId: 'child-1',
            senderTitle: 'Worker',
            parentToolCallId: 'spawn-1',
            content: [
              { type: 'text', text: 'See image:' },
              { type: 'image', mimeType: 'image/png', data: 'AQID' }
            ]
          }
        } as unknown as CherryMessagePart,
        followingTool
      ],
      ['p-multi', 'p-tail'],
      [0, 1]
    )

    expect(expanded.parts).toHaveLength(3)
    expect(expanded.parts[0]).toEqual({
      type: 'text',
      text: 'See image:',
      state: 'done',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'spawn-1',
          subagentMessage: {
            messageId: 'msg-multi',
            senderSessionId: 'child-1',
            senderTitle: 'Worker'
          }
        }
      }
    })
    expect(expanded.parts[1]).toEqual({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AQID',
      providerMetadata: {
        cherry: {
          parentToolCallId: 'spawn-1',
          subagentMessage: {
            messageId: 'msg-multi',
            senderSessionId: 'child-1',
            senderTitle: 'Worker'
          }
        }
      }
    })
    expect(expanded.partIds).toEqual(['p-multi', 'p-multi#1', 'p-tail'])
    expect(expanded.partPositions).toEqual([0, 0, 1])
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

  it('normalizes historical input.externalTool (PR #26669) and localAcpTool (v2.2.5–v2.2.6) envelopes', () => {
    const externalPart = {
      type: 'dynamic-tool' as const,
      toolCallId: 'tc-ext-26669',
      toolName: 'ACP: Run build',
      state: 'output-available' as const,
      input: {
        externalTool: {
          title: 'Run build',
          kind: 'custom_kind',
          status: 'completed',
          locations: [{ path: '/repo/package.json', line: 1 }],
          rawInput: { command: 'pnpm build' }
        }
      },
      output: 'ok'
    }
    const normalizedExternal = normalizeStoredMessagePart(externalPart) as {
      toolName: string
      input: Record<string, unknown>
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(normalizedExternal.toolName).toBe('Run build')
    expect(normalizedExternal.input).toEqual({ command: 'pnpm build' })
    expect(normalizedExternal.input).not.toHaveProperty('externalTool')
    expect(CanonicalToolCallSchema.parse(normalizedExternal.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject(
      {
        kind: 'generic',
        title: 'Run build',
        locations: [{ path: '/repo/package.json', line: 1 }]
      }
    )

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

  it('projects builtin_*, pi-agent, dsh-agent, claude-agent, and codex fileChange parts cleanly and is idempotent', () => {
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

    const dshTodo = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'tc-dsh',
      toolName: 'todo_write',
      state: 'output-available',
      input: { todos: [{ content: 'Verify', status: 'in_progress' }] },
      callProviderMetadata: { cherry: { transport: 'dsh-agent', tool: { type: 'builtin', name: 'todo_write' } } }
    } as unknown as CherryMessagePart) as { callProviderMetadata?: { cherry?: { canonicalTool?: unknown } } }
    expect(CanonicalToolCallSchema.parse(dshTodo.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'todo_write',
      todos: [{ content: 'Verify', status: 'in_progress' }]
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

describe('normalizeStoredMessagePart Cursor and Pi inference', () => {
  it('infers canonicalTool for historical Cursor UpdateTodos, CreatePlan, and Edit parts', () => {
    const todosPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'cur-todo',
      toolName: 'UpdateTodos',
      state: 'output-available',
      input: { todos: [{ content: 'Verify build', status: 'inProgress' }] },
      output: {}
    } as unknown as CherryMessagePart) as {
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(CanonicalToolCallSchema.parse(todosPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'todo_write',
      todos: [{ content: 'Verify build', status: 'in_progress' }]
    })

    const planPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'cur-plan',
      toolName: 'CreatePlan',
      state: 'output-available',
      input: { plan: '1. Audit\n2. Fix' },
      output: {}
    } as unknown as CherryMessagePart) as {
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(CanonicalToolCallSchema.parse(planPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'exit_plan_mode',
      plan: '1. Audit\n2. Fix'
    })

    const editPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'cur-edit',
      toolName: 'Edit',
      state: 'output-available',
      input: { path: '/repo/app.ts' },
      output: { diffString: '@@ -1 +1 @@\n-old\n+new' }
    } as unknown as CherryMessagePart) as {
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(CanonicalToolCallSchema.parse(editPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'edit',
      filePath: '/repo/app.ts',
      oldString: 'old',
      newString: 'new'
    })
  })

  it('infers pi:codemode for historical Pi codemode parts without cherry:meta shadowing', () => {
    const piPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'pi-cm',
      toolName: 'codemode',
      state: 'output-available',
      input: { code: 'return 42' },
      output: {},
      callProviderMetadata: { cherry: { transport: 'pi-agent' } }
    } as unknown as CherryMessagePart) as {
      callProviderMetadata?: { cherry?: { canonicalTool?: Record<string, unknown> } }
    }
    expect(CanonicalToolCallSchema.parse(piPart.callProviderMetadata?.cherry?.canonicalTool)).toMatchObject({
      kind: 'custom',
      customType: 'pi:codemode'
    })
  })

  it('ignores malformed historical Cursor UpdateTodos entries instead of crashing history normalization', () => {
    const dirtyTodoPart = normalizeStoredMessagePart({
      type: 'dynamic-tool',
      toolCallId: 'cur-dirty-todo',
      toolName: 'UpdateTodos',
      state: 'output-available',
      input: { todos: [null] },
      output: {}
    } as unknown as CherryMessagePart) as {
      callProviderMetadata?: { cherry?: { canonicalTool?: unknown } }
    }
    expect(dirtyTodoPart.callProviderMetadata?.cherry?.canonicalTool).toBeUndefined()
  })
})
