import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { QWEN3_TTS_BUNDLE_ID, VoiceModelSupport } from '@shared/ai/localVoice'
import { SpeechInputKind, SpeechOutputKind } from '@shared/ai/voice'

import { mlxVoiceSupport } from '../../voicePlatform'
import { createQwen3SpeechModel, qwen3SpeechDefinition } from '../qwen3Tts'

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const synthesize = vi.fn()
const stream = vi.fn()
let directory: string
const wav = Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==', 'base64')

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'qwen-tts-adapter-'))
  vi.mocked(application.getPath).mockImplementation((_key, filename) =>
    filename ? join(directory, filename) : directory
  )
  vi.mocked(application.get).mockImplementation(((name: string) => {
    if (name === 'TtsInferenceService') return { synthesize, stream }
    if (name === 'LocalModelService') return { refreshStatus: () => ({ status: 'ready' }) }
    throw new Error(`Unexpected service ${name}`)
  }) as never)
})

afterEach(async () => {
  synthesize.mockReset()
  stream.mockReset()
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

describe('Qwen3-TTS adapter', () => {
  it('synthesizes the selected bundle, voice and language and removes private output after reading', async () => {
    synthesize.mockImplementation(async (modelId, input) => {
      expect(modelId).toBe(QWEN3_TTS_BUNDLE_ID)
      expect(input).toMatchObject({ text: 'Hello', voice: 'vivian', language: 'english', speed: 1.25 })
      await writeFile(input.outputPath, wav)
    })
    const result = await createQwen3SpeechModel({ voice: 'vivian', language: 'en-US', speed: 1.25 }).doGenerate({
      text: 'Hello'
    })
    expect(result.audio).toEqual(new Uint8Array(wav))
    expect(await readdir(directory)).toEqual([])
  })

  it('waits for cancelled inference to settle before removing scratch and returning', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<void>()
    synthesize.mockImplementation(async (_id, _input, signal: AbortSignal) => {
      started.resolve()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      await settled.promise
      signal.throwIfAborted()
    })
    let finished = false
    const result = Promise.resolve(
      createQwen3SpeechModel({ voice: 'vivian', language: 'en-US' }).doGenerate({
        text: 'Hello',
        abortSignal: controller.signal
      })
    ).catch((error) => {
      finished = true
      return error
    })
    await started.promise
    controller.abort()
    await Promise.resolve()
    expect(finished).toBe(false)
    settled.resolve()
    expect(await result).toMatchObject({ reason: 'aborted' })
    expect(await readdir(directory)).toEqual([])
  })

  it.each([
    { voice: 'missing', language: 'en-US' },
    { voice: 'vivian', language: 'ar-SA' },
    { voice: 'vivian', language: 'toString' },
    { voice: 'vivian', language: 'valueOf' }
  ])('rejects unsupported selection %j', async (options) => {
    await expect(createQwen3SpeechModel(options).doGenerate({ text: 'Hello' })).rejects.toMatchObject({
      reason: 'invalid_request'
    })
    expect(synthesize).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual([])
  })

  it.each(['toString', 'valueOf'])('does not derive a default voice from inherited language %s', async (language) => {
    await expect(qwen3SpeechDefinition.getDefaultVoice(language)).resolves.toBeNull()
  })

  it('offers the runtime only on supported Apple Silicon systems', () => {
    expect(mlxVoiceSupport({ platform: 'darwin', arch: 'arm64', majorVersion: 26, minorVersion: 2 })).toBe(
      VoiceModelSupport.Supported
    )
    expect(mlxVoiceSupport({ platform: 'darwin', arch: 'arm64', majorVersion: 26, minorVersion: 1 })).toBe(
      VoiceModelSupport.UnsupportedVersion
    )
    expect(mlxVoiceSupport({ platform: 'darwin', arch: 'x64', majorVersion: 26, minorVersion: 2 })).toBe(
      VoiceModelSupport.UnsupportedArchitecture
    )
    expect(mlxVoiceSupport({ platform: 'win32', arch: 'x64' })).toBe(VoiceModelSupport.UnsupportedPlatform)
  })

  it('closes the underlying inference output iterator when the PCM stream consumer exits early', async () => {
    let closedUnderlying = false
    const pcmPayload = new Uint8Array(new Float32Array([0.1, 0.2]).buffer)
    stream.mockResolvedValue({
      finishInput: async () => undefined,
      closed: Promise.resolve(),
      completed: Promise.resolve(),
      output: (async function* () {
        try {
          yield { metadata: { type: 'format', sampleRate: 24000, channels: 1 } }
          yield { metadata: { type: 'pcm', startFrame: 0 }, payload: pcmPayload }
          yield { metadata: { type: 'pcm', startFrame: 2 }, payload: pcmPayload }
        } finally {
          closedUnderlying = true
        }
      })()
    })

    const op = qwen3SpeechDefinition.speechOperations.find(
      (candidate) => candidate.input === SpeechInputKind.Text && candidate.output === SpeechOutputKind.PcmStream
    )!
    const execution = op.start({ kind: SpeechInputKind.Text, text: 'Hello' }, { voice: 'vivian', language: 'en-US' })
    const output = await execution.output
    expect(output.kind).toBe(SpeechOutputKind.PcmStream)
    if (output.kind === SpeechOutputKind.PcmStream) {
      const iter = output.chunks[Symbol.asyncIterator]()
      const first = await iter.next()
      expect(first.done).toBe(false)
      await iter.return?.()
    }
    await Promise.resolve()
    expect(closedUnderlying).toBe(true)
    await execution.cancel()
  })
})
