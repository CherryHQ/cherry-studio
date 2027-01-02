import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { SWRConfig } from 'swr'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import type * as UI from '@cherrystudio/ui'
import enUS from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type {
  PreferenceSyncStatus,
  PromptOrderSyncConflict,
  PromptSyncConflict
} from '@shared/ipc/schemas/preferenceSync'
import type { OutputFor } from '@shared/ipc/types'

import PreferenceConflictReview from '../PreferenceConflictReview'
import SyncSettings from '../SyncSettings'

vi.mock('@cherrystudio/ui', async (load) => load<typeof UI>())
const providerFixtures = vi.hoisted(() => ({ providers: [] as { id: string; name: string }[] }))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({ providers: providerFixtures.providers })
}))

const target = {
  origin: 'https://sync.example.com',
  instanceId: 'a'.repeat(32),
  spaceId: 'workspace',
  deviceId: 'laptop'
}
const enrollment = { ...target, token: 'b'.repeat(43), spaceKey: 'c'.repeat(64) }
const officialTarget = {
  mode: 'official',
  origin: 'https://official-sync.example.com',
  accountId: '551bcaf2-0fd8-403b-accd-258ccd9161d4',
  spaceId: '623608fd-b039-474e-92c5-95034f812e8a',
  deviceId: 'fdc36f37-d43f-4670-90d8-f9f16754162b'
} as const
const pairingRequest = {
  version: 1,
  requestId: 'e99b1aee-df12-40da-9f63-439f85837569',
  accountId: officialTarget.accountId,
  deviceId: officialTarget.deviceId,
  expiresAt: 2_000_000_000_000,
  recipient: 'age1pq1test'
} as const
const pairingResponse = {
  version: 1,
  requestId: pairingRequest.requestId,
  target: officialTarget,
  ciphertext: 'fixture'
} as const
const promptConflict: PromptSyncConflict = {
  id: '18ebdd91-28ed-49a9-b2cd-33bd07129898',
  version: 'a'.repeat(64),
  local: { title: 'Travel plan', content: 'My offline change', visibility: 'restricted' },
  remote: { title: 'Travel planning', content: 'Synced change', visibility: 'global' },
  canPublishLocal: true,
  clearsBindings: true
}
const promptOrderConflict: PromptOrderSyncConflict = {
  key: 'prompt_order/assistant/863d3938-b75c-42ee-81cd-e3d1c2efab4b',
  targetName: 'Planner',
  version: 'b'.repeat(64),
  local: [
    { id: '18ebdd91-28ed-49a9-b2cd-33bd07129898', title: 'Review ticket' },
    { id: 'cf06e507-de33-48ae-b46f-bd5e211d2834', title: 'Compare prices' }
  ],
  remote: [
    { id: 'cf06e507-de33-48ae-b46f-bd5e211d2834', title: 'Compare prices' },
    { id: '18ebdd91-28ed-49a9-b2cd-33bd07129898', title: 'Review ticket' }
  ]
}
const recoveryConfirmationId = '6f434870-5dad-46af-8f2d-95870f3e5c94'
const recoveryConflictId = 'f96ddde8-1361-4f85-98ee-d1f99b2a21d9'
const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: enUS } } })
})

function mount(
  initial: PreferenceSyncStatus = { state: 'local' },
  profiles: OutputFor<'preference_sync.profiles.list'> = { available: false, profiles: [] },
  getPromptReview = () => promptConflict
) {
  let current = initial
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    switch (route) {
      case 'preference_sync.status.get':
        return current
      case 'preference_sync.profiles.list':
        return profiles
      case 'preference_sync.profiles.switch':
        return undefined
      case 'preference_sync.backup_restore.show_copy':
        return undefined
      case 'preference_sync.official.recovery.export':
      case 'preference_sync.backup_restore.export_recovery':
        return current
      case 'preference_sync.recovery.preview':
        return {
          unchanged: 2,
          alreadyPublished: 1,
          needsReview: 3,
          confirmationId: recoveryConfirmationId,
          conflicts: [{ id: recoveryConflictId, key: 'ui.theme_mode' }]
        }
      case 'preference_sync.recovery.conflict':
        return { saved: '"dark"', remote: '"light"' }
      case 'preference_sync.recovery.queue':
        return { queued: 1, skipped: 1 }
      case 'preference_sync.self_hosted.connect':
      case 'preference_sync.self_hosted.resume':
      case 'preference_sync.self_hosted.import_configuration':
        current = { state: 'active', target }
        return current
      case 'preference_sync.self_hosted.pause':
        current = { state: 'paused', target }
        return current
      case 'preference_sync.official.connect':
      case 'preference_sync.official.space.initialize':
      case 'preference_sync.official.pairing.finish':
        current = { state: 'active', target: officialTarget }
        return current
      case 'preference_sync.official.pairing.begin':
        return { request: pairingRequest, fingerprint: 'r'.repeat(43) }
      case 'preference_sync.official.pairing.approve':
        return { response: pairingResponse, fingerprint: 's'.repeat(43) }
      case 'preference_sync.prompt_conflict.get':
        return getPromptReview()
      case 'preference_sync.prompt_order_conflict.get':
        return promptOrderConflict
      case 'preference_sync.prompt_order_conflict.resolve':
      case 'preference_sync.prompt_conflict.resolve':
      case 'preference_sync.preference_conflict.resolve':
        current = { state: 'active', target }
        return current
      default:
        throw new Error('Unexpected command')
    }
  })
  render(
    <I18nextProvider i18n={i18n}>
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <SyncSettings />
      </SWRConfig>
    </I18nextProvider>
  )
  return request
}

const setupName = 'Set up sync'
const connectRoute = 'preference_sync.self_hosted.connect'

it('exports the pre-restore recovery file while sync stays paused', async () => {
  const user = userEvent.setup()
  const request = mount({ state: 'unavailable', backupRestoreHold: true, canShowPreRestoreCopy: true })
  await user.click(await screen.findByRole('button', { name: 'Show pre-restore copy' }))
  expect(request).toHaveBeenCalledWith('preference_sync.backup_restore.show_copy')
  await user.click(screen.getByRole('button', { name: 'Save encrypted recovery copy' }))
  expect(request).toHaveBeenCalledWith('preference_sync.backup_restore.export_recovery')
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Set up sync' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Approve another device' })).not.toBeInTheDocument()
})

it('opens confirmed device approval from a paused official recovery profile', async () => {
  const user = userEvent.setup()
  const request = mount({ state: 'unavailable', backupRestoreHold: true, canApproveOfficialRecoveryPairing: true })
  await user.click(await screen.findByRole('button', { name: 'Approve another device' }))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.change(dialog.getByLabelText('Pairing request'), { target: { value: JSON.stringify(pairingRequest) } })
  await user.click(dialog.getByRole('button', { name: 'Review connection' }))
  const confirm = dialog.getByRole('button', { name: 'Confirm' })
  expect(confirm).toBeDisabled()
  expect(request).not.toHaveBeenCalledWith('preference_sync.official.pairing.approve', expect.anything())
  await user.type(dialog.getByLabelText('Fingerprint from the other device'), 'r'.repeat(43))
  await user.click(confirm)
  expect(request).toHaveBeenCalledWith('preference_sync.official.pairing.approve', {
    request: pairingRequest,
    fingerprint: 'r'.repeat(43),
    confirmed: true
  })
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
})

it('offers the encrypted recovery copy to the original account of a held profile', async () => {
  const user = userEvent.setup()
  const request = mount({
    state: 'unavailable',
    target: officialTarget,
    officialAccountConflict: true,
    canExportOfficialRecovery: true
  })
  await user.click(await screen.findByRole('button', { name: 'Save encrypted recovery copy' }))
  expect(request).toHaveBeenCalledWith('preference_sync.official.recovery.export')
  expect(screen.queryByRole('button', { name: 'Resume sync' })).not.toBeInTheDocument()
})

it.each([target, officialTarget])('reconciles a recovery copy in an active $origin profile', async (target) => {
  const user = userEvent.setup()
  const request = mount({ state: 'active', target })
  await user.click(await screen.findByRole('button', { name: 'Preview recovery copy' }))
  expect(await screen.findByRole('dialog')).toHaveTextContent(
    '1 already published, 2 against unchanged versions, 3 need review.'
  )
  expect(request.mock.calls.map(([route]) => route)).not.toContain('preference_sync.recovery.queue')
  await user.click(screen.getByRole('button', { name: 'Queue for sync' }))
  expect(request).toHaveBeenCalledWith('preference_sync.recovery.queue', {
    confirmationId: recoveryConfirmationId,
    confirmed: true
  })
  expect(await screen.findByText('1 queued for sync. 1 held back after rechecking.')).toBeVisible()
})

it('queues a conflicted setting only after the user inspects and selects the saved value', async () => {
  const user = userEvent.setup()
  const request = mount({ state: 'active', target: officialTarget })
  await user.click(await screen.findByRole('button', { name: 'Preview recovery copy' }))
  const review = within(await screen.findByRole('dialog'))
  expect(review.queryByRole('checkbox', { name: 'Restore this saved value' })).not.toBeInTheDocument()
  await user.click(review.getByRole('button', { name: 'ui.theme_mode' }))
  expect(await review.findByText('"dark"')).toBeVisible()
  expect(review.getByText('"light"')).toBeVisible()
  await user.click(review.getByRole('checkbox', { name: 'Restore this saved value' }))
  await user.click(review.getByRole('button', { name: 'Queue for sync' }))
  expect(request).toHaveBeenCalledWith('preference_sync.recovery.queue', {
    confirmationId: recoveryConfirmationId,
    confirmed: true,
    conflictIds: [recoveryConflictId]
  })
})

async function open(user: ReturnType<typeof userEvent.setup>, input: unknown = enrollment) {
  await user.click(await screen.findByRole('button', { name: setupName }))
  const dialog = within(screen.getByRole('dialog'))
  const field = dialog.getByLabelText('Device enrollment')
  expect(field).toHaveAttribute('type', 'password')
  fireEvent.change(field, { target: { value: JSON.stringify(input) } })
  await user.click(dialog.getByRole('button', { name: 'Review connection' }))
  return dialog
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  providerFixtures.providers = []
})

it('requires review of the official account and destination before activating the supplied enrollment', async () => {
  const request = mount()
  const user = userEvent.setup()
  const enrollment = { ...officialTarget, spaceKey: 'af'.repeat(32) }
  await user.click(await screen.findByRole('button', { name: 'Sync with Cherry Cloud' }))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.change(dialog.getByLabelText('Device enrollment'), { target: { value: JSON.stringify(enrollment) } })
  await user.click(dialog.getByRole('button', { name: 'Review connection' }))
  expect(request).not.toHaveBeenCalledWith('preference_sync.official.connect', expect.anything())
  expect(dialog.getByText(officialTarget.accountId)).toBeVisible()
  expect(dialog.getByText(officialTarget.origin)).toBeVisible()
  expect(dialog.queryByText(enrollment.spaceKey)).toBeNull()
  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  expect(request).toHaveBeenCalledWith('preference_sync.official.connect', { enrollment, confirmed: true })
  expect(request).not.toHaveBeenCalledWith(connectRoute, expect.anything())
})

it('joins through the encrypted response only after reviewing its target and entering the peer fingerprint', async () => {
  const request = mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Sync with Cherry Cloud' }))
  await user.click(screen.getByRole('button', { name: 'Pair with an authorized device' }))
  const dialog = within(screen.getByRole('dialog'))
  await user.click(dialog.getByRole('button', { name: 'Create or resume pairing request' }))
  expect(await dialog.findByLabelText('This device’s fingerprint')).toHaveValue('r'.repeat(43))
  fireEvent.change(dialog.getByLabelText('Encrypted response'), { target: { value: JSON.stringify(pairingResponse) } })
  await user.click(dialog.getByRole('button', { name: 'Review connection' }))
  expect(dialog.getByText(officialTarget.origin)).toBeVisible()
  expect(dialog.getByText(officialTarget.accountId)).toBeVisible()
  expect(dialog.getByRole('button', { name: 'Enable sync' })).toBeDisabled()
  const route = 'preference_sync.official.pairing.finish'
  expect(request).not.toHaveBeenCalledWith(route, expect.anything())

  fireEvent.change(dialog.getByLabelText('Fingerprint from the other device'), { target: { value: 's'.repeat(43) } })
  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  expect(request).toHaveBeenCalledWith(route, {
    response: pairingResponse,
    fingerprint: 's'.repeat(43),
    confirmed: true
  })
})

it('only creates a space after the user chooses to create one in the official setup', async () => {
  const request = mount()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Sync with Cherry Cloud' }))
  const route = 'preference_sync.official.space.initialize'
  expect(request).not.toHaveBeenCalledWith(route, expect.anything())
  await user.click(screen.getByRole('button', { name: 'Create a sync space' }))
  expect(request).toHaveBeenCalledWith(route, { confirmed: true })
  expect(await screen.findByText(officialTarget.origin)).toBeVisible()
})

it('lets a user inspect both prompt versions and deliberately select the synced one', async () => {
  const { id, local, remote, version } = promptConflict
  const request = mount({ state: 'active', target, promptConflicts: [{ id, title: local.title }] })
  const user = userEvent.setup()
  const resolve = 'preference_sync.prompt_conflict.resolve'
  expect(screen.queryByText(remote.content)).not.toBeInTheDocument()

  await user.click(await screen.findByRole('button', { name: 'Review prompt conflicts' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Review prompt conflicts' }))
  expect(request).not.toHaveBeenCalledWith('preference_sync.prompt_conflict.get', expect.anything())
  await user.click(dialog.getByRole('button', { name: local.title }))
  expect(await dialog.findByText(local.content)).toBeVisible()
  expect(dialog.getByText(remote.content)).toBeVisible()
  expect(dialog.getByText(enUS['settings.prompts.conflict.global_links'])).toBeVisible()
  expect(request).not.toHaveBeenCalledWith(resolve, expect.anything())

  await user.click(dialog.getByRole('button', { name: 'Use synced version' }))
  expect(request).toHaveBeenCalledWith(resolve, { id, version, choice: 'remote' })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Review prompt conflicts' })).not.toBeInTheDocument())
})

it('keeps both versions of a prompt ID collision only after explicit confirmation', async () => {
  const { id, local, remote, version } = promptConflict
  const request = mount({ state: 'active', target, promptConflicts: [{ id, title: local.title }] }, undefined, () => ({
    ...promptConflict,
    collision: true,
    canPublishLocal: false,
    clearsBindings: false
  }))
  const user = userEvent.setup()
  const resolve = 'preference_sync.prompt_conflict.resolve'

  await user.click(await screen.findByRole('button', { name: 'Review prompt conflicts' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Review prompt conflicts' }))
  await user.click(dialog.getByRole('button', { name: local.title }))
  expect(await dialog.findByText(local.content)).toBeVisible()
  expect(dialog.getByText(remote.content)).toBeVisible()
  expect(dialog.getByText(enUS['settings.prompts.conflict.collision'])).toBeVisible()
  expect(dialog.queryByRole('button', { name: 'Keep this version' })).not.toBeInTheDocument()
  expect(dialog.queryByRole('button', { name: 'Use synced version' })).not.toBeInTheDocument()
  expect(request).not.toHaveBeenCalledWith(resolve, expect.anything())

  await user.click(dialog.getByRole('button', { name: 'Keep both' }))
  expect(request).toHaveBeenCalledWith(resolve, { id, version, choice: 'both' })
})

it('shows both shared orders under the owning target before submitting an explicit choice', async () => {
  const { key, targetName, version } = promptOrderConflict
  const request = mount({ state: 'active', target, promptOrderConflicts: [{ key, targetName }] })
  const user = userEvent.setup()

  await user.click(await screen.findByRole('button', { name: 'Review prompt conflicts' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Review prompt conflicts' }))
  await user.click(dialog.getByRole('button', { name: 'Order in Planner' }))
  expect(await dialog.findByRole('heading', { name: 'Order in Planner' })).toBeVisible()
  const local = await dialog.findByRole('list', { name: 'This device' })
  const remote = await dialog.findByRole('list', { name: 'Other device' })
  expect(
    within(local)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
  ).toEqual(['Review ticket', 'Compare prices'])
  expect(
    within(remote)
      .getAllByRole('listitem')
      .map((item) => item.textContent)
  ).toEqual(['Compare prices', 'Review ticket'])
  expect(request).not.toHaveBeenCalledWith('preference_sync.prompt_order_conflict.resolve', expect.anything())

  await user.click(dialog.getByRole('button', { name: 'Keep this version' }))
  expect(request).toHaveBeenCalledWith('preference_sync.prompt_order_conflict.resolve', {
    key,
    version,
    choice: 'local'
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

it('requires confirmation before switching to a different local data profile', async () => {
  const personal = 'e623271a-0476-4cf4-852f-30b60f30f1eb'
  const request = mount(
    { state: 'local' },
    {
      available: true,
      profiles: [
        { id: personal, name: 'Personal', current: false },
        { id: '071a91f8-a0e3-48b8-8e57-2d5034395741', name: 'Work', current: true }
      ]
    }
  )
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Manage' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Current profile · Work')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Choose' }))
  expect(dialog.getByRole('heading', { name: 'Personal' })).toBeVisible()
  const route = 'preference_sync.profiles.switch'
  expect(request).not.toHaveBeenCalledWith(route, expect.anything())
  await user.click(dialog.getByRole('button', { name: 'Switch and restart' }))
  expect(request).toHaveBeenCalledWith(route, { mode: 'switch', id: personal, confirmed: true })
})

it('never submits an enrollment before confirming the visible destination', async () => {
  const request = mount()
  const user = userEvent.setup()

  const dialog = await open(user, { ...enrollment, origin: target.origin + '/' })
  expect(request).not.toHaveBeenCalledWith(connectRoute, expect.anything())
  for (const value of Object.values(target)) expect(dialog.getByText(value)).toBeVisible()
  expect(dialog.queryByText(enrollment.token)).toBeNull()
  expect(dialog.queryByText(enrollment.spaceKey)).toBeNull()
  expect(dialog.queryByLabelText('Device enrollment')).toBeNull()

  await user.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request).not.toHaveBeenCalledWith(connectRoute, expect.anything())

  const review = await open(user, { ...enrollment, origin: target.origin + '/' })
  await user.click(review.getByRole('button', { name: 'Enable sync' }))
  expect(request.mock.calls.filter(([route]) => route === connectRoute)).toEqual([
    [connectRoute, { enrollment, confirmed: true }]
  ])
  expect(await screen.findByText('Sync enabled')).toBeVisible()
})

it('rejects an enrollment with credentials embedded in the server URL before showing a confirmation', async () => {
  const request = mount()
  const user = userEvent.setup()
  const dialog = await open(user, { ...enrollment, origin: 'https://sync.example.com@different.example.com' })

  expect(dialog.getByRole('alert')).toHaveTextContent('Enter valid device enrollment JSON')
  expect(dialog.queryByRole('button', { name: 'Enable sync' })).toBeNull()
  expect(request).not.toHaveBeenCalledWith(connectRoute, expect.anything())
})

it.each([
  { localProviderModelCount: 2 },
  { localDefinitionCount: 3 },
  { localPromptCount: 1 },
  { localTranslationLanguageCount: 2 }
])('requires destination confirmation before importing existing configuration (%j)', async (counts) => {
  const route = 'preference_sync.self_hosted.import_configuration'
  const request = mount({ state: 'active', target, ...counts })
  const user = userEvent.setup()
  const label = 'Import local configuration'
  await user.click(await screen.findByRole('button', { name: label }))
  const review = within(screen.getByRole('dialog'))
  expect(review.getByText(target.origin)).toBeVisible()
  expect(review.getByText(target.spaceId)).toBeVisible()
  await user.click(review.getByRole('button', { name: 'Cancel' }))
  expect(request).not.toHaveBeenCalledWith(route, expect.anything())

  await user.click(screen.getByRole('button', { name: label }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Import configuration' }))
  expect(request.mock.calls.filter(([name]) => name === route)).toEqual([[route, { target, confirmed: true }]])
  await waitFor(() => expect(screen.queryByRole('button', { name: label })).toBeNull())
})

it('keeps failed connection details private and lets the user retry, pause and resume', async () => {
  const request = mount()
  const user = userEvent.setup()
  const dialog = await open(user)
  request.mockRejectedValueOnce(new Error(enrollment.token))

  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('Could not complete the sync request')
  expect(dialog.queryByText(enrollment.token)).toBeNull()
  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  await user.click(screen.getByRole('button', { name: 'Pause sync' }))
  expect(request).toHaveBeenCalledWith('preference_sync.self_hosted.pause')
  expect(await screen.findByText('Sync paused')).toBeVisible()

  await user.click(screen.getByRole('button', { name: 'Resume sync' }))
  expect(await screen.findByText('Sync enabled')).toBeVisible()
  expect(request).toHaveBeenCalledWith('preference_sync.self_hosted.resume')
})

it('explains an unavailable system credential store and lets the user retry the reviewed connection', async () => {
  const request = mount()
  const user = userEvent.setup()
  const dialog = await open(user)
  request.mockRejectedValueOnce(new IpcError('PREFERENCE_SYNC_KEY_STORE_UNAVAILABLE', enrollment.token))

  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('System credential storage is unavailable')
  expect(dialog.queryByText(enrollment.token)).toBeNull()
  await user.click(dialog.getByRole('button', { name: 'Enable sync' }))
  expect(await screen.findByText('Sync enabled')).toBeVisible()
})

it('shows retained sync work alongside a paused connection without offering an import', async () => {
  mount({
    state: 'paused',
    target,
    pendingConfirmationCount: 2,
    pendingApplicationCount: 1,
    retainedConflictCount: 3
  })

  expect(await screen.findByText('Sync paused')).toBeVisible()
  expect(screen.getByText('Awaiting server confirmation').nextElementSibling).toHaveTextContent(/^2$/)
  expect(screen.getByText('Waiting to apply locally').nextElementSibling).toHaveTextContent(/^1$/)
  expect(screen.getByText('Retained conflicts').nextElementSibling).toHaveTextContent(/^3$/)
  expect(screen.queryByRole('button', { name: 'Import local configuration' })).toBeNull()
})

it.each([
  ['rate_limited', 'Upload limit reached'],
  ['writes_paused', 'The server paused uploads']
] as const)('explains an upload hold without reporting a broken connection (%s)', async (reason, label) => {
  const retryAt = Date.UTC(2030, 0, 1, 3)
  mount({ state: 'active', target, uploadHold: { reason, retryAt }, pendingConfirmationCount: 1 })

  expect(await screen.findByText('Sync enabled')).toBeVisible()
  expect(screen.getByText(label, { exact: false })).toHaveTextContent(
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(retryAt)
  )
  expect(screen.getByText('Awaiting server confirmation').nextElementSibling).toHaveTextContent(/^1$/)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it('reviews both preference values and submits only the explicitly selected version', async () => {
  const version = 'e'.repeat(64)
  const request = mount({
    state: 'active',
    target,
    retainedConflictCount: 1,
    preferenceConflicts: [{ key: 'ui.theme_mode', local: 'light', remote: 'dark', version }]
  })
  const user = userEvent.setup()
  const route = 'preference_sync.preference_conflict.resolve'

  await user.click(await screen.findByRole('button', { name: 'Review preference conflicts' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Theme')).toBeVisible()
  expect(dialog.getByText('Light')).toBeVisible()
  expect(dialog.getByText('Dark')).toBeVisible()
  expect(request).not.toHaveBeenCalledWith(route, expect.anything())

  request.mockRejectedValueOnce(new IpcError('PREFERENCE_SYNC_CONFLICT_CHANGED'))
  await user.click(dialog.getByRole('button', { name: 'Use synced version' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent("Couldn't apply the synced changes")
  expect(dialog.getByText('Light')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Use synced version' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(request.mock.calls.filter(([name]) => name === route)).toEqual([
    [route, { key: 'ui.theme_mode', version, choice: 'remote' }],
    [route, { key: 'ui.theme_mode', version, choice: 'remote' }]
  ])
})

it('shows the interface language and default in a retained conflict', async () => {
  const version = 'b'.repeat(64)
  const request = mount({
    state: 'active',
    target,
    retainedConflictCount: 1,
    preferenceConflicts: [{ key: 'app.language', local: 'fr-FR', remote: null, version }]
  })
  const user = userEvent.setup()

  await user.click(await screen.findByRole('button', { name: 'Review preference conflicts' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Interface language')).toBeVisible()
  expect(dialog.getByText('Français')).toBeVisible()
  expect(dialog.getByText('Default')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Use synced version' }))
  expect(request).toHaveBeenCalledWith('preference_sync.preference_conflict.resolve', {
    key: 'app.language',
    version,
    choice: 'remote'
  })
})

it('shows the ordered built-in apps and lets the user resolve the sidebar conflict', async () => {
  const version = 'a'.repeat(64)
  const request = mount({
    state: 'active',
    target,
    retainedConflictCount: 1,
    preferenceConflicts: [
      { key: 'ui.sidebar_shortcut', local: ['paintings', 'archive', 'agents'], remote: [], version }
    ]
  })
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Review preference conflicts' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Sidebar')).toBeVisible()
  expect(
    dialog.getByText(
      new Intl.ListFormat('en', { type: 'unit' }).format([
        enUS['title.paintings'],
        enUS['settings.data.trash.title'],
        enUS['title.work']
      ])
    )
  ).toBeVisible()
  expect(dialog.getByText('None')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Use synced version' }))
  expect(request).toHaveBeenCalledWith('preference_sync.preference_conflict.resolve', {
    key: 'ui.sidebar_shortcut',
    version,
    choice: 'remote'
  })
})

it('shows Provider names and ID fallbacks for both order versions and sends the chosen order', async () => {
  const providerA = '11111111-1111-4111-8111-111111111111'
  const providerB = '22222222-2222-4222-8222-222222222222'
  const missingProvider = '33333333-3333-4333-8333-333333333333'
  providerFixtures.providers = [
    { id: providerA, name: 'Alpha' },
    { id: providerB, name: 'Beta' }
  ]
  const version = 'b'.repeat(64)
  const request = mount({
    state: 'active',
    target,
    retainedConflictCount: 1,
    preferenceConflicts: [
      {
        key: 'provider_order/custom',
        local: [providerA, providerB],
        remote: [providerB, missingProvider],
        version
      }
    ]
  })
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Review preference conflicts' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Provider order')).toBeVisible()
  expect(dialog.getByText(new Intl.ListFormat('en', { type: 'unit' }).format(['Alpha', 'Beta']))).toBeVisible()
  expect(dialog.getByText(new Intl.ListFormat('en', { type: 'unit' }).format(['Beta', missingProvider]))).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Keep this version' }))
  expect(request).toHaveBeenCalledWith('preference_sync.preference_conflict.resolve', {
    key: 'provider_order/custom',
    version,
    choice: 'local'
  })
})

it('does not submit a stale Provider order review until it is refreshed', async () => {
  const providerA = '11111111-1111-4111-8111-111111111111'
  const providerB = '22222222-2222-4222-8222-222222222222'
  providerFixtures.providers = [
    { id: providerA, name: 'Alpha' },
    { id: providerB, name: 'Beta' }
  ]
  const firstVersion = 'c'.repeat(64)
  const nextVersion = 'd'.repeat(64)
  const onResolve = vi.fn().mockResolvedValue(undefined)
  const initial: PreferenceSyncStatus = {
    state: 'active',
    target,
    retainedConflictCount: 1,
    preferenceConflicts: [
      {
        key: 'provider_order/custom',
        local: [providerA, providerB],
        remote: [providerB, providerA],
        version: firstVersion
      }
    ]
  }
  const tree = (status: PreferenceSyncStatus) => (
    <I18nextProvider i18n={i18n}>
      <PreferenceConflictReview conflicts={status.preferenceConflicts} onResolve={onResolve} />
    </I18nextProvider>
  )
  const user = userEvent.setup()
  const { rerender } = render(tree(initial))
  await user.click(screen.getByRole('button', { name: 'Review preference conflicts' }))
  const dialog = within(screen.getByRole('dialog'))
  const localButton = dialog.getByRole('button', { name: 'Keep this version' })
  expect(localButton).toBeEnabled()

  rerender(
    tree({
      ...initial,
      preferenceConflicts: [
        {
          key: 'provider_order/custom',
          local: [providerA, providerB],
          remote: [providerB, providerA],
          version: nextVersion
        }
      ]
    })
  )
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Refresh' })).toBeVisible())
  expect(localButton).toBeDisabled()
  await user.click(localButton)
  expect(onResolve).not.toHaveBeenCalled()

  await user.click(dialog.getByRole('button', { name: 'Refresh' }))
  expect(localButton).toBeEnabled()
  await user.click(localButton)
  expect(onResolve).toHaveBeenCalledWith({
    key: 'provider_order/custom',
    version: nextVersion,
    choice: 'local'
  })
})
