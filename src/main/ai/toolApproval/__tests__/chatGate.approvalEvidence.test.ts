import type { Tool, ToolExecutionOptions, UIMessage } from 'ai'
import { describe, expect, it, vi } from 'vitest'

// PR #31408 review finding 4: an automatic (auto-approve / bypass) execution of kb_manage must not
// claim a `human:owner` verification record. The evidence lives where chatGate proves it — a
// consumed user approval response for this exact call — and `hasHumanApproval` exposes it to the
// tool's execute. These tests pin both sides of that line.

const { sessionToolAccessMock } = vi.hoisted(() => ({ sessionToolAccessMock: vi.fn() }))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('../mcpAccess', () => ({
  externalToolAccess: vi.fn(() => ({ enabled: true, approval: 'prompt' })),
  liveExternalToolAccess: vi.fn(() => ({ enabled: true, approval: 'prompt' })),
  unavailableMcpTool: { enabled: false, approval: 'prompt' },
  sessionToolAccess: sessionToolAccessMock
}))

const { bindBuiltinChatTool, bindChatApprovals, hasHumanApproval } = await import('../chatGate')

const INPUT = { action: 'add', baseId: 'kb-1' }

function access(approval: 'prompt' | 'auto') {
  return { enabled: true, approval, readOnly: false, alwaysAsk: false, interactiveOnly: false }
}

// The persisted continuation shape: an assistant message carrying the approval-responded part is
// bound by `bindChatApprovals`; execution then sees the request/response pair as the message tail.
function bindApprovedHistory(context: object) {
  bindChatApprovals(context, [
    {
      role: 'assistant',
      parts: [
        {
          type: 'tool-kb_manage',
          toolCallId: 'call-1',
          state: 'approval-responded',
          approval: { id: 'appr-1', approved: true },
          providerExecuted: false,
          input: INPUT
        }
      ]
    }
  ] as unknown as UIMessage[])
}

function executeOptions(context: object): ToolExecutionOptions {
  return {
    toolCallId: 'call-1',
    experimental_context: context,
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'kb_manage', input: INPUT, providerExecuted: false },
          { type: 'tool-approval-request', toolCallId: 'call-1', approvalId: 'appr-1' }
        ]
      },
      {
        role: 'tool',
        content: [{ type: 'tool-approval-response', approvalId: 'appr-1', approved: true, providerExecuted: false }]
      }
    ]
  } as unknown as ToolExecutionOptions
}

function bindKbManage(inner: (input: unknown) => Promise<unknown>): Tool {
  return bindBuiltinChatTool(
    'knowledge',
    'kb_manage',
    'kb_manage',
    { execute: async (input) => inner(input) } as unknown as Tool,
    () => true
  )!
}

describe('chatGate human-approval evidence', () => {
  it('records a consumed human approval for the executed call', async () => {
    sessionToolAccessMock.mockReturnValue(access('prompt'))
    const context = {}
    bindApprovedHistory(context)
    const inner = vi.fn(async () => 'ok')

    await bindKbManage(inner).execute!(INPUT, executeOptions(context))

    expect(inner).toHaveBeenCalledOnce()
    expect(hasHumanApproval(context, 'call-1')).toBe(true)
    // Per-call evidence: a different call id on the same request proves nothing.
    expect(hasHumanApproval(context, 'call-2')).toBe(false)
  })

  it('records nothing for an automatic execution that needed no approval', async () => {
    sessionToolAccessMock.mockReturnValue(access('auto'))
    const context = {}
    const inner = vi.fn(async () => 'ok')

    await bindKbManage(inner).execute!(INPUT, executeOptions(context))

    expect(inner).toHaveBeenCalledOnce()
    expect(hasHumanApproval(context, 'call-1')).toBe(false)
  })

  it('leaves no evidence and blocks when a prompt-classed call arrives without a consumed approval', async () => {
    sessionToolAccessMock.mockReturnValue(access('prompt'))
    const context = {}
    const inner = vi.fn(async () => 'ok')

    const bound = bindKbManage(inner)
    expect(() => bound.execute!(INPUT, executeOptions(context))).toThrow(/approval/)
    expect(inner).not.toHaveBeenCalled()
    expect(hasHumanApproval(context, 'call-1')).toBe(false)
  })
})
