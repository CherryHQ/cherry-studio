import { describe, expect, it, vi } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import { AutoReadService } from '../AutoReadService'
import type { SpeechPlaybackStartInput } from '../SpeechPlaybackService'
import { VoiceDomainError } from '../VoiceService'

const snapshot = (text: string, enabled = true, attemptId = 1) => ({
  type: 'snapshot' as const,
  enabled,
  attemptId,
  scope: 'topic',
  message: {
    id: 'answer',
    role: 'assistant',
    parts: [
      { type: 'reasoning', text: 'private thoughts.' },
      { type: 'text', text }
    ]
  } as CherryUIMessage
})

function harness(streaming = true) {
  const starts: SpeechPlaybackStartInput[] = []
  const spoken: string[] = []
  const drained = Promise.withResolvers<void>()
  const reportError = vi.fn()
  const service = new AutoReadService({
    supportsStreaming: async () => streaming,
    reportError,
    playback: {
      start: async (input) => {
        starts.push(input)
        spoken.push(input.text)
        if (input.textInput) {
          const source = input.textInput
          void (async () => {
            try {
              for await (const event of source) if (event.type === 'text') spoken.push(event.text)
              drained.resolve()
            } catch {
              drained.resolve()
            } finally {
              source.cancel()
            }
          })()
        }
        return { status: 'started' }
      },
      stopAutoRead: async () => {
        starts.forEach((input) => input.textInput?.cancel())
        return true
      }
    }
  })
  return { service, starts, spoken, drained, reportError }
}

describe('incremental automatic reading', () => {
  it('reads text opened during an initially empty reply in display order and ignores duplicate delivery', async () => {
    const h = harness()
    const initial = snapshot('')
    initial.message.parts = []
    initial.message.partIds = []
    h.service.update(initial)
    const address = { messageId: 'answer', attemptId: 1, eligible: true, enabled: true }
    const open = (partId: string, afterTextPartId?: string) =>
      h.service.update({ ...address, partId, type: 'text-open', afterTextPartId })
    const write = (partId: string, text: string) =>
      h.service.update({ ...address, partId, type: 'text-append', text, offset: 0 })
    open('first')
    open('last', 'first')
    open('middle', 'first')
    open('middle', 'first')
    write('first', 'First.')
    write('middle', 'Middle.')
    write('middle', 'Middle.')
    write('last', 'Last. ')
    await vi.waitFor(() => expect(h.spoken.join(' ')).toMatch(/First\.\s+Middle\.\s+Last\./))
    expect(h.spoken.join(' ').match(/Middle\./g)).toHaveLength(1)
    h.service.cancelScope('topic')
    await h.drained.promise
  })

  it('reads addressed text suffixes in display order and keeps a reasoning block silent', async () => {
    const h = harness()
    const initial = snapshot('')
    initial.message.partIds = ['hidden', 'first', 'last']
    initial.message.parts = [
      { type: 'reasoning', text: 'Private.' },
      { type: 'text', text: 'First' },
      { type: 'text', text: ' ' }
    ]
    h.service.update(initial)
    const append = (partId: string, offset: number, text: string) =>
      h.service.update({
        type: 'text-append',
        messageId: 'answer',
        attemptId: 1,
        partId,
        offset,
        text,
        eligible: true,
        enabled: true
      })
    append('hidden', 8, ' Secret.')
    append('first', 5, ' sentence.')
    append('last', 1, 'Second sentence. ')
    append('last', 1, 'Second sentence. ')
    await vi.waitFor(() => expect(h.spoken.join(' ')).toContain('Second sentence.'))
    expect(h.spoken.join(' ')).toMatch(/First sentence\.\s+Second sentence\./)
    expect(h.spoken.join(' ')).not.toContain('Secret')
    expect(h.spoken.join(' ').match(/Second sentence/g)).toHaveLength(1)
    h.service.cancelScope('topic')
    await h.drained.promise
  })

  it('starts before completion, excludes reasoning and never repeats the completion callback', async () => {
    const h = harness()
    h.service.update(snapshot('Hello world. unfinished'))
    await vi.waitFor(() => expect(h.spoken).toEqual(['Hello world.']))
    h.service.update(snapshot('Hello world. unfinished'))
    await h.service.consume({ ...snapshot('Hello world. Final tail'), isAbort: false, isError: false })
    await h.drained.promise
    expect(h.spoken.join('')).toBe('Hello world.\nFinal tail')
    await h.service.consume({ ...snapshot('Hello world. Final tail'), isAbort: false, isError: false })
    expect(h.starts).toHaveLength(1)
  })

  it('keeps the existing completion path when the selected model has no text-stream operation', async () => {
    const h = harness(false)
    h.service.update(snapshot('Hello world. '))
    await h.service.consume({ ...snapshot('Hello world. Complete.'), isAbort: false, isError: false })
    expect(h.spoken).toEqual(['Hello world. Complete.'])
    expect(h.starts[0].textInput).toBeUndefined()
  })

  it.each(['abort', 'error', 'leave', 'disable', 'revision'])(
    'invalidates a %s attempt so late snapshots cannot restart it',
    async (reason) => {
      const h = harness()
      h.service.update(snapshot('Hello world. '))
      await vi.waitFor(() => expect(h.spoken).toEqual(['Hello world.']))
      if (reason === 'leave') h.service.cancelScope('topic')
      else if (reason === 'disable') {
        await h.service.setEnabled(true)
        await h.service.setEnabled(false)
        await h.service.setEnabled(true)
      } else if (reason === 'revision') h.service.update(snapshot('Replaced answer. '))
      else
        await h.service.consume({
          ...snapshot('Hello world. '),
          isAbort: reason === 'abort',
          isError: reason === 'error'
        })
      await h.drained.promise
      h.service.update(snapshot('Hello world. Late text. '))
      await Promise.resolve()
      expect(h.spoken).toEqual(['Hello world.'])
      expect(h.starts).toHaveLength(1)
      expect(h.starts[0].signal?.aborted).toBe(true)
    }
  )

  it('reports cumulative overflow at EOF without reporting successful playback or restarting', async () => {
    const h = harness()
    h.service.update(snapshot('Hello world. '))
    await vi.waitFor(() => expect(h.spoken).toEqual(['Hello world.']))
    const result = await h.service.consume({
      ...snapshot('Hello world. ' + 'a'.repeat(5000)),
      isAbort: false,
      isError: false
    })
    expect(result).toMatchObject({ status: 'skipped', reason: 'too_long' })
    expect(h.reportError.mock.calls).toEqual([['text_limit']])
    await h.drained.promise
    h.service.update(snapshot('Hello world. Late. '))
    expect(h.spoken).toEqual(['Hello world.'])
    expect(h.starts[0].signal?.aborted).toBe(true)
  })

  it('does not start after leaving while capability discovery is pending', async () => {
    const capability = Promise.withResolvers<boolean>()
    const start = vi.fn()
    const service = new AutoReadService({
      supportsStreaming: () => capability.promise,
      playback: { start, stopAutoRead: async () => true }
    })
    service.update(snapshot('Hello world. '))
    const completion = service.consume({ ...snapshot('Hello world. Tail'), isAbort: false, isError: false })
    service.cancelScope('topic')
    capability.resolve(true)
    await expect(completion).resolves.toMatchObject({ status: 'skipped', reason: 'aborted' })
    expect(start.mock.calls).toEqual([])
  })

  it('does not replay a disabled attempt when enabled midway', async () => {
    const h = harness()
    h.service.update(snapshot('Hidden reply. ', false))
    h.service.update(snapshot('Hidden reply. More. ', true))
    await h.service.consume({ ...snapshot('Hidden reply. More.'), isAbort: false, isError: false })
    expect(h.spoken).toEqual([])
    h.service.update(snapshot('Retry answer. ', true, 2))
    await vi.waitFor(() => expect(h.spoken).toEqual(['Retry answer.']))
    h.service.cancelScope('topic')
  })

  it.each([
    ['9 ASCII chars', '123456789'],
    ['multi-sentence 9 CJK chars', '你好。世界！测试。']
  ])('never starts streaming playback when final readable text stays below 10 chars (%s)', async (_label, text) => {
    const h = harness()
    h.service.update(snapshot(text.slice(0, 4)))
    h.service.update(snapshot(text))

    await expect(h.service.consume({ ...snapshot(text), isAbort: false, isError: false })).resolves.toEqual({
      status: 'skipped',
      key: 'auto-read:answer:1',
      reason: 'too_short'
    })

    expect(h.starts).toEqual([])
    expect(h.spoken).toEqual([])
    expect(h.reportError).not.toHaveBeenCalled()
  })

  it('excludes whitespace from streaming min-chars while preserving spacing for speech', async () => {
    const short = harness()
    short.service.update(snapshot('Very '))
    short.service.update(snapshot('Very good.'))
    await expect(short.service.consume({ ...snapshot('Very good.'), isAbort: false, isError: false })).resolves.toEqual(
      {
        status: 'skipped',
        key: 'auto-read:answer:1',
        reason: 'too_short'
      }
    )
    expect(short.starts).toHaveLength(0)
    expect(short.spoken).toEqual([])
    expect(short.reportError).not.toHaveBeenCalled()

    const midShort = harness()
    midShort.service.update(snapshot('Very good. '))
    await expect(
      midShort.service.consume({ ...snapshot('Very good. '), isAbort: false, isError: false })
    ).resolves.toEqual({
      status: 'skipped',
      key: 'auto-read:answer:1',
      reason: 'too_short'
    })
    expect(midShort.starts).toHaveLength(0)
    expect(midShort.spoken).toEqual([])

    const exact = harness()
    exact.service.update(snapshot('Great '))
    exact.service.update(snapshot('Great work. '))
    await vi.waitFor(() => expect(exact.starts).toHaveLength(1))
    await expect(
      exact.service.consume({ ...snapshot('Great work. '), isAbort: false, isError: false })
    ).resolves.toEqual({
      status: 'started',
      key: 'auto-read:answer:1'
    })
    await exact.drained.promise
    expect(exact.spoken).toEqual(['Great work.'])
  })

  it('buffers initial chunks below threshold and starts from the beginning once committed text reaches threshold', async () => {
    const h = harness()
    h.service.update(snapshot('Hello. '))
    await Promise.resolve()
    await Promise.resolve()
    expect(h.starts).toHaveLength(0)

    h.service.update(snapshot('Hello. More text. '))
    await vi.waitFor(() => expect(h.starts).toHaveLength(1))

    await h.service.consume({ ...snapshot('Hello. More text. Tail'), isAbort: false, isError: false })
    await h.drained.promise
    expect(h.spoken.join('')).toBe('Hello.\nMore text.\nTail')
  })

  it('handles exact N and N-1 completion thresholds in streaming mode', async () => {
    const h = harness()
    h.service.setMinChars(8)

    h.service.update(snapshot('1234567'))
    await expect(h.service.consume({ ...snapshot('1234567'), isAbort: false, isError: false })).resolves.toEqual({
      status: 'skipped',
      key: 'auto-read:answer:1',
      reason: 'too_short'
    })
    expect(h.starts).toHaveLength(0)

    h.service.update(snapshot('12345678', true, 2))
    await expect(
      h.service.consume({ ...snapshot('12345678', true, 2), attemptId: 2, isAbort: false, isError: false })
    ).resolves.toEqual({
      status: 'started',
      key: 'auto-read:answer:2'
    })
    await h.drained.promise
    expect(h.spoken).toEqual(['12345678'])
  })

  it('fails safely without throwing when streaming playback is unavailable', async () => {
    const reportError = vi.fn()
    const service = new AutoReadService({
      supportsStreaming: async () => true,
      reportError,
      playback: {
        start: async () => {
          throw new VoiceDomainError('voice_unavailable')
        },
        stopAutoRead: async () => true
      }
    })

    service.update(snapshot('Enough readable text. '))
    await expect(
      service.consume({ ...snapshot('Enough readable text.'), isAbort: false, isError: false })
    ).resolves.toEqual({
      status: 'failed',
      key: 'auto-read:answer:1',
      reason: 'voice_unavailable'
    })
    expect(reportError).toHaveBeenCalledExactlyOnceWith('voice_unavailable')
  })
})
