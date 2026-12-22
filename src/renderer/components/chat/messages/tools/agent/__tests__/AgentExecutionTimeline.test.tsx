import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { use } from 'react'
import { expect, it, vi } from 'vitest'

import { MessagePartsScopeProvider, PartsProvider } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { replyParts } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart } from '@shared/data/types/message'

import { SubagentStatusContext, SubagentStatusProvider, useSubagentLink } from '../../../blocks/SubagentStatusContext'
import { ToolPartRenderer } from '../../frame/ToolPartRenderer'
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

// Deferred previews must not hide saved text beyond their transport limit.
it.each([
  ['web_fetch', 2500, 1],
  ['WebFetch', 20000, 2]
] as const)(
  'loads saved %s text only after explicitly expanding its bounded preview',
  async (toolName, repetitions, count) => {
    const user = userEvent.setup()
    const topicId = `web-fetch-${toolName}`
    const ref = { topicId, messageId: 'message-1', toolCallId: 'fetch-1' }
    const url = 'https://example.com/saved?token=PRIVATE_QUERY_TOKEN'
    const content = 'Saved page text. '.repeat(repetitions) + 'FINAL SAVED SECTION'
    const pages = Array.from({ length: count }, (_, i) => ({ url: url + i, title: `Saved page ${i}`, content }))
    const saved = JSON.stringify(pages)
    const rangeSize = 256 * 1024
    const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (_route, input) => {
      const options = input as { purpose: string; cursor?: number }
      const cursor = options.cursor ?? 0
      return {
        ok: true,
        data:
          options.purpose === 'preview'
            ? {
                status: 'ready',
                purpose: 'preview',
                truncated: true,
                output: pages.map((page) => ({ ...page, content: content.slice(0, 8192) }))
              }
            : options.purpose === 'full'
              ? { status: 'ready', purpose: 'full', output: pages }
              : {
                  status: 'ready',
                  purpose: 'text-range',
                  text: saved.slice(cursor, cursor + rangeSize),
                  ...(cursor + rangeSize < saved.length ? { nextCursor: cursor + rangeSize } : {})
                }
      }
    })
    const part: CherryMessagePart = {
      ...(toolName === 'web_fetch' ? { type: 'tool-web_fetch' as const } : { type: 'dynamic-tool' as const, toolName }),
      toolCallId: ref.toolCallId,
      state: 'output-available',
      input: { urls: [url] },
      output: { $deferredToolResult: ref }
    }
    try {
      render(<ToolPartRenderer view={projectToolCall(part)!} />)
      if (count === 1) expect(await screen.findByText('Saved page 0')).toBeVisible()
      else expect(await screen.findByText(String(count))).toBeVisible()
      expect(request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.objectContaining({ purpose: 'full' }))
      await user.click(screen.getByRole('button'))
      expect(await screen.findByText(i18next.t('error.truncatedBadge'))).toBeVisible()
      expect(screen.queryByText(/FINAL SAVED SECTION/)).not.toBeInTheDocument()
      expect(request).not.toHaveBeenCalledWith('ai.tool.get_result', expect.objectContaining({ purpose: 'full' }))
      await user.click(screen.getByRole('button', { name: i18next.t('common.expand') }))
      const extracts = await screen.findAllByText(/FINAL SAVED SECTION/)
      expect(extracts).toHaveLength(count)
      for (const extract of extracts) expect(extract.textContent).toBe(content)
      expect(document.body.textContent).not.toContain('PRIVATE_QUERY_TOKEN')
      expect(request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'full' })
    } finally {
      request.mockRestore()
    }
  }
)
