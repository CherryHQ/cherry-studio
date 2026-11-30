import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import { AutoReadService } from '../AutoReadService'
import type { SpeechPlaybackStartResult } from '../SpeechPlaybackService'
import { VoiceDomainError } from '../VoiceService'

const message = (id: string, text = 'natural answer'): CherryUIMessage =>
  ({
    id,
    role: 'assistant',
    parts: [
      { type: 'reasoning', text: 'private reasoning' },
      { type: 'text', text },
      { type: 'dynamic-tool', toolName: 'Shell', toolCallId: 'tool-1', state: 'output-available', output: 'secret' }
    ]
  }) as CherryUIMessage

function createHarness() {
  const playback = {
    start: vi.fn(async (): Promise<SpeechPlaybackStartResult> => ({ status: 'started' })),
    stopAutoRead: vi.fn(async () => true)
  }
  const reportError = vi.fn()
  const coordinator = new AutoReadService({ playback, reportError })
  return { coordinator, playback, reportError }
}

describe('AutoReadService', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('plays only natural-language text for an eligible live completion', async () => {
    const { coordinator, playback } = createHarness()

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('message-1'),
        attemptId: 7,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'started', key: 'auto-read:message-1:7' })

    expect(playback.start).toHaveBeenCalledWith({
      text: 'natural answer',
      trigger: 'auto_read',
      mode: 'document',
      confirmed: false,
      sourceLabel: 'message',
      sourceEntityId: 'message-1'
    })
  })

  it.each(['```ts\nconst value = 1\n```', '<pre><code>const value = 1</code></pre>'])(
    'automatically reads a code-only reply: %s',
    async (text) => {
      const { coordinator, playback, reportError } = createHarness()
      await expect(
        coordinator.consume({
          enabled: true,
          message: message('no-prose', text),
          attemptId: 1,
          isAbort: false,
          isError: false
        })
      ).resolves.toMatchObject({ status: 'started' })
      expect(playback.start).toHaveBeenCalledWith(expect.objectContaining({ text, trigger: 'auto_read' }))
      expect(reportError).not.toHaveBeenCalled()
    }
  )

  it('claims each completion once while allowing a newer attempt', async () => {
    const { coordinator, playback } = createHarness()
    const completion = {
      enabled: true,
      message: message('message-1'),
      attemptId: 7,
      isAbort: false,
      isError: false
    }

    await coordinator.consume(completion)
    await expect(coordinator.consume(completion)).resolves.toMatchObject({ status: 'skipped', reason: 'duplicate' })
    await coordinator.consume({ ...completion, attemptId: 8 })

    expect(playback.start).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['disabled', { enabled: false }],
    ['ineligible', { eligible: false }],
    ['aborted', { isAbort: true }],
    ['failed', { isError: true }]
  ])('skips %s completions before playback', async (_label, override) => {
    const { coordinator, playback } = createHarness()
    await coordinator.consume({
      enabled: true,
      message: message(`message-${_label}`),
      attemptId: 1,
      isAbort: false,
      isError: false,
      ...override
    })
    expect(playback.start).not.toHaveBeenCalled()
  })

  it('skips user and tool-only messages', async () => {
    const { coordinator, playback } = createHarness()
    await coordinator.consume({
      enabled: true,
      message: { ...message('user-1'), role: 'user' },
      attemptId: 1,
      isAbort: false,
      isError: false
    })
    await coordinator.consume({
      enabled: true,
      message: message('tool-only', '   '),
      attemptId: 1,
      isAbort: false,
      isError: false
    })
    expect(playback.start).not.toHaveBeenCalled()
  })

  it('keeps busy and long-text skips non-blocking and does not queue', async () => {
    const { coordinator, playback, reportError } = createHarness()
    playback.start
      .mockRejectedValueOnce(new VoiceDomainError('busy'))
      .mockResolvedValueOnce({ status: 'skipped', reason: 'too_long', normalizedLength: 5_001 })

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('busy'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'busy' })
    await coordinator.consume({
      enabled: true,
      message: message('long'),
      attemptId: 1,
      isAbort: false,
      isError: false
    })

    expect(playback.start).toHaveBeenCalledTimes(2)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('keeps a controller abort silent without misreporting it as busy', async () => {
    const { coordinator, playback, reportError } = createHarness()
    playback.start.mockRejectedValueOnce(new VoiceDomainError('aborted'))

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('aborted-during-start'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'aborted' })
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports a stable failure once without retaining private text', async () => {
    const { coordinator, playback, reportError } = createHarness()
    const privateCanary = 'PRIVATE_TTS_CANARY_/secret/path.wav'
    playback.start.mockRejectedValue(new VoiceDomainError('voice_unavailable'))
    const completion = {
      enabled: true,
      message: message('failed-message', privateCanary),
      attemptId: 3,
      isAbort: false,
      isError: false
    }

    await coordinator.consume(completion)
    await coordinator.consume(completion)

    expect(reportError).toHaveBeenCalledOnce()
    expect(reportError).toHaveBeenCalledWith('voice_unavailable')
    expect(JSON.stringify(coordinator)).not.toContain(privateCanary)
  })

  it('rejects a completion carrying a stale enabled preference after the user turns it off', async () => {
    const { coordinator, playback } = createHarness()

    await coordinator.setEnabled(false)
    await coordinator.setEnabled(true)
    await coordinator.setEnabled(false)
    await expect(
      coordinator.consume({
        enabled: true,
        message: message('stale-enabled'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toMatchObject({ status: 'skipped', reason: 'disabled' })
    expect(playback.start).not.toHaveBeenCalled()
  })

  it.each([
    ['9 ASCII chars', '123456789'],
    ['9 CJK chars', '一二三四五六七八九'],
    ['Markdown whose normalized readable text is 9 chars', '**123456789**']
  ])('skips replies shorter than the default 10-char threshold (%s)', async (_label, text) => {
    const { coordinator, playback, reportError } = createHarness()

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('short-default', text),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'skipped', key: 'auto-read:short-default:1', reason: 'too_short' })

    expect(playback.start).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it.each([
    ['10 ASCII chars', '1234567890'],
    ['10 CJK chars', '一二三四五六七八九十']
  ])('plays replies reaching the default 10-char threshold (%s)', async (_label, text) => {
    const { coordinator, playback } = createHarness()

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('exact-default', text),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'started', key: 'auto-read:exact-default:1' })

    expect(playback.start).toHaveBeenCalledOnce()
  })

  it('excludes whitespace from the min-chars count while preserving spacing for speech', async () => {
    const { coordinator, playback, reportError } = createHarness()

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('spaced-short', 'Very good.'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'skipped', key: 'auto-read:spaced-short:1', reason: 'too_short' })
    expect(playback.start).toHaveBeenCalledTimes(0)
    expect(reportError).not.toHaveBeenCalled()

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('spaced-exact', 'Great work.'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'started', key: 'auto-read:spaced-exact:1' })
    expect(playback.start).toHaveBeenCalledTimes(1)
    expect(playback.start).toHaveBeenCalledWith(expect.objectContaining({ text: 'Great work.' }))
  })

  it('enforces configurable N / N-1 boundaries and supports threshold 0 while still skipping empty text', async () => {
    const { coordinator, playback } = createHarness()
    coordinator.setMinChars(5)

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('below-custom', '1234'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'skipped', key: 'auto-read:below-custom:1', reason: 'too_short' })

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('exact-custom', '12345'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'started', key: 'auto-read:exact-custom:1' })

    coordinator.setMinChars(0)
    await expect(
      coordinator.consume({
        enabled: true,
        message: message('one-char-zero-min', 'A'),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'started', key: 'auto-read:one-char-zero-min:1' })

    await expect(
      coordinator.consume({
        enabled: true,
        message: message('empty-zero-min', '   '),
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'skipped', key: 'auto-read:empty-zero-min:1', reason: 'empty' })

    expect(playback.start).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['unsupported', new VoiceDomainError('unsupported'), 'unsupported'],
    ['unexpected failure', new Error('Audio device missing'), 'operation_failed']
  ] as const)('fails safely when speech playback is unavailable (%s)', async (_label, error, expectedReason) => {
    const { coordinator, playback, reportError } = createHarness()
    playback.start.mockRejectedValueOnce(error)
    const inputMessage = message('unavailable', 'Enough text to read aloud.')
    const partsBefore = inputMessage.parts.map((part) => ({ ...part }))

    await expect(
      coordinator.consume({
        enabled: true,
        message: inputMessage,
        attemptId: 1,
        isAbort: false,
        isError: false
      })
    ).resolves.toEqual({ status: 'failed', key: 'auto-read:unavailable:1', reason: expectedReason })

    expect(reportError).toHaveBeenCalledExactlyOnceWith(expectedReason)
    expect(inputMessage.parts).toEqual(partsBefore)
  })
})
