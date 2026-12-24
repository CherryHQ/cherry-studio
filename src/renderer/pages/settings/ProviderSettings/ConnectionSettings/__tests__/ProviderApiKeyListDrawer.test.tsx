import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import ProviderApiKeyListDrawer from '@renderer/pages/settings/ProviderSettings/ConnectionSettings/ProviderApiKeyListDrawer'
import { toast } from '@renderer/services/toast'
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

function expectNoMutations() {
  expect(addApiKeyMock).not.toHaveBeenCalled()
  expect(updateApiKeyMock).not.toHaveBeenCalled()
  expect(deleteApiKeyMock).not.toHaveBeenCalled()
}

describe('ProviderApiKeyListDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockKeys = []
    addApiKeyMock.mockResolvedValue(undefined)
    updateApiKeyMock.mockResolvedValue(undefined)
    deleteApiKeyMock.mockResolvedValue(undefined)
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

  it('masks the saved key until explicitly revealed and hides it again without saving', async () => {
    const user = userEvent.setup()
    mockKeys = [{ id: 'key-1', key: 'sk-original', isEnabled: true }]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'common.edit' }))
    const input = screen.getByLabelText('settings.provider.api_key.label')
    expect(input).toHaveProperty('type', 'password')
    expect(input).toHaveValue('sk-original')
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.show_key' }))
    expect(input).toHaveProperty('type', 'text')
    expect(input).toHaveValue('sk-original')
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.hide_key' }))
    expect(input).toHaveProperty('type', 'password')
    expect(input).toHaveValue('sk-original')
    expectNoMutations()
  })

  it('starts masked after switching keys, cancelling or reopening the drawer', async () => {
    const user = userEvent.setup()
    mockKeys = [
      { id: 'key-1', key: 'sk-first', isEnabled: true },
      { id: 'key-2', key: 'sk-second', isEnabled: true }
    ]
    const onClose = vi.fn()
    const { rerender } = render(<ProviderApiKeyListDrawer providerId="openai" open onClose={onClose} />)
    const input = () => screen.getByLabelText('settings.provider.api_key.label')
    const reveal = async () => {
      await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.show_key' }))
      expect(input()).toHaveProperty('type', 'text')
    }

    await user.click(screen.getAllByRole('button', { name: 'common.edit' })[0])
    await reveal()
    await user.click(screen.getByRole('button', { name: 'common.edit' }))
    expect(input()).toHaveValue('sk-second')
    expect(input()).toHaveProperty('type', 'password')

    await reveal()
    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    await user.click(screen.getAllByRole('button', { name: 'common.edit' })[1])
    expect(input()).toHaveProperty('type', 'password')

    await reveal()
    rerender(<ProviderApiKeyListDrawer providerId="openai" open={false} onClose={onClose} />)
    rerender(<ProviderApiKeyListDrawer providerId="openai" open onClose={onClose} />)
    await user.click(screen.getAllByRole('button', { name: 'common.edit' })[1])
    expect(input()).toHaveProperty('type', 'password')
    expectNoMutations()
  })

  it('preserves the selected key when only its label changes', async () => {
    const user = userEvent.setup()
    mockKeys = [
      { id: 'key-1', key: 'sk-other', isEnabled: true },
      { id: 'key-2', key: 'sk-original', label: 'Main', isEnabled: true }
    ]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    await user.click(screen.getAllByRole('button', { name: 'common.edit' })[1])
    const label = screen.getByPlaceholderText('settings.provider.api_key.label_placeholder')
    await user.clear(label)
    await user.type(label, 'Backup')
    await user.click(screen.getByRole('button', { name: 'common.save' }))

    expect(updateApiKeyMock).toHaveBeenCalledExactlyOnceWith('key-2', { key: 'sk-original', label: 'Backup' })
  })

  it('keeps empty and duplicate drafts masked and editable after warning', async () => {
    const user = userEvent.setup()
    mockKeys = [
      { id: 'key-1', key: 'sk-original', isEnabled: true },
      { id: 'key-2', key: 'sk-other', isEnabled: true }
    ]
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    await user.click(screen.getAllByRole('button', { name: 'common.edit' })[0])
    const input = screen.getByLabelText('settings.provider.api_key.label')
    for (const [value, warning] of [
      ['   ', 'settings.provider.api.key.error.empty'],
      [' sk-other ', 'settings.provider.api.key.error.duplicate']
    ]) {
      await user.clear(input)
      await user.type(input, value)
      await user.click(screen.getByRole('button', { name: 'common.save' }))
      expect(toast.warning).toHaveBeenLastCalledWith(warning)
      expectNoMutations()
      expect(input).toHaveProperty('type', 'password')
      expect(input).toHaveValue(value)
      expect(input).toBeEnabled()
    }
    await user.type(input, 'fixed')
    expect(input).toHaveValue(' sk-other fixed')
  })

  it('masks a new key while typing and pasting and trims only on save', async () => {
    const user = userEvent.setup()
    render(<ProviderApiKeyListDrawer providerId="openai" open onClose={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'settings.provider.api_setup.add_key' }))
    const input = screen.getByLabelText('settings.provider.api_key.label')
    expect(input).toHaveProperty('type', 'password')
    await user.type(input, ' sk-')
    await user.paste('new ')
    expect(input).toHaveProperty('type', 'password')
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.show_key' }))
    expect(input).toHaveProperty('type', 'text')
    expect(input).toHaveValue(' sk-new ')
    await user.click(screen.getByRole('button', { name: 'settings.provider.api_key.hide_key' }))
    expect(input).toHaveProperty('type', 'password')
    expect(input).toHaveValue(' sk-new ')
    expectNoMutations()
    await user.click(screen.getByRole('button', { name: 'common.save' }))
    expect(addApiKeyMock).toHaveBeenCalledExactlyOnceWith('sk-new', undefined)
  })
})
