import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'
import { IpcError } from '@shared/ipc/errors/IpcError'

import type { ChannelFormProps } from '../channelTypes'
import { MatrixForm } from '../MatrixForm'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

const homeserverUrl = 'https://matrix.example'
const userId = '@cherry:example'
const channel = { id: 'matrix-1', name: 'Matrix', type: 'matrix', isActive: false, config: { homeserver_url: '' } }
const loggedInChannel = { ...channel, config: { homeserver_url: homeserverUrl, user_id: userId } }
const lobby = { roomId: '!lobby:example', label: 'Lobby', encrypted: false, canSend: true }
const encrypted = { roomId: '!private:example', label: 'Private', encrypted: true, canSend: false }
const passwordLabel = enUS['agent.channels.matrix.password']
const tokenLabel = enUS['agent.channels.matrix.accessToken']
const serverLabel = enUS['agent.channels.matrix.homeserverUrl']
const userLabel = enUS['agent.channels.matrix.username']
const loginLabel = enUS['agent.channels.matrix.signIn']

const i18n = createInstance()
beforeAll(async () => {
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.scrollIntoView ??= () => {}
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { translation: enUS } }, keySeparator: false })
})
const showForm = (props?: Partial<ChannelFormProps>) =>
  render(
    <I18nextProvider i18n={i18n}>
      <MatrixForm channel={channel} onConfigChange={vi.fn()} {...props} />
    </I18nextProvider>
  )

beforeEach(() => {
  request.mockReset()
  MockUseCacheUtils.deleteSharedCacheValue(`channel.status.${channel.id}`)
})

describe('Matrix channel configuration', () => {
  it('sends a password once and clears it while login is pending', async () => {
    const result = Promise.withResolvers<{ homeserverUrl: string; userId: string }>()
    request.mockReturnValueOnce(result.promise).mockResolvedValueOnce([lobby])
    const user = userEvent.setup()
    const update = vi.fn()
    showForm({ onConfigChange: update })
    await user.type(screen.getByLabelText(serverLabel), homeserverUrl)
    await user.type(screen.getByLabelText(userLabel), 'cherry')
    const password = screen.getByLabelText(passwordLabel)
    await user.type(password, 'fixture-password')
    expect(request).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: loginLabel }))

    expect(request).toHaveBeenCalledExactlyOnceWith('channel.matrix.login', {
      channelId: channel.id,
      homeserverUrl,
      auth: { mode: 'password', username: 'cherry', password: 'fixture-password' }
    })
    expect(password).toHaveValue('')
    expect(update).not.toHaveBeenCalled()
    result.resolve({ homeserverUrl, userId })
    expect(await screen.findByRole('radio', { name: lobby.label })).toBeEnabled()
  })

  it('submits pasted tokens with no password fields and clears the token', async () => {
    request.mockResolvedValueOnce({ homeserverUrl, userId }).mockResolvedValueOnce([lobby])
    const user = userEvent.setup()
    showForm()
    await user.type(screen.getByLabelText(serverLabel), homeserverUrl)
    await user.click(screen.getByRole('combobox', { name: enUS['agent.channels.matrix.authMode'] }))
    await user.click(await screen.findByRole('option', { name: tokenLabel }))
    expect(screen.queryByLabelText(userLabel)).not.toBeInTheDocument()
    const token = screen.getByLabelText(tokenLabel)
    expect(token).toHaveAccessibleDescription(enUS['agent.channels.matrix.tokenDedicatedHint'])
    await user.type(token, 'fixture-pasted-token')
    await user.click(screen.getByRole('button', { name: loginLabel }))

    expect(request).toHaveBeenNthCalledWith(1, 'channel.matrix.login', {
      channelId: channel.id,
      homeserverUrl,
      auth: { mode: 'token', accessToken: 'fixture-pasted-token' }
    })
    expect(token).toHaveValue('')
    expect(await screen.findByRole('radio', { name: lobby.label })).toBeEnabled()
  })

  it('reopens using saved public identity and binds only one eligible joined room', async () => {
    request.mockResolvedValueOnce([lobby, encrypted]).mockResolvedValueOnce({})
    const user = userEvent.setup()
    showForm({ channel: loggedInChannel })
    const radios = within(screen.getByRole('radiogroup'))
    const disabledRoom = await radios.findByRole('radio', { name: 'Private (encrypted)' })
    expect(request).toHaveBeenCalledExactlyOnceWith('channel.matrix.list_rooms', { channelId: channel.id })
    expect(disabledRoom).toBeDisabled()
    await user.click(disabledRoom)
    expect(request).toHaveBeenCalledTimes(1)
    await user.click(radios.getByRole('radio', { name: lobby.label }))
    expect(request).toHaveBeenLastCalledWith('channel.update', {
      channelId: channel.id,
      updates: { configPatch: { room_id: lobby.roomId } }
    })
  })

  it('labels a read-only unencrypted room and allows binding it', async () => {
    request.mockResolvedValueOnce([{ ...lobby, canSend: false }]).mockResolvedValueOnce({})
    const user = userEvent.setup()
    showForm({ channel: loggedInChannel })
    const room = await screen.findByRole('radio', { name: 'Lobby (read-only)' })
    expect(room).toBeEnabled()
    await user.click(room)
    expect(request).toHaveBeenLastCalledWith('channel.update', {
      channelId: channel.id,
      updates: { configPatch: { room_id: lobby.roomId } }
    })
  })

  it('creates a room, refreshes joined rooms and then binds the validated new room', async () => {
    request
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ roomId: lobby.roomId, label: lobby.label })
      .mockResolvedValueOnce([lobby])
      .mockResolvedValueOnce({})
    const user = userEvent.setup()
    showForm({ channel: loggedInChannel })
    const name = screen.getByLabelText(enUS['agent.channels.matrix.roomName'])
    await waitFor(() => expect(name).toBeEnabled())
    await user.type(name, lobby.label)
    await user.click(screen.getByRole('button', { name: enUS['agent.channels.matrix.createRoom'] }))

    await waitFor(() =>
      expect(request.mock.calls).toEqual([
        ['channel.matrix.list_rooms', { channelId: channel.id }],
        ['channel.matrix.create_room', { channelId: channel.id, name: lobby.label }],
        ['channel.matrix.list_rooms', { channelId: channel.id }],
        ['channel.update', { channelId: channel.id, updates: { configPatch: { room_id: lobby.roomId } } }]
      ])
    )
  })

  it('shows setup and runtime errors inline and allows corrected credentials on the same channel', async () => {
    const setupError = 'Sign in to the corrected homeserver'
    const runtimeError = 'The bound room is encrypted'
    request
      .mockRejectedValueOnce(new IpcError('MATRIX_INVALID_HOMESERVER_URL', setupError))
      .mockResolvedValueOnce({ homeserverUrl, userId })
      .mockResolvedValueOnce([lobby])
    MockUseCacheUtils.setSharedCacheValue(`channel.status.${channel.id}`, {
      channelId: channel.id,
      connected: false,
      error: runtimeError
    })
    const user = userEvent.setup()
    showForm()
    expect(screen.getByRole('alert')).toHaveTextContent(runtimeError)
    const url = screen.getByLabelText(serverLabel)
    await user.type(url, 'ftp://bad')
    await user.type(screen.getByLabelText(userLabel), 'cherry')
    const password = screen.getByLabelText(passwordLabel)
    await user.type(password, 'fixture-password')
    await user.click(screen.getByRole('button', { name: loginLabel }))
    await waitFor(() =>
      expect(screen.getAllByRole('alert').some((alert) => alert.textContent === setupError)).toBe(true)
    )

    await user.clear(url)
    await user.type(url, homeserverUrl)
    await user.type(password, 'fixture-corrected')
    await user.click(screen.getByRole('button', { name: loginLabel }))
    expect(await screen.findByRole('radio', { name: lobby.label })).toBeEnabled()
    expect(screen.getByRole('alert')).toHaveTextContent(runtimeError)
    expect(request).toHaveBeenNthCalledWith(
      2,
      'channel.matrix.login',
      expect.objectContaining({ channelId: channel.id })
    )
  })

  it('prompts to save before authenticating a draft and makes no IPC calls', () => {
    request.mockReturnValueOnce(Promise.withResolvers().promise)
    showForm({ channel: loggedInChannel, draft: true })
    expect(request).not.toHaveBeenCalled()
    expect(screen.getByText(enUS['agent.channels.matrix.draftHint'])).toBeVisible()
    expect(screen.queryByLabelText(serverLabel)).not.toBeInTheDocument()
  })
})
