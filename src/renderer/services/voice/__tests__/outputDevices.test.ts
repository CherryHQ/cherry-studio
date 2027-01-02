import { afterEach, describe, expect, it, vi } from 'vitest'

import { enumerateOutputDevices, resolveOutputDevice, subscribeOutputDevices } from '../outputDevices'

const output = (deviceId: string, groupId: string, label: string) => ({ kind: 'audiooutput', deviceId, groupId, label })
const SPEAKERS = output('speakers', 'built-in', 'Speakers')
const SOCKET = output('socket', 'built-in', 'Headphones')
const HEADSET = output('headset', 'usb', 'Headset')

function connect(...devices: object[]) {
  const mediaDevices = Object.assign(new EventTarget(), { enumerateDevices: async () => devices })
  vi.stubGlobal('navigator', { mediaDevices })
  return mediaDevices
}

afterEach(() => vi.unstubAllGlobals())

describe('output devices', () => {
  it('lists real devices only', async () => {
    connect(
      { kind: 'audioinput', deviceId: 'mic', groupId: 'usb', label: 'Mic' },
      output('default', 'usb', 'Default - Headset'),
      output('communications', 'usb', 'Communications - Headset'),
      SPEAKERS,
      HEADSET
    )

    expect(await enumerateOutputDevices()).toEqual([
      { deviceId: 'speakers', label: 'Speakers' },
      { deviceId: 'headset', label: 'Headset' }
    ])
  })

  it('keeps to the chosen device and reports when it is missing', async () => {
    connect(output('default', 'built-in', 'Default - Speakers'), SPEAKERS)

    expect(await resolveOutputDevice('speakers')).toBe('speakers')
    expect(await resolveOutputDevice('headset')).toBeNull()
  })

  it('finds the device behind the default of the system', async () => {
    connect(output('default', 'usb', 'Default - Headset'), SPEAKERS, HEADSET)

    expect(await resolveOutputDevice(null)).toBe('headset')
  })

  it('tells loudspeakers from a headphone socket of the same computer', async () => {
    connect(output('default', 'built-in', 'Default - Speakers'), SOCKET, SPEAKERS)
    expect(await resolveOutputDevice(null)).toBe('speakers')

    connect(output('default', 'built-in', 'Default'), SOCKET, SPEAKERS)
    expect(await resolveOutputDevice(null)).toBe('default')
  })

  it.each([
    ['names no default', [SPEAKERS, HEADSET]],
    ['hides its devices', [output('', '', '')]]
  ])('takes no device for the default when the system %s', async (_, devices) => {
    connect(...devices)

    expect(await resolveOutputDevice(null)).toBe('default')
  })

  it('reports a computer without any output', async () => {
    connect({ kind: 'audioinput', deviceId: 'mic', groupId: 'usb', label: 'Mic' })

    expect(await resolveOutputDevice(null)).toBeNull()
  })

  it('follows changes until it is told to stop', () => {
    const mediaDevices = connect()
    const onChange = vi.fn()

    const unsubscribe = subscribeOutputDevices(onChange)
    mediaDevices.dispatchEvent(new Event('devicechange'))
    unsubscribe()
    mediaDevices.dispatchEvent(new Event('devicechange'))

    expect(onChange).toHaveBeenCalledOnce()
  })
})
