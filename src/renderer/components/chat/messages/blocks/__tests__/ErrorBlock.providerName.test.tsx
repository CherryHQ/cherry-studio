import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Provider } from '@shared/data/types/provider'

import type { MessageListActions, MessageListItem } from '../../types'

// BUG-29078: this suite renders with the real react-i18next <Trans>, because the bug only
// appears when the interpolated translation string is parsed for markup.
const mocks = vi.hoisted(() => ({ actions: {} as MessageListActions }))

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => mocks.actions
}))

import { initI18n } from '@renderer/i18n/resolver'

import ErrorBlock from '../ErrorBlock'

const message: MessageListItem = {
  id: 'message-1',
  role: 'assistant',
  topicId: 'topic-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  status: 'success',
  model: {
    id: 'gpt-test',
    name: 'GPT Test',
    provider: 'openai'
  }
}

describe('ErrorBlock provider link text', () => {
  beforeAll(async () => {
    await initI18n()
  })

  afterEach(() => {
    mockUseQuery.mockReset()
  })

  it('renders a provider name that contains markup literally', () => {
    const providerId = 'mcv-backup-markup'
    const providerName = 'Backup <strong>QA</strong>'
    mocks.actions = { navigateToRoute: vi.fn() }
    MockUseDataApiUtils.mockQueryData('/providers/:providerId', {
      id: providerId,
      name: providerName
    } as unknown as Provider)

    const { container } = render(
      <ErrorBlock
        partId="part-1"
        error={{
          name: 'MissingFinishReasonError',
          message: 'Incomplete',
          stack: null,
          i18nKey: 'missing_finish_reason',
          providerId
        }}
        message={message}
      />
    )

    const link = screen.getByRole('button', { name: providerName })
    expect(link).toBeVisible()
    expect(link.textContent).toBe(providerName)
    expect(container.querySelector('strong')).toBeNull()
  })
})
