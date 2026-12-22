import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toolResultService } from '@renderer/services/aiTransport'
import type { AiToolResultResponse } from '@shared/ai/transport'

import { MessagePartsScopeProvider } from '../../../blocks/MessagePartsContext'
import type { ToolCallView } from '../../model/toolCallView'

const navigateToRoute = vi.hoisted(() => vi.fn())

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUI>())

vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({ navigateToRoute }),
  useOptionalMessageListTopicId: () => 'topic-1'
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'message.tools.sessionCreate.created': 'Session created',
        'message.tools.sessionCreate.open': 'Open session',
        'message.tools.sessionCreate.untitled': 'Untitled session',
        'message.tools.sessionRead.read': 'Read conversation',
        'message.tools.sessionSearch.found': 'Found session',
        'message.tools.sessionSend.sent': 'Sent to'
      })[key] ?? key
  })
}))

import { SessionResultCards } from '../../SessionResultCards'
import { SessionTargetLink } from '../SessionTargetLink'

function toolView(name: string, response: unknown, input?: Record<string, unknown>): ToolCallView {
  return {
    id: name,
    identity: {
      toolCallId: name,
      wireName: name,
      displayName: name,
      toolType: 'builtin',
      mcp: { serverId: 'cherry-tools', serverName: 'cherry-tools', toolName: name }
    },
    input,
    execution: {
      phase: 'done',
      output: { storage: 'inline', raw: response, isError: false }
    },
    turnEnded: false
  }
}

function renderCards(toolCalls: ToolCallView[]) {
  return render(
    <MessagePartsScopeProvider messageId="message-1" parts={[]}>
      <SessionResultCards toolCalls={toolCalls} />
    </MessagePartsScopeProvider>
  )
}

describe('SessionResultCards', () => {
  beforeEach(() => {
    navigateToRoute.mockReset()
  })

  afterEach(() => {
    toolResultService.invalidateTopic('topic-1')
    vi.restoreAllMocks()
  })

  it('reveals the full session title when its navigation link receives keyboard focus', async () => {
    const user = userEvent.setup()
    const sessionName = 'A long session title that may be truncated in a narrow message pane'
    renderCards([toolView('session_create', { ok: true, sessionId: 'session-created' }, { title: sessionName })])

    const title = screen.getByRole('link', { name: `Open session: ${sessionName}` })
    await user.tab()
    expect(title).toHaveFocus()
    expect(await screen.findByRole('tooltip', { name: sessionName })).toBeInTheDocument()

    await user.keyboard('{Enter}')
    expect(navigateToRoute).toHaveBeenCalledWith({ path: '/app/agents', query: { sessionId: 'session-created' } })
  })

  it('reveals a title from keyboard focus when navigation is unavailable', async () => {
    const user = userEvent.setup()
    const label = 'A session whose destination is unavailable'
    render(<SessionTargetLink label={label} />)
    const title = screen.getByText(label)

    await user.tab()
    expect(title).toHaveFocus()
    expect(await screen.findByRole('tooltip', { name: label })).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('opens completed create and send targets directly', async () => {
    const user = userEvent.setup()
    renderCards([
      toolView('session_create', { ok: true, sessionId: 'session-created' }, { title: 'Research session' }),
      toolView('session_send', {
        ok: true,
        delivery: {
          receiver: { sessionId: 'session-build' },
          receiverSnapshot: { agentName: 'Builder', sessionName: 'Build session' }
        }
      })
    ])

    expect(screen.getByText('Session created')).toBeInTheDocument()
    expect(screen.getByText('Sent to')).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Open session: Research session' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({
      path: '/app/agents',
      query: { sessionId: 'session-created' }
    })
    await user.click(screen.getByRole('link', { name: 'Open session: Builder / Build session' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({
      path: '/app/agents',
      query: { sessionId: 'session-build' }
    })
  })

  it('keeps a consumed execution failure visible in a folded session shortcut', () => {
    renderCards([
      toolView('session_send', {
        ok: true,
        delivery: { status: 'consumed', outcome: 'failed', receiver: { sessionId: 'session-build' } }
      })
    ])

    expect(screen.getByText('agent.session_delivery.status.consumed')).toBeInTheDocument()
    expect(screen.getByText('agent.session_delivery.execution_failed')).toBeInTheDocument()
  })

  it('names the target Agent in the open button for a cross-Agent create', () => {
    renderCards([
      toolView(
        'session_create',
        {
          ok: true,
          agentId: 'agent-b',
          sessionId: 'session-created',
          delivery: {
            sender: { agentId: 'agent-a' },
            receiver: { agentId: 'agent-b' },
            receiverSnapshot: { agentName: 'Various Scripts', sessionName: 'Research session' }
          }
        },
        { title: 'Research session' }
      )
    ])

    expect(screen.getByRole('link', { name: 'Open session: Various Scripts / Research session' })).toBeInTheDocument()
  })

  it('opens a searched agent session and a read chat topic on their own surfaces', async () => {
    const user = userEvent.setup()
    renderCards([
      toolView('session_search', {
        sessions: [{ sessionId: 'session-found', sessionName: 'Deep research chat' }]
      }),
      toolView('session_read', { source: 'topic', sessionId: 'topic-read', messages: [] })
    ])

    expect(screen.getByText('Found session')).toBeInTheDocument()
    expect(screen.getByText('Read conversation')).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Open session: Deep research chat' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({
      path: '/app/agents',
      query: { sessionId: 'session-found' }
    })
    await user.click(screen.getByRole('link', { name: 'Open session: Untitled session' }))
    expect(navigateToRoute).toHaveBeenLastCalledWith({
      path: '/app/chat',
      query: { topicId: 'topic-read' }
    })
  })

  it('loads persisted search results in the message scope and opens the full result', async () => {
    const user = userEvent.setup()
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({
      status: 'ready',
      purpose: 'preview',
      output: {
        metadata: { type: 'mcp', serverId: 'cherry-tools' },
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              sessions: [{ sessionId: 'saved-session', sessionName: 'Saved discussion' }]
            })
          }
        ]
      }
    })
    renderCards([
      toolView('session_search', {
        $persistedToolOutput: {
          shape: 'text',
          fileEntryId: 'entry-1',
          vfsFilename: 'vfs_1.txt',
          head: '{"sessions":[',
          tail: ']}',
          totalChars: 50000,
          totalLines: 100
        }
      })
    ])

    await user.click(await screen.findByRole('link', { name: 'Open session: Saved discussion' }))
    expect(request).toHaveBeenCalledWith('ai.tool.get_result', {
      topicId: 'topic-1',
      messageId: 'message-1',
      toolCallId: 'session_search',
      purpose: 'preview'
    })
    expect(navigateToRoute).toHaveBeenCalledWith({ path: '/app/agents', query: { sessionId: 'saved-session' } })
  })

  it('does not turn unavailable deferred output into a navigation target', async () => {
    const result = Promise.withResolvers<AiToolResultResponse>()
    const request = vi.spyOn(ipcApi, 'request').mockReturnValue(result.promise)
    const ref = { topicId: 'topic-1', messageId: 'message-1', toolCallId: 'session_read' }
    renderCards([toolView('session_read', { $deferredToolResult: ref }, { session_id: 'missing-session' })])
    await waitFor(() => expect(request).toHaveBeenCalledWith('ai.tool.get_result', { ...ref, purpose: 'preview' }))
    await act(async () => {
      result.resolve({ status: 'unavailable' })
    })
    expect(screen.queryByRole('link', { name: /Open session/ })).not.toBeInTheDocument()
  })
})
