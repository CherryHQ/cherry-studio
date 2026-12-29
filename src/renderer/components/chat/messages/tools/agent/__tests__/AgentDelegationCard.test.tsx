import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { AgentDelegationSnapshot } from '@shared/ai/agentSessionDelivery'
import type { CherryMessagePart } from '@shared/data/types/message'

import { AgentDelegationCard } from '../../AgentDelegationCard'
import { projectToolCall } from '../../model/projectToolCall'
import { resolveToolRoute } from '../../registry/resolveToolRoute'
import { agentInlineResultPresentationRegistry } from '../agentInlineResultPresentationRegistry'
import { isCherrySessionPart } from '../sessionToolResult'

const { navigateToRoute, openAgentToolFlow, cherryModelName, contextModel } = vi.hoisted(() => ({
  navigateToRoute: vi.fn(),
  openAgentToolFlow: vi.fn(),
  cherryModelName: { value: undefined as string | undefined },
  contextModel: { value: undefined as string | undefined }
}))
vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: cherryModelName.value ? { id: 'm1', name: cherryModelName.value } : undefined })
}))
vi.mock('@renderer/hooks/agent/useAgentSessionContextUsage', () => ({
  useAgentSessionContextUsage: () => ({
    usage: contextModel.value ? { model: contextModel.value } : null,
    percentage: null,
    maxTokens: null,
    status: null
  })
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ navigateToRoute, openAgentToolFlow }),
  useOptionalMessageListMeta: () => null,
  useOptionalIsAgentToolFlowActive: () => () => false,
  useOptionalMessageListTopicId: () => undefined
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

function snapshot(): AgentDelegationSnapshot {
  return {
    requestId: 'request',
    originSessionId: 'origin',
    targetSessionId: 'target',
    agentName: 'Codex',
    workspacePath: '/project',
    terminal: false,
    delivery: {
      version: 1,
      delegation: true,
      sender: { agentId: 'owner', sessionId: 'origin' },
      receiver: { agentId: 'codex', sessionId: 'target' },
      replyPolicy: 'completion',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt: new Date().toISOString(),
      status: 'delivering',
      inReplyTo: null,
      turnRef: 'assistant'
    },
    approvals: [{ approvalId: 'approval', toolCallId: 'tool', toolName: 'Bash', input: { command: 'pwd' } }]
  }
}
function mount(errorRetryInterval?: number) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryInterval }}>
      <AgentDelegationCard
        output={{ ok: true, sessionId: 'target', requestId: 'request', delivery: { sender: { sessionId: 'origin' } } }}
      />
    </SWRConfig>
  )
}

afterEach(() => vi.restoreAllMocks())

describe('delegated task card', () => {
  it('returns a selected answer to the original delegated question', async () => {
    const current = snapshot()
    current.approvals = [
      {
        approvalId: 'question-approval',
        toolCallId: 'question-tool',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Choose a language',
              header: 'Language',
              options: [{ label: 'TypeScript' }, { label: 'JavaScript' }],
              multiSelect: false
            }
          ]
        }
      }
    ]
    let decision: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.respond') {
        decision = input
        current.approvals = []
        return true
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    await userEvent.click(await screen.findByText('TypeScript'))
    expect(decision).toMatchObject({
      originSessionId: 'origin',
      requestId: 'request',
      approvalId: 'question-approval',
      approved: true,
      updatedInput: { answers: { 'Choose a language': 'TypeScript' } }
    })
    await waitFor(() => expect(screen.queryByText('Choose a language')).not.toBeInTheDocument())
  })

  it('shows the project, routes a decision to its task and keeps global Enter from granting permission', async () => {
    const current = snapshot()
    let decision: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.respond') {
        decision = input
        current.approvals = []
        return true
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    expect(await screen.findByText('/project')).toBeInTheDocument()
    const allow = await screen.findByRole('button', { name: 'agent.toolPermission.button.allow' })
    fireEvent.keyDown(document, { key: 'Enter', code: 'Enter' })
    expect(decision).toBeUndefined()
    await userEvent.click(allow)
    expect(decision).toMatchObject({
      originSessionId: 'origin',
      requestId: 'request',
      approvalId: 'approval',
      approved: true
    })
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'agent.toolPermission.button.allow' })).not.toBeInTheDocument()
    )
  })

  it('refreshes terminal state after cancelling, and opens the dedicated target', async () => {
    const current = snapshot()
    current.approvals = []
    let cancelled: unknown
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'ai.agent.delegation.cancel') {
        cancelled = input
        current.terminal = true
        current.delivery.status = 'consumed'
        current.delivery.outcome = 'interrupted'
        return undefined
      }
      // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data from later test mutations.
      return structuredClone(current) as never
    })
    mount()
    await screen.findByText('/project')
    await userEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(cancelled).toEqual({ originSessionId: 'origin', requestId: 'request' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.cancel' })).not.toBeInTheDocument())
    expect(screen.getByText('message.tools.cancelled')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'message.tools.sessionCreate.open' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({ path: '/app/agents', query: { sessionId: 'target' } })
  })

  it('stops reading a delegation whose session no longer exists', async () => {
    const read = vi.spyOn(ipcApi, 'request').mockRejectedValue(new Error('Session not found'))
    mount(10)
    expect(await screen.findByRole('alert')).toHaveTextContent('Session not found')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('routes local-agent cherry-subagents delegation tool parts to the inline delegation card', async () => {
    const current = snapshot()
    current.approvals = []
    vi.spyOn(ipcApi, 'request').mockResolvedValue(current)

    const part = {
      type: 'dynamic-tool',
      toolCallId: 'subagent-call-1',
      toolName: 'mcp__cherry-subagents__agent_delegate',
      state: 'output-available',
      input: { target_agent_id: 'sub-1', message: 'Check repo' },
      output: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              sessionId: 'target',
              requestId: 'request',
              originSessionId: 'origin'
            })
          }
        ]
      }
    } as unknown as CherryMessagePart

    expect(isCherrySessionPart(part)).toBe(true)
    const view = projectToolCall(part)!
    expect(resolveToolRoute(view)).toEqual({ kind: 'agent-delegation-card', placement: 'inline-card' })
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {agentInlineResultPresentationRegistry.renderResult(view)}
      </SWRConfig>
    )
    expect(await screen.findByTestId('agent-delegation-card')).toBeInTheDocument()
    expect(screen.getByText('Codex')).toBeInTheDocument()
  })

  it('renders a two-row clickable inline delegation card with model, status, duration, and live activity without raw prompts', async () => {
    openAgentToolFlow.mockReset()
    cherryModelName.value = undefined
    contextModel.value = undefined
    const current: AgentDelegationSnapshot = {
      ...snapshot(),
      approvals: [],
      terminal: false,
      agentName: 'Google Antigravity',
      taskTitle: '简短打招呼并输出拼接数字',
      localModel: { kind: 'native', modelId: 'cherry-gateway/cherryin:openai/gpt-6.1-sol' },
      activity: { kind: 'tool', detail: 'Bash', toolCount: 2 },
      startedAt: new Date(Date.now() - 5000).toISOString(),
      workspacePath: '/Users/dev/Library/Application Support/CherryStudioDev/Data/Agents/system/2026-12-17/target',
      delivery: {
        ...snapshot().delivery,
        status: 'delivering',
        outcome: null
      }
    }
    // oxlint-disable-next-line no-restricted-globals -- Isolate synthetic fixture data between mock calls.
    vi.spyOn(ipcApi, 'request').mockImplementation(async () => structuredClone(current) as never)

    const receiptJson = JSON.stringify({
      ok: true,
      agentId: 'sub-1',
      sessionId: 'target',
      requestId: 'request',
      originSessionId: 'origin',
      workspace: { type: 'system' },
      delivery: {
        version: 1,
        delegation: true,
        sender: { agentId: 'owner', sessionId: 'origin' },
        receiver: { agentId: 'sub-1', sessionId: 'target' },
        receiverSnapshot: { agentName: 'Google Antigravity', sessionName: '' }
      }
    })

    const part = {
      type: 'dynamic-tool',
      toolCallId: 'exec-call-1',
      toolName: 'execute',
      state: 'output-available',
      input: {
        message: 'RAW_SECRET_PROMPT_DO_NOT_SHOW',
        code: 'return await tools["cherry-subagents"].agent_delegate(...)'
      },
      output: { metadata: { truncated: false } },
      callProviderMetadata: {
        cherry: {
          canonicalTool: {
            kind: 'generic',
            title: 'execute',
            name: 'execute',
            category: 'other',
            status: 'completed',
            blocks: [{ type: 'media', block: { type: 'text', text: receiptJson } }]
          }
        }
      }
    } as unknown as CherryMessagePart

    expect(isCherrySessionPart(part)).toBe(true)
    const view = projectToolCall(part)!
    const first = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {agentInlineResultPresentationRegistry.renderResult(view)}
      </SWRConfig>
    )
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledTimes(1))
    const trigger = await screen.findByTestId('inline-delegation-trigger')
    expect(trigger).toBeVisible()
    expect(screen.getByTestId('inline-delegation-agent-logo')).toBeInTheDocument()
    expect(screen.getByTestId('inline-delegation-model-pill')).toHaveTextContent('gpt-6.1-sol')
    expect(screen.getByTestId('inline-delegation-summary')).toHaveTextContent('简短打招呼并输出拼接数字')
    expect(screen.queryByTestId('inline-delegation-activity')).not.toBeInTheDocument()
    expect(screen.queryByText(/RAW_SECRET_PROMPT_DO_NOT_SHOW/)).not.toBeInTheDocument()
    expect(screen.getByText('Google Antigravity')).toBeInTheDocument()
    await userEvent.click(trigger)
    expect(openAgentToolFlow).toHaveBeenCalledWith({
      toolCallId: 'delegation:request',
      title: '简短打招呼并输出拼接数字',
      delegationSessionId: 'target',
      delegationAgentId: 'codex'
    })
    first.unmount()

    current.reviewingApprovals = undefined
    current.approvals = [
      { approvalId: 'app-1', toolCallId: 'tc-1', toolName: 'Bash', input: { command: 'rm -rf tmp' } }
    ]
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {agentInlineResultPresentationRegistry.renderResult(view)}
      </SWRConfig>
    )
    expect(await screen.findByTestId('agent-delegation-card')).toBeInTheDocument()
    expect(screen.getAllByText('Google Antigravity').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/chat\.message\.flow\.status\.awaiting_input/)).toBeInTheDocument()
  })

  it('renders single-line completed card without second reply preview row when no title or role exists', async () => {
    const startMs = Date.now() - 12_000
    const endMs = startMs + 12_000
    const current: AgentDelegationSnapshot = {
      ...snapshot(),
      approvals: [],
      terminal: true,
      agentName: 'OpenCode',
      localModel: { kind: 'native', modelId: 'cherry-gateway/cherryin:openai/gpt-6.1-sol' },
      activity: { kind: 'completed', detail: 'MID_SWITCH_OK', toolCount: 2 },
      startedAt: new Date(startMs).toISOString(),
      delivery: {
        ...snapshot().delivery,
        status: 'consumed',
        outcome: 'success',
        statusAt: new Date(endMs).toISOString()
      }
    }
    vi.spyOn(ipcApi, 'request').mockResolvedValue(current)

    const receiptJson = JSON.stringify({
      ok: true,
      agentId: 'opencode',
      sessionId: 'target',
      requestId: 'request',
      originSessionId: 'origin',
      delivery: {
        version: 1,
        delegation: true,
        sender: { agentId: 'owner', sessionId: 'origin' },
        receiver: { agentId: 'opencode', sessionId: 'target' },
        receiverSnapshot: { agentName: 'OpenCode', sessionName: '' }
      }
    })
    const part = {
      type: 'dynamic-tool',
      toolCallId: 'call-complete',
      toolName: 'mcp__cherry-subagents__agent_delegate',
      state: 'output-available',
      input: { message: 'RAW_PROMPT_HIDDEN' },
      output: receiptJson
    } as unknown as CherryMessagePart

    const view = projectToolCall(part)!
    const first = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {agentInlineResultPresentationRegistry.renderResult(view)}
      </SWRConfig>
    )

    expect(await screen.findByTestId('inline-delegation-model-pill')).toHaveTextContent('gpt-6.1-sol')
    expect(screen.getByText(/agent\.tasks\.logs\.completed · 12s/)).toBeInTheDocument()
    expect(screen.queryByTestId('inline-delegation-summary')).not.toBeInTheDocument()
    expect(screen.queryByTestId('inline-delegation-activity')).not.toBeInTheDocument()
    expect(screen.queryByText(/MID_SWITCH_OK/)).not.toBeInTheDocument()
    expect(screen.queryByText(/RAW_PROMPT_HIDDEN/)).not.toBeInTheDocument()
    first.unmount()

    const longPurpose = '这是一个超过二十四个字符限制的子代理职责描述文本需要截断'
    vi.spyOn(ipcApi, 'request').mockResolvedValue({
      ...current,
      taskTitle: longPurpose
    })
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {agentInlineResultPresentationRegistry.renderResult(view)}
      </SWRConfig>
    )
    const summary = await screen.findByTestId('inline-delegation-summary')
    expect(summary).toHaveTextContent('这是一个超过二十四个字符限制的子代理职责描述文本…')
    expect(summary).toHaveAttribute('title', longPurpose)
  })

  it('shows main-agent review state when approvals are being arbitrated before escalation', async () => {
    const current = snapshot()
    current.approvals = []
    current.reviewingApprovals = [{ approvalId: 'app-1', toolName: 'Bash' }]
    vi.spyOn(ipcApi, 'request').mockResolvedValue(current)

    mount()
    expect(await screen.findByText('agent.delegation.reviewing_permission')).toBeInTheDocument()
  })
})
