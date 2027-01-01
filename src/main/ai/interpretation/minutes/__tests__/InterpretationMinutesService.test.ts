import '@data/services/ProviderRegistryService'
import { resolve } from 'node:path'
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
import type { MinutesErrorReason, MinutesOptions, MinutesRunState } from '@shared/ai/interpretationMinutes'
import { ENDPOINT_TYPE, type UniqueModelId } from '@shared/data/types/model'

import { EN_ZH, installRuntime, ManualEngine, segment, switchPlugin } from '../../__tests__/interpretationHarness'
import { InterpretationSessionService } from '../../InterpretationSessionService'
import { InterpretationMinutesService, type StartMinutes } from '../InterpretationMinutesService'
import { RETRY_PAUSES_MS } from '../minutesModel'
import { museumMeeting, type SampleMeeting, workshopMeeting } from './sampleMeetings'
import { answerLikeAModel, lines, pointsOf, type ReadRequest, readRequest } from './standInModel'

const { transport } = vi.hoisted(() => ({ transport: vi.fn<typeof fetch>() }))
vi.mock('@main/ai/utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetchModule>()),
  customFetch: transport
}))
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
  let sessions: InterpretationSessionService
  let service: InterpretationMinutesService
  let engine: ManualEngine
  let states: MinutesRunState[]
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

  const start = (sessionId: string, input: Partial<StartMinutes> = {}) =>
    service.start({ sessionId, options, receiverId: service.getReceiver().id, confirm: true, ...input })
  const ended = async () => {
    await vi.waitFor(() => expect(['done', 'failed', 'cancelled']).toContain(service.getState().phase), {
      timeout: 20_000
    })
    return service.getState() as Extract<MinutesRunState, { phase: 'done' | 'failed' | 'cancelled' }>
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
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', filename ?? '')
        : getPath(key, filename)
    )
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
      InterpretationSessionService: () => sessions
    })
    const ai = new (AiService as unknown as new () => AiService)()
    sessions = new InterpretationSessionService()
    await sessions._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
    service = new InterpretationMinutesService()
    await service._doInit()
    service.onStateChanged((state) => states.push(state))
    prefer('chat.default_model_id', WRITER)
    serve(sample)
  })

  afterEach(async () => {
    await service._doStop()
    await sessions._doStop()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('writes the minutes of a session with the model that the person was shown', async () => {
    start(await hold(sample))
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
      expect(() => start(sessionId, { receiverId })).toThrow(refusal(reason))
      expect(transport).not.toHaveBeenCalled()
    })
  })

  describe('consent', () => {
    it('sends nothing to a service before somebody confirmed it, and asks once for each', async () => {
      const sessionId = await hold(sample)
      expect(() => start(sessionId, { confirm: false })).toThrow(refusal('receiver_unconfirmed'))
      expect(transport).not.toHaveBeenCalled()

      start(sessionId)
      await ended()
      expect(saved('feature.interpretation.minutes.confirmed_receivers')).toEqual([`service-a@${SERVICE}`])
      prefer('feature.interpretation.minutes.model_id', 'service-a::other')
      start(sessionId, { confirm: false })
      expect((await ended()).phase).toBe('done')
    })

    it('asks again when the address of the service has changed', async () => {
      const sessionId = await hold(sample)
      start(sessionId)
      await ended()
      providerService.update('service-a', {
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://elsewhere.test/v1' } }
      })
      expect(() => start(sessionId, { confirm: false })).toThrow(refusal('receiver_unconfirmed'))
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
      expect(() => start(sessionId, { receiverId })).toThrow(refusal('receiver_changed'))
      expect(transport).not.toHaveBeenCalled()
      expect(saved('feature.interpretation.minutes.confirmed_receivers')).toEqual([])
    })

    it('never writes a key from the address into the preference', async () => {
      providerService.update('service-a', {
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://me:secret@a.test/v1?key=secret' }
        }
      })
      start(await hold(sample))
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
        segments: texts.map((text, index) => segment(`s${index}`, 1, [text], { final: true }))
      }
    })

    it.each([
      ['transcript_empty', []],
      ['transcript_short', ['Hello.', 'Hello.', 'Bye.']]
    ])('refuses a session as %s', async (reason, texts) => {
      const sessionId = await hold(said(...texts))
      expect(() => start(sessionId)).toThrow(refusal(reason))
      expect(transport).not.toHaveBeenCalled()
    })

    it('writes the minutes of a very short session if somebody wants them anyway', async () => {
      const meeting = said('Hello.', 'We meet at the door.')
      serve(meeting, () => reply(lines({ section: 'summary', text: 'They meet at the door', sources: [2] })))
      start(await hold(meeting), { allowShort: true })
      expect((await ended()).phase).toBe('done')
    })

    it('refuses a session that is still active, or that it does not know', async () => {
      const sessionId = await hold(sample, { end: false })
      expect(() => start(sessionId)).toThrow(refusal('session_active'))
      expect(() => start('another')).toThrow(refusal('transcript_not_found'))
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
      start(await hold(sample))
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
      start(sessionId)
      expect((await endedAfterPauses()).phase).toBe('done')
      expect(requests).toHaveLength(3)

      serve(sample, answer)
      start(sessionId)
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
      start(await hold(sample))
      expect((await ended()).phase).toBe('done')
      expect(requests.map(({ kind }) => kind)).toEqual(['part', 'part', 'part', 'merge'])
    })

    it('asks once more after an empty answer, and then names the wrong format', async () => {
      serve(sample, () => reply(''))
      start(await hold(sample))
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
      start(await hold(long))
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
      start(sessionId)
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
      start(await hold(long))
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      service.cancel()
      const state = await ended()
      expect(state.phase).toBe('cancelled')
      expect(pointsOf(state.minutes, 'decisions').length).toBeGreaterThan(0)
      expect(aborted).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
    })

    it('can be cancelled during the pause before another try', async () => {
      failFrom(1, refuse(503, 'Service unavailable'))
      start(await hold(long))
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      service.cancel()
      expect((await ended()).phase).toBe('cancelled')
      expect(requests).toHaveLength(1)
    })

    it('refuses a second run while one is active, and a retry after a success', async () => {
      const sessionId = await hold(long)
      start(sessionId)
      expect(() => start(sessionId)).toThrow(refusal('busy'))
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
      start(sessionId)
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
      start(sessionId)
      await ended()
      sessions.clearTranscript(sessionId)
      expect(states.at(-1)).toEqual({ phase: 'idle' })
      expect(() => service.retry({ receiverId: service.getReceiver().id })).toThrow(refusal('invalid_request'))
    })

    it('refuses a run while the plugin is switched off', () => {
      switchPlugin(false)
      expect(() => start('any')).toThrow(refusal('plugin_disabled'))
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
      await hold(sample)
      expect(await ended()).toMatchObject({ phase: 'done', options: { template: 'general', language: null } })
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
      start(sessionId)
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
