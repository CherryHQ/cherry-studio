import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { extractMessagePreview, IncomingAgentMessage } from '../IncomingAgentMessage'
import { MessageCaptureModeProvider } from '../MessageCaptureModeContext'

describe('IncomingAgentMessage', () => {
  it('extracts the first non-empty preview line without markdown prefixes', () => {
    expect(extractMessagePreview(undefined)).toBeUndefined()
    expect(extractMessagePreview('\n  \n### Heading summary\nDetails')).toBe('Heading summary')
    expect(extractMessagePreview('> Quoted line\nSecond')).toBe('Quoted line')
    expect(extractMessagePreview('- Bullet item\nBody')).toBe('Bullet item')
  })

  it('hides preview text upon expand, keeps footer visible, and runs sibling action independently', () => {
    const onAction = vi.fn()
    render(
      <IncomingAgentMessage
        disclosureKey="msg:1"
        data-testid="incoming-msg"
        title="From Agent A"
        previewText="Short preview"
        action={{ label: 'Open session', onClick: onAction }}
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

    fireEvent.click(within(root).getByRole('button', { name: 'Open session' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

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
})
