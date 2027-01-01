import { EventEmitter } from 'node:events'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createVoiceActivityDetector, type VoiceActivityDetectorOptions } from '@main/ai/voice/VoiceActivityDetector'
import { BaseService } from '@main/core/lifecycle'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { installRuntime } from '../../__tests__/interpretationHarness'
import { InterpretationRuntimeError } from '../../InterpretationRuntimeError'
import { InterpretationMicrophoneTestService } from '../InterpretationMicrophoneTestService'

vi.mock('@main/ai/voice/VoiceActivityDetector', () => ({ createVoiceActivityDetector: vi.fn() }))

type Detector = Awaited<ReturnType<typeof createVoiceActivityDetector>>
const SETTINGS = 'settings-window'
const OTHER = 'other-window'
const SENSITIVITY = 'feature.interpretation.microphone.sensitivity'
const AUTO_GAIN = 'feature.interpretation.microphone.auto_gain'

/** Takes loudness for speech, so the answer depends on the gain and on the chosen threshold. */
function loudnessDetector({ threshold = 0.5 }: VoiceActivityDetectorOptions = {}): Detector {
  const detector = {
    reading: { speaking: false },
    push: ({ samples }: SpeechPcmChunk) => {
      detector.reading = { speaking: samples.some((sample) => Math.abs(sample) >= threshold) }
    }
  }
  return detector as unknown as Detector
}

const tone = (amplitude: number) => Float32Array.from({ length: 1600 }, (_, i) => amplitude * Math.sin(i / 6))

describe('InterpretationMicrophoneTestService', () => {
  const create = vi.mocked(createVoiceActivityDetector)
  const askForMicrophone = vi.fn<() => Promise<void>>()
  let service: InterpretationMicrophoneTestService
  let runtime: ReturnType<typeof installRuntime>
  let windows: Record<string, EventEmitter & { webContents: object; isDestroyed: () => boolean }>
  /** What the voice service holds: whether audio is reserved, and for whom the microphone may open. */
  let audio: { reserved: boolean; microphone?: object }
  let frame: number

  const write = (testId: string, amplitude: number, senderId = SETTINGS) => {
    const startFrame = frame
    frame += 1600
    return service.write(senderId, { testId, startFrame, samples: tone(amplitude) })
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue(AUTO_GAIN, false)
    create.mockReset().mockImplementation(async (options) => loudnessDetector(options))
    askForMicrophone.mockReset().mockResolvedValue()
    const newWindow = () => Object.assign(new EventEmitter(), { webContents: {}, isDestroyed: () => false })
    windows = { [SETTINGS]: newWindow(), [OTHER]: newWindow() }
    audio = { reserved: false }
    frame = 0
    runtime = installRuntime({
      InterpretationMicrophoneService: () => ({ askForMicrophone }),
      WindowManager: () => ({ getWindow: (id: string) => windows[id] }),
      VoiceSessionService: () => ({
        reserveAudio: async () => {
          if (audio.reserved) throw new Error('busy')
          audio = { reserved: true }
          return { dispose: () => (audio = { reserved: false }) }
        },
        grantReservedMicrophone: (webContents: object) => {
          audio.microphone = webContents
          return { dispose: () => {} }
        }
      })
    })
    service = new InterpretationMicrophoneTestService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    vi.useRealTimers()
  })

  it('lets only the calling window listen, and tells it what counts as speech', async () => {
    const { testId } = await service.begin(SETTINGS)
    expect(audio).toEqual({ reserved: true, microphone: windows[SETTINGS].webContents })
    expect(write(testId, 0.24)).toEqual({ level: expect.closeTo(0.68, 1), listening: 'speech' })
    expect(write(testId, 0.1)).toMatchObject({ listening: 'noise' })
    expect(write(testId, 0.001)).toMatchObject({ listening: 'silence' })
    expect(write(testId, 0)).toEqual({ level: 0, listening: 'no-signal' })

    expect(write(testId, 0.24, OTHER)).toBeNull()
    service.finish(OTHER, { testId })
    expect(audio.reserved).toBe(true)
    service.finish(SETTINGS, { testId })
    expect(audio.reserved).toBe(false)
    expect(write(testId, 0.24)).toBeNull()
  })

  it('judges the sound after gain, and shows the level before it', async () => {
    create.mockResolvedValueOnce(loudnessDetector({ threshold: 0.08 }))
    const { testId } = await service.begin(SETTINGS)
    const quietVoice = () => {
      for (let i = 0; i < 10; i++) write(testId, 0.0005)
      return Array.from({ length: 10 }, () => write(testId, 0.02)).at(-1)
    }
    expect(quietVoice()).toEqual({ level: expect.closeTo(0.057, 2), listening: 'noise' })
    MockMainPreferenceServiceUtils.setPreferenceValue(AUTO_GAIN, true)
    expect(quietVoice()).toEqual({ level: expect.closeTo(0.057, 2), listening: 'speech' })
  })

  it('follows the sensitivity during the test, also when an older choice loads later', async () => {
    const { testId } = await service.begin(SETTINGS)
    expect(write(testId, 0.3)).toMatchObject({ listening: 'speech' })

    const slow = Promise.withResolvers<Detector>()
    create.mockReturnValueOnce(slow.promise)
    MockMainPreferenceServiceUtils.setPreferenceValue(SENSITIVITY, 'medium')
    expect(write(testId, 0.3)).toMatchObject({ listening: 'speech' })
    MockMainPreferenceServiceUtils.setPreferenceValue(SENSITIVITY, 'noise-resistant')
    await new Promise(setImmediate)
    expect(write(testId, 0.6)).toMatchObject({ listening: 'noise' })

    slow.resolve(loudnessDetector({ threshold: 0.5 }))
    await new Promise(setImmediate)
    expect(write(testId, 0.6)).toMatchObject({ listening: 'noise' })
    expect(write(testId, 0.8)).toMatchObject({ listening: 'speech' })
  })

  it('still shows the level when the detector cannot be loaded or fails', async () => {
    create.mockRejectedValueOnce(new Error('missing model'))
    const first = await service.begin(SETTINGS)
    expect(write(first.testId, 0.25)).toEqual({ level: expect.any(Number) })
    service.finish(SETTINGS, first)

    create.mockResolvedValueOnce({
      push: () => {
        throw new Error('broken')
      }
    } as unknown as Detector)
    const second = await service.begin(SETTINGS)
    expect(write(second.testId, 0.25)).toEqual({ level: expect.any(Number) })
    expect(audio.reserved).toBe(true)
  })

  it('is refused while audio is in use, without permission, and without a window', async () => {
    audio.reserved = true
    await expect(service.begin(SETTINGS)).rejects.toMatchObject({ reason: 'busy' })
    audio.reserved = false
    askForMicrophone.mockRejectedValueOnce(new InterpretationRuntimeError('microphone_permission'))
    await expect(service.begin(SETTINGS)).rejects.toMatchObject({ reason: 'microphone_permission' })
    await expect(service.begin(null)).rejects.toMatchObject({ reason: 'invalid_request' })
    expect(audio.reserved).toBe(false)
  })

  it.each(['lock', 'suspend'])('ends on %s, also while the system still asks', async (event) => {
    const { testId } = await service.begin(SETTINGS)
    runtime.power.emit(event)
    expect(audio.reserved).toBe(false)
    expect(write(testId, 0.25)).toBeNull()

    const answer = Promise.withResolvers<void>()
    askForMicrophone.mockReturnValueOnce(answer.promise)
    const beginning = service.begin(SETTINGS)
    runtime.power.emit(event)
    answer.resolve()
    await expect(beginning).rejects.toMatchObject({ reason: 'service_stopped' })
    expect(audio).toEqual({ reserved: false })
  })

  it('ends with its window, and when the page stops sending', async () => {
    await service.begin(SETTINGS)
    windows[SETTINGS].emit('closed')
    expect(audio.reserved).toBe(false)

    const { testId } = await service.begin(OTHER)
    vi.advanceTimersByTime(14_000)
    expect(write(testId, 0.25, OTHER)).not.toBeNull()
    vi.advanceTimersByTime(14_000)
    expect(audio.reserved).toBe(true)
    vi.advanceTimersByTime(1_000)
    expect(audio.reserved).toBe(false)
    expect(write(testId, 0.25, OTHER)).toBeNull()
  })

  it('leaves a later test alone when an earlier window closes', async () => {
    const first = await service.begin(SETTINGS)
    service.finish(SETTINGS, first)
    await service.begin(OTHER)
    windows[SETTINGS].emit('closed')
    expect(audio).toEqual({ reserved: true, microphone: windows[OTHER].webContents })
  })
})
