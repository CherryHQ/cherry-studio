import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TranslationError, type TranslationSession } from '@main/ai/localModel'
import * as localAdapters from '@main/ai/voice/localAdapters'
import { BaseService } from '@main/core/lifecycle'
import { VoiceModelSupport, X_ASR_MODEL_ID } from '@shared/ai/localVoice'
import type { TranslationSuitability } from '@shared/ai/modelSuitability'
import type { UnifiedPreferenceKeyType } from '@shared/data/preference/preferenceTypes'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

import { EN_ZH, installRuntime, ZH_EN } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { FakeStream, settleTasks, translated } from './localEngineHarness'

const X_ASR = 'x-asr-zh-en-960ms-int8'
const HY_MT3 = 'hy-mt3-1.8b-q4_k_m'

type Install = 'ready' | 'downloading' | 'not_downloaded' | 'error' | 'unsupported'

describe('local interpretation engine', () => {
  let service: InterpretationSessionService
  let runtime: ReturnType<typeof installRuntime>
  let installed: Partial<Record<LocalModelBundleId, Install>>
  let translates: TranslationSuitability
  let streams: FakeStream[]
  /** Signals of the translation sessions that were opened. */
  let sessions: AbortSignal[]
  const recognize = vi.fn()
  const openSession = vi.fn()
  const translate = vi.fn<TranslationSession['translate']>()

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    installed = { [X_ASR]: 'ready', [HY_MT3]: 'ready' }
    translates = { suitable: true, measured: true }
    streams = []
    sessions = []
    recognize.mockReset().mockImplementation(async (_model: string, signal: AbortSignal) => {
      const stream = new FakeStream(signal)
      streams.push(stream)
      return stream
    })
    translate.mockReset().mockImplementation(async ({ text }) => translated(text))
    openSession.mockReset().mockImplementation(async (_model: string, signal: AbortSignal) => {
      sessions.push(signal)
      return { translate, close: async () => {} } satisfies TranslationSession
    })
    runtime = installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }),
      LocalModelService: () => ({
        refreshStatus: (id: LocalModelBundleId) => ({ status: installed[id] ?? 'not_downloaded' })
      }),
      AsrInferenceService: () => ({ recognize }),
      TranslationInferenceService: () => ({ checkModel: () => translates, openSession })
    })
    service = new InterpretationSessionService()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    vi.restoreAllMocks()
  })

  const info = async () => (await service.listEngines()).find(({ id }) => id === 'local')!
  const start = () => service.start({ engineId: 'local', directions: [ZH_EN, EN_ZH] })
  const state = () => service.getSnapshot().state
  const prefer = (key: UnifiedPreferenceKeyType, value: string) =>
    MockMainPreferenceServiceUtils.setPreferenceValue(key, value)

  async function running() {
    const started = await start()
    if (started.phase === 'idle') throw new Error('Expected an active session')
    await vi.waitFor(() => expect(state().phase).toBe('running'))
    return started.sessionId
  }

  it('interprets with both chosen models and releases them at the end', async () => {
    expect(await info()).toEqual({
      id: 'local',
      kind: 'local',
      name: 'X-ASR (Chinese + English) + Hy-MT3 1.8B',
      languages: [ZH_EN, EN_ZH],
      status: 'ready',
      offline: true,
      speech: false,
      hotwords: false,
      speakers: false
    })
    const id = await running()
    expect(recognize).toHaveBeenCalledExactlyOnceWith(X_ASR, expect.any(AbortSignal), {
      threshold: 0.2,
      lookbackSeconds: 1
    })
    expect(openSession).toHaveBeenCalledExactlyOnceWith(HY_MT3, expect.any(AbortSignal))

    expect(service.writeAudio(id, { startFrame: 0, samples: new Float32Array(1_600) })).toBe(true)
    await settleTasks()
    streams[0].hear('It is late. We go')
    await settleTasks()
    expect([streams[0].signal.aborted, sessions[0].aborted]).toEqual([false, false])

    await service.stop(id)
    expect(
      service.getSnapshot().segments.map(({ source, translation }) => [source.settled, translation.settled])
    ).toEqual([
      ['It is late.', translated('It is late.')],
      ['We go', translated('We go')]
    ])
    expect(state()).toMatchObject({ phase: 'stopped' })
    expect([streams[0].signal.aborted, sessions[0].aborted]).toEqual([true, true])
  })

  it.each([
    ['runs', 'failed'],
    ['stops', 'stopped']
  ])('leaves no caption open and says what is missing when translation fails while a session %s', async (_, phase) => {
    const id = await running()
    service.writeAudio(id, { startFrame: 0, samples: new Float32Array(1_600) })
    await settleTasks()
    translate.mockRejectedValue(new Error('The process is gone'))
    streams[0].hear(phase === 'stopped' ? 'We should go home' : 'We should go home.')
    if (phase === 'stopped') await service.stop(id)
    await settleTasks()
    expect(service.getSnapshot()).toMatchObject({
      state: { phase },
      segments: [{ final: true, source: { settled: expect.stringContaining('We should go home') } }],
      gaps: [{ fromMs: 100, toMs: 100, reason: 'not-translated' }]
    })
  })

  it('keeps the last recognized words when a translation retry fails during stop', async () => {
    const id = await running()
    const recognition = streams[0]
    const retry = Promise.withResolvers<string>()
    const translationFailure = new Error('The process is gone')
    translate.mockRejectedValueOnce(translationFailure).mockReturnValueOnce(retry.promise)
    service.writeAudio(id, { startFrame: 0, samples: new Float32Array(1_600) })
    await settleTasks()
    recognition.hear('It is late.')
    await settleTasks()
    expect(translate).toHaveBeenCalledTimes(2)

    const pending = Promise.withResolvers<void>()
    const settle = recognition.settle.bind(recognition)
    vi.spyOn(recognition, 'settle').mockImplementation(async () => {
      await pending.promise
      await settle()
    })
    const stopped = service.stop(id)
    await settleTasks()
    retry.reject(translationFailure)
    await settleTasks()
    recognition.hear('We go home')
    pending.resolve()
    await stopped

    expect(service.getSnapshot()).toMatchObject({
      state: { phase: 'stopped' },
      segments: [
        { final: true, source: { settled: 'It is late.' } },
        { final: true, source: { settled: 'We go home' } }
      ],
      gaps: Array(2).fill({ fromMs: 100, toMs: 100, reason: 'not-translated' })
    })
  })

  it.each<[Install, Install, status: string, reason: string]>([
    ['not_downloaded', 'ready', 'needs-download', 'model_required'],
    ['ready', 'not_downloaded', 'needs-download', 'model_required'],
    ['error', 'ready', 'needs-download', 'model_required'],
    ['downloading', 'ready', 'installing', 'model_installing'],
    ['ready', 'downloading', 'installing', 'model_installing'],
    ['downloading', 'not_downloaded', 'needs-download', 'model_required'],
    ['not_downloaded', 'unsupported', 'unsupported', 'unsupported']
  ])('with recognition %s and translation %s it is %s', async (recognition, translation, status, reason) => {
    installed = { [X_ASR]: recognition, [HY_MT3]: translation }
    expect(await info()).toMatchObject({ status })
    await expect(start()).rejects.toMatchObject({ reason })
    expect(state()).toEqual({ phase: 'idle' })
    expect(recognize).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
  })

  it('is unsupported when a model cannot run on this computer, whatever is installed', async () => {
    translates = { suitable: false, reasons: [VoiceModelSupport.UnsupportedPlatform] }
    expect(await info()).toMatchObject({ status: 'unsupported' })
    translates = { suitable: true, measured: true }
    const { model } = localAdapters.describeVoiceModel(X_ASR_MODEL_ID)
    vi.spyOn(localAdapters, 'describeVoiceModel').mockReturnValue({
      support: VoiceModelSupport.UnsupportedArchitecture,
      model: model!
    })
    expect(await info()).toMatchObject({ status: 'unsupported' })
  })

  it.each([
    ['feature.interpretation.local.recognition_model', 'local-voice::funasr-nano', 'FunASR'],
    ['feature.interpretation.local.recognition_model', 'no-such-model', 'no-such-model'],
    ['feature.interpretation.local.translation_model', 'no-such-model', 'no-such-model']
  ] as const)('does not replace the chosen model when %s is %s', async (key, model, name) => {
    prefer(key, model)
    const { status, name: shown } = await info()
    expect(status).toBe('unsupported')
    expect(shown).toContain(name)
    await expect(start()).rejects.toMatchObject({ reason: 'unsupported' })
  })

  it('lists every installable model with its languages and what speaks against it', () => {
    const summary = () =>
      service.listModels().map(({ engineId, role, modelId, bundleId, selected, recommended, measured, unusable }) => ({
        model: [engineId, role, modelId, bundleId].join(' '),
        marks: Object.entries({ selected, recommended, measured }).flatMap(([mark, set]) => (set ? [mark] : [])),
        unusable
      }))
    expect(summary()).toEqual([
      {
        model: 'local recognition local-voice::funasr-nano funasr-nano-int8',
        marks: [],
        unusable: expect.arrayContaining(['segment-only'])
      },
      {
        model: 'local recognition local-voice::qwen3-asr-1.7b qwen3-asr-1.7b-8bit',
        marks: [],
        unusable: expect.arrayContaining(['session-too-long'])
      },
      { model: `local recognition ${X_ASR_MODEL_ID} ${X_ASR}`, marks: ['selected', 'recommended', 'measured'] },
      { model: `local translation ${HY_MT3} ${HY_MT3}`, marks: ['selected', 'recommended', 'measured'] }
    ])
    const models = service.listModels()
    expect(models.find(({ modelId }) => modelId === X_ASR_MODEL_ID)?.languages).toEqual(['zh', 'en'])
    expect(models.find(({ modelId }) => modelId === HY_MT3)?.languages).toEqual(expect.arrayContaining(['en', 'fr']))

    prefer('feature.interpretation.local.recognition_model', 'local-voice::funasr-nano')
    translates = { suitable: false, reasons: [VoiceModelSupport.UnsupportedPlatform] }
    const [funasr, , xAsr, translator] = summary()
    expect(funasr.marks).toEqual(['selected'])
    expect(xAsr.marks).toEqual(['recommended', 'measured'])
    expect(translator.unusable).toEqual([VoiceModelSupport.UnsupportedPlatform])
  })

  it('unloads the recogniser when there is no memory for translation', async () => {
    openSession.mockRejectedValueOnce(new TranslationError('insufficient_memory'))
    await start()
    await vi.waitFor(() => expect(state()).toMatchObject({ phase: 'failed', reason: 'insufficient_memory' }))
    expect(streams.map(({ signal }) => signal.aborted)).toEqual([true])
  })

  it('unloads the translator when the recogniser cannot start', async () => {
    recognize.mockRejectedValueOnce(new Error('Damaged file'))
    await start()
    await vi.waitFor(() => expect(state()).toMatchObject({ phase: 'failed', reason: 'engine_failed' }))
    expect(sessions.map(({ aborted }) => aborted)).toEqual([true])
  })

  it('stops loading when the session is stopped before it is ready', async () => {
    openSession.mockImplementation(async (_model: string, signal: AbortSignal) => {
      sessions.push(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    })
    const started = await start()
    await vi.waitFor(() => expect(sessions).toHaveLength(1))
    if (started.phase === 'idle') throw new Error('Expected an active session')
    await service.stop(started.sessionId)
    await settleTasks()
    expect(state()).toMatchObject({ phase: 'stopped' })
    expect([streams[0].signal.aborted, sessions[0].aborted]).toEqual([true, true])
  })

  it('releases both models when the application quits during a session', async () => {
    await running()
    await service._doStop()
    expect([streams[0].signal.aborted, sessions[0].aborted]).toEqual([true, true])
  })

  it('changes direction without loading anything again', async () => {
    const id = await running()
    await service.setDirections(id, [EN_ZH])
    await vi.waitFor(() => expect(state().phase).toBe('running'))
    expect(recognize).toHaveBeenCalledOnce()
    expect(openSession).toHaveBeenCalledOnce()
    expect(runtime.phases()).toEqual(['starting', 'running', 'switching', 'running'])
  })

  it('refuses a direction nobody measured', async () => {
    await expect(
      service.start({ engineId: 'local', directions: [{ source: 'zh', target: 'fr' }] })
    ).rejects.toMatchObject({ reason: 'language_unsupported' })
  })
})
