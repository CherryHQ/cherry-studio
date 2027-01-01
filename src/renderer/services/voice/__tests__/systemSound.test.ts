import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.fn()
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

const { checkSystemSound } = await import('../systemSound')

function streamOf(
  track: { readyState: MediaStreamTrackState; stats?: { deliveredFrames: number } },
  settings: object = {}
) {
  const stop = vi.fn()
  const tracks = [Object.assign(track, { stop, getSettings: () => settings })]
  return { stop, stream: { getTracks: () => tracks, getAudioTracks: () => tracks } }
}

describe('checkSystemSound', () => {
  const getDisplayMedia = vi.fn()
  const answer = () => request.mock.calls.find(([name]) => name === 'ai.interpretation.system_sound.finish_check')?.[1]

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })
    request
      .mockReset()
      .mockImplementation(async (name: string) =>
        name === 'ai.interpretation.system_sound.begin_check' ? { checkId: 'check' } : { permission: 'granted' }
      )
    getDisplayMedia.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('is allowed once sound arrives, and leaves nothing open', async () => {
    const { stream, stop } = streamOf({ readyState: 'live', stats: { deliveredFrames: 480 } })
    getDisplayMedia.mockResolvedValue(stream)
    await checkSystemSound()
    expect(answer()).toEqual({ checkId: 'check', allowed: true, ownSoundExcluded: false })
    expect(stop).toHaveBeenCalledOnce()
  })

  it('is not allowed when the track has ended, ends unheard, or cannot be opened', async () => {
    getDisplayMedia.mockResolvedValue(streamOf({ readyState: 'ended' }).stream)
    await checkSystemSound()
    expect(answer()).toEqual({ checkId: 'check', allowed: false, ownSoundExcluded: false })

    request.mockClear()
    const track = { readyState: 'live' as MediaStreamTrackState, stats: { deliveredFrames: 0 } }
    getDisplayMedia.mockResolvedValue(streamOf(track).stream)
    const checking = checkSystemSound()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(answer()).toBeUndefined()
    track.readyState = 'ended'
    await vi.advanceTimersByTimeAsync(200)
    await checking
    expect(answer()).toEqual({ checkId: 'check', allowed: false, ownSoundExcluded: false })

    request.mockClear()
    getDisplayMedia.mockRejectedValue(new DOMException('', 'NotAllowedError'))
    await checkSystemSound()
    expect(answer()).toEqual({ checkId: 'check', allowed: false, ownSoundExcluded: false })
  })

  it('does not take a silent computer for a refusal', async () => {
    getDisplayMedia.mockResolvedValue(streamOf({ readyState: 'live', stats: { deliveredFrames: 0 } }).stream)
    const checking = checkSystemSound()
    await vi.advanceTimersByTimeAsync(5_000)
    await checking
    expect(answer()).toEqual({ checkId: 'check', allowed: true, ownSoundExcluded: false })
  })

  it('passes on what the browser says about own sound, not what was asked for', async () => {
    const heard = { readyState: 'live' as const, stats: { deliveredFrames: 480 } }
    for (const restrictOwnAudio of [true, false]) {
      request.mockClear()
      getDisplayMedia.mockResolvedValue(streamOf({ ...heard }, { restrictOwnAudio }).stream)
      await checkSystemSound()
      expect(answer()).toEqual({ checkId: 'check', allowed: true, ownSoundExcluded: restrictOwnAudio })
    }
  })
})
