import { describe, expect, it } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { findNextPendingPermissionRequest } from '../PermissionRequestComposer'

function makePart(overrides: Partial<Record<string, unknown>> = {}): CherryMessagePart {
  return {
    type: 'tool-Read',
    toolName: 'Read',
    toolCallId: 'call-1',
    state: 'approval-requested',
    input: { file_path: '/tmp/file.ts' },
    approval: { id: 'approval-1' },
    providerExecuted: true,
    callProviderMetadata: {
      'claude-code': {
        rawInput: { file_path: '/tmp/file.ts' },
        parentToolCallId: null
      }
    },
    ...overrides
  } as unknown as CherryMessagePart
}

describe('findNextPendingPermissionRequest', () => {
  // Catch metadata being dropped when approvals are projected from a background child.
  it.each(['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata'])(
    'retains authoritative command evidence from %s',
    (field) => {
      const commandPolicy = {
        cwd: '/work',
        revision: '1',
        reason: 'Risky command',
        rules: [{ ruleId: 'deletion', reasonCode: 'permanent-deletion', evidence: 'rm file' }]
      }
      const part = makePart({
        callProviderMetadata: { cherry: { parentToolCallId: 'task-1' } },
        [field]: { cherry: { commandPolicy, parentToolCallId: 'task-1' } }
      })
      const request = findNextPendingPermissionRequest({ child: [part] })
      expect(request?.commandPolicy).toEqual(commandPolicy)
      expect(request?.source?.toolCallId).toBe('task-1')
    }
  )

  // Catch a session without a workspace losing all policy evidence on its card.
  it('keeps command evidence when no working directory is known', () => {
    const commandPolicy = { revision: '1', reason: 'Risky command', rules: [] }
    const part = makePart({ callProviderMetadata: { cherry: { commandPolicy } } })
    expect(findNextPendingPermissionRequest({ live: [part] })?.commandPolicy).toEqual(commandPolicy)
  })

  it('ignores malformed display metadata without dropping the pending approval', () => {
    const result = findNextPendingPermissionRequest({
      live: [
        makePart({
          callProviderMetadata: {
            cherry: { commandPolicy: { cwd: 1, reason: 'untrusted', rules: [] } }
          }
        })
      ]
    })
    expect(result?.approvalId).toBe('approval-1')
    expect(result?.commandPolicy).toBeUndefined()
  })

  it('attributes a child approval to its own task across message boundaries', () => {
    const request = makePart({ callProviderMetadata: { cherry: { parentToolCallId: 'spawn-a' } } })
    const task = (toolUseId: string, title: string, isBackgrounded: boolean): CherryMessagePart => ({
      type: 'data-agent-task-event',
      data: { event: 'started', taskId: toolUseId, toolUseId, title, status: 'in_progress', isBackgrounded }
    })
    const result = findNextPendingPermissionRequest(
      { live: [request] },
      {
        history: [task('spawn-a', 'Review changes', true), task('spawn-b', 'Unrelated task', false)],
        live: [request]
      }
    )
    expect(result?.source).toEqual({ toolCallId: 'spawn-a', title: 'Review changes', isBackgrounded: true })
    expect(findNextPendingPermissionRequest({ live: [makePart()] })?.source).toBeUndefined()
  })

  it('returns pending permissions in FIFO order', () => {
    const partsByMessageId = {
      'message-1': [makePart()],
      'message-2': [
        makePart({ toolCallId: 'call-2', approval: { id: 'approval-2' } }),
        makePart({ toolCallId: 'call-3', approval: { id: 'approval-3' } })
      ]
    }
    const first = findNextPendingPermissionRequest(partsByMessageId)

    expect(first).toMatchObject({
      messageId: 'message-2',
      toolCallId: 'call-2',
      approvalId: 'approval-2',
      title: 'Read',
      toolCall: {
        identity: { displayName: 'Read', toolType: 'provider' },
        execution: { phase: 'awaiting-approval' },
        input: { file_path: '/tmp/file.ts' }
      }
    })
    expect(first?.match).toMatchObject({
      messageId: 'message-2',
      toolCallId: 'call-2',
      approvalId: 'approval-2',
      state: 'approval-requested'
    })

    expect(
      findNextPendingPermissionRequest({
        ...partsByMessageId,
        'message-2': [
          makePart({ toolCallId: 'call-2', approval: { id: 'approval-2' }, state: 'approval-responded' }),
          makePart({ toolCallId: 'call-3', approval: { id: 'approval-3' } })
        ]
      })
    ).toMatchObject({
      messageId: 'message-2',
      toolCallId: 'call-3',
      approvalId: 'approval-3'
    })
  })

  it('extracts a request title from descriptive tool input fields', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          input: {
            command: 'pnpm test',
            description: 'Run focused composer tests'
          }
        })
      ]
    })

    expect(result?.title).toBe('Run focused composer tests')
  })

  // Catch a shell approval that hides the call's purpose behind the bare tool name.
  it('uses the shell description as the request title for a canonical shell call', () => {
    const input = { command: 'pnpm test', description: '运行组合器测试' }
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          type: 'tool-Bash',
          toolName: 'Bash',
          input,
          callProviderMetadata: {
            cherry: {
              canonicalTool: { kind: 'shell', rawName: 'Bash', command: 'pnpm test', description: '运行组合器测试' }
            }
          }
        })
      ]
    })

    expect(result?.title).toBe('运行组合器测试')
  })

  it('falls back to the shell tool name when a canonical shell call has no description', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          type: 'tool-Bash',
          toolName: 'Bash',
          input: { command: 'pnpm test' },
          callProviderMetadata: {
            cherry: { canonicalTool: { kind: 'shell', rawName: 'Bash', command: 'pnpm test' } }
          }
        })
      ]
    })

    expect(result?.title).toBe('Bash')
  })

  it('shows the target path for Pi file-tool approvals', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [makePart({ input: { path: '/managed-skills/find-skills/SKILL.md' } })]
    })

    expect(result?.title).toBe('/managed-skills/find-skills/SKILL.md')
  })

  it('uses Claude Code MCP metadata for the tool preview', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          type: 'dynamic-tool',
          toolName: 'mcp__8171b5f3-c666-4ead-b2ab-bb9ac244af57__resolve-library-id',
          toolCallId: 'mcp-call-1',
          input: { query: 'composer' },
          approval: { id: 'mcp-approval-1' },
          callProviderMetadata: {
            cherry: {
              transport: 'claude-agent',
              toolName: 'mcp__8171b5f3-c666-4ead-b2ab-bb9ac244af57__resolve-library-id',
              tool: {
                type: 'mcp',
                serverId: '8171b5f3-c666-4ead-b2ab-bb9ac244af57',
                serverName: 'Context7',
                name: 'resolve-library-id',
                description: 'Resolve a package name into a Context7 library ID.'
              }
            },
            'claude-code': {
              rawInput: { query: 'composer' },
              parentToolCallId: null
            }
          }
        })
      ]
    })

    expect(result).toMatchObject({
      messageId: 'message-1',
      toolCallId: 'mcp-call-1',
      approvalId: 'mcp-approval-1',
      toolCall: {
        identity: {
          displayName: 'resolve-library-id',
          toolType: 'mcp',
          mcp: {
            toolName: 'resolve-library-id',
            description: 'Resolve a package name into a Context7 library ID.',
            serverId: '8171b5f3-c666-4ead-b2ab-bb9ac244af57',
            serverName: 'Context7'
          }
        },
        input: { query: 'composer' }
      }
    })
  })

  it('ignores AskUserQuestion, invalid, and already responded tool parts', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({ toolName: 'AskUserQuestion', type: 'tool-AskUserQuestion' }),
        makePart({ state: 'approval-responded' }),
        makePart({ approval: undefined }),
        makePart({ toolCallId: undefined }),
        { type: 'text', text: 'hello' }
      ]
    })

    expect(result).toBeNull()
  })

  // Catches a provider-executed dynamic tool whose approval never reaches a person: the part can
  // stay in `input-available` while `approval.id` is already set, which used to be skipped.
  it('treats an unresolved approval on a dynamic tool as pending', () => {
    const request = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          type: 'dynamic-tool',
          toolName: 'codemode',
          state: 'input-available',
          input: { code: 'return 1' },
          approval: { id: 'codemode-approval-1' },
          callProviderMetadata: undefined
        })
      ]
    })

    expect(request).toMatchObject({ approvalId: 'codemode-approval-1', toolCallId: 'call-1' })
    expect(request?.toolCall.identity.displayName).toBe('codemode')
  })

  // Catches a resolved decision re-prompting the same call.
  it('ignores a dynamic tool approval that is already resolved', () => {
    const result = findNextPendingPermissionRequest({
      'message-1': [
        makePart({
          type: 'dynamic-tool',
          toolName: 'codemode',
          state: 'input-available',
          input: { code: 'return 1' },
          approval: { id: 'codemode-approval-1', approved: true },
          callProviderMetadata: undefined
        })
      ]
    })

    expect(result).toBeNull()
  })
})
