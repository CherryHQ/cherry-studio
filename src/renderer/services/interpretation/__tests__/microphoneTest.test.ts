import { beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  InterpretationCaptureEvent,
  InterpretationCaptureRequest,
  InterpretationMicrophoneTestSound
} from '@shared/ai/interpretation'
import { interpretationErrorCodes } from '@shared/ipc/errors/interpretation'
import { IpcError } from '@shared/ipc/errors/IpcError'

const request = vi.fn()
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

interface Opened {
  readonly request: InterpretationCaptureRequest
  readonly write: (chunk: { startFrame: number; capturedAt: number; samples: Float32Array }) => Promise<boolean>
  readonly report: (event: InterpretationCaptureEvent) => void
  closed: boolean
}
const captures: Opened[] = []
vi.mock('../InterpretationCapture', () => ({
  InterpretationCapture: class {
    private readonly opened: Opened
    constructor(request: Opened['request'], write: Opened['write'], report: Opened['report']) {
      this.opened = { request, write, report, closed: false }
      captures.push(this.opened)
    }
    start = async () => undefined
    close = async () => void (this.opened.closed = true)
  }
}))

const { testInterpretationMicrophone } = await import('../microphoneTest')

describe('testInterpretationMicrophone', () => {
  let answer: InterpretationMicrophoneTestSound | null
  let abort: AbortController
  const onReady = vi.fn()
  const sounds: InterpretationMicrophoneTestSound[] = []
  const requests = (name: string) =>
    request.mock.calls.filter(([each]) => each === `ai.interpretation.microphone.${name}`).map(([, input]) => input)
  const samples = new Float32Array(1600)
  const run = (deviceId: string | null = null) =>
    testInterpretationMicrophone(abort.signal, deviceId, onReady, (sound) => sounds.push(sound))
  const opened = async (count = 1) => {
    await vi.waitFor(() => expect(captures).toHaveLength(count))
    return captures[count - 1]
  }

  beforeEach(() => {
    answer = { level: 0.5, listening: 'speech' }
    abort = new AbortController()
    captures.length = 0
    sounds.length = 0
    onReady.mockReset()
    request.mockReset().mockImplementation(async (name: string) => {
      if (name.endsWith('begin_test')) return { testId: 'test' }
      return name.endsWith('write_test') ? answer : undefined
    })
  })

  it('reports what counts as speech until it is stopped, then closes the microphone before it ends', async () => {
    const testing = run('headset')
    const capture = await opened()
    expect(capture.request).toMatchObject({ source: 'microphone', deviceId: 'headset' })
    capture.report({ type: 'opened', device: 'Headset' })
    expect(onReady).toHaveBeenCalledOnce()
    expect(await capture.write({ startFrame: 1600, capturedAt: 1, samples })).toBe(true)
    expect(requests('write_test')).toEqual([{ testId: 'test', startFrame: 1600, samples }])
    expect(sounds).toEqual([answer])

    request.mockImplementation(async () => expect(capture.closed).toBe(true))
    abort.abort()
    await testing
    expect(requests('finish_test')).toEqual([{ testId: 'test' }])
  })

  it('closes the microphone when the main process has ended the test', async () => {
    const testing = run()
    const capture = await opened()
    answer = null
    expect(await capture.write({ startFrame: 0, capturedAt: 1, samples })).toBe(false)
    await testing
    expect(capture.closed).toBe(true)
    expect(sounds).toEqual([])
  })

  it('moves along with the system default in the same test', async () => {
    const testing = run()
    const first = await opened()
    first.report({ type: 'default-changed' })
    const second = await opened(2)
    expect(first.closed).toBe(true)
    await second.write({ startFrame: 0, capturedAt: 1, samples })
    expect(sounds).toHaveLength(1)
    abort.abort()
    await testing
    expect(requests('begin_test')).toHaveLength(1)
    expect(requests('finish_test')).toHaveLength(1)
  })

  it.each([
    ['denied', 'microphone_permission'],
    ['unavailable', 'microphone_unavailable']
  ] as const)('says why it ended when the device is %s', async (type, reason) => {
    const testing = run()
    const failure = expect(testing).rejects.toMatchObject({ name: 'VoiceDomainError', reason })
    ;(await opened()).report({ type })
    await failure
    expect(captures[0].closed).toBe(true)
    expect(requests('finish_test')).toHaveLength(1)
  })

  it.each([
    ['busy', 'busy'],
    ['microphone_permission', 'microphone_permission'],
    ['service_stopped', 'operation_failed']
  ] as const)('opens nothing when the main process answers %s', async (code, reason) => {
    request.mockRejectedValue(new IpcError(interpretationErrorCodes[code], code))
    await expect(run()).rejects.toMatchObject({ name: 'VoiceDomainError', reason })
    expect(captures).toHaveLength(0)
  })

  it('opens nothing when it is stopped before the main process has answered', async () => {
    const begin = Promise.withResolvers<{ testId: string }>()
    request.mockReturnValueOnce(begin.promise)
    const testing = run()
    abort.abort()
    begin.resolve({ testId: 'test' })
    await testing
    expect(captures).toHaveLength(0)
    expect(requests('finish_test')).toHaveLength(1)
  })
})
