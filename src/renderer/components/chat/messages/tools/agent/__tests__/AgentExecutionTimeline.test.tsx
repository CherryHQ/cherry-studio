import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DynamicToolUIPart } from 'ai'
import i18next from 'i18next'
import { use } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MessagePartsScopeProvider, PartsProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { replyParts } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart } from '@shared/data/types/message'

import { SubagentStatusContext, SubagentStatusProvider, useSubagentLink } from '../../../blocks/SubagentStatusContext'
import { projectToolCall } from '../../model/projectToolCall'
import { AgentExecutionTimeline } from '../AgentExecutionTimeline'

// Catches running tool cards hiding preliminary output until the command exits.
it('shows successive Bash output while the tool is still running', async () => {
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'child-bash',
    toolName: 'bash',
    state: 'output-available',
    preliminary: true,
    input: { command: 'long-running-command' },
    output: [{ type: 'text', text: 'TOOL-FIRST' }],
    callProviderMetadata: {
      cherry: {
        transport: 'pi-agent',
        canonicalTool: { kind: 'shell', rawName: 'bash', command: 'long-running-command' }
      }
    }
  }
  const user = userEvent.setup()
  const { rerender } = render(<AgentExecutionTimeline view={projectToolCall(part)!} />)
  await user.click(screen.getByRole('button', { name: /long-running-command/ }))
  expect(await screen.findByText('TOOL-FIRST')).toBeVisible()
  expect(screen.queryByText('TOOL-LAST')).not.toBeInTheDocument()
  rerender(
    <AgentExecutionTimeline
      view={projectToolCall({
        ...part,
        output: [{ type: 'text', text: 'TOOL-FIRST\nTOOL-LAST' }]
      })!}
    />
  )
  expect(await screen.findByText(/TOOL-FIRST\s+TOOL-LAST/)).toBeVisible()
})

describe('observed Bash elapsed time', () => {
  type ToolPartFields<State extends DynamicToolUIPart['state'] = DynamicToolUIPart['state']> =
    State extends DynamicToolUIPart['state']
      ? Omit<Extract<DynamicToolUIPart, { state: State }>, 'type' | 'toolCallId' | 'toolName' | 'input'>
      : never

  const createPart = (
    fields: ToolPartFields,
    overrides?: { toolCallId?: string; command?: string; turnEnded?: boolean }
  ): CherryMessagePart => {
    const command = overrides?.command ?? 'sleep 600'
    return {
      type: 'dynamic-tool',
      toolCallId: overrides?.toolCallId ?? 'silent-bash',
      toolName: 'bash',
      input: { command },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'shell',
            rawName: 'bash',
            command,
            ...(overrides?.turnEnded ? { turnEnded: true } : {})
          }
        }
      },
      ...fields
    }
  }
  const part = createPart({ state: 'input-available' })
  const view = (toolPart: CherryMessagePart = part) => <AgentExecutionTimeline view={projectToolCall(toolPart)!} />
  const elapsed = (seconds: number) => i18next.t('message.tools.placeholder.elapsed.seconds', { seconds })
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms)
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('starts observation only after argument streaming and approval waiting', () => {
    const { rerender } = render(view(createPart({ state: 'input-streaming' })))
    expect(screen.queryByText(elapsed(0))).not.toBeInTheDocument()
    advance(2000)
    const approvalPart = createPart({ state: 'approval-requested', approval: { id: 'approval-bash' } })
    rerender(view(approvalPart))
    expect(screen.queryByText(elapsed(0))).not.toBeInTheDocument()
    expect(screen.queryByText(elapsed(2))).not.toBeInTheDocument()
    advance(2000)
    rerender(view())
    expect(screen.getByText(elapsed(0))).toBeVisible()
  })

  it('advances in the collapsed header even when the invoking command is silent', () => {
    render(view())
    const header = screen.getByRole('button', { name: /sleep 600/ })
    expect(within(header).getByText(elapsed(0))).toBeVisible()
    expect(within(header).getByText(i18next.t('message.tools.status.running'))).toBeVisible()
    advance(1000)
    expect(within(header).getByText(elapsed(1))).toBeVisible()
    advance(1000)
    expect(within(header).getByText(elapsed(2))).toBeVisible()
  })

  it('preserves elapsed time across preliminary output updates', () => {
    const { rerender } = render(view())
    advance(3000)
    rerender(view(createPart({ state: 'output-available', preliminary: true, output: 'first' })))
    expect(screen.getByText(elapsed(3))).toBeVisible()
    advance(1000)
    rerender(view(createPart({ state: 'output-available', preliminary: true, output: 'first\nlast' })))
    expect(screen.getByText(elapsed(4))).toBeVisible()
  })

  it.each(['done', 'error', 'cancelled'] as const)('removes elapsed time when the command becomes %s', (status) => {
    const { rerender } = render(view())
    advance(2000)
    expect(screen.getByText(elapsed(2))).toBeVisible()
    const terminalView =
      status === 'done'
        ? projectToolCall(createPart({ state: 'output-available', output: 'ok' }))!
        : status === 'error'
          ? projectToolCall(createPart({ state: 'output-error', errorText: 'failed' }))!
          : { ...projectToolCall(part)!, execution: { phase: 'aborted' as const } }
    rerender(<AgentExecutionTimeline view={terminalView} />)
    expect(screen.queryByText(elapsed(2))).not.toBeInTheDocument()
    advance(1000)
    expect(screen.queryByText(elapsed(3))).not.toBeInTheDocument()
  })

  it('does not show elapsed time for a running shell card after the turn ended', () => {
    render(view(createPart({ state: 'input-available' }, { turnEnded: true })))
    expect(screen.queryByText(elapsed(0))).not.toBeInTheDocument()
    advance(2000)
    expect(screen.queryByText(elapsed(2))).not.toBeInTheDocument()
  })

  it('gives a second call its own clock and resets when the call identity changes', () => {
    const second = createPart({ state: 'input-available' }, { toolCallId: 'second-bash', command: 'sleep 500' })
    const { rerender } = render(view())
    advance(3000)
    rerender(
      <>
        {view()}
        {view(second)}
      </>
    )
    advance(1000)
    expect(within(screen.getByRole('button', { name: /sleep 600/ })).getByText(elapsed(4))).toBeVisible()
    expect(within(screen.getByRole('button', { name: /sleep 500/ })).getByText(elapsed(1))).toBeVisible()
    rerender(
      <>
        {view(createPart({ state: 'input-available' }, { toolCallId: 'replacement-bash' }))}
        {view(second)}
      </>
    )
    expect(within(screen.getByRole('button', { name: /sleep 600/ })).getByText(elapsed(0))).toBeVisible()
    expect(within(screen.getByRole('button', { name: /sleep 500/ })).getByText(elapsed(1))).toBeVisible()
  })

  it('restarts observation at zero after remounting the same running call', () => {
    const { unmount } = render(view())
    advance(5000)
    expect(screen.getByText(elapsed(5))).toBeVisible()
    unmount()
    advance(2000)
    render(view())
    expect(screen.getByText(elapsed(0))).toBeVisible()
    advance(1000)
    expect(screen.getByText(elapsed(1))).toBeVisible()
  })
})

// A steer can move a background task's terminal event into a later message.
it.each([
  ['completed', 'message.tools.completed'],
  ['error', 'message.tools.error'],
  ['stopped', 'message.tools.cancelled']
] as const)('updates the visible background task status to %s across a continuation', (status, label) => {
  const launched: CherryMessagePart = {
    type: 'data-agent-task-event',
    data: { event: 'started', taskId: 'task-1', toolUseId: 'tool-Agent', status: 'in_progress' }
  }
  const settled: CherryMessagePart = {
    type: 'data-agent-task-event',
    data: { event: 'notification', taskId: 'task-1', status }
  }
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'tool-Agent',
    toolName: 'Agent',
    state: 'output-available',
    input: { description: 'Inspect the workspace' },
    output: { status: 'async_launched', taskId: 'task-1' }
  }
  const view = (continuation: CherryMessagePart[]) => (
    <SubagentStatusProvider messageIds={['original', 'continuation']} rows={{ original: [launched], continuation }}>
      <PartsProvider value={{ original: [launched] }}>
        <MessagePartsScopeProvider messageId="original" parts={[launched]}>
          <AgentExecutionTimeline view={projectToolCall(part)!} />
        </MessagePartsScopeProvider>
      </PartsProvider>
    </SubagentStatusProvider>
  )
  const { rerender } = render(view([]))
  expect(screen.getByText(i18next.t('message.tools.invoking'))).toBeVisible()
  rerender(view([settled]))
  expect(screen.getByText(i18next.t(label))).toBeVisible()
  expect(screen.queryByText(i18next.t('message.tools.invoking'))).not.toBeInTheDocument()
})

it('applies an addressed continuation event to the list summary without rereading historical text for 1,000 calls', async () => {
  const ipc = projectionIpc()
  const target = { kind: 'topic' as const, topicId: 'task-continuation' }
  const off = messageProjectionService.subscribe(target, () => {})
  const continuation = { id: 'continuation', role: 'assistant' as const, partIds: [], parts: [] }
  const attachment = ipc.attachments[0]
  await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [continuation] }))
  let textReads = 0
  const textPart: CherryMessagePart = {
    get type() {
      textReads++
      return 'text' as const
    },
    text: 'history'
  }
  const tasks: CherryMessagePart[] = Array.from({ length: 1000 }, (_, i) => ({
    type: 'data-agent-task-event',
    data: { taskId: String(i), toolUseId: String(i), event: 'started', status: 'in_progress' }
  }))
  const rows = replyParts({ original: [textPart, ...tasks] }, [continuation])
  function Summary() {
    const lookup = use(SubagentStatusContext)
    const completed = tasks.filter((_, i) => lookup(String(i)) === 'done').length
    return <span>{completed} completed</span>
  }
  const tree = render(
    <SubagentStatusProvider messageIds={['original', 'continuation']} rows={rows} target={target}>
      <Summary />
    </SubagentStatusProvider>
  )
  try {
    expect(screen.getByText('0 completed')).toBeVisible()
    const initialReads = textReads
    expect(initialReads).toBe(1)
    act(() =>
      ipc.emit(attachment.subscriptionId, {
        kind: 'topic',
        type: 'parts',
        revision: 1,
        patches: [
          {
            type: 'part-add',
            partId: 'finish',
            placement: { messageId: continuation.id, pos: 1 },
            part: { type: 'data-agent-task-event', data: { taskId: '987', event: 'notification', status: 'completed' } }
          }
        ]
      })
    )
    expect(screen.getByText('1 completed')).toBeVisible()
    expect(textReads).toBe(initialReads)
    tree.rerender(
      <SubagentStatusProvider messageIds={['original', 'continuation']} rows={{}} target={target}>
        <Summary />
      </SubagentStatusProvider>
    )
    expect(screen.getByText('0 completed')).toBeVisible()
  } finally {
    tree.unmount()
    off()
    vi.restoreAllMocks()
  }
})

it('renders a canonical ACP AskUserQuestion part with AskUserQuestionCard', async () => {
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'acp-ask-card',
    toolName: 'AskUserQuestion',
    state: 'output-available',
    input: {
      questions: [
        {
          question: 'Which environment?',
          header: 'Environment',
          multiSelect: false,
          options: [{ label: 'Staging' }, { label: 'Production' }]
        }
      ]
    },
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'ask_user_question',
          rawName: 'AskUserQuestion',
          questions: [
            {
              question: 'Which environment?',
              header: 'Environment',
              multiSelect: false,
              options: [{ label: 'Staging' }, { label: 'Production' }]
            }
          ],
          answers: { 'Which environment?': 'Production' }
        }
      }
    },
    output: { answers: { 'Which environment?': 'Production' } }
  }
  const user = userEvent.setup()
  render(<AgentExecutionTimeline view={projectToolCall(part)!} />)

  expect(screen.getByText(`1 ${i18next.t('agent.askUserQuestion.answered')}`)).toBeVisible()
  await user.click(screen.getByRole('button', { name: new RegExp(i18next.t('agent.askUserQuestion.title')) }))
  expect(screen.getByText('Which environment?')).toBeVisible()
  expect(screen.getByText('Production')).toBeVisible()
  expect(screen.queryByText(i18next.t('message.tools.sections.input'))).not.toBeInTheDocument()
})

it('resolves subagent link targets across messages via SubagentLinkContext', () => {
  const spawnPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'spawn-cross',
    toolName: 'Agent',
    state: 'output-available',
    input: { description: 'Cross-message worker' },
    output: { status: 'async_launched' },
    callProviderMetadata: {
      cherry: {
        transport: 'claude-agent-sdk',
        canonicalTool: {
          kind: 'subagent',
          rawName: 'Agent',
          description: 'Cross-message worker'
        }
      }
    }
  }
  const startedEvent: CherryMessagePart = {
    type: 'data-agent-task-event',
    data: { event: 'started', toolUseId: 'spawn-cross', taskId: 'session-worker-2', title: 'Fallback Title' }
  }

  function LinkProbe() {
    const link = useSubagentLink('session-worker-2')
    return <span data-testid="resolved-link">{link ? `${link.toolCallId}:${link.title ?? ''}` : 'none'}</span>
  }

  render(
    <SubagentStatusProvider
      messageIds={['msg-spawn', 'msg-event']}
      rows={{ 'msg-spawn': [spawnPart], 'msg-event': [startedEvent] }}>
      <LinkProbe />
    </SubagentStatusProvider>
  )

  expect(screen.getByTestId('resolved-link')).toHaveTextContent('spawn-cross:Cross-message worker')
})

it('merges subagent_control wait and stop states into SubagentStatusContext', () => {
  const spawnWaitPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'spawn-1',
    toolName: 'Agent',
    state: 'output-available',
    input: { prompt: 'Run tests' },
    output: { sessionId: 'worker-1' },
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'subagent',
          rawName: 'Agent',
          title: 'Run tests',
          sessionId: 'worker-1'
        }
      }
    }
  }
  const spawnStopPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'spawn-2',
    toolName: 'Agent',
    state: 'output-available',
    input: { prompt: 'Lint files' },
    output: { sessionId: 'worker-2' },
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'subagent',
          rawName: 'Agent',
          title: 'Lint files',
          sessionId: 'worker-2'
        }
      }
    }
  }
  const waitPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'wait-1',
    toolName: 'wait',
    state: 'output-available',
    input: { ids: ['worker-1'] },
    output: { 'worker-1': { status: 'running', message: 'Still testing' } },
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'wait',
          action: 'wait',
          targetIds: ['worker-1'],
          output: { 'worker-1': { status: 'running', message: 'Still testing' } }
        }
      }
    }
  }
  const stopPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'stop-1',
    toolName: 'stop_subagent',
    state: 'output-available',
    input: { targetId: 'worker-2' },
    output: 'Stopped cleanly',
    callProviderMetadata: {
      cherry: {
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'stop_subagent',
          action: 'stop',
          targetIds: ['worker-2'],
          output: 'Stopped cleanly'
        }
      }
    }
  }

  function Probe() {
    const lookup = use(SubagentStatusContext)
    return (
      <div>
        <span data-testid="status-1">{lookup('spawn-1', 'done')}</span>
        <span data-testid="status-2">{lookup('spawn-2', 'done')}</span>
      </div>
    )
  }

  render(
    <SubagentStatusProvider messageIds={['m1']} rows={{ m1: [spawnWaitPart, spawnStopPart, waitPart, stopPart] }}>
      <Probe />
    </SubagentStatusProvider>
  )

  expect(screen.getByTestId('status-1')).toHaveTextContent('invoking')
  expect(screen.getByTestId('status-2')).toHaveTextContent('cancelled')
})

it('does not hijack third-party MCP to_markdown tools into Cherry ToMarkdownTool', async () => {
  const part: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'third-party-md-1',
    toolName: 'mcp__other__to_markdown',
    state: 'output-available',
    input: { url: 'https://example.com' },
    output: 'Converted markdown text',
    callProviderMetadata: {
      cherry: {
        transport: 'pi-agent',
        tool: { type: 'mcp', name: 'to_markdown', serverId: 'other', serverName: 'other' }
      }
    }
  }
  const user = userEvent.setup()
  render(<AgentExecutionTimeline view={projectToolCall(part)!} />)

  await user.click(screen.getByRole('button', { name: /to_markdown/ }))
  expect(await screen.findByText('Converted markdown text')).toBeVisible()
})

it('fetches preview only for deferred image Reads and leaves deferred text Reads without result IPC', async () => {
  const { ipcApi } = await import('@renderer/ipc')
  const uri = 'cherry-media://tool-result/agent-session%3As1/msg-1/read-deferred-img/0'
  const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel, payload) => {
    if (channel === 'ai.tool.get_result') {
      const ref = payload as { toolCallId: string }
      if (ref.toolCallId === 'read-deferred-img') {
        return {
          status: 'ready',
          purpose: 'preview',
          truncated: false,
          output: {
            content: [{ type: 'resource_link', uri, name: 'image', mimeType: 'image/png' }],
            isError: false
          }
        }
      }
    }
    return { status: 'unavailable' }
  })

  try {
    const imgPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'read-deferred-img',
      toolName: 'read',
      state: 'output-available',
      input: { path: '/workspace/shot.png' },
      output: {
        $deferredToolResult: {
          topicId: 'agent-session:s1',
          messageId: 'msg-1',
          toolCallId: 'read-deferred-img'
        },
        hasToolMedia: true
      },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: { kind: 'read', rawName: 'read', filePath: '/workspace/shot.png' }
        }
      }
    }
    const { container, unmount } = render(<AgentExecutionTimeline view={projectToolCall(imgPart)!} />)
    await vi.waitFor(() => {
      const img = container.querySelector('img')
      expect(img).not.toBeNull()
      expect(img).toHaveAttribute('src', uri)
    })
    expect(requestSpy).toHaveBeenCalledWith(
      'ai.tool.get_result',
      expect.objectContaining({ toolCallId: 'read-deferred-img', purpose: 'preview' })
    )
    unmount()

    requestSpy.mockClear()
    const textPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'read-deferred-txt',
      toolName: 'read',
      state: 'output-available',
      input: { path: '/workspace/notes.ts' },
      output: {
        $deferredToolResult: {
          topicId: 'agent-session:s1',
          messageId: 'msg-1',
          toolCallId: 'read-deferred-txt'
        }
      },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: { kind: 'read', rawName: 'read', filePath: '/workspace/notes.ts' }
        }
      }
    }
    const textRender = render(<AgentExecutionTimeline view={projectToolCall(textPart)!} />)
    expect(textRender.container.querySelector('img')).toBeNull()
    expect(requestSpy).not.toHaveBeenCalled()
  } finally {
    requestSpy.mockRestore()
  }
})
