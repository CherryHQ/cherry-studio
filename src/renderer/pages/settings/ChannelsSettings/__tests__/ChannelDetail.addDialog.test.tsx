import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useSyncExternalStore } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import {
  AVAILABLE_CHANNELS,
  type AvailableChannel,
  type ChannelData,
  type ChannelUpdates
} from '@renderer/components/channel/channelTypes'
import i18n from '@renderer/i18n/resolver'

import ChannelDetail from '../ChannelDetail'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const { ipcRequest } = vi.hoisted(() => ({ ipcRequest: vi.fn() }))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest },
  useIpcOn: vi.fn()
}))

const platforms = AVAILABLE_CHANNELS.filter(({ type }) => type === 'wechat' || type === 'telegram')
const agents = { items: [{ id: 'agent-1', name: 'Agent One', type: 'claude-code', configuration: {} }] }
const workspaces: [] = []
const subscribers = new Set<() => void>()
let channels: ChannelData[]
let snapshot: ChannelData[]
let sequence: number
let pendingCreate: Promise<void> | undefined

const subscribe = (listener: () => void) => {
  subscribers.add(listener)
  return () => subscribers.delete(listener)
}
const getSnapshot = () => snapshot
const refresh = async () => {
  snapshot = [...channels]
  subscribers.forEach((listener) => listener())
  return snapshot
}

beforeAll(async () => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  MockUseDataApiUtils.resetMocks()
  channels = []
  snapshot = []
  sequence = 0
  pendingCreate = undefined
  ipcRequest.mockReset().mockImplementation(async (route: string, input: unknown) => {
    switch (route) {
      case 'channel.create': {
        const wait = pendingCreate
        pendingCreate = undefined
        await wait
        const channel = { ...(input as Omit<ChannelData, 'id'>), id: `ch-new-${++sequence}` }
        channels.push(channel)
        return channel
      }
      case 'channel.update': {
        const { channelId, updates } = input as { channelId: string; updates: ChannelUpdates }
        const { configPatch, config, ...fields } = updates
        const index = channels.findIndex(({ id }) => id === channelId)
        const channel = channels[index]
        if (!channel) throw new Error(`Unknown channel ${channelId}`)
        const updated = { ...channel, ...fields, config: config ?? { ...channel.config, ...configPatch } }
        channels[index] = updated
        return updated
      }
      case 'channel.wechat.has_credentials':
        return { exists: false }
      case 'channel.get_logs':
        return []
      default:
        throw new Error(`Unexpected IPC request ${route}`)
    }
  })
  mockUseQuery.mockImplementation(function useFixtureQuery(path: string, options?: { query?: { type?: string } }) {
    const currentChannels = useSyncExternalStore(subscribe, getSnapshot)
    const type = options?.query?.type
    const data =
      path === '/agent-channels'
        ? currentChannels.filter((channel) => !type || channel.type === type)
        : path === '/agents'
          ? agents
          : workspaces
    return { data, isLoading: false, isRefreshing: false, refetch: refresh, mutate: refresh }
  })
})

function renderDetail(channelDef: AvailableChannel, existing = 1) {
  if (existing) {
    channels.push({
      id: 'ch-existing',
      type: channelDef.type,
      name: channelDef.name,
      config: channelDef.defaultConfig,
      isActive: false
    })
    snapshot = [...channels]
  }
  return render(<ChannelDetail channelDef={channelDef} />)
}

const add = () => screen.getByRole('button', { name: 'Add' })
const editButtons = () => screen.getAllByRole('button', { name: 'Edit' })
const done = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Done' })
const requests = (route: string) => ipcRequest.mock.calls.filter(([name]) => name === route)

describe('ChannelDetail add dialog', () => {
  it.each(platforms)(
    '$type adds a channel via Done button, persists edited name on reopen, and leaves pencil edit without Done',
    async (platform) => {
      const user = userEvent.setup()
      renderDetail(platform)
      const initialCount = editButtons().length
      expect(initialCount).toBe(1)
      await user.click(add())
      const dialog = await screen.findByRole('dialog', { name: platform.name })
      const doneButton = done(dialog)
      expect(doneButton).toBeVisible()
      const nameInput = within(dialog).getByDisplayValue(`${platform.name} 2`)
      await user.clear(nameInput)
      await user.type(nameInput, 'Renamed channel')
      await user.click(doneButton)

      expect(screen.queryByRole('dialog')).toBeNull()
      expect(requests('channel.create')).toHaveLength(1)
      expect(ipcRequest).toHaveBeenCalledWith('channel.update', {
        channelId: 'ch-new-1',
        updates: { name: 'Renamed channel' }
      })
      expect(screen.getByText('Renamed channel')).toBeVisible()
      const edits = editButtons()
      expect(edits).toHaveLength(initialCount + 1)
      await user.click(edits[initialCount])
      const reopened = within(await screen.findByRole('dialog', { name: platform.name }))
      expect(reopened.getByDisplayValue('Renamed channel')).toBeVisible()
      expect(reopened.queryByRole('button', { name: 'Done' })).toBeNull()
    }
  )

  it.each(platforms)(
    '$type submits name on Enter in add dialog after ignoring IME composing Enter, and keeps Enter inert on pencil edit',
    async (platform) => {
      const user = userEvent.setup()
      renderDetail(platform)
      const initialCount = editButtons().length
      expect(initialCount).toBe(1)
      await user.click(add())
      const dialog = await screen.findByRole('dialog', { name: platform.name })
      const nameInput = within(dialog).getByDisplayValue(`${platform.name} 2`)
      await user.clear(nameInput)
      await user.type(nameInput, 'Keyboard name')
      fireEvent.keyDown(nameInput, { key: 'Enter', isComposing: true })
      fireEvent.keyDown(nameInput, { key: 'Enter', keyCode: 229 })
      fireEvent.keyDown(nameInput, { key: 'Enter', repeat: true })
      expect(dialog).toBeVisible()
      expect(requests('channel.update')).toHaveLength(0)

      await user.keyboard('{Enter}{Enter}')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(requests('channel.create')).toHaveLength(1)
      const edits = editButtons()
      expect(edits).toHaveLength(initialCount + 1)
      const savedName = screen.queryByText('Keyboard name')
      await user.click(edits[initialCount])
      const reopened = await screen.findByRole('dialog', { name: platform.name })
      const savedInput = within(reopened).getByDisplayValue('Keyboard name')
      expect(savedName).toBeVisible()
      expect(requests('channel.update')).toEqual([
        ['channel.update', { channelId: 'ch-new-1', updates: { name: 'Keyboard name' } }]
      ])
      await user.click(savedInput)
      await user.keyboard('{Enter}')
      expect(screen.getByRole('dialog', { name: platform.name })).toBeVisible()
    }
  )

  it('prevents duplicate channel creation while + Add is in flight and re-enables for the next add after closing', async () => {
    const user = userEvent.setup()
    renderDetail(platforms[0], 0)
    expect(screen.queryAllByRole('button', { name: 'Edit' })).toHaveLength(0)
    const firstCreate = Promise.withResolvers<void>()
    pendingCreate = firstCreate.promise
    const addButton = add()
    await user.click(addButton)
    const disabledInFlight = (addButton as HTMLButtonElement).disabled
    try {
      await user.click(addButton)
      expect(requests('channel.create')).toHaveLength(1)
      expect(disabledInFlight).toBe(true)
    } finally {
      await act(async () => firstCreate.resolve())
    }

    await user.click(done(await screen.findByRole('dialog')))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(editButtons()).toHaveLength(1)
    expect(add()).toBeEnabled()
    await user.click(add())
    await user.click(done(await screen.findByRole('dialog')))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requests('channel.create')).toHaveLength(2)
    expect(editButtons()).toHaveLength(2)
  })
})
