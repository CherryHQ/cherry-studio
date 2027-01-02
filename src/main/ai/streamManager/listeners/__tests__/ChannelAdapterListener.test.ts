import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChannelAdapter } from '@main/ai/channels/ChannelAdapter'
import type { CherryUIMessage } from '@shared/data/types/message'

import { ChannelAdapterListener } from '../ChannelAdapterListener'

const SECRET = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'

type StreamingAdapter = ChannelAdapter & Required<Pick<ChannelAdapter, 'onTextUpdate'>>

function makeAdapter(overrides: Partial<ChannelAdapter> = {}): StreamingAdapter {
  return {
    channelId: 'ch-1',
    connected: true,
    isStreamListenerAlive: () => true,
    onStreamError: vi.fn().mockResolvedValue(false),
    onTextUpdate: vi.fn().mockResolvedValue(undefined),
    onStreamComplete: vi.fn().mockResolvedValue(false),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    ...overrides
  } as unknown as StreamingAdapter
}

function message(text: string): CherryUIMessage {
  return { id: 'reply', role: 'assistant', parts: [{ type: 'text', text }] }
}

describe('ChannelAdapterListener', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('streams visible parts in timeline order across a reasoning anchor and an earlier text append', () => {
    const adapter = makeAdapter()
    const { content } = new ChannelAdapterListener(adapter, 'chat-1')
    content.snapshot(
      {
        id: 'reply',
        role: 'assistant',
        partIds: ['a', 'reason', 'c'],
        parts: [
          { type: 'text', text: 'A' },
          { type: 'reasoning', text: 'private' },
          { type: 'text', text: 'C' }
        ]
      },
      'messages'
    )
    content.part({ type: 'part-open', messageId: 'reply', partId: 'b', pos: 4, kind: 'text' })
    content.part({ type: 'part-append', partId: 'b', text: 'B' })
    content.part({ type: 'part-append', partId: 'reason', text: ' secret' })
    content.part({ type: 'part-append', partId: 'a', text: '1' })
    vi.advanceTimersByTime(250)
    expect(adapter.onTextUpdate).toHaveBeenCalledWith('chat-1', 'A1CB', undefined)
  })

  it('publishes authoritative text and redacts secrets before live onTextUpdate', () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('here is the key: '), 'chunks')
    listener.content.snapshot(message(`here is the key: ${SECRET}`), 'chunks')
    vi.runOnlyPendingTimers()

    const lastCall = vi.mocked(adapter.onTextUpdate).mock.calls.at(-1)
    expect(lastCall?.[0]).toBe('chat-1')
    expect(lastCall?.[1]).toContain('[REDACTED]')
    expect(lastCall?.[1]).not.toContain(SECRET)
  })

  it('redacts secrets in the final delivery on onDone', async () => {
    const adapter = makeAdapter({ onStreamComplete: vi.fn().mockResolvedValue(false) })
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message(`final answer ${SECRET} done`), 'chunks')
    await listener.onDone({ status: 'success' })

    // onStreamComplete (finalize UI) gets the sanitized text; sendMessage falls back since it returned false.
    expect(vi.mocked(adapter.onStreamComplete).mock.calls[0][1]).not.toContain(SECRET)
    expect(vi.mocked(adapter.sendMessage).mock.calls[0][1]).not.toContain(SECRET)
    expect(vi.mocked(adapter.sendMessage).mock.calls[0][1]).toContain('[REDACTED]')
  })

  it('withholds an incomplete citation marker from live updates', () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    for (const text of [
      'Claim ',
      'Claim [ci',
      'Claim [cite:source-',
      'Claim [cite:source-1]',
      'Claim [cite:source-1] confirmed'
    ]) {
      listener.content.snapshot(message(text), 'chunks')
      vi.runOnlyPendingTimers()
    }

    const updates = vi.mocked(adapter.onTextUpdate).mock.calls.map(([, text]) => text)
    expect(updates).toEqual(['Claim ', 'Claim', 'Claim confirmed'])
  })

  it('does not withhold a trailing bracket sequence once it is ruled out as a citation', () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('Array [city'), 'chunks')
    vi.runOnlyPendingTimers()

    expect(adapter.onTextUpdate).toHaveBeenCalledWith('chat-1', 'Array [city', undefined)
  })

  it('coalesces message updates and delivers the latest text without waiting for more output', () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('one '), 'chunks')
    listener.content.snapshot(message('one two '), 'chunks')
    listener.content.snapshot(message('one two three'), 'chunks')
    expect(adapter.onTextUpdate).not.toHaveBeenCalled()

    vi.runOnlyPendingTimers()

    expect(vi.mocked(adapter.onTextUpdate).mock.calls).toEqual([['chat-1', 'one two three', undefined]])
  })

  it.each([
    ['onDone', (listener: ChannelAdapterListener) => listener.onDone({ status: 'success' })],
    ['onPaused', (listener: ChannelAdapterListener) => listener.onPaused({ status: 'paused' })],
    [
      'onError',
      (listener: ChannelAdapterListener) =>
        listener.onError({ status: 'error', error: { stack: '', name: 'Error', message: 'failed' } })
    ]
  ])('sends no live update after %s settles the stream', async (_name, settle) => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('pending text'), 'chunks')
    await settle(listener)
    vi.runAllTimers()

    expect(adapter.onTextUpdate).not.toHaveBeenCalled()
  })

  it('sends no live update once the adapter is retired before the pending update fires', () => {
    let alive = true
    const adapter = makeAdapter({ isStreamListenerAlive: () => alive })
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('pending text'), 'chunks')
    alive = false
    vi.runAllTimers()

    expect(adapter.onTextUpdate).not.toHaveBeenCalled()
  })

  it('warns about a redacted secret once per response, not once per live update', async () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message(`key ${SECRET}`), 'chunks')
    for (const text of [`key ${SECRET} more`, `key ${SECRET} more and more`, `key ${SECRET} more and more done`]) {
      vi.runOnlyPendingTimers()
      listener.content.snapshot(message(text), 'chunks')
    }
    vi.runOnlyPendingTimers()
    await listener.onDone({ status: 'success' })

    expect(vi.mocked(adapter.onTextUpdate).mock.calls.length).toBeGreaterThan(1)
    expect(mockMainLoggerService.warn).toHaveBeenCalledTimes(1)
  })

  it('does no live-update work for an adapter that cannot stream, and still delivers the final reply', async () => {
    const adapter = makeAdapter({ onTextUpdate: undefined })
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message(`answer ${SECRET}`), 'chunks')
    expect(vi.getTimerCount()).toBe(0)
    await listener.onDone({ status: 'success' })

    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'answer [REDACTED]', undefined)
  })

  it('preserves an incomplete citation-like suffix in the final delivery', async () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('Literal [cite:unfinished'), 'chunks')
    await listener.onDone({ status: 'success' })

    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'Literal [cite:unfinished', undefined)
  })

  it('finalizes an empty turn without sending an empty fallback', async () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    await listener.onDone({ status: 'success' })

    expect(adapter.onStreamComplete).toHaveBeenCalledOnce()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('delivers the paused partial through sendMessage when onStreamComplete is false', async () => {
    const adapter = makeAdapter({ onStreamComplete: vi.fn().mockResolvedValue(false) })
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    listener.content.snapshot(message('partial answer'), 'chunks')
    await listener.onPaused({ status: 'paused' })

    expect(vi.mocked(adapter.onStreamComplete).mock.calls[0][1]).toBe('partial answer')
    expect(vi.mocked(adapter.sendMessage).mock.calls[0][1]).toContain('partial answer')
  })

  it('finalizes an empty paused turn without sending an empty fallback', async () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')

    await listener.onPaused({ status: 'paused' })

    expect(adapter.onStreamComplete).toHaveBeenCalledOnce()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('delivers a terminal response only once even when terminal callbacks repeat', async () => {
    const adapter = makeAdapter()
    const listener = new ChannelAdapterListener(adapter, 'chat-1')
    listener.content.snapshot(message('Answer'), 'chunks')
    await listener.onDone({ status: 'success' })
    await listener.onDone({ status: 'success' })
    await listener.onError({ status: 'error', error: { stack: '', name: 'Error', message: 'late error' } })
    expect(vi.mocked(adapter.sendMessage).mock.calls.map(([, text]) => text)).toEqual(['Answer'])
  })

  it('uses an adapter error reply instead of also sending a generic message', async () => {
    const adapter = makeAdapter({ onStreamError: vi.fn().mockResolvedValue(true) })
    const listener = new ChannelAdapterListener(adapter, 'chat-1')
    await listener.onError({ status: 'error', error: { stack: '', name: 'Error', message: SECRET } })
    expect(vi.mocked(adapter.onStreamError).mock.calls[0][1]).toContain('[REDACTED]')
    expect(vi.mocked(adapter.onStreamError).mock.calls[0][1]).not.toContain(SECRET)
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps a live adapter subscription during transport loss but drops a retired adapter', () => {
    let alive = true
    const listener = new ChannelAdapterListener(
      makeAdapter({ connected: false, isStreamListenerAlive: () => alive }),
      'chat-1'
    )
    expect(listener.isAlive()).toBe(true)
    alive = false
    expect(listener.isAlive()).toBe(false)
  })

  describe('partial replies', () => {
    type PartialAdapter = ChannelAdapter & Required<Pick<ChannelAdapter, 'sendPartialReply'>>

    function setup(overrides: Partial<ChannelAdapter> = {}) {
      const adapter = makeAdapter({
        onTextUpdate: undefined,
        sendPartialReply: vi.fn().mockResolvedValue(true),
        ...overrides
      }) as unknown as PartialAdapter
      const listener = new ChannelAdapterListener(
        adapter,
        'chat-1',
        { replyToMessageId: 'in-1' },
        { partialReplies: true }
      )
      const open = (partId: string, text: string, kind: 'text' | 'reasoning' = 'text') => {
        listener.content.part({ type: 'part-open', messageId: 'reply', partId, pos: 1, kind })
        listener.content.part({ type: 'part-append', partId, text })
      }
      const finish = (partId: string) => listener.content.part({ type: 'part-finish', partId })
      const write = (partId: string, text: string) => {
        open(partId, text)
        finish(partId)
      }
      const partials = () => vi.mocked(adapter.sendPartialReply).mock.calls.map(([, text]) => text)
      const finals = () => vi.mocked(adapter.sendMessage).mock.calls.map(([, text]) => text)
      return { adapter, listener, open, finish, write, partials, finals }
    }

    it('sends each finished part while the turn runs and only the rest when it ends', async () => {
      const { adapter, listener, open, finish, write, partials, finals } = setup()

      open('a', 'Checking the logs')
      await vi.advanceTimersByTimeAsync(5000)
      expect(partials()).toEqual([])

      finish('a')
      open('why', 'private reasoning', 'reasoning')
      await vi.advanceTimersByTimeAsync(1000)
      expect(adapter.sendPartialReply).toHaveBeenCalledWith('chat-1', 'Checking the logs', { replyToMessageId: 'in-1' })

      write('b', 'Found it')
      await vi.advanceTimersByTimeAsync(1000)
      write('c', 'Fixed')
      await listener.onDone({ status: 'success' })
      await vi.runAllTimersAsync()

      expect(partials()).toEqual(['Checking the logs', 'Found it'])
      expect(finals()).toEqual(['Fixed'])
    })

    it('sends nothing at the end when every part was already delivered', async () => {
      const { listener, write, partials, finals } = setup()
      write('a', 'All of it')
      await vi.advanceTimersByTimeAsync(1000)
      await listener.onDone({ status: 'success' })
      expect(partials()).toEqual(['All of it'])
      expect(finals()).toEqual([])
    })

    it('still marks a stopped turn whose text was already delivered', async () => {
      const { listener, write, finals } = setup()
      write('a', 'Half done')
      await vi.advanceTimersByTimeAsync(1000)
      await listener.onPaused({ status: 'paused' })
      expect(finals()).toHaveLength(1)
      expect(finals()[0]).not.toContain('Half done')
    })

    it.each([
      ['withholds', () => Promise.resolve(false)],
      ['fails to send', () => Promise.reject(new Error('offline'))]
    ])('keeps a part the adapter %s for the final message and stops trying', async (_name, send) => {
      const { adapter, listener, write, finals } = setup({ sendPartialReply: vi.fn(send) })
      write('a', 'First. ')
      await vi.advanceTimersByTimeAsync(1000)
      write('b', 'Second.')
      await vi.advanceTimersByTimeAsync(5000)
      await listener.onDone({ status: 'success' })
      expect(adapter.sendPartialReply).toHaveBeenCalledOnce()
      expect(finals()).toEqual(['First. Second.'])
    })

    it('waits for a partial still being sent, so the final message neither overtakes nor repeats it', async () => {
      const sending = Promise.withResolvers<boolean>()
      const { listener, write, finals } = setup({ sendPartialReply: vi.fn(() => sending.promise) })
      write('a', 'First')
      await vi.advanceTimersByTimeAsync(1000)
      write('b', 'Second')
      const done = listener.onDone({ status: 'success' })
      await vi.advanceTimersByTimeAsync(0)
      expect(finals()).toEqual([])

      sending.resolve(true)
      await done
      expect(finals()).toEqual(['Second'])
    })

    it('reports an error only after the partial being sent has landed', async () => {
      const sending = Promise.withResolvers<boolean>()
      const { adapter, listener, write } = setup({ sendPartialReply: vi.fn(() => sending.promise) })
      write('a', 'First')
      await vi.advanceTimersByTimeAsync(1000)
      const failed = listener.onError({ status: 'error', error: { stack: '', name: 'Error', message: 'boom' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter.onStreamError).not.toHaveBeenCalled()

      sending.resolve(true)
      await failed
      expect(adapter.onStreamError).toHaveBeenCalledOnce()
    })

    it('delivers the whole reply when text it already sent is corrected', async () => {
      const { listener, write, finals } = setup()
      write('a', 'The answer is 41.')
      await vi.advanceTimersByTimeAsync(1000)
      listener.content.part({
        type: 'part-correct',
        partId: 'a',
        part: { type: 'text', text: 'The answer is 42.', state: 'done' }
      })
      await listener.onDone({ status: 'success' })
      expect(finals()).toEqual(['The answer is 42.'])
    })

    it('caps the messages of one turn and leaves the rest to the final message', async () => {
      const { listener, write, partials, finals } = setup()
      for (const id of ['1', '2', '3', '4', '5', '6']) {
        write(id, `step ${id};`)
        await vi.advanceTimersByTimeAsync(1000)
      }
      await listener.onDone({ status: 'success' })
      expect(partials()).toEqual(['step 1;', 'step 2;', 'step 3;', 'step 4;'])
      expect(finals()).toEqual(['step 5;step 6;'])
    })

    it('redacts secrets in partial replies', async () => {
      const { write, partials } = setup()
      write('a', `key ${SECRET}`)
      await vi.advanceTimersByTimeAsync(1000)
      expect(partials()).toEqual(['key [REDACTED]'])
    })

    it('sends no partial through a retired adapter or a listener that did not ask for them', async () => {
      const retired = setup({ isStreamListenerAlive: () => false })
      retired.write('a', 'text')
      const plain = new ChannelAdapterListener(retired.adapter, 'chat-1')
      plain.content.snapshot(
        { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'report', state: 'done' }] },
        'messages'
      )
      await vi.runAllTimersAsync()
      expect(retired.partials()).toEqual([])
    })
  })
})
