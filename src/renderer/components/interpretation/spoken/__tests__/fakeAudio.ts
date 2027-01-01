import { vi } from 'vitest'

/** Seconds between the page and the ear. */
const OUTPUT_LATENCY_S = 0.3

/** The part of an audio context that the player uses. It is audible only while everything is connected. */
class FakeAudioContext {
  readonly destination = {}
  readonly outputLatency = OUTPUT_LATENCY_S
  readonly currentTime = 0
  sinkId = ''
  gain = 0
  closed = false
  private connected = false
  private started = false
  private source = { buffer: null, onended: () => {}, connect: () => {}, start: () => void (this.started = true) }

  constructor() {
    fakeAudio.contexts.push(this)
  }

  get audible(): boolean {
    return this.connected && this.started
  }

  setSinkId = async (sinkId: string) => {
    if (sinkId && !fakeAudio.devices.some(({ deviceId }) => deviceId === sinkId)) {
      throw new DOMException('missing', 'NotFoundError')
    }
    this.sinkId = sinkId
  }
  decodeAudioData = async () => {
    await fakeAudio.decoding
    return {}
  }
  resume = async () => {}
  close = async () => void (this.closed = true)
  createBufferSource = () => this.source
  createGain = () => {
    const setGain = (value: number) => void (this.gain = value)
    return {
      gain: {
        set value(value: number) {
          setGain(value)
        },
        setTargetAtTime: setGain
      },
      connect: () => void (this.connected = true),
      disconnect: () => void (this.connected = false)
    }
  }

  /** The last sample has left the page. */
  finish() {
    this.started = false
    this.source.onended()
  }
}

const mediaDevices = Object.assign(new EventTarget(), {
  enumerateDevices: async () => fakeAudio.devices.map((device) => ({ kind: 'audiooutput', ...device }))
})

export const fakeAudio = {
  contexts: [] as FakeAudioContext[],
  devices: [] as { deviceId: string; groupId: string; label: string }[],
  decoding: Promise.resolve(),

  install() {
    this.contexts = []
    this.decoding = Promise.resolve()
    this.devices = [
      { deviceId: 'default', groupId: 'built-in', label: 'Default - Speakers' },
      { deviceId: 'speakers', groupId: 'built-in', label: 'Speakers' },
      { deviceId: 'headset', groupId: 'usb', label: 'Headset' }
    ]
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices }))
  },

  /** Everything that can be heard now. */
  heard() {
    return this.contexts.filter(({ audible }) => audible)
  },

  changeDevices(devices: typeof this.devices) {
    this.devices = devices
    mediaDevices.dispatchEvent(new Event('devicechange'))
  }
}
