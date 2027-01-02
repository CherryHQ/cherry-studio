import '@data/services/ProviderRegistryService'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { resolve } from 'node:path'
import { inspect } from 'node:util'

import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { providerService } from '@data/services/ProviderService'
import { AiService } from '@main/ai/AiService'
import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle'
import { atomicWriteFile } from '@main/utils/file'
import type * as FileUtils from '@main/utils/file'
import type {
  InterpretationMinutes,
  MinutesErrorReason,
  MinutesOptions,
  MinutesPointEdit,
  MinutesRunState
} from '@shared/ai/interpretationMinutes'
import { ENDPOINT_TYPE, type UniqueModelId } from '@shared/data/types/model'

import { EN_ZH, installRuntime, ManualEngine, segment, switchPlugin } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { ANNA, BEN, FakeVoiceStream, speak } from '../../speakers/__tests__/voiceStreamFake'
import { InterpretationSpeakerService } from '../../speakers/InterpretationSpeakerService'
import { InterpretationTranscriptService } from '../../transcripts/InterpretationTranscriptService'
import { InterpretationMinutesService, type StartMinutes } from '../InterpretationMinutesService'
import { RETRY_PAUSES_MS } from '../minutesModel'
import { museumMeeting, type SampleMeeting, workshopMeeting } from './sampleMeetings'
import { answerLikeAModel, lines, pointsOf, type ReadRequest, readRequest } from './standInModel'

const { transport } = vi.hoisted(() => ({ transport: vi.fn<typeof fetch>() }))
vi.mock('@main/ai/utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetchModule>()),
  customFetch: transport
}))
vi.mock('@main/utils/file', async (importOriginal) => {
  const original = await importOriginal<typeof FileUtils>()
  return { ...original, atomicWriteFile: vi.fn(original.atomicWriteFile) }
})
vi.mock('@main/services/mainWindowNavigation', () => ({ openRouteInMainWindow: vi.fn() }))

const SERVICE = 'https://a.test/v1'
const WRITER: UniqueModelId = 'service-a::writer'
const BACKUP: UniqueModelId = 'service-b::backup'
const options: MinutesOptions = { template: 'general', language: 'en-US' }
const sample = workshopMeeting('en')

const providers = [
  { providerId: 'service-a', name: 'Service A', baseUrl: SERVICE },
  { providerId: 'service-b', name: 'Service B', baseUrl: 'https://b.test/v1' },
  { providerId: 'ollama', name: 'Ollama', baseUrl: 'http://localhost:11434' },
  { providerId: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { providerId: 'proxy', name: 'Local proxy', baseUrl: 'http://localhost:8080/v1' }
]
const models = [
  ['service-a', 'writer', { contextWindow: 128_000, capabilities: ['function-call' as const] }],
  ['service-a', 'other', {}],
  ['service-a', 'small', { contextWindow: 24_000 }],
  ['service-a', 'off', { isEnabled: false }],
  ['service-a', 'vectors', { capabilities: ['embedding' as const] }],
  ['service-b', 'backup', {}],
  ['ollama', 'llama3', {}],
  ['ollama', 'big:120b-cloud', {}],
  ['lmstudio', 'qwen', {}],
  ['proxy', 'any', {}]
] as const

/** Answers as the service does, one chunk for the text and one for its end. */
const reply = (text: string, finishReason = 'stop') =>
  new Response(
    [
      { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: 9, completion_tokens: 9 }
      }
    ]
      .map((chunk) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, ...chunk })}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  )
const refuse = (status: number, message: string, code?: string) => () =>
  Response.json({ error: { message, type: code, code } }, { status })
const disconnect = (code: string) => () => {
  throw new Error(`net::${code}`)
}

describe('InterpretationMinutesService', () => {
  const dbh = setupTestDatabase()
  let root: string
  let sessions: InterpretationSessionService
  let speakers: InterpretationSpeakerService
  let voices: FakeVoiceStream
  let transcripts: InterpretationTranscriptService
  let service: InterpretationMinutesService
  let engine: ManualEngine
  let states: MinutesRunState[]
  const broadcast = vi.fn()
  const requests: (ReadRequest & { url: string; model: string; raw: string })[] = []

  const prefer = MockMainPreferenceServiceUtils.setPreferenceValue
  const saved = MockMainPreferenceServiceUtils.getPreferenceValue

  /** Lets every service answer like a good model, unless `answer` does something else. */
  function serve(
    meeting: SampleMeeting,
    answer?: (request: ReadRequest, signal?: AbortSignal | null) => Response | Promise<Response> | undefined
  ) {
    transport.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const raw = String(init?.body)
      const body = JSON.parse(raw) as { model: string; messages: { role: string; content: string }[] }
      const [system, prompt] = body.messages.map(({ content }) => content)
      const request = readRequest({ system, prompt })
      requests.push({ ...request, url, model: body.model, raw })
      return (await answer?.(request, init?.signal)) ?? reply(lines(...answerLikeAModel(meeting, request)))
    })
  }

  /** A session in which the sentences of the sample were said. */
  async function hold(meeting: SampleMeeting, { end = true } = {}): Promise<string> {
    const state = await sessions.start({ engineId: 'engine', directions: [EN_ZH] })
    if (state.phase === 'idle') throw new Error('Expected a session')
    await vi.waitFor(() => expect(sessions.getSnapshot().state.phase).toBe('running'))
    for (const said of meeting.transcript.segments) engine.emit({ type: 'segment', segment: said })
    if (end) await sessions.stop(state.sessionId)
    return state.sessionId
  }

  const start = async (sessionId: string, input: Partial<StartMinutes> = {}) =>
    service.start({ sessionId, options, receiverId: service.getReceiver().id, confirm: true, ...input })
  const ended = async () => {
    await vi.waitFor(() => expect(['done', 'failed', 'cancelled']).toContain(service.getState().phase), {
      timeout: 20_000
    })
    const state = service.getState() as Extract<MinutesRunState, { phase: 'done' | 'failed' | 'cancelled' }>
    if (state.phase !== 'done') return state
    return { ...state, minutes: (await service.readMinutes(state.sessionId))?.current.minutes }
  }
  /** Lets the pauses between two tries pass. The answers in between are real. */
  const endedAfterPauses = async () => {
    while (service.getState().phase === 'writing') {
      await vi.advanceTimersByTimeAsync(Math.max(...RETRY_PAUSES_MS))
      await new Promise((done) => setImmediate(done))
    }
    return service.getState()
  }
  const refusal = (reason: string) => expect.objectContaining({ name: 'MinutesRefusedError', reason })

  beforeEach(async () => {
    requests.length = 0
    states = []
    transport.mockReset()
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    root = path.join(mkdtempSync(path.join(tmpdir(), 'interpretation-minutes-')), 'transcripts')
    vi.spyOn(application, 'getPath').mockImplementation((key, filename = '') => {
      if (key === 'feature.provider_registry.data') return resolve('packages/provider-registry/data', filename)
      return key === 'feature.interpretation.transcripts' ? path.join(root, filename) : getPath(key, filename)
    })
    dbh.db
      .insert(userProviderTable)
      .values(
        providers.map(({ baseUrl, ...provider }, index) => ({
          ...provider,
          orderKey: `a${index}`,
          isEnabled: true,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } }
        }))
      )
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        models.map(([providerId, modelId, rest], index) => ({
          id: `${providerId}::${modelId}` as const,
          providerId,
          modelId,
          name: modelId,
          supportsStreaming: true,
          isEnabled: true,
          orderKey: `a${index}`,
          ...rest,
          capabilities: 'capabilities' in rest ? [...rest.capabilities] : []
        }))
      )
      .run()

    installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: vi.fn() }) }),
      AiService: () => ai,
      InterpretationSessionService: () => sessions,
      InterpretationSpeakerService: () => speakers,
      LocalModelService: () => ({ isModelReady: () => true }),
      DiarizationInferenceService: () => ({ openVoiceStream: voices.open }),
      IpcApiService: () => ({ send: vi.fn(), broadcastToType: vi.fn(), broadcast }),
      InterpretationTranscriptService: () => transcripts
    })
    const listeners = new Set<(value: unknown) => void>()
    const cache = application.get('CacheService')
    vi.spyOn(cache, 'setShared').mockImplementation((_, value) => listeners.forEach((listener) => listener(value)))
    vi.spyOn(cache, 'subscribeSharedChange').mockImplementation((_, listener) => {
      listeners.add(listener as (value: unknown) => void)
      return () => listeners.delete(listener as (value: unknown) => void)
    })
    const ai = new (AiService as unknown as new () => AiService)()
    await launch()
    prefer('chat.default_model_id', WRITER)
    serve(sample)
  })

  afterEach(async () => {
    await quit()
    rmSync(path.dirname(root), { recursive: true, force: true })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Begins with empty memory, as after starting the application. */
  async function launch() {
    BaseService.resetInstances()
    sessions = new InterpretationSessionService()
    voices = new FakeVoiceStream()
    speakers = new InterpretationSpeakerService()
    transcripts = new InterpretationTranscriptService()
    service = new InterpretationMinutesService()
    for (const each of [sessions, speakers, transcripts, service]) await each._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
    service.onStateChanged((state) => states.push(state))
  }

  /** In the order in which the application stops them. */
  async function quit() {
    for (const each of [service, transcripts, speakers, sessions]) await each._doStop()
  }

  const agreeToKeep = (keep: 'on' | 'off') =>
    MockMainPreferenceServiceUtils.simulateExternalPreferenceChange('feature.interpretation.transcript.keep', keep)
  const filesOf = (sessionId: string) => {
    const directory = path.join(root, sessionId)
    return existsSync(directory) ? readdirSync(directory).toSorted() : []
  }

  it('writes the minutes of a session with the model that the person was shown', async () => {
    await start(await hold(sample))
    const state = await ended()
    expect(state).toMatchObject({ phase: 'done', options, receiver: { modelName: 'writer', serviceName: 'Service A' } })
    for (const section of ['decisions', 'tasks', 'questions'] as const) {
      const planted = sample.planted.filter((point) => point.section === section)
      expect(pointsOf(state.minutes, section)).toHaveLength(planted.length)
    }
    expect(requests.map(({ url, model }) => [url, model])).toEqual([[`${SERVICE}/chat/completions`, 'writer']])
    expect(requests[0].raw).not.toMatch(/"tools"|tool_choice/)
  })

  describe('receiver', () => {
    const choose = (model: string | null) => prefer('feature.interpretation.minutes.model_id', model)

    it.each([
      ['ollama::llama3', 'local', 'localhost:11434'],
      ['lmstudio::qwen', 'local', '127.0.0.1:1234'],
      // The request goes to this computer, and Ollama passes it on.
      ['ollama::big:120b-cloud', 'service', 'localhost:11434'],
      ['proxy::any', 'service', 'localhost:8080'],
      ['service-a::writer', 'service', 'a.test']
    ])('says for %s that the place is %s', (model, place, address) => {
      choose(model)
      expect(service.getReceiver()).toMatchObject({ place, address, confirmed: place === 'local' })
    })

    it('does not take Ollama on another computer for this one', () => {
      choose('ollama::llama3')
      providerService.update('ollama', {
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'http://192.168.1.5:11434' } }
      })
      expect(service.getReceiver()).toMatchObject({ place: 'service', confirmed: false })
    })

    it('uses the default model unless one was chosen for minutes', () => {
      expect(service.getReceiver().modelName).toBe('writer')
      choose('service-b::backup')
      expect(service.getReceiver()).toMatchObject({ modelName: 'backup', serviceName: 'Service B' })
    })

    it.each([
      [null, 'model_required'],
      ['service-a::deleted', 'model_required'],
      ['nobody::writer', 'model_required'],
      ['service-a::off', 'model_disabled'],
      ['service-a::vectors', 'model_cannot_chat']
    ])('refuses the model %s as %s and sends nothing', async (model, reason) => {
      const sessionId = await hold(sample)
      const receiverId = service.getReceiver().id
      prefer('chat.default_model_id', null)
      choose(model)
      expect(() => service.getReceiver()).toThrow(refusal(reason))
      await expect(start(sessionId, { receiverId })).rejects.toThrow(refusal(reason))
      expect(transport).not.toHaveBeenCalled()
    })
  })

  describe('consent', () => {
    it('sends nothing to a service before somebody confirmed it, and asks once for each', async () => {
      const sessionId = await hold(sample)
      await expect(start(sessionId, { confirm: false })).rejects.toThrow(refusal('receiver_unconfirmed'))
      expect(transport).not.toHaveBeenCalled()

      await start(sessionId)
      await ended()
      expect(saved('feature.interpretation.minutes.confirmed_receivers')).toEqual([`service-a@${SERVICE}`])
      prefer('feature.interpretation.minutes.model_id', 'service-a::other')
      await start(sessionId, { confirm: false })
      expect((await ended()).phase).toBe('done')
    })

    it('asks again when the address of the service has changed', async () => {
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      providerService.update('service-a', {
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://elsewhere.test/v1' } }
      })
      await expect(start(sessionId, { confirm: false })).rejects.toThrow(refusal('receiver_unconfirmed'))
      expect(transport).toHaveBeenCalledOnce()
    })

    it.each<[string, () => unknown]>([
      ['model', () => prefer('chat.default_model_id', 'service-a::other')],
      ['service', () => prefer('chat.default_model_id', BACKUP)],
      [
        'address',
        () =>
          providerService.update('service-a', {
            endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://elsewhere.test/v1' } }
          })
      ]
    ])('sends nothing when the %s is not the one that was shown', async (_, change) => {
      const sessionId = await hold(sample)
      const receiverId = service.getReceiver().id
      change()
      await expect(start(sessionId, { receiverId })).rejects.toThrow(refusal('receiver_changed'))
      expect(transport).not.toHaveBeenCalled()
      expect(saved('feature.interpretation.minutes.confirmed_receivers')).toEqual([])
    })

    it('never writes a key from the address into the preference', async () => {
      providerService.update('service-a', {
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://me:secret@a.test/v1?key=secret' }
        }
      })
      await start(await hold(sample))
      expect(JSON.stringify(saved('feature.interpretation.minutes.confirmed_receivers'))).not.toContain('secret')
      expect(JSON.stringify(service.getReceiver())).not.toContain('secret')
      service.cancel()
      await ended()
    })
  })

  describe('transcript', () => {
    const said = (...texts: string[]): SampleMeeting => ({
      planted: [],
      transcript: {
        sessionId: '',
        gaps: [],
        segments: texts.map((text, index) => ({
          ...segment(`s${index}`, 1, [text], { final: true }),
          speaker: undefined
        }))
      }
    })

    it.each([
      ['transcript_empty', []],
      ['transcript_short', ['Hello.', 'Hello.', 'Bye.']]
    ])('refuses a session as %s', async (reason, texts) => {
      const sessionId = await hold(said(...texts))
      await expect(start(sessionId)).rejects.toThrow(refusal(reason))
      expect(transport).not.toHaveBeenCalled()
    })

    it('writes the minutes of a very short session if somebody wants them anyway', async () => {
      const meeting = said('Hello.', 'We meet at the door.')
      serve(meeting, () => reply(lines({ section: 'summary', text: 'They meet at the door', sources: [2] })))
      await start(await hold(meeting), { allowShort: true })
      expect((await ended()).phase).toBe('done')
    })

    it('refuses a session that is still active, or that it does not know', async () => {
      const sessionId = await hold(sample, { end: false })
      await expect(start(sessionId)).rejects.toThrow(refusal('session_active'))
      await expect(start('another')).rejects.toThrow(refusal('transcript_not_found'))
      expect(transport).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it.each<[MinutesErrorReason, () => Response]>([
      ['no_credit', refuse(402, 'Insufficient balance')],
      ['no_credit', refuse(429, 'You exceeded your current quota', 'insufficient_quota')],
      ['key_rejected', refuse(401, 'Incorrect API key provided')],
      ['model_unavailable', refuse(404, 'The model `writer` does not exist', 'model_not_found')],
      ['offline', disconnect('ERR_INTERNET_DISCONNECTED')]
    ])('stops at once with %s, without a second try or another model', async (reason, answer) => {
      prefer('chat.retry.enabled', true)
      prefer('chat.retry.fallback_model_ids', [BACKUP])
      serve(sample, answer)
      await start(await hold(sample))
      expect(await ended()).toMatchObject({ phase: 'failed', reason })
      expect(requests.map(({ url }) => url)).toEqual([`${SERVICE}/chat/completions`])
    })

    it.each<[MinutesErrorReason, () => Response]>([
      ['service_busy', refuse(429, 'Rate limit reached, try again later')],
      ['service_busy', refuse(503, 'Service unavailable')],
      ['offline', disconnect('ERR_CONNECTION_RESET')]
    ])('asks the same model again after a pause with %s, and never another one', async (reason, answer) => {
      prefer('chat.retry.enabled', true)
      prefer('chat.retry.fallback_model_ids', [BACKUP])
      const sessionId = await hold(sample)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      serve(sample, () => (requests.length < 3 ? answer() : undefined))
      await start(sessionId)
      expect((await endedAfterPauses()).phase).toBe('done')
      expect(requests).toHaveLength(3)

      serve(sample, answer)
      await start(sessionId)
      expect(await endedAfterPauses()).toMatchObject({ phase: 'failed', reason })
      expect(requests).toHaveLength(3 + 1 + RETRY_PAUSES_MS.length)
      expect(new Set(requests.map(({ url }) => url))).toEqual(new Set([`${SERVICE}/chat/completions`]))
    })

    it('halves a part that is too long for the model', async () => {
      serve(sample, ({ sentences, kind }) =>
        kind === 'part' && sentences.length > 30
          ? refuse(400, "This model's maximum context length is 4096 tokens", 'context_length_exceeded')()
          : undefined
      )
      await start(await hold(sample))
      expect((await ended()).phase).toBe('done')
      expect(requests.map(({ kind }) => kind)).toEqual(['part', 'part', 'part', 'merge'])
    })

    it('asks once more after an empty answer, and then names the wrong format', async () => {
      serve(sample, () => reply(''))
      await start(await hold(sample))
      expect(await ended()).toMatchObject({ phase: 'failed', reason: 'answer_invalid' })
      expect(requests).toHaveLength(2)
    })
  })

  describe('a long meeting', () => {
    const long = museumMeeting('en')
    const failFrom = (part: number, answer: () => Response) =>
      serve(long, () => (requests.length >= part ? answer() : undefined))
    beforeEach(() => {
      prefer('feature.interpretation.minutes.model_id', 'service-a::small')
      serve(long)
    })

    it('names the part that is written, and then only sends what is missing', async () => {
      failFrom(3, refuse(402, 'Insufficient balance'))
      await start(await hold(long))
      const failed = await ended()
      expect(failed).toMatchObject({
        phase: 'failed',
        reason: 'no_credit',
        minutes: { missing: [{ reason: 'no_credit' }] }
      })
      const writing = states.flatMap((state) => (state.phase === 'writing' ? [state] : []))
      expect(writing.slice(1).map(({ part }) => part)).toEqual([1, 2, 3])
      const { parts } = writing.at(-1)!
      expect(parts).toBeGreaterThan(3)

      requests.length = 0
      serve(long)
      service.retry({ receiverId: service.getReceiver().id })
      const done = await ended()
      expect(done).toMatchObject({ phase: 'done', minutes: { missing: [] } })
      expect(requests.filter(({ kind }) => kind === 'part')).toHaveLength(parts - 2)
      expect(pointsOf(done.minutes, 'tasks')).toHaveLength(15)
    })

    it('writes everything again when another model continues', async () => {
      failFrom(2, refuse(402, 'Insufficient balance'))
      const sessionId = await hold(long)
      await start(sessionId)
      await ended()
      requests.length = 0
      serve(long)
      prefer('feature.interpretation.minutes.model_id', BACKUP)
      expect(() => service.retry({ receiverId: service.getReceiver().id })).toThrow(refusal('receiver_unconfirmed'))
      expect(requests).toEqual([])
      service.retry({ receiverId: service.getReceiver().id, confirm: true })
      expect(await ended()).toMatchObject({ phase: 'done', receiver: { serviceName: 'Service B' } })
      expect(requests[0].sentences[0].n).toBe(1)
      expect(new Set(requests.map(({ model }) => model))).toEqual(new Set(['backup']))
    })

    it('aborts the request when it is cancelled, sends nothing more and keeps what is finished', async () => {
      const aborted = vi.fn()
      serve(long, (_, signal) => {
        if (requests.length < 2) return undefined
        // Never answers, like a service that hangs.
        return new Promise<Response>(() => signal?.addEventListener('abort', aborted))
      })
      await start(await hold(long))
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      service.cancel()
      const state = await ended()
      expect(state.phase).toBe('cancelled')
      expect(pointsOf(state.minutes, 'decisions').length).toBeGreaterThan(0)
      expect(aborted).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
    })

    async function savedLongMinutes() {
      agreeToKeep('on')
      const sessionId = await hold(long)
      await transcripts.list()
      await start(sessionId)
      expect((await ended()).phase).toBe('done')
      const savedMinutes = await service.readMinutes(sessionId)
      expect(savedMinutes).toMatchObject({ stored: true })
      requests.length = 0
      return { sessionId, savedMinutes }
    }

    it('keeps the saved version and sends nothing further when a replacement is cancelled during merge', async () => {
      const { sessionId, savedMinutes } = await savedLongMinutes()
      const aborted = vi.fn()
      serve(long, ({ kind }, signal) => {
        if (kind !== 'merge') return undefined
        return new Promise<Response>(() => signal?.addEventListener('abort', aborted))
      })
      await start(sessionId)
      await vi.waitFor(() => expect(requests.at(-1)?.kind).toBe('merge'))
      const sent = requests.length
      service.cancel()
      const state = await ended()
      expect(state.phase).toBe('cancelled')
      expect(pointsOf(state.minutes, 'tasks')).toHaveLength(15)
      expect(aborted).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(sent)
      expect(await service.readMinutes(sessionId)).toEqual(savedMinutes)
    })

    it('keeps the saved version and stops sending if quota runs out during correction', async () => {
      const { sessionId, savedMinutes } = await savedLongMinutes()
      serve(long, (request) => {
        if (request.kind === 'correction') return refuse(402, 'Insufficient balance')()
        if (requests.length !== 1) return undefined
        return reply(
          lines(
            ...answerLikeAModel(long, request).slice(0, -1),
            { section: 'decisions', text: 'They pay 77 million', sources: [1] },
            { section: 'end' }
          )
        )
      })
      await start(sessionId)
      expect(await ended()).toMatchObject({ phase: 'failed', reason: 'no_credit' })
      expect(requests.map(({ kind }) => kind)).toEqual(['part', 'correction'])
      expect(await service.readMinutes(sessionId)).toEqual(savedMinutes)
    })

    it('can be cancelled during the pause before another try', async () => {
      failFrom(1, refuse(503, 'Service unavailable'))
      await start(await hold(long))
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      service.cancel()
      expect((await ended()).phase).toBe('cancelled')
      expect(requests).toHaveLength(1)
    })

    it('refuses a second run while one is active, and a retry after a success', async () => {
      const sessionId = await hold(long)
      await start(sessionId)
      await expect(start(sessionId)).rejects.toThrow(refusal('busy'))
      expect(() => service.retry({ receiverId: service.getReceiver().id })).toThrow(refusal('busy'))
      expect((await ended()).phase).toBe('done')
      expect(() => service.retry({ receiverId: service.getReceiver().id })).toThrow(refusal('invalid_request'))
    })
  })

  describe('the end of the text', () => {
    /** A run that waits for its answer. */
    async function waiting() {
      const aborted = vi.fn()
      serve(sample, (_, signal) => new Promise<Response>(() => signal?.addEventListener('abort', aborted)))
      const sessionId = await hold(sample)
      await start(sessionId)
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      return { sessionId, aborted }
    }

    it.each<[string, (sessionId: string) => unknown]>([
      ['the plugin is switched off', () => switchPlugin(false)],
      ['the text is cleared', (sessionId) => sessions.clearTranscript(sessionId)],
      ['another session starts', () => hold(sample, { end: false })],
      ['the service stops', () => service._doStop()]
    ])('aborts a run and deletes it when %s', async (_, end) => {
      const { sessionId, aborted } = await waiting()
      await end(sessionId)
      await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce())
      expect(service.getState()).toEqual({ phase: 'idle' })
      await new Promise((done) => setTimeout(done, 20))
      expect(service.getState()).toEqual({ phase: 'idle' })
      expect(requests).toHaveLength(1)
    })

    it('deletes finished minutes together with the text', async () => {
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      sessions.clearTranscript(sessionId)
      await vi.waitFor(() => expect(states.at(-1)).toEqual({ phase: 'idle' }))
      expect(await service.readMinutes(sessionId)).toBeUndefined()
      expect(() => service.retry({ receiverId: service.getReceiver().id })).toThrow(refusal('invalid_request'))
    })

    it('refuses a run while the plugin is switched off', async () => {
      switchPlugin(false)
      await expect(start('any')).rejects.toThrow(refusal('plugin_disabled'))
    })
  })

  describe('a kept transcript', () => {
    beforeEach(() => agreeToKeep('on'))

    const restart = async () => {
      await quit()
      await launch()
    }
    /** The transcript of a session from before the last start, with minutes. */
    async function heldBefore() {
      const sessionId = await hold(sample)
      await restart()
      await start(sessionId)
      const { minutes } = await ended()
      return { sessionId, minutes }
    }
    const neverAnswers = () => {
      const aborted = vi.fn()
      serve(sample, (_, signal) => new Promise<Response>(() => signal?.addEventListener('abort', aborted)))
      return aborted
    }

    it('becomes minutes after a restart, and they are still there after another one', async () => {
      const { sessionId, minutes } = await heldBefore()
      expect(pointsOf(minutes, 'tasks')).toHaveLength(
        sample.planted.filter(({ section }) => section === 'tasks').length
      )
      expect(filesOf(sessionId)).toEqual(['minutes.json', 'transcript.jsonl'])
      if (process.platform !== 'win32')
        expect(statSync(path.join(root, sessionId, 'minutes.json')).mode & 0o777).toBe(0o600)
      await restart()
      expect(await service.readMinutes(sessionId)).toEqual({
        stored: true,
        current: {
          minutes,
          options,
          writer: { modelName: 'writer', serviceName: 'Service A', place: 'service' },
          writtenAt: expect.any(Number)
        }
      })
    })

    it('keeps the minutes before, when they are written again', async () => {
      const { sessionId, minutes } = await heldBefore()
      await start(sessionId, { options: { ...options, without: ['tasks'] } })
      await ended()
      const kept = await service.readMinutes(sessionId)
      expect(kept?.current.minutes.sections.map(({ section }) => section)).not.toContain('tasks')
      expect(kept?.previous?.minutes).toEqual(minutes)
      await start(sessionId)
      await ended()
      const latest = await service.readMinutes(sessionId)
      expect(latest?.previous).toEqual(kept?.current)
      expect(latest?.previous).not.toHaveProperty('previous')
    })

    it.each<[string, (sessionId: string) => unknown]>([
      ['it is deleted', (sessionId) => transcripts.delete(sessionId)],
      ['all are deleted', () => transcripts.deleteAll()]
    ])('stops the request and deletes the minutes when %s', async (_, remove) => {
      const { sessionId } = await heldBefore()
      const aborted = neverAnswers()
      await start(sessionId)
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      await remove(sessionId)
      expect(aborted).toHaveBeenCalledOnce()
      expect(service.getState()).toEqual({ phase: 'idle' })
      expect(await service.readMinutes(sessionId)).toBeUndefined()
      expect(filesOf(sessionId)).toEqual([])
    })

    it('goes on being written when another one is deleted', async () => {
      const other = await hold(sample)
      const sessionId = await hold(sample)
      const aborted = neverAnswers()
      await start(sessionId)
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      await transcripts.delete(other)
      expect(aborted).not.toHaveBeenCalled()
      expect(service.getState()).toMatchObject({ phase: 'writing', sessionId })
    })

    it('goes on being written when the next session takes its place in memory', async () => {
      let answer: (() => void) | undefined
      serve(sample, () => new Promise((done) => (answer = () => done(undefined as unknown as Response))))
      const sessionId = await hold(sample)
      await start(sessionId)
      await vi.waitFor(() => expect(answer).toBeDefined())
      await hold(sample, { end: false })
      await transcripts.list()
      answer!()
      expect(await ended()).toMatchObject({ phase: 'done', sessionId })
      expect(filesOf(sessionId)).toContain('minutes.json')
    })

    it('stays with its minutes when the plugin is switched off, but the request stops', async () => {
      const { sessionId, minutes } = await heldBefore()
      const aborted = neverAnswers()
      await start(sessionId)
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      switchPlugin(false)
      expect(aborted).toHaveBeenCalledOnce()
      expect(service.getState()).toEqual({ phase: 'idle' })
      expect((await service.readMinutes(sessionId))?.current.minutes).toEqual(minutes)
    })

    it('is read from the disk when the plugin was off in between', async () => {
      const sessionId = await hold(sample)
      switchPlugin(false)
      switchPlugin(true)
      await start(sessionId)
      expect((await ended()).phase).toBe('done')
    })

    it('is written once when two runs are asked for while it is read', async () => {
      const sessionId = await hold(sample)
      await restart()
      const [first, second] = await Promise.allSettled([start(sessionId), start(sessionId)])
      expect(first.status).toBe('fulfilled')
      expect(second).toMatchObject({ status: 'rejected', reason: { reason: 'busy' } })
      await ended()
      expect(requests).toHaveLength(1)
    })

    it('sends nothing when the plugin is switched off while it is read', async () => {
      const sessionId = await hold(sample)
      await restart()
      const started = start(sessionId)
      switchPlugin(false)
      await expect(started).rejects.toThrow(refusal('plugin_disabled'))
      expect(transport).not.toHaveBeenCalled()
    })

    it('tells a transcript that is gone from one that cannot be read', async () => {
      const sessionId = await hold(sample)
      await restart()
      writeFileSync(path.join(root, sessionId, 'transcript.jsonl'), 'damaged')
      await expect(start(sessionId)).rejects.toThrow(refusal('transcript_unreadable'))
      await transcripts.delete(sessionId)
      await expect(start(sessionId)).rejects.toThrow(refusal('transcript_not_found'))
      expect(transport).not.toHaveBeenCalled()
    })

    it.each([
      ['is damaged', (content: string) => content.slice(0, -20)],
      ['comes from a newer version', (content: string) => content.replace('"format":1', '"format":2')]
    ])('says that its minutes are unreadable when their file %s, until new ones are written', async (_, change) => {
      const { sessionId } = await heldBefore()
      const file = path.join(root, sessionId, 'minutes.json')
      writeFileSync(file, change(readFileSync(file, 'utf8')))
      await expect(service.readMinutes(sessionId)).rejects.toThrow('unreadable')
      await start(sessionId)
      await ended()
      expect(await service.readMinutes(sessionId)).toMatchObject({ stored: true })
      expect(await service.readMinutes(sessionId)).not.toHaveProperty('previous')
    })

    it('keeps minutes in memory when the disk is full, and stores them later', async () => {
      const sessionId = await hold(sample)
      await transcripts.list()
      vi.mocked(atomicWriteFile).mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
      await start(sessionId)
      expect((await ended()).minutes).toBeDefined()
      expect(await service.readMinutes(sessionId)).toMatchObject({ stored: false })
      expect(filesOf(sessionId)).toEqual(['transcript.jsonl'])
      await transcripts.retry()
      expect(await service.readMinutes(sessionId)).toMatchObject({ stored: true })
      expect(filesOf(sessionId)).toEqual(['minutes.json', 'transcript.jsonl'])
    })
  })

  describe('changing minutes', () => {
    /** Minutes that are kept, with what the page would name. */
    async function written() {
      agreeToKeep('on')
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      const read = async () => (await service.readMinutes(sessionId))!
      const { current } = await read()
      const edit = (pointId: string, change: MinutesPointEdit, writtenAt = current.writtenAt) =>
        service.editPoint(sessionId, writtenAt, pointId, change)
      const tasks = async () => pointsOf((await read()).current.minutes, 'tasks')
      return { sessionId, current, read, edit, tasks }
    }

    it('changes the text, the owner and the date of a task by hand, and keeps that on the disk', async () => {
      const { sessionId, edit, read, tasks } = await written()
      const before = await tasks()
      const task = before.find(({ owner, due }) => owner && due)!
      await edit(task.id, { text: ['Order the chairs, says ', { speakerId: 'voice-b' }] })
      await edit(task.id, { owner: ['Kim'] })
      await edit(task.id, { due: null })
      const { due: _, ...rest } = task
      const expected = { ...rest, text: ['Order the chairs, says ', { speakerId: 'voice-b' }], owner: ['Kim'] }
      expect(await tasks()).toEqual(before.map((point) => (point.id === task.id ? expected : point)))
      await edit(task.id, { owner: null })
      expect((await tasks()).find(({ id }) => id === task.id)).not.toHaveProperty('owner')
      await quit()
      await launch()
      expect((await service.readMinutes(sessionId))?.current).toMatchObject({ edited: true })
      expect((await read()).stored).toBe(true)
    })

    it('deletes one point and leaves the names of the others', async () => {
      const { edit, tasks } = await written()
      const before = await tasks()
      await edit(before[0].id, { deleted: true })
      expect(await tasks()).toEqual(before.slice(1))
      await expect(edit(before[0].id, { deleted: true })).rejects.toThrow(refusal('invalid_request'))
    })

    it('gives an owner or a date only to a task', async () => {
      const { edit, current, read } = await written()
      const [{ id }] = pointsOf(current.minutes, 'decisions')
      await expect(edit(id, { owner: ['Kim'] })).rejects.toThrow(refusal('invalid_request'))
      await expect(edit(id, { due: 'today' })).rejects.toThrow(refusal('invalid_request'))
      expect((await read()).current).toEqual(current)
    })

    it('does not change another version than the one that the person sees', async () => {
      const { sessionId, edit, current, tasks } = await written()
      await start(sessionId)
      await ended()
      const before = await tasks()
      await expect(edit(before[0].id, { deleted: true }, current.writtenAt - 1)).rejects.toThrow(
        refusal('minutes_replaced')
      )
      expect(await tasks()).toEqual(before)
    })

    it('goes back to the minutes before with all changes by hand, and forward again', async () => {
      const { sessionId, edit, current, read } = await written()
      await edit(pointsOf(current.minutes, 'decisions')[0].id, { text: ['Mine'] })
      const edited = (await read()).current
      await expect(service.restorePrevious(sessionId)).rejects.toThrow(refusal('minutes_not_found'))
      await start(sessionId)
      await ended()
      const { writtenAt } = (await read()).current
      await edit(pointsOf(current.minutes, 'decisions')[0].id, { text: ['Mine again'] }, writtenAt)
      const { current: second } = await read()
      await service.restorePrevious(sessionId)
      expect(await read()).toEqual({ stored: true, current: edited, previous: second })
      await service.restorePrevious(sessionId)
      expect(await read()).toEqual({ stored: true, current: second, previous: edited })
    })

    it('deletes both versions, and a run that would bring them back', async () => {
      const { sessionId } = await written()
      const aborted = vi.fn()
      serve(sample, (_, signal) => new Promise<Response>(() => signal?.addEventListener('abort', aborted)))
      await start(sessionId)
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      await service.deleteMinutes(sessionId)
      expect(aborted).toHaveBeenCalledOnce()
      expect(service.getState()).toEqual({ phase: 'idle' })
      expect(await service.readMinutes(sessionId)).toBeUndefined()
      expect(filesOf(sessionId)).toEqual(['transcript.jsonl'])
    })

    it('sends the minutes with what should be different, also when it is tried again', async () => {
      const { sessionId, read } = await written()
      const changes = { ...options, changes: ['Shorter'] }
      serve(sample, refuse(402, 'Insufficient balance'))
      await start(sessionId, { options: changes })
      await ended()
      serve(sample)
      service.retry({ receiverId: service.getReceiver().id })
      await ended()
      for (const { raw, earlier } of requests.slice(1)) {
        expect(raw).toContain('Shorter')
        expect(earlier.length).toBeGreaterThan(5)
      }
      expect(requests).toHaveLength(3)
      expect((await read()).current.options).toEqual(changes)
    })

    it('refuses to change minutes that do not exist', async () => {
      const sessionId = await hold(sample)
      await expect(start(sessionId, { options: { ...options, changes: ['Shorter'] } })).rejects.toThrow(
        refusal('minutes_not_found')
      )
      await expect(service.editPoint(sessionId, 1, 'tasks-1', { deleted: true })).rejects.toThrow(
        refusal('minutes_not_found')
      )
      expect(transport).not.toHaveBeenCalled()
    })

    it('tells windows about every change, without any text', async () => {
      const { sessionId, edit, current } = await written()
      const [{ id }] = pointsOf(current.minutes, 'decisions')
      const changes = [
        () => edit(id, { text: ['Mine'] }),
        () => service.deleteMinutes(sessionId),
        () => transcripts.delete(sessionId)
      ]
      for (const change of changes) {
        broadcast.mockClear()
        await change()
        await vi.waitFor(() => expect(broadcast).toHaveBeenCalledWith('ai.interpretation.minutes.changed', undefined))
      }
    })
  })

  describe('a transcript that is not kept', () => {
    it('leaves nothing on the disk, and its minutes go with its text', async () => {
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      expect(await service.readMinutes(sessionId)).toMatchObject({ stored: false })
      expect(existsSync(root)).toBe(false)
      await hold(sample, { end: false })
      await vi.waitFor(async () => expect(await service.readMinutes(sessionId)).toBeUndefined())
      expect(existsSync(root)).toBe(false)
    })

    it('keeps its text when somebody deletes only the minutes', async () => {
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      await service.deleteMinutes(sessionId)
      expect(await service.readMinutes(sessionId)).toBeUndefined()
      await start(sessionId)
      expect(await ended()).toMatchObject({ phase: 'done' })
    })

    it('gets its minutes stored as soon as it is kept after all', async () => {
      const sessionId = await hold(sample)
      await start(sessionId)
      await ended()
      agreeToKeep('on')
      await vi.waitFor(() => expect(filesOf(sessionId)).toEqual(['minutes.json', 'transcript.jsonl']))
      expect(await service.readMinutes(sessionId)).toMatchObject({ stored: true })
    })
  })

  describe('automatic minutes', () => {
    it('sends nothing by itself unless it is turned on', async () => {
      prefer('feature.interpretation.minutes.confirmed_receivers', [`service-a@${SERVICE}`])
      await hold(sample)
      await new Promise((done) => setTimeout(done, 20))
      expect(transport).not.toHaveBeenCalled()
      expect(service.getState()).toEqual({ phase: 'idle' })
    })

    it('writes when a session ends if the receiver was confirmed', async () => {
      prefer('feature.interpretation.minutes.confirmed_receivers', [`service-a@${SERVICE}`])
      prefer('feature.interpretation.minutes.auto', true)
      const chosen: MinutesOptions = { template: 'class', without: ['questions'], language: 'en-US', request: '' }
      prefer('feature.interpretation.minutes.options', chosen)
      await hold(sample)
      const { options: used, minutes } = (await ended()) as { options: MinutesOptions; minutes: InterpretationMinutes }
      expect(used).toEqual(chosen)
      expect(minutes.sections.map(({ section }) => section)).toEqual(['summary', 'topics', 'tasks'])
    })

    it('can only be allowed for the receiver that the person was shown and agreed to', async () => {
      const allow = (receiverId: string, confirm?: boolean) => service.allowAutomatic({ receiverId, confirm })
      const { id } = service.getReceiver()
      await expect(allow('another', true)).rejects.toThrow(refusal('receiver_changed'))
      await expect(allow(id)).rejects.toThrow(refusal('receiver_unconfirmed'))
      expect(saved('feature.interpretation.minutes.auto')).toBe(false)
      await allow(id, true)
      expect(saved('feature.interpretation.minutes.auto')).toBe(true)
      expect(saved('feature.interpretation.minutes.confirmed_receivers')).toEqual([`service-a@${SERVICE}`])
    })

    it.each([
      ['feature.interpretation.minutes.model_id', 'another model of the service', 'service-a::other', true],
      ['feature.interpretation.minutes.model_id', 'another service', BACKUP, false],
      ['chat.default_model_id', 'another service', BACKUP, false],
      ['chat.default_model_id', 'no model', null, true]
    ] as const)('with %s as %s is allowed afterwards: %s %s', async (key, _, model, stays) => {
      await service.allowAutomatic({ receiverId: service.getReceiver().id, confirm: true })
      MockMainPreferenceServiceUtils.simulateExternalPreferenceChange(key, model)
      await new Promise((done) => setTimeout(done, 5))
      expect(saved('feature.interpretation.minutes.auto')).toBe(stays)
    })

    it('sends nothing and turns itself off if nobody agreed to the receiver', async () => {
      prefer('feature.interpretation.minutes.confirmed_receivers', ['service-a@https://elsewhere.test/v1'])
      prefer('feature.interpretation.minutes.auto', true)
      await hold(sample)
      await vi.waitFor(() => expect(saved('feature.interpretation.minutes.auto')).toBe(false))
      expect(transport).not.toHaveBeenCalled()
      expect(service.getState()).toEqual({ phase: 'idle' })
    })
  })

  describe('a session whose speakers are told apart on this computer', () => {
    /** Four sentences of two people. The speaker model still has all of them to do when the session ends. */
    async function holdWithLateLabels() {
      prefer('feature.interpretation.speakers.enabled', true)
      const sessionId = await hold({ ...sample, transcript: { ...sample.transcript, segments: [] } }, { end: false })
      let answer = () => {}
      voices.stuck = new Promise<void>((resolve) => (answer = resolve))
      for (const chunk of speak(0, [ANNA, 1_900], [BEN, 2_000], [ANNA, 2_000], [BEN, 2_100])) {
        sessions.writeAudio(sessionId, chunk)
      }
      for (const [index, { speaker: _, ...said }] of sample.transcript.segments.slice(0, 4).entries()) {
        const startMs = index * 2_000
        engine.emit({ type: 'segment', segment: { ...said, startMs, endMs: startMs + 1_500 } })
      }
      await sessions.stop(sessionId)
      return { sessionId, answer }
    }
    const allowAutomatic = () => service.allowAutomatic({ receiverId: service.getReceiver().id, confirm: true })
    const turn = () => new Promise((done) => setImmediate(done))
    const speakersSent = () => requests[0].sentences.map(({ by }) => by)

    it('waits for the last labels before it writes by itself', async () => {
      await allowAutomatic()
      const { answer } = await holdWithLateLabels()
      await new Promise((done) => setTimeout(done, 50))
      expect(transport).not.toHaveBeenCalled()

      answer()
      await ended()
      expect(speakersSent()).toEqual(['@S1', '@S2', '@S1', '@S2'])
    })

    it('waits for them as well when somebody asks for minutes right after the end', async () => {
      const { sessionId, answer } = await holdWithLateLabels()
      const started = start(sessionId)
      await new Promise((done) => setTimeout(done, 50))
      expect(transport).not.toHaveBeenCalled()

      answer()
      await started
      await ended()
      expect(speakersSent()).toEqual(['@S1', '@S2', '@S1', '@S2'])
    })

    it('waits five seconds at most, and then writes without them', async () => {
      await allowAutomatic()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await holdWithLateLabels()
      await vi.advanceTimersByTimeAsync(4_990)
      await turn()
      expect(transport).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(10)
      vi.useRealTimers()
      await ended()
      expect(speakersSent()).toEqual([undefined, undefined, undefined, undefined])
    })

    it('does not wait when nobody tells speakers apart', async () => {
      await allowAutomatic()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await hold(sample)
      for (let i = 0; i < 20 && service.getState().phase === 'idle'; i++) await turn()
      expect(service.getState().phase).not.toBe('idle')
    })

    it('sends nothing if somebody turns automatic minutes off during the wait', async () => {
      await allowAutomatic()
      const { answer } = await holdWithLateLabels()
      prefer('feature.interpretation.minutes.auto', false)
      answer()
      await new Promise((done) => setTimeout(done, 50))
      expect(transport).not.toHaveBeenCalled()
      expect(service.getState()).toEqual({ phase: 'idle' })
    })

    it('sends nothing if the application quits during the wait', async () => {
      await allowAutomatic()
      await holdWithLateLabels()
      await quit()
      await new Promise((done) => setTimeout(done, 50))
      expect(transport).not.toHaveBeenCalled()
      await launch()
    })
  })

  it('writes nothing of the meeting into the logs, whatever happens', async () => {
    const sessionId = await hold(sample)
    const log = (['error', 'warn', 'info', 'debug', 'verbose', 'silly'] as const).map((level) =>
      vi.spyOn(mockMainLoggerService, level)
    )
    const answers = [
      () => undefined,
      refuse(401, 'Incorrect API key provided'),
      disconnect('ERR_INTERNET_DISCONNECTED'),
      () => reply('No')
    ]
    for (const answer of answers) {
      serve(sample, answer)
      await start(sessionId)
      await ended()
    }
    const logged = inspect(
      log.flatMap(({ mock }) => mock.calls),
      { depth: 12, maxStringLength: null, maxArrayLength: null }
    )
    expect(logged).toContain('Minutes ended')
    for (const { source, translation } of sample.transcript.segments) {
      expect(logged).not.toContain(source.settled)
      expect(logged).not.toContain(translation.settled)
    }
  })
})
