import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DynamicToolUIPart, JSONValue } from 'ai'
import i18next from 'i18next'
import { use } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MessagePartsScopeProvider, PartsProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { replyParts } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart } from '@shared/data/types/message'

import { SubagentStatusContext, SubagentStatusProvider, useSubagentLink } from '../../../blocks/SubagentStatusContext'
import { SubtasksSection } from '../../../blocks/SubtasksSection'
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

it('keeps the spawn link when a later resume call targets the same subagent', () => {
  const spawnPart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'spawn-fg',
    toolName: 'Agent',
    state: 'output-available',
    input: { description: 'Foreground worker' },
    output: 'Done',
    callProviderMetadata: {
      cherry: {
        canonicalTool: { kind: 'subagent', rawName: 'Agent', description: 'Foreground worker' }
      }
    }
  }
  const startedEvent: CherryMessagePart = {
    type: 'data-agent-task-event',
    data: { event: 'started', toolUseId: 'spawn-fg', taskId: 'worker-fg', title: 'Foreground worker' }
  }
  const resumePart: CherryMessagePart = {
    type: 'dynamic-tool',
    toolCallId: 'resume-fg',
    toolName: 'Agent',
    state: 'output-available',
    input: { resume: 'worker-fg', prompt: 'Continue' },
    output: 'Continued',
    callProviderMetadata: {
      cherry: {
        canonicalTool: { kind: 'subagent', rawName: 'Agent', sessionId: 'worker-fg' }
      }
    }
  }

  function LinkProbe() {
    const link = useSubagentLink('worker-fg')
    return <span data-testid="resolved-resume-link">{link ? `${link.toolCallId}:${link.title ?? ''}` : 'none'}</span>
  }

  render(
    <SubagentStatusProvider
      messageIds={['msg-spawn', 'msg-event', 'msg-resume']}
      rows={{
        'msg-spawn': [spawnPart],
        'msg-event': [startedEvent],
        'msg-resume': [resumePart]
      }}>
      <LinkProbe />
    </SubagentStatusProvider>
  )

  expect(screen.getByTestId('resolved-resume-link')).toHaveTextContent('spawn-fg:Foreground worker')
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

describe('subagent_control stop effectiveness (issue #31429)', () => {
  const createSpawnPart = (toolCallId: string, sessionId: string, title: string): CherryMessagePart => ({
    type: 'dynamic-tool',
    toolCallId,
    toolName: 'spawn_subagent',
    state: 'output-available',
    input: { prompt: title },
    output: { details: { sessionId }, isError: false },
    callProviderMetadata: {
      cherry: {
        transport: 'pi-agent',
        canonicalTool: {
          kind: 'subagent',
          rawName: 'spawn_subagent',
          title,
          sessionId
        }
      }
    }
  })

  const createTaskEvent = (
    taskId: string,
    status: 'in_progress' | 'completed' | 'stopped' | 'error'
  ): CherryMessagePart => ({
    type: 'data-agent-task-event',
    data: {
      taskId,
      event: status === 'in_progress' ? 'started' : 'notification',
      taskType: 'subagent',
      status
    }
  })

  const createStopPart = (
    toolCallId: string,
    targetId: string,
    options: {
      partOutput?: unknown
      canonicalOutput?: JSONValue
      preliminary?: boolean
    } = {}
  ): CherryMessagePart => ({
    type: 'dynamic-tool',
    toolCallId,
    toolName: 'stop_subagent',
    state: 'output-available',
    ...(options.preliminary ? { preliminary: true } : {}),
    input: { id: targetId },
    ...(options.partOutput !== undefined ? { output: options.partOutput } : { output: undefined }),
    callProviderMetadata: {
      cherry: {
        transport: 'pi-agent',
        canonicalTool: {
          kind: 'subagent_control',
          rawName: 'stop_subagent',
          action: 'stop',
          targetIds: [targetId],
          ...(options.canonicalOutput !== undefined ? { output: options.canonicalOutput } : {})
        }
      }
    }
  })

  it('preserves completed status when stop_subagent has no effect across output shapes', () => {
    const cases: Array<{
      label: string
      callId: string
      sessionId: string
      partOutput?: unknown
      canonicalOutput?: JSONValue
      preliminary?: boolean
    }> = [
      {
        label: 'pi-durable-part-output',
        callId: 'spawn-a',
        sessionId: 'A',
        partOutput: {
          content: [{ type: 'text', text: 'Subagent A is not running (completed).' }],
          isError: false,
          details: { sessionId: 'A', stopped: false }
        }
      },
      {
        label: 'minimal-issue-output',
        callId: 'spawn-b',
        sessionId: 'B',
        partOutput: {
          isError: false,
          details: { sessionId: 'B', stopped: false }
        }
      },
      {
        label: 'canonical-output-fallback',
        callId: 'spawn-c',
        sessionId: 'C',
        canonicalOutput: {
          isError: false,
          details: { sessionId: 'C', stopped: false }
        }
      },
      {
        label: 'top-level-stopped-false',
        callId: 'spawn-d',
        sessionId: 'D',
        partOutput: { stopped: false }
      },
      {
        label: 'is-error-output',
        callId: 'spawn-e',
        sessionId: 'E',
        partOutput: { isError: true, content: [{ type: 'text', text: 'Failed to stop' }] }
      },
      {
        label: 'preliminary-output',
        callId: 'spawn-f',
        sessionId: 'F',
        partOutput: { content: [{ type: 'text', text: 'Stopping...' }], isError: false },
        preliminary: true
      }
    ]

    const spawns = cases.map((c) => createSpawnPart(c.callId, c.sessionId, `Worker ${c.sessionId}`))
    const events = cases.map((c) => createTaskEvent(c.sessionId, 'completed'))
    const stops = cases.map((c) =>
      createStopPart(`stop-${c.sessionId}`, c.sessionId, {
        partOutput: c.partOutput,
        canonicalOutput: c.canonicalOutput,
        preliminary: c.preliminary
      })
    )

    function Probe() {
      const lookup = use(SubagentStatusContext)
      return (
        <div>
          {cases.map((c) => (
            <span key={c.label} data-testid={`probe-${c.label}`}>
              {lookup(c.callId, 'done')}
            </span>
          ))}
        </div>
      )
    }

    render(
      <SubagentStatusProvider messageIds={['m1']} rows={{ m1: [...spawns, ...events, ...stops] }}>
        <Probe />
        {spawns.map((spawn, idx) => (
          <div key={cases[idx].label} data-testid={`card-${cases[idx].label}`}>
            <AgentExecutionTimeline view={projectToolCall(spawn)!} />
          </div>
        ))}
      </SubagentStatusProvider>
    )

    const completedLabel = i18next.t('message.tools.completed')
    const cancelledLabel = i18next.t('message.tools.cancelled')
    for (const c of cases) {
      expect(screen.getByTestId(`probe-${c.label}`), c.label).toHaveTextContent('done')
      const card = screen.getByTestId(`card-${c.label}`)
      expect(within(card).getByText(completedLabel), c.label).toBeVisible()
      expect(within(card).queryByText(cancelledLabel), c.label).not.toBeInTheDocument()
    }
  })

  it('keeps 5 of 6 completed and 1 cancelled in SubtasksSection after no-op stop_subagent calls', () => {
    const ids = ['A', 'B', 'C', 'D', 'E', 'F']
    const spawns = ids.map((id) => createSpawnPart(`spawn-${id}`, id, `Subagent ${id}`))
    const events = ids.map((id) => createTaskEvent(id, id === 'F' ? 'stopped' : 'completed'))
    const stops = ids.map((id) =>
      createStopPart(`stop-${id}`, id, {
        partOutput: {
          content: [
            { type: 'text', text: `Subagent ${id} is not running (${id === 'F' ? 'interrupted' : 'completed'}).` }
          ],
          isError: false,
          details: { sessionId: id, stopped: false }
        }
      })
    )
    const entries = spawns.map((part, index) => ({
      part,
      index,
      partId: `entry-${ids[index]}`
    }))

    render(
      <SubagentStatusProvider
        messageIds={['msg-issue-31429']}
        rows={{ 'msg-issue-31429': [...spawns, ...events, ...stops] }}>
        <SubtasksSection
          messageId="msg-issue-31429-summary"
          entries={entries}
          isActiveTurnProcessing={false}
          getToolCall={(part, partId) => projectToolCall(part, partId) ?? undefined}
          renderEntry={(entry) => (
            <div key={entry.partId ?? entry.index} data-testid={`row-${entry.partId}`}>
              <AgentExecutionTimeline view={projectToolCall(entry.part, entry.partId)!} />
            </div>
          )}
        />
      </SubagentStatusProvider>
    )

    const completedLabel = i18next.t('message.tools.completed')
    const cancelledLabel = i18next.t('message.tools.cancelled')
    const header = screen.getByRole('button', { name: new RegExp(i18next.t('agent.right_pane.flow.subtasks')) })
    expect(header).toHaveTextContent(i18next.t('agent.right_pane.status.task_count', { completed: 5, total: 6 }))
    expect(header).toHaveTextContent(`· 1 ${cancelledLabel}`)
    expect(header).not.toHaveTextContent(i18next.t('agent.right_pane.status.task_count', { completed: 0, total: 6 }))

    for (const id of ['A', 'B', 'C', 'D', 'E']) {
      const row = screen.getByTestId(`row-entry-${id}`)
      expect(within(row).getByText(completedLabel)).toBeVisible()
      expect(within(row).queryByText(cancelledLabel)).not.toBeInTheDocument()
    }
    const interruptedRow = screen.getByTestId('row-entry-F')
    expect(within(interruptedRow).getByText(cancelledLabel)).toBeVisible()
    expect(within(interruptedRow).queryByText(completedLabel)).not.toBeInTheDocument()
  })

  it('marks a running subagent as cancelled when stop_subagent returns details.stopped: true', () => {
    const spawn = createSpawnPart('spawn-r', 'R', 'Running worker')
    const started = createTaskEvent('R', 'in_progress')
    const stopped = createStopPart('stop-r', 'R', {
      partOutput: {
        content: [{ type: 'text', text: 'Stopped subagent R.' }],
        isError: false,
        details: { sessionId: 'R', stopped: true, run: 1 }
      }
    })

    function Probe() {
      const lookup = use(SubagentStatusContext)
      return <span data-testid="probe-r">{lookup('spawn-r', 'invoking')}</span>
    }

    render(
      <SubagentStatusProvider messageIds={['m1']} rows={{ m1: [spawn, started, stopped] }}>
        <Probe />
        <AgentExecutionTimeline view={projectToolCall(spawn)!} />
      </SubagentStatusProvider>
    )

    expect(screen.getByTestId('probe-r')).toHaveTextContent('cancelled')
    expect(screen.getByText(i18next.t('message.tools.cancelled'))).toBeVisible()
  })

  it('preserves cross-message, error, message-then-stop, resume, and wait projections', () => {
    const spawnCross = createSpawnPart('spawn-cross-stop', 'X', 'Cross-message worker')
    const completedCross = createTaskEvent('X', 'completed')
    const noopStopCross = createStopPart('stop-cross', 'X', {
      partOutput: {
        content: [{ type: 'text', text: 'Subagent X is not running (completed).' }],
        isError: false,
        details: { sessionId: 'X', stopped: false }
      }
    })

    const spawnRestarted = createSpawnPart('spawn-restarted', 'Y', 'Restarted worker')
    const completedRestarted = createTaskEvent('Y', 'completed')
    const messagePart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'msg-y',
      toolName: 'message_subagent',
      state: 'input-available',
      input: { id: 'Y', message: 'Continue' },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'message_subagent',
            action: 'message',
            targetIds: ['Y']
          }
        }
      }
    }
    const effectiveStopRestarted = createStopPart('stop-y', 'Y', {
      partOutput: {
        content: [{ type: 'text', text: 'Stopped subagent Y.' }],
        isError: false,
        details: { sessionId: 'Y', stopped: true, run: 2 }
      }
    })

    const spawnError = createSpawnPart('spawn-err', 'Z', 'Failed worker')
    const errorEvent = createTaskEvent('Z', 'error')
    const noopStopError = createStopPart('stop-err', 'Z', {
      partOutput: {
        content: [{ type: 'text', text: 'Subagent Z is not running (error).' }],
        isError: false,
        details: { sessionId: 'Z', stopped: false }
      }
    })

    const spawnResume = createSpawnPart('spawn-resume', 'W', 'Resumed worker')
    const resumePart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'resume-w',
      toolName: 'resume_subagent',
      state: 'input-available',
      input: { id: 'W' },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'resume_subagent',
            action: 'resume',
            targetIds: ['W']
          }
        }
      }
    }

    const spawnWait = createSpawnPart('spawn-wait', 'V', 'Waited worker')
    const waitPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'wait-v',
      toolName: 'wait',
      state: 'output-available',
      input: { ids: ['V'] },
      output: { V: { status: 'completed', message: 'Finished' } },
      callProviderMetadata: {
        cherry: {
          transport: 'pi-agent',
          canonicalTool: {
            kind: 'subagent_control',
            rawName: 'wait',
            action: 'wait',
            targetIds: ['V']
          }
        }
      }
    }

    function Probe() {
      const lookup = use(SubagentStatusContext)
      return (
        <div>
          <span data-testid="cross">{lookup('spawn-cross-stop', 'done')}</span>
          <span data-testid="restarted">{lookup('spawn-restarted', 'done')}</span>
          <span data-testid="error">{lookup('spawn-err', 'error')}</span>
          <span data-testid="resume">{lookup('spawn-resume', 'done')}</span>
          <span data-testid="wait">{lookup('spawn-wait', 'invoking')}</span>
        </div>
      )
    }

    render(
      <SubagentStatusProvider
        messageIds={['m1', 'm2']}
        rows={{
          m1: [
            spawnCross,
            completedCross,
            spawnRestarted,
            completedRestarted,
            spawnError,
            errorEvent,
            spawnResume,
            spawnWait
          ],
          m2: [noopStopCross, messagePart, effectiveStopRestarted, noopStopError, resumePart, waitPart]
        }}>
        <Probe />
      </SubagentStatusProvider>
    )

    expect(screen.getByTestId('cross')).toHaveTextContent('done')
    expect(screen.getByTestId('restarted')).toHaveTextContent('cancelled')
    expect(screen.getByTestId('error')).toHaveTextContent('error')
    expect(screen.getByTestId('resume')).toHaveTextContent('invoking')
    expect(screen.getByTestId('wait')).toHaveTextContent('done')
  })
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
