import { mockUseMutation, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import type { ModelSyncConflict } from '@shared/data/api/schemas/models'

import { ModelSyncConflictReview } from '../ModelSyncConflictReview'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

const conflictPath = '/model-sync-conflicts/:uniqueModelId*'
const id = 'custom::sample/model'
const review: ModelSyncConflict = {
  version: 'a'.repeat(64),
  canResolve: true,
  changes: [{ field: 'group', local: 'Local model group', remote: 'Remote model group' }]
}

it('shows both values and submits only the version the user has reviewed', async () => {
  const user = userEvent.setup()
  const trigger = vi.fn().mockResolvedValue(undefined)
  mockUseMutation.mockReturnValue({ trigger, isLoading: false, error: undefined })
  MockUseDataApiUtils.mockQueryData(conflictPath, review)
  const { rerender } = render(<ModelSyncConflictReview id={id} saving={false} />)

  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('Local model group')).toBeVisible()
  expect(within(dialog).getByText('Remote model group')).toBeVisible()
  const nextReview = {
    ...review,
    version: 'b'.repeat(64),
    changes: [
      { field: 'group' as const, local: 'Local model group', remote: 'Latest remote model group' },
      { field: 'input' as const, local: '[]', remote: null }
    ]
  }
  MockUseDataApiUtils.mockQueryData(conflictPath, nextReview)
  rerender(<ModelSyncConflictReview id={id} saving={false} />)
  const apply = () => screen.getByRole('button', { name: 'settings.models.sync_conflict.use_remote' })
  expect(apply()).toBeDisabled()
  await user.click(apply())
  expect(trigger).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'common.cancel' }))
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  expect(screen.getByText('Latest remote model group')).toBeVisible()
  expect(screen.getByText('[]')).toBeVisible()
  expect(screen.getByText('common.default')).toBeVisible()
  await user.click(apply())
  expect(trigger).toHaveBeenCalledExactlyOnceWith({
    params: { uniqueModelId: id },
    body: { version: nextReview.version, choice: 'remote' }
  })
})

it('blocks applying a remote model enable without blocking the local choice', async () => {
  const user = userEvent.setup()
  const trigger = vi.fn().mockResolvedValue(undefined)
  mockUseMutation.mockReturnValue({ trigger, isLoading: false, error: undefined })
  MockUseDataApiUtils.mockQueryData(conflictPath, {
    ...review,
    canUseRemote: false,
    changes: [{ field: 'isEnabled', local: 'false', remote: 'true' }]
  } satisfies ModelSyncConflict)
  render(<ModelSyncConflictReview id={id} saving={false} />)

  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText('settings.models.sync_conflict.blocked')).toBeVisible()
  expect(within(dialog).getByRole('button', { name: 'settings.models.sync_conflict.use_remote' })).toBeDisabled()
  await user.click(within(dialog).getByRole('button', { name: 'settings.models.sync_conflict.keep_local' }))
  expect(trigger).toHaveBeenCalledExactlyOnceWith({
    params: { uniqueModelId: id },
    body: { version: review.version, choice: 'local' }
  })
})

it('restores a saved configuration only after confirming the reviewed version', async () => {
  const user = userEvent.setup()
  const trigger = vi.fn().mockResolvedValue(undefined)
  mockUseMutation.mockReturnValue({ trigger, isLoading: false, error: undefined })
  MockUseDataApiUtils.mockQueryData(conflictPath, { ...review, savedConfiguration: true } satisfies ModelSyncConflict)
  render(<ModelSyncConflictReview id={id} saving={false} />)

  const restore = 'settings.models.sync_conflict.restore_configuration'
  await user.click(screen.getByRole('button', { name: restore }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('settings.models.sync_conflict.saved_description')).toBeVisible()
  expect(dialog.getByText('Local model group')).toBeVisible()
  expect(dialog.getByText('Remote model group')).toBeVisible()
  expect(trigger).not.toHaveBeenCalled()
  await user.click(dialog.getByRole('button', { name: restore }))
  expect(trigger).toHaveBeenCalledExactlyOnceWith({
    params: { uniqueModelId: id },
    body: { version: review.version, choice: 'recover' }
  })
})
