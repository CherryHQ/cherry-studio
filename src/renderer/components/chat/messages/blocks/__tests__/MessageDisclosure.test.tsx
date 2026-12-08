import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateCachedMessageUiStates } from '@renderer/services/messageUiStateCache'

import { MessageDisclosure, useMessageDisclosure } from '../MessageDisclosure'
import { MessagePartsScopeProvider } from '../MessagePartsContext'

function StateIndicator() {
  const { isExpanded } = useMessageDisclosure()
  return <span data-testid="state-indicator">{String(isExpanded)}</span>
}

describe('MessageDisclosure', () => {
  beforeEach(() => {
    invalidateCachedMessageUiStates(['msg-1'])
  })

  it('defaults to collapsed with lazy content and toggles on trigger click', () => {
    render(
      <MessagePartsScopeProvider messageId="msg-1" parts={[]}>
        <MessageDisclosure.Root disclosureKey="test-disclosure" data-testid="disclosure-root">
          <MessageDisclosure.Header>
            <MessageDisclosure.Trigger data-testid="disclosure-trigger">
              <span>Toggle section</span>
              <StateIndicator />
            </MessageDisclosure.Trigger>
          </MessageDisclosure.Header>
          <MessageDisclosure.Content data-testid="disclosure-content">
            <div>Lazy body</div>
          </MessageDisclosure.Content>
        </MessageDisclosure.Root>
      </MessagePartsScopeProvider>
    )

    const trigger = screen.getByTestId('disclosure-trigger')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('state-indicator')).toHaveTextContent('false')
    expect(screen.queryByText('Lazy body')).not.toBeInTheDocument()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('state-indicator')).toHaveTextContent('true')
    expect(screen.getByText('Lazy body')).toBeVisible()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Lazy body')).not.toBeInTheDocument()
  })

  it('supports controlled expanded state and invokes onExpandedChange', () => {
    const onExpandedChange = vi.fn()
    const { rerender } = render(
      <MessageDisclosure.Root expanded={false} onExpandedChange={onExpandedChange}>
        <MessageDisclosure.Header>
          <MessageDisclosure.Trigger>Controlled</MessageDisclosure.Trigger>
        </MessageDisclosure.Header>
        <MessageDisclosure.Content lazy={false}>
          <div>Always mounted</div>
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    )

    expect(screen.getByText('Always mounted')).not.toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Controlled' }))
    expect(onExpandedChange).toHaveBeenCalledWith(true)
    expect(screen.getByRole('button', { name: 'Controlled' })).toHaveAttribute('aria-expanded', 'false')

    rerender(
      <MessageDisclosure.Root expanded onExpandedChange={onExpandedChange}>
        <MessageDisclosure.Header>
          <MessageDisclosure.Trigger>Controlled</MessageDisclosure.Trigger>
        </MessageDisclosure.Header>
        <MessageDisclosure.Content lazy={false}>
          <div>Always mounted</div>
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    )

    expect(screen.getByRole('button', { name: 'Controlled' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Always mounted')).toBeVisible()
  })

  it('keeps sibling Action button independent from Trigger toggle', () => {
    const onAction = vi.fn()
    render(
      <MessageDisclosure.Root defaultExpanded={false}>
        <MessageDisclosure.Header>
          <MessageDisclosure.Trigger data-testid="disclosure-trigger">Summary</MessageDisclosure.Trigger>
          <MessageDisclosure.Action data-testid="disclosure-action" onClick={onAction}>
            Open
          </MessageDisclosure.Action>
        </MessageDisclosure.Header>
        <MessageDisclosure.Content>
          <div>Hidden body</div>
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    )

    fireEvent.click(screen.getByTestId('disclosure-action'))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('disclosure-trigger')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Hidden body')).not.toBeInTheDocument()
  })

  it('defers mounting children until timeout when deferMount is enabled', () => {
    vi.useFakeTimers()
    try {
      render(
        <MessageDisclosure.Root defaultExpanded={false}>
          <MessageDisclosure.Header>
            <MessageDisclosure.Trigger data-testid="deferred-trigger">Details</MessageDisclosure.Trigger>
          </MessageDisclosure.Header>
          <MessageDisclosure.Content deferMount>
            <div>Deferred body</div>
          </MessageDisclosure.Content>
        </MessageDisclosure.Root>
      )

      const trigger = screen.getByTestId('deferred-trigger')
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      expect(screen.queryByText('Deferred body')).not.toBeInTheDocument()

      act(() => {
        vi.runAllTimers()
      })
      expect(screen.getByText('Deferred body')).toBeVisible()

      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('Deferred body')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits expansion ARIA attributes and ignores clicks when expandable is false', () => {
    render(
      <MessageDisclosure.Root defaultExpanded={false}>
        <MessageDisclosure.Header>
          <MessageDisclosure.Trigger expandable={false} data-testid="static-trigger">
            Static header
          </MessageDisclosure.Trigger>
        </MessageDisclosure.Header>
        <MessageDisclosure.Content>
          <div>Never shown</div>
        </MessageDisclosure.Content>
      </MessageDisclosure.Root>
    )

    const trigger = screen.getByTestId('static-trigger')
    expect(trigger).not.toHaveAttribute('aria-expanded')
    expect(trigger).not.toHaveAttribute('aria-controls')
    fireEvent.click(trigger)
    expect(screen.queryByText('Never shown')).not.toBeInTheDocument()
  })
})
