import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { it, expect, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import { toast } from '@renderer/services/toast'

import UpdateDialogPopup from '../UpdateDialogPopup'

vi.mock('@renderer/services/popup', async (original) => await original())
vi.mock('@renderer/hooks/useAppUpdateState', () => ({ useAppUpdateState: () => ({ updateAppUpdateState: vi.fn() }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockRejectedValue(new Error('IPC disconnected')) } }))
vi.mock('../UpgradeReleaseNotes', () => ({ UpgradeReleaseNotes: () => null }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

it('explains a rejected install request and re-enables installation', async () => {
  render(<PopupHost />)
  act(() => {
    void UpdateDialogPopup.show({ releaseInfo: null })
  })
  const button = await screen.findByRole('button', { name: 'update.install' })
  fireEvent.click(button)
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('update.installError')))
  expect(button).toBeEnabled()
})
