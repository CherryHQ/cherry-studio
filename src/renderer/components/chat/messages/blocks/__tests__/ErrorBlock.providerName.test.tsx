import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import { CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import type { Provider } from '@shared/data/types/provider'

import type { MessageListActions, MessageListItem } from '../../types'

// BUG-29078: this suite renders with the real react-i18next <Trans>, because the bug only
// appears when the interpolated translation string is parsed for markup.
const mocks = vi.hoisted(() => ({ actions: {} as MessageListActions }))

vi.mock('../../MessageListProvider', () => ({
  useMessageListActions: () => mocks.actions
}))

import { loggerService } from '@logger'
import enUS from '@renderer/i18n/locales/en-us.json'
import i18n, { initI18n } from '@renderer/i18n/resolver'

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
    await i18n.changeLanguage('en-US')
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

  // BUG-20799: a custom provider id is not a translation key, so the heading must use the configured name.
  it('names a custom provider in the heading without a translation lookup of its id', () => {
    const providerId = '0b6f6f0e-6c3d-4f0a-9d53-2f4f0d7c9a11'
    const providerName = 'Acme Gateway'
    mocks.actions = {}
    MockUseDataApiUtils.mockQueryData('/providers/:providerId', {
      id: providerId,
      name: providerName
    } as unknown as Provider)
    const missingKeys: string[] = []
    const onMissingKey = (_languages: readonly string[], _namespace: string, key: string) => missingKeys.push(key)
    const logError = vi.spyOn(loggerService, 'error').mockImplementation(() => {})
    i18n.on('missingKey', onMissingKey)

    try {
      render(
        <ErrorBlock
          partId="part-1"
          error={{
            name: 'Error',
            message: 'Sign-in expired',
            stack: null,
            i18nKey: 'chat.provider_sign_in_required',
            providerId
          }}
          message={message}
        />
      )

      expect(screen.getByText(i18n.t('error.chat.provider_sign_in_required', { provider: providerName }))).toBeVisible()
      expect(missingKeys).toEqual([])
      expect(logError.mock.calls.flat().filter((entry) => String(entry).includes(providerId))).toEqual([])
    } finally {
      i18n.off('missingKey', onMissingKey)
      logError.mockRestore()
    }
  })

  it('keeps the localized label for a built-in provider', () => {
    mocks.actions = {}
    MockUseDataApiUtils.mockQueryData('/providers/:providerId', {
      id: 'openai',
      name: 'Renamed'
    } as unknown as Provider)

    render(
      <ErrorBlock
        partId="part-1"
        error={{
          name: 'Error',
          message: 'Sign-in expired',
          stack: null,
          i18nKey: 'chat.provider_sign_in_required',
          providerId: 'openai'
        }}
        message={message}
      />
    )

    expect(
      screen.getByText(i18n.t('error.chat.provider_sign_in_required', { provider: i18n.t('provider.openai') }))
    ).toBeVisible()
  })

  it('drops the name of a provider deleted in settings', () => {
    const providerId = 'mcv-backup-deleted'
    mocks.actions = { navigateToRoute: vi.fn() }
    // Deleting revalidates the entity read into a 404 while SWR keeps the previously loaded row.
    MockUseDataApiUtils.mockQueryResult('/providers/:providerId', {
      data: { id: providerId, name: 'MCV Backup QA' } as unknown as Provider,
      error: DataApiErrorFactory.notFound('Provider', providerId)
    })

    render(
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

    expect(screen.getByRole('button', { name: enUS['error.notice.provider_fallback'] })).toBeVisible()
    expect(screen.queryByText(/MCV Backup QA/)).not.toBeInTheDocument()
  })

  it.each([
    [CHERRYAI_PROVIDER_ID, enUS['chat.input.quota_notice.sign_in_required']],
    [
      OPENAI_CODEX_PROVIDER_ID,
      enUS['error.chat.provider_sign_in_required'].replace('{{provider}}', enUS['provider.openai-codex'])
    ]
  ])('names the provider to sign in to instead of blaming an API key (%s)', (providerId, heading) => {
    mocks.actions = {}

    const { container } = render(
      <ErrorBlock
        partId="part-1"
        error={{
          name: 'ModelUnavailableError',
          message: 'Sign in required',
          stack: null,
          i18nKey: 'chat.provider_sign_in_required',
          providerId
        }}
        message={message}
      />
    )

    expect(screen.getAllByText(heading)).toHaveLength(1)
    expect(container).not.toHaveTextContent(enUS['error.notice.auth.title'])
  })
})
