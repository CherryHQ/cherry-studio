import { render, screen } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'

import { ConversationRowStatus } from '../ConversationRowStatus'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('ConversationRowStatus', () => {
  it('keeps the stream overlay hidden while a preview holds the expanded title layout', () => {
    render(<ConversationRowStatus status="pending" />)

    // The preview retains mr-0, so a visible pinned overlay would overlap the title.
    expect(screen.getByRole('img', { name: 'message.tools.status.running' })).toHaveClass(
      'group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-0'
    )
  })

  it('steps the stream overlay aside when the action rail is pinned', () => {
    render(<ConversationRowStatus status="pending" testId="row-status" />)

    // A pinned rail stays expanded at rest; without this offset the overlay
    // would sit underneath the pin button.
    expect(screen.getByTestId('row-status')).toHaveClass(
      'group-has-[[data-resource-list-item-actions][data-pinned=true]]:right-7'
    )
  })
  it('renders an inline error as a labeled badge instead of an unlabeled icon', () => {
    render(<ConversationRowStatus inline status="error" testId="row-status" />)

    const badge = screen.getByTestId('row-status')
    expect(badge).toHaveTextContent('message.tools.status.error')
    expect(badge).toHaveAccessibleName('message.tools.status.error')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('renders pending status with a static semantic indicator instead of an infinite spinner', () => {
    const { container } = render(<ConversationRowStatus status="pending" testId="row-status" />)

    expect(screen.getByTestId('row-status')).toHaveAccessibleName('message.tools.status.running')
    expect(container.querySelector('svg.lucide-circle-dot')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
  })
})
