import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { CherryMessagePart } from '@shared/data/types/message'

import { extractMessagePreview, IncomingAgentMessage, SubagentSessionMessage } from '../IncomingAgentMessage'
import { MessageCaptureModeProvider } from '../MessageCaptureModeContext'
import { SubagentStatusProvider } from '../SubagentStatusContext'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => {
      if (key === 'local_agents.session_message_from') return `Message from ${values?.sender}`
      if (key === 'local_agents.session_message_to') return `Message to ${values?.recipient}`
      return key
    }
  })
}))

describe('IncomingAgentMessage', () => {
  it('extracts the first non-empty preview line without markdown prefixes', () => {
    expect(extractMessagePreview(undefined)).toBeUndefined()
    expect(extractMessagePreview('\n  \n### Heading summary\nDetails')).toBe('Heading summary')
    expect(extractMessagePreview('> Quoted line\nSecond')).toBe('Quoted line')
    expect(extractMessagePreview('- Bullet item\nBody')).toBe('Bullet item')
    expect(extractMessagePreview('Diagnostic only: run `pwd` and **status** in [repo](https://example.com)')).toBe(
      'Diagnostic only: run pwd and status in repo'
    )
  })

  it('hides preview text upon expand and keeps footer visible while collapsed', () => {
    render(
      <IncomingAgentMessage
        disclosureKey="msg:1"
        data-testid="incoming-msg"
        title="From Agent A"
        previewText="Short preview"
        footer={<div data-testid="always-footer">Footer notice</div>}>
        <div>Full message body</div>
      </IncomingAgentMessage>
    )

    const root = screen.getByTestId('incoming-msg')
    const trigger = within(root).getByRole('button', { expanded: false })
    expect(trigger).toHaveTextContent('From Agent A')
    expect(trigger).toHaveTextContent('Short preview')
    expect(screen.getByTestId('always-footer')).toBeVisible()
    expect(screen.queryByText('Full message body')).not.toBeInTheDocument()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).not.toHaveTextContent('Short preview')
    expect(screen.getByText('Full message body')).toBeVisible()
  })

  it('expands unopened messages without scroll clipping in capture mode', () => {
    render(
      <MessageCaptureModeProvider captureMode>
        <IncomingAgentMessage
          disclosureKey="msg:capture"
          data-testid="incoming-capture"
          title="From Agent A"
          previewText="Short preview"
          bodyClassName="custom-body-class">
          <div>Full capture message body</div>
        </IncomingAgentMessage>
      </MessageCaptureModeProvider>
    )

    const root = screen.getByTestId('incoming-capture')
    const trigger = within(root).getByRole('button', { expanded: true })
    expect(trigger).not.toHaveTextContent('Short preview')

    const body = screen.getByText('Full capture message body')
    expect(body).toBeVisible()
    const scrollWrapper = body.parentElement as HTMLElement
    expect(scrollWrapper).toHaveClass('overflow-visible', 'custom-body-class')
    expect(scrollWrapper).not.toHaveClass('overflow-auto')
  })

  it('resolves cross-message subagent links via SubagentStatusProvider', () => {
    const openAgentToolFlow = vi.fn()
    const spawnPart: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'spawn-1',
      toolName: 'Agent',
      state: 'output-available',
      input: { description: 'Audit runtime' },
      output: { sessionId: 'worker-1' },
      callProviderMetadata: {
        cherry: {
          transport: 'claude-agent-sdk',
          canonicalTool: {
            kind: 'subagent',
            rawName: 'Agent',
            title: 'Audit runtime',
            sessionId: 'worker-1'
          }
        }
      }
    }

    render(
      <SubagentStatusProvider messageIds={['m1', 'm2']} rows={{ m1: [spawnPart], m2: [] }}>
        <SubagentSessionMessage
          partId="p-msg"
          meta={{
            messageId: 'm-sub',
            direction: 'incoming',
            senderSessionId: 'worker-1',
            recipientSessionId: 'root'
          }}
          previewText="Audit passed"
          openAgentToolFlow={openAgentToolFlow}>
          <div>Detailed worker output</div>
        </SubagentSessionMessage>
      </SubagentStatusProvider>
    )

    const frame = screen.getByTestId('subagent-session-message')
    expect(within(frame).getByRole('button', { expanded: false })).toHaveTextContent('Message from Audit runtime')

    fireEvent.click(within(frame).getByRole('button', { name: 'message.tools.subagentControl.openSubagent' }))
    expect(openAgentToolFlow).toHaveBeenCalledWith({ toolCallId: 'spawn-1', title: 'Audit runtime' })
  })
})
