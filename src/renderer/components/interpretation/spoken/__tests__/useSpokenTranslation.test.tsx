import { act, cleanup, renderHook } from '@testing-library/react'
import { Activity, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captionIpc, storedPreferences } from '@renderer/components/interpretation/__tests__/captionFixtures'

import { fakeAudio } from './fakeAudio'

vi.mock(
  '@renderer/ipc',
  async () => (await import('@renderer/components/interpretation/__tests__/captionFixtures')).captionIpc.module
)

vi.unmock('@data/PreferenceService')
vi.unmock('@data/hooks/usePreference')

const { preferenceService } = await import('@data/PreferenceService')
const { useSpokenTranslation } = await import('../useSpokenTranslation')

const DEVICE = 'feature.interpretation.spoken.device_id'
const VOLUME = 'feature.interpretation.spoken.volume'
const reports = () => captionIpc.requestsTo('ai.interpretation.spoken.report')
const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const settle = () => pass(0)

async function read(readingId: string) {
  act(() => captionIpc.emit('ai.interpretation.spoken.requested', { readingId, audio: new Uint8Array(8) }))
  await settle()
}

async function open() {
  const window = renderHook(() => useSpokenTranslation())
  await settle()
  return window
}

describe('useSpokenTranslation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    captionIpc.reset()
    vi.stubGlobal('api', { preference: storedPreferences.api })
    storedPreferences.values = {}
    preferenceService.clearCache()
    fakeAudio.install()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('says where it plays, and reports the end only when the sound has reached the ear', async () => {
    await open()
    expect(reports()).toEqual([{ type: 'output', deviceId: 'speakers' }])

    await read('one')
    const [context] = fakeAudio.heard()
    expect(context).toMatchObject({ sinkId: 'speakers', gain: 0.8 })

    context.finish()
    await pass(299)
    expect(reports()).toHaveLength(1)
    await pass(1)
    expect(reports()[1]).toEqual({ type: 'ended', readingId: 'one' })
    expect(context.closed).toBe(true)
  })

  it('is silent at once when it is told so, also while it still prepares', async () => {
    await open()
    await read('one')
    act(() => captionIpc.emit('ai.interpretation.spoken.requested', null))
    expect(fakeAudio.heard()).toEqual([])

    const decoding = Promise.withResolvers<void>()
    fakeAudio.decoding = decoding.promise
    await read('two')
    act(() => captionIpc.emit('ai.interpretation.spoken.requested', null))
    decoding.resolve()
    await settle()

    expect(fakeAudio.heard()).toEqual([])
    expect(reports()).toHaveLength(1)
  })

  it('never plays two sentences at the same time', async () => {
    await open()
    await read('one')
    await read('two')

    expect(fakeAudio.heard()).toEqual([fakeAudio.contexts[1]])
  })

  it('follows the volume while it plays', async () => {
    await open()
    await read('one')

    await act(() => preferenceService.set(VOLUME, 20))

    expect(fakeAudio.heard()[0].gain).toBe(0.2)
  })

  it('stops when headphones are unplugged, and names the new device', async () => {
    fakeAudio.devices[0] = { deviceId: 'default', groupId: 'usb', label: 'Default - Headset' }
    await open()
    await read('one')
    expect(fakeAudio.heard()[0].sinkId).toBe('headset')

    act(() =>
      fakeAudio.changeDevices([
        { deviceId: 'default', groupId: 'built-in', label: 'Default - Speakers' },
        fakeAudio.devices[1]
      ])
    )
    await settle()

    expect(fakeAudio.heard()).toEqual([])
    expect(reports()).toEqual([
      { type: 'output', deviceId: 'headset' },
      { type: 'output', deviceId: 'speakers' }
    ])
  })

  it('goes on when a change concerns other devices', async () => {
    await open()
    await read('one')

    act(() => fakeAudio.changeDevices(fakeAudio.devices.slice(0, 2)))
    await settle()

    expect(fakeAudio.heard()).toHaveLength(1)
    expect(reports()).toHaveLength(1)
  })

  it('reports a missing device, plays nowhere else, and returns to it', async () => {
    const all = fakeAudio.devices
    fakeAudio.devices = all.slice(0, 2)
    storedPreferences.values = { [DEVICE]: 'headset' }
    await open()
    await read('one')
    expect(reports()).toEqual([{ type: 'output', deviceId: null }])
    expect(fakeAudio.contexts).toEqual([])

    act(() => fakeAudio.changeDevices(all))
    await settle()
    await read('two')
    expect(reports()[1]).toEqual({ type: 'output', deviceId: 'headset' })
    expect(fakeAudio.heard()[0].sinkId).toBe('headset')
  })

  it('names no other device while the chosen one is still being looked up', async () => {
    storedPreferences.values = { [DEVICE]: 'headset' }
    const arrival = Promise.withResolvers<void>()
    const { get } = storedPreferences.api
    const late: typeof get = async (key) => {
      await arrival.promise
      return get(key)
    }
    vi.stubGlobal('api', { preference: { ...storedPreferences.api, get: late } })
    await open()
    expect(reports()).toEqual([])

    arrival.resolve()
    await settle()
    expect(reports()).toEqual([{ type: 'output', deviceId: 'headset' }])
  })

  it('reports a sentence that could not be played', async () => {
    await open()
    fakeAudio.decoding = Promise.reject(new DOMException('broken', 'EncodingError'))
    await read('one')

    expect(reports()[1]).toEqual({ type: 'failed', readingId: 'one' })
    expect(fakeAudio.contexts[0].closed).toBe(true)
  })

  it('reports a browser that refuses to play at all', async () => {
    await open()
    vi.stubGlobal('AudioContext', () => {
      throw new DOMException('too many', 'NotSupportedError')
    })
    await read('one')

    expect(reports()[1]).toEqual({ type: 'failed', readingId: 'one' })
  })

  it('is silent and says so when something else takes its place', async () => {
    const { unmount } = await open()
    await read('one')
    unmount()

    expect(fakeAudio.heard()).toEqual([])
    expect(reports()[1]).toEqual({ type: 'closed' })
  })

  it('is silent when the page is loaded again', async () => {
    await open()
    await read('one')
    window.dispatchEvent(new Event('beforeunload'))

    expect(fakeAudio.heard()).toEqual([])
    expect(reports()).toHaveLength(1)
  })

  it('names its device again when React brings the page back', async () => {
    let mode: 'visible' | 'hidden' = 'visible'
    const wrapper = ({ children }: { children: ReactNode }) => <Activity mode={mode}>{children}</Activity>
    const { rerender } = renderHook(() => useSpokenTranslation(), { wrapper })
    await settle()
    mode = 'hidden'
    rerender()
    mode = 'visible'
    rerender()
    await settle()

    const device = { type: 'output', deviceId: 'speakers' }
    expect(reports()).toEqual([device, { type: 'closed' }, device])
  })
})
