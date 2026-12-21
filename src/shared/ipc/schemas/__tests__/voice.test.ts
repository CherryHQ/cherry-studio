import { describe, expect, it } from 'vitest'

import { KOKORO_TTS_MODEL_ID } from '@shared/ai/localVoice'

import { voiceRequestSchemas } from '../voice'

describe('Kokoro speech IPC', () => {
  it('accepts the same downloadable model identity for synthesis, voice listing and configuration', () => {
    const modelId = KOKORO_TTS_MODEL_ID
    expect(
      voiceRequestSchemas['ai.speech.generate'].input.parse({
        sessionId: '5f0507e3-c033-4b54-812c-68ae5b654d4e',
        requestId: '6b4303a9-c950-4401-ab8b-0ca3be75d60c',
        modelId,
        text: '你好 Hello',
        voice: 'zf_001',
        language: 'zh-CN',
        speed: 1
      })
    ).toMatchObject({ modelId, text: '你好 Hello' })
    expect(voiceRequestSchemas['ai.speech.voices.list'].input.parse({ modelId })).toEqual({ modelId })
    expect(voiceRequestSchemas['ai.voice.speech.resolve'].input.parse({ modelId, language: 'zh-CN' })).toMatchObject({
      modelId
    })
  })
})

describe('streaming dictation IPC boundary', () => {
  const identity = {
    sessionId: '5f0507e3-c033-4b54-812c-68ae5b654d4e',
    requestId: '6b4303a9-c950-4401-ab8b-0ca3be75d60c'
  }
  it('accepts a partial mono batch but rejects oversized, non-finite and unsequenced input', () => {
    const schema = voiceRequestSchemas['ai.voice.input.write'].input
    expect(schema.safeParse({ ...identity, startFrame: 1600, samples: new Float32Array(131) }).success).toBe(true)
    for (const samples of [new Float32Array(0), new Float32Array(1601), new Float32Array([NaN])])
      expect(schema.safeParse({ ...identity, startFrame: 0, samples }).success).toBe(false)
    expect(schema.safeParse({ ...identity, startFrame: -1, samples: new Float32Array(1) }).success).toBe(false)
    expect(
      schema.safeParse({ sessionId: identity.sessionId, startFrame: 0, samples: new Float32Array(1) }).success
    ).toBe(false)
  })
})

describe('cloud model identities in the voice IPC boundary', () => {
  const identity = {
    sessionId: '5f0507e3-c033-4b54-812c-68ae5b654d4e',
    requestId: '6b4303a9-c950-4401-ab8b-0ca3be75d60c'
  }

  it('accepts cloud model ids for configuration, status, voices and generation', () => {
    const speech = { modelId: 'elevenlabs::eleven_flash_v2_5' }
    const recognition = { modelId: 'custom::whisper-1' }
    expect(voiceRequestSchemas['ai.voice.speech.resolve'].input.parse(speech)).toEqual(speech)
    expect(voiceRequestSchemas['ai.voice.model.status'].input.parse(speech)).toEqual(speech)
    expect(voiceRequestSchemas['ai.speech.voices.list'].input.parse(speech)).toEqual(speech)
    expect(
      voiceRequestSchemas['ai.speech.generate'].input.parse({
        ...identity,
        ...speech,
        text: 'Hello',
        voice: 'exact'
      })
    ).toMatchObject(speech)
    expect(voiceRequestSchemas['ai.voice.transcription.resolve'].input.parse(recognition)).toEqual(recognition)
    expect(
      voiceRequestSchemas['ai.voice.transcription.start'].input.parse({
        ...identity,
        ...recognition,
        format: { channels: 1, sampleRate: 16000 }
      })
    ).toMatchObject(recognition)
  })

  it('keeps the local namespace task-specific and local resource operations local-only', () => {
    const asr = voiceRequestSchemas['ai.voice.transcription.resolve'].input
    expect(asr.safeParse({ modelId: KOKORO_TTS_MODEL_ID }).success).toBe(false)
    expect(asr.safeParse({ modelId: 'local-voice::unknown' }).success).toBe(false)
    expect(asr.safeParse({ modelId: 'custom::' }).success).toBe(false)
    expect(asr.safeParse({ modelId: '::whisper-1' }).success).toBe(false)
    expect(asr.safeParse({ modelId: 'custom::whisper#1' }).success).toBe(false)
    expect(
      voiceRequestSchemas['ai.voice.model.download'].input.safeParse({
        modelId: 'openai::gpt-4o-mini-tts'
      }).success
    ).toBe(false)
  })
})

describe('Realtime IPC boundary', () => {
  const sessionId = '5f0507e3-c033-4b54-812c-68ae5b654d4e'

  it('carries playback feedback and late turn order through strict IPC validation', () => {
    const interrupt = voiceRequestSchemas['ai.voice.realtime.interrupt'].input
    const feedback = { sessionId, audioEndMs: 123, truncateItemId: 'a1' }
    expect(interrupt.parse(feedback)).toEqual(feedback)
    expect(interrupt.safeParse({ ...feedback, truncateItemId: '' }).success).toBe(false)
    const record = voiceRequestSchemas['ai.voice.realtime.turn'].input
    const turn = { id: 'u1', role: 'user', text: 'Question', timestamp: 32, sequence: 0 }
    expect(record.parse({ sessionId, turn })).toEqual({ sessionId, turn })
    expect(record.safeParse({ sessionId, turn: { ...turn, sequence: -1 } }).success).toBe(false)
  })

  it('accepts only capped binary mic PCM batches', () => {
    const audio = voiceRequestSchemas['ai.voice.realtime.audio'].input
    expect(audio.safeParse({ sessionId, pcm16: new Uint8Array(3200) }).success).toBe(true)
    expect(audio.safeParse({ sessionId, pcm16: new Uint8Array(3) }).success).toBe(false)
    expect(audio.safeParse({ sessionId, pcm16: new Uint8Array(3202) }).success).toBe(false)
  })

  it('rejects credentials and legacy chat topicIds while accepting agent-session realtime routes', () => {
    const start = voiceRequestSchemas['ai.voice.realtime.start'].input
    const end = voiceRequestSchemas['ai.voice.realtime.end'].input
    const call = { sessionId, modelId: 'openai::gpt-realtime' }
    expect(start.safeParse(call).success).toBe(true)
    expect(start.safeParse({ ...call, apiKey: 'forged-key' }).success).toBe(false)
    expect(start.safeParse({ ...call, topicId: sessionId }).success).toBe(false)
    expect(start.safeParse({ ...call, topicId: `agent-session:${sessionId}` }).success).toBe(true)
    expect(start.safeParse({ ...call, topicId: `agent-session:${sessionId}/context/sub-1` }).success).toBe(false)
    expect(end.safeParse({ sessionId }).success).toBe(true)
    expect(
      end.safeParse({
        sessionId,
        turns: [{ id: 'turn-1', role: 'user', text: 'Run tests', timestamp: 1 }]
      }).success
    ).toBe(true)
    expect(
      end.safeParse({
        sessionId,
        turns: [{ id: 'turn-1', role: 'user', text: '', timestamp: 1 }]
      }).success
    ).toBe(false)
    expect(end.safeParse({ sessionId, topicId: sessionId }).success).toBe(false)

    const endOutput = voiceRequestSchemas['ai.voice.realtime.end'].output
    expect(endOutput.safeParse({}).success).toBe(true)
    expect(endOutput.safeParse({ persistedMessageId: 'msg-1' }).success).toBe(true)
    expect(endOutput.safeParse({ persistFailed: true }).success).toBe(true)

    const turnInput = voiceRequestSchemas['ai.voice.realtime.turn'].input
    expect(
      turnInput.safeParse({
        sessionId,
        turn: { id: 'turn-1', role: 'user', text: 'Incremental turn', timestamp: 1 }
      }).success
    ).toBe(true)
    expect(
      turnInput.safeParse({
        sessionId,
        turn: { id: 'turn-1', role: 'user', text: '', timestamp: 1 }
      }).success
    ).toBe(false)

    const work = voiceRequestSchemas['ai.voice.realtime.work'].input
    expect(work.safeParse({ sessionId, action: 'submit', instruction: 'Run unit tests', mode: 'steer' }).success).toBe(
      true
    )
    expect(work.safeParse({ sessionId, action: 'status' }).success).toBe(true)
    expect(work.safeParse({ sessionId, action: 'stop' }).success).toBe(true)
    expect(work.safeParse({ sessionId, action: 'submit' }).success).toBe(false)
    expect(work.safeParse({ sessionId, action: 'submit', instruction: '   ' }).success).toBe(false)
    expect(work.safeParse({ sessionId, action: 'status', instruction: 'unexpected' }).success).toBe(false)
  })
})
