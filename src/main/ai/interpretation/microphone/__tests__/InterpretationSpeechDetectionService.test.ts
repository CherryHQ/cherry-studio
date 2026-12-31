import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createVoiceActivityDetector } from '@main/ai/voice/VoiceActivityDetector'
import { BaseService, Emitter } from '@main/core/lifecycle'
import type { InterpretationSessionState } from '@shared/ai/interpretation'

import { installRuntime } from '../../__tests__/interpretationHarness'
import { InterpretationSpeechDetectionService } from '../InterpretationSpeechDetectionService'
import type { SpeechDetector } from '../speechDetector'

vi.mock('@main/ai/voice/VoiceActivityDetector', () => ({ createVoiceActivityDetector: vi.fn() }))

type Detector = Awaited<ReturnType<typeof createVoiceActivityDetector>>
const SENSITIVITY = 'feature.interpretation.microphone.sensitivity'

describe('InterpretationSpeechDetectionService', () => {
  const create = vi.mocked(createVoiceActivityDetector)
  let service: InterpretationSpeechDetectionService
  let states: Emitter<InterpretationSessionState>
  let connected: SpeechDetector | undefined

  const newDetector = () => ({ push: vi.fn() }) as unknown as Detector
  const enter = async (phase: 'starting' | 'running' | 'stopped') => {
    states.fire({ phase, sessionId: 'session' } as InterpretationSessionState)
    await new Promise(setImmediate)
  }

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    create.mockReset().mockImplementation(async () => newDetector())
    states = new Emitter()
    connected = undefined
    installRuntime({
      InterpretationSessionService: () => ({ onStateChanged: states.event }),
      InterpretationMicrophoneService: () => ({
        connectSpeechDetector: (detector: SpeechDetector) => {
          connected = detector
          return {
            dispose: () => {
              if (connected === detector) connected = undefined
            }
          }
        }
      })
    })
    service = new InterpretationSpeechDetectionService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
  })

  it('connects a sensitive detector for each session and lets it go afterwards', async () => {
    expect(create).not.toHaveBeenCalled()
    await enter('starting')
    await enter('running')
    const first = connected
    expect(first).toBeDefined()
    expect(create.mock.calls).toEqual([[{ threshold: 0.2, endThreshold: 0.15, minSpeechMs: 250, minSilenceMs: 400 }]])

    await enter('stopped')
    expect(connected).toBeUndefined()
    await enter('starting')
    expect(connected).toBeDefined()
    expect(connected).not.toBe(first)
  })

  it.each([
    ['medium', 0.5],
    ['noise-resistant', 0.7]
  ] as const)('changes to %s during a session without a moment without a detector', async (sensitivity, threshold) => {
    await enter('starting')
    const first = connected
    const loading = Promise.withResolvers<Detector>()
    create.mockReturnValueOnce(loading.promise)

    MockMainPreferenceServiceUtils.setPreferenceValue(SENSITIVITY, sensitivity)
    expect(create).toHaveBeenLastCalledWith({ threshold })
    expect(connected).toBe(first)

    const second = newDetector()
    loading.resolve(second)
    await vi.waitFor(() => expect(connected).toBe(second))
  })

  it('loads nothing when the sensitivity changes outside a session', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(SENSITIVITY, 'medium')
    expect(create).not.toHaveBeenCalled()
    await enter('starting')
    expect(create.mock.calls).toEqual([[{ threshold: 0.5 }]])
  })

  it('does not connect a detector that is ready only after the session ended', async () => {
    const loading = Promise.withResolvers<Detector>()
    create.mockReturnValueOnce(loading.promise)
    await enter('starting')
    await enter('stopped')
    loading.resolve(newDetector())
    await new Promise(setImmediate)
    expect(connected).toBeUndefined()
  })

  it('lets the session run without a detector that cannot be loaded, and tries again for the next one', async () => {
    create.mockRejectedValueOnce(new Error('missing model'))
    await enter('starting')
    await enter('running')
    expect(connected).toBeUndefined()

    await enter('stopped')
    await enter('starting')
    expect(connected).toBeDefined()
  })
})
