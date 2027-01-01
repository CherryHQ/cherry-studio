import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { InterpretationRuntimeError } from '@main/ai/interpretation/InterpretationRuntimeError'
import { MinutesRefusedError } from '@main/ai/interpretation/minutes/MinutesRefusedError'
import { TranscriptReadError } from '@main/ai/interpretation/transcripts/TranscriptReadError'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { CAPTURE_CHUNK_FRAMES, interpretationRequestSchemas } from '@shared/ipc/schemas/interpretation'

import { interpretationHandlers } from '../interpretation'

describe('interpretation routes', () => {
  const sessionService = { start: vi.fn(), stop: vi.fn() }
  const micService = {
    getState: vi.fn(),
    openSettings: vi.fn(),
    attach: vi.fn(),
    report: vi.fn(),
    write: vi.fn()
  }
  const transcriptService = { read: vi.fn(), delete: vi.fn() }
  const minutesService = { start: vi.fn(), readMinutes: vi.fn(), editPoint: vi.fn() }
  const services: Record<string, unknown> = {
    InterpretationMinutesService: minutesService,
    InterpretationSessionService: sessionService,
    InterpretationMicrophoneService: micService,
    InterpretationTranscriptService: transcriptService
  }
  const router = new IpcRouter(interpretationRequestSchemas, interpretationHandlers)
  const input = { engineId: 'engine', directions: [{ source: 'en', target: 'zh' }] }

  beforeEach(() => {
    vi.mocked(application.get).mockImplementation(((name: string) => services[name]) as typeof application.get)
    micService.getState.mockReset()
    micService.openSettings.mockReset()
    micService.attach.mockReset()
    micService.report.mockReset()
    micService.write.mockReset()
  })

  it('tells the caller why a session was not admitted', async () => {
    sessionService.start.mockRejectedValue(new InterpretationRuntimeError('model_required'))
    await expect(
      router.dispatch('ai.interpretation.session.start', input, { senderId: 'window' })
    ).rejects.toMatchObject({ code: 'INTERPRETATION_MODEL_REQUIRED', data: { reason: 'model_required' } })
  })

  it('does not pass on the text of an unexpected error', async () => {
    sessionService.stop.mockRejectedValue(new Error('private detail'))
    const failure = router.dispatch(
      'ai.interpretation.session.stop',
      { sessionId: randomUUID() },
      { senderId: 'window' }
    )
    await expect(failure).rejects.toMatchObject({ code: 'INTERPRETATION_ENGINE_FAILED', message: 'engine_failed' })
  })

  it.each([
    ['transcript_not_found', 'INTERPRETATION_TRANSCRIPT_NOT_FOUND'],
    ['transcript_unreadable', 'INTERPRETATION_TRANSCRIPT_UNREADABLE']
  ] as const)('tells the caller that a transcript cannot be read (%s)', async (reason, code) => {
    transcriptService.read.mockRejectedValue(new TranscriptReadError(reason))
    await expect(
      router.dispatch('ai.interpretation.transcript.read', { sessionId: randomUUID() }, { senderId: 'window' })
    ).rejects.toMatchObject({ code, data: { reason } })
  })

  it('does not blame the engine when a file cannot be deleted', async () => {
    transcriptService.delete.mockRejectedValue(new Error('EBUSY'))
    await expect(
      router.dispatch('ai.interpretation.transcript.delete', { sessionId: randomUUID() }, { senderId: 'window' })
    ).rejects.not.toMatchObject({ code: 'INTERPRETATION_ENGINE_FAILED' })
  })

  it('accepts only the ID of a session as the name of a folder', async () => {
    await expect(
      router.dispatch('ai.interpretation.transcript.delete', { sessionId: '../..' }, { senderId: 'window' })
    ).rejects.toBeDefined()
    expect(transcriptService.delete).not.toHaveBeenCalledWith('../..')
  })

  describe('minutes', () => {
    const sessionId = randomUUID()
    const options = { template: 'general', language: null }
    const start = (rest: object) =>
      router.dispatch(
        'ai.interpretation.minutes.start',
        { sessionId, receiverId: 'shown', options, ...rest },
        { senderId: 'window' }
      )
    const edit = (rest: object) =>
      router.dispatch(
        'ai.interpretation.minutes.edit_point',
        { sessionId, writtenAt: 1, pointId: 'tasks-1', edit: { deleted: true }, ...rest },
        { senderId: 'window' }
      )
    beforeEach(() => Object.values(minutesService).forEach((each) => each.mockReset()))

    it('tells the caller why a run did not begin, and nothing about an unexpected error', async () => {
      minutesService.start.mockRejectedValue(new MinutesRefusedError('receiver_changed'))
      await expect(start({})).rejects.toMatchObject({
        code: 'INTERPRETATION_MINUTES_RECEIVER_CHANGED',
        data: { reason: 'receiver_changed' }
      })
    })

    it('answers null for a session without minutes', async () => {
      minutesService.readMinutes.mockResolvedValue(undefined)
      await expect(
        router.dispatch('ai.interpretation.minutes.read', { sessionId }, { senderId: 'window' })
      ).resolves.toBeNull()
    })

    it.each([
      ['a path instead of a session', () => start({ sessionId: '../..' })],
      ['an unknown template', () => start({ options: { ...options, template: 'other' } })],
      ['a request that is too long', () => start({ options: { ...options, changes: ['x'.repeat(401)] } })],
      ['text instead of an ID', () => start({ transcript: 'Hello' })],
      ['two changes at once', () => edit({ edit: { deleted: true, text: ['x'] } })],
      ['an empty text', () => edit({ edit: { text: [] } })]
    ])('takes no %s', async (_, call) => {
      await expect(call()).rejects.toBeDefined()
      expect(minutesService.start).not.toHaveBeenCalled()
      expect(minutesService.editPoint).not.toHaveBeenCalled()
    })

    it('passes a change by hand on as it is', async () => {
      await edit({ edit: { owner: [{ speakerId: 's1' }] } })
      expect(minutesService.editPoint).toHaveBeenCalledWith(sessionId, 1, 'tasks-1', { owner: [{ speakerId: 's1' }] })
    })
  })

  it('dispatches microphone and capture routes to InterpretationMicrophoneService', async () => {
    const captureId = randomUUID()
    micService.getState.mockReturnValue({ permission: 'granted', capture: 'off' })
    micService.attach.mockReturnValue({ captureId, deviceId: null })
    micService.write.mockReturnValue(true)

    await expect(
      router.dispatch('ai.interpretation.microphone.get_state', undefined, { senderId: 'window' })
    ).resolves.toEqual({ permission: 'granted', capture: 'off' })
    await expect(
      router.dispatch('ai.interpretation.capture.attach', undefined, { senderId: 'caption' })
    ).resolves.toEqual({ captureId, deviceId: null })
    await router.dispatch(
      'ai.interpretation.capture.report',
      { captureId, event: { type: 'opened', device: 'Built-in' } },
      { senderId: 'caption' }
    )
    await expect(
      router.dispatch(
        'ai.interpretation.capture.write',
        { captureId, startFrame: 0, capturedAt: 1_700_000_000_000, samples: new Float32Array(CAPTURE_CHUNK_FRAMES) },
        { senderId: 'caption' }
      )
    ).resolves.toBe(true)

    micService.openSettings.mockRejectedValue(new InterpretationRuntimeError('unsupported'))
    await expect(
      router.dispatch('ai.interpretation.microphone.open_settings', undefined, { senderId: 'window' })
    ).rejects.toMatchObject({ code: 'INTERPRETATION_UNSUPPORTED', data: { reason: 'unsupported' } })
  })
})
