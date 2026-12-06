import type * as NotionSdk from '@notionhq/client'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import { toast } from '@renderer/services/toast'

import NotionSettings from '../NotionSettings'

const { fetchNotion } = vi.hoisted(() => ({ fetchNotion: vi.fn() }))

vi.mock('@notionhq/client', async (importOriginal) => {
  const sdk = await importOriginal<typeof NotionSdk>()
  return {
    ...sdk,
    Client: class extends sdk.Client {
      constructor(options: ConstructorParameters<typeof sdk.Client>[0]) {
        super({ ...options, fetch: fetchNotion })
      }
    }
  }
})

vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('NotionSettings connection check', () => {
  beforeEach(async () => {
    fetchNotion.mockReset()
    await preferenceService.set('data.integration.notion.api_key', 'test-token')
    await preferenceService.set('data.integration.notion.database_id', 'database-id')
  })

  afterEach(async () => {
    await preferenceService.set('data.integration.notion.api_key', '')
    await preferenceService.set('data.integration.notion.database_id', '')
  })

  it.each([
    {
      status: 200,
      response: { data_sources: [{ id: 'source-id' }] },
      outcome: 'success',
      message: 'settings.data.notion.check.success'
    },
    {
      status: 400,
      response: { code: 'validation_error', message: 'This database is unavailable for this Notion API version.' },
      outcome: 'error',
      message: 'HTTP 400 · This database is unavailable for this Notion API version.'
    }
  ] as const)('shows the Check result for Notion HTTP $status', async ({ status, response, outcome, message }) => {
    fetchNotion.mockResolvedValueOnce(Response.json(response, { status }))
    render(<NotionSettings />)

    await userEvent.click(screen.getByRole('button', { name: 'settings.data.notion.check.button' }))

    await waitFor(() => expect(toast[outcome]).toHaveBeenCalledWith(message))
    expect(fetchNotion).toHaveBeenCalledWith(
      'https://api.notion.com/v1/databases/database-id',
      expect.objectContaining({ headers: expect.objectContaining({ 'Notion-Version': '2025-09-03' }) })
    )
  })
})
