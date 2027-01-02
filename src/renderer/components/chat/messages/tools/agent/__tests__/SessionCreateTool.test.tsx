import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  copyText: vi.fn().mockResolvedValue(undefined),
  setCopied: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'message.tools.sessionCreate.created': 'Started a new session',
        'message.tools.sessionCreate.firstMessage': 'First message',
        'message.tools.sessionCreate.inheritedContext': 'Using this agent and workspace',
        'message.tools.sessionCreate.open': 'Open session',
        'message.tools.sessionCreate.sessionId': 'Session ID',
        'agent.toolPermission.workingDirectory': 'Working directory',
        'agent.session_delivery.status.delivering': 'Delivering',
        'message.tools.cancelled': 'Cancelled',
        'message.tools.error': 'Error',
        'common.copy': 'Copy',
        'common.copied': 'Copied'
      })[key] ?? key
  })
}))
vi.mock('../../../MessageListProvider', () => ({
  useOptionalMessageListActions: () => ({
    copyText: mocks.copyText,
    notifyError: vi.fn()
  })
}))
vi.mock('@renderer/hooks/useTemporaryValue', () => ({
  useTemporaryValue: () => [false, mocks.setCopied]
}))
import { SessionCreateTool } from '../SessionCreateTool'

function Harness(props: Parameters<typeof SessionCreateTool>[0]) {
  const presentation = SessionCreateTool(props)
  return (
    <>
      {presentation.header}
      {presentation.renderBody?.()}
    </>
  )
}

describe('SessionCreateTool', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('presents the new session as a background branch instead of raw MCP JSON', () => {
    render(
      <Harness
        input={{ title: 'Research pricing', message: 'Compare the three enterprise plans and cite each source.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                sessionId: 'session-research',
                delivery: { status: 'delivering' }
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('Research pricing')).toBeInTheDocument()
    expect(screen.getByText('Compare the three enterprise plans and cite each source.')).toBeInTheDocument()
    expect(screen.getByText('Delivering')).toBeInTheDocument()
    expect(screen.getByText('session-research')).toBeInTheDocument()
    expect(screen.queryByText(/"sessionId"/)).not.toBeInTheDocument()
  })

  it('names the target Agent without claiming inherited context for a cross-Agent create', () => {
    render(
      <Harness
        input={{ title: 'Research pricing', message: 'Compare plans.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                agentId: 'agent-b',
                sessionId: 'session-research',
                delivery: {
                  sender: { agentId: 'agent-a' },
                  receiver: { agentId: 'agent-b' },
                  receiverSnapshot: { agentName: 'Various Scripts' }
                }
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('Various Scripts / Research pricing')).toBeInTheDocument()
    expect(screen.queryByText('Using this agent and workspace')).toBeNull()
  })

  it('keeps inherited context and omits the Agent name for a same-Agent create', () => {
    render(
      <Harness
        input={{ title: 'Research pricing', message: 'Compare plans.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                sessionId: 'session-research',
                delivery: {
                  sender: { agentId: 'agent-a' },
                  receiver: { agentId: 'agent-a' },
                  receiverSnapshot: { agentName: 'Various Scripts' }
                }
              })
            }
          ]
        }}
      />
    )

    expect(screen.getByText('Research pricing')).toBeInTheDocument()
    expect(screen.getByText('Using this agent and workspace')).toBeInTheDocument()
    expect(screen.queryByText(/Various Scripts/)).toBeNull()
  })

  it.each([
    { target: { cwd: '/projects/data' }, shown: '/projects/data' },
    { target: { workspace_id: 'workspace-data' }, shown: undefined }
  ])('does not claim an inherited workspace when the caller chose one: $target', ({ target, shown }) => {
    render(
      <Harness
        input={{ title: 'Process data', message: 'Read data.csv.', ...target }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                sessionId: 'session-data',
                delivery: { sender: { agentId: 'agent-a' }, receiver: { agentId: 'agent-a' } }
              })
            }
          ]
        }}
      />
    )

    expect(screen.queryByText('Using this agent and workspace')).toBeNull()
    if (shown) expect(screen.getByText(shown)).toBeInTheDocument()
    else expect(screen.queryByText(/Working directory/)).toBeNull()
  })

  it('copies the durable session id', async () => {
    const user = userEvent.setup()
    render(
      <Harness
        input={{ message: 'Do the work.' }}
        output={{
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, sessionId: 'session-copy', delivery: { status: 'accepted' } })
            }
          ]
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Copy' }))

    expect(mocks.copyText).toHaveBeenCalledWith('session-copy', { successMessage: 'Copied' })
    expect(mocks.setCopied).toHaveBeenCalledWith(true)
  })

  it.each([
    { props: { hasError: true, status: 'error' as const }, label: 'Error' },
    { props: { status: 'cancelled' as const }, label: 'Cancelled' }
  ])('does not claim a failed or cancelled create succeeded', ({ props, label }) => {
    render(<Harness {...props} input={{ title: 'Research pricing', message: 'Compare plans.' }} />)

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Started a new session')).toBeNull()
  })
})
