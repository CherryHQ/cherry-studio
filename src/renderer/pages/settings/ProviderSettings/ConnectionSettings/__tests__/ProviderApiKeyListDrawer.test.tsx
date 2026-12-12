import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ProviderApiKeyListDrawer from '@renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer'
import type { ApiKeyEntry } from '@shared/data/types/provider'

const addApiKeyMock = vi.fn()
const updateApiKeyMock = vi.fn()
const deleteApiKeyMock = vi.fn()

let mockKeys: ApiKeyEntry[] = []

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key
    })
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderApiKeys: () => ({
    data: { keys: mockKeys }
  }),
  useProviderMutations: () => ({
    addApiKey: addApiKeyMock,
    updateApiKey: updateApiKeyMock,
    deleteApiKey: deleteApiKeyMock
  })
}))

vi.mock('../../primitives/ProviderSettingsDrawer', () => ({
  default: ({ children, footer, open }: any) =>
    open ? (
      <div>
        {children}
        {footer}
      </div>
    ) : null
}))

describe('ProviderApiKeyListDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockKeys = []
    addApiKeyMock.mockResolvedValue(undefined)
    updateApiKeyMock.mockResolvedValue(undefined)
    deleteApiKeyMock.mockResolvedValue(undefined)
    ;(window as any).toast = {
      error: vi.fn(),
      warning: vi.fn()
    }
  })

  it('creates new drafts via addApiKey with the trimmed key value', async () => {
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api_setup.add_key' }))
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
      target: { value: ' sk-new ' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(addApiKeyMock).toHaveBeenCalledWith('sk-new', undefined)
    })
  })

  it('saves edits to an existing key via updateApiKey without touching other entries', async () => {
    mockKeys = [
      { id: 'key-1', key: 'sk-old', label: 'Main', isEnabled: true },
      { id: 'key-2', key: 'sk-other', isEnabled: true }
    ]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    fireEvent.click(screen.getAllByRole('button', { name: 'common.edit' })[0])
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
      target: { value: 'sk-rotated' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateApiKeyMock).toHaveBeenCalledWith('key-1', { key: 'sk-rotated', label: 'Main' })
    })
    expect(addApiKeyMock).not.toHaveBeenCalled()
    expect(deleteApiKeyMock).not.toHaveBeenCalled()
  })

  it.each([
    { providerId: 'cherryin', label: 'OAuth', expectedLabel: '' },
    { providerId: 'cherryin', label: 'Main', expectedLabel: 'Main' },
    { providerId: 'openai', label: 'OAuth', expectedLabel: 'OAuth' }
  ])(
    'saves a replacement key with label "$expectedLabel" for $providerId / $label',
    async ({ providerId, label, expectedLabel }) => {
      mockKeys = [{ id: 'key-1', key: 'sk-old', label, isEnabled: true }]
      render(<ProviderApiKeyListDrawer providerId={providerId} open onClose={vi.fn()} />)

      fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
      fireEvent.change(screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder'), {
        target: { value: 'sk-rotated' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

      await waitFor(() => {
        expect(updateApiKeyMock).toHaveBeenCalledWith('key-1', { key: 'sk-rotated', label: expectedLabel })
      })
    }
  )

  it('saves a label-only edit to a CherryIN OAuth key', async () => {
    mockKeys = [{ id: 'key-1', key: 'sk-old', label: 'OAuth', isEnabled: true }]
    render(<ProviderApiKeyListDrawer providerId="cherryin" open onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
    fireEvent.change(screen.getByPlaceholderText('settings.provider.api_key.label_placeholder'), {
      target: { value: ' Personal ' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(updateApiKeyMock).toHaveBeenCalledWith('key-1', { key: 'sk-old', label: 'Personal' })
    })
  })

  it('saves a personal label when replacing a CherryIN OAuth key', async () => {
    mockKeys = [{ id: 'key-1', key: 'sk-old', label: 'OAuth', isEnabled: true }]
    const user = userEvent.setup()
    render(<ProviderApiKeyListDrawer providerId="cherryin" open onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'common.edit' }))
    const key = screen.getByPlaceholderText('settings.provider.api.key.new_key.placeholder')
    await user.clear(key)
    await user.type(key, 'sk-new')
    const label = screen.getByPlaceholderText('settings.provider.api_key.label_placeholder')
    await user.clear(label)
    await user.type(label, ' Personal ')
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    expect(updateApiKeyMock).toHaveBeenCalledWith('key-1', { key: 'sk-new', label: 'Personal' })
  })

  it('toggles enablement via updateApiKey with only the isEnabled change', async () => {
    mockKeys = [{ id: 'key-1', key: 'sk-a', isEnabled: true }]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('switch'))

    await waitFor(() => {
      expect(updateApiKeyMock).toHaveBeenCalledWith('key-1', { isEnabled: false })
    })
  })

  it('never renders a short stored key as plain text', () => {
    mockKeys = [{ id: 'key-1', key: 'short', isEnabled: true }]

    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    expect(screen.queryByText('short')).not.toBeInTheDocument()
    expect(screen.getByText('••••••••')).toBeInTheDocument()
  })

  it('removes a key via deleteApiKey by id', async () => {
    mockKeys = [{ id: 'key-1', key: 'sk-a', isEnabled: true }]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))

    await waitFor(() => {
      expect(deleteApiKeyMock).toHaveBeenCalledWith('key-1')
    })
  })
})
