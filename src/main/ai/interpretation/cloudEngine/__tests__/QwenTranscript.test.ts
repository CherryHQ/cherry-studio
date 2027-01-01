import { inspect } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Utterance } from '../cloudLink'
import { QwenTranscript } from '../qwen/QwenTranscript'

describe('QwenTranscript', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['performance'] }))
  afterEach(() => void vi.useRealTimers())

  it.each(['before', 'after'])('keeps no text of a translation that is linked %s its original is given up', (when) => {
    const published: Utterance[] = []
    const transcript = new QwenTranscript((utterance) => published.push(utterance))
    const link = () =>
      transcript.apply({
        type: 'conversation.item.created',
        previous_item_id: 'a',
        item: { id: 'a-t', role: 'assistant' }
      })
    transcript.apply({ type: 'input_audio_buffer.speech_started', item_id: 'a', audio_start_ms: 0 })
    transcript.apply({ type: 'input_audio_buffer.speech_stopped', item_id: 'a', audio_end_ms: 800 })
    transcript.apply({ type: 'response.text.delta', response_id: 'a-r', item_id: 'a-t', delta: 'Is anybody' })
    if (when === 'before') link()
    vi.advanceTimersByTime(20_000)
    transcript.checkOverdue()
    if (when === 'after') link()

    expect(published.at(-1)).toMatchObject({ originalState: 'failed', translationState: 'failed' })
    const givenUp = published.length
    // The IDs are remembered to ignore what is still to come.
    expect(inspect(transcript, { depth: null })).not.toMatch(/Is anybody|a-r/)

    transcript.apply({ type: 'response.text.delta', response_id: 'a-r', item_id: 'a-t', delta: ' there?' })
    transcript.apply({ type: 'response.text.done', response_id: 'a-r', item_id: 'a-t', text: 'Is anybody there?' })
    transcript.apply({ type: 'response.done', response: { id: 'a-r', status: 'completed', output: [{ id: 'a-t' }] } })
    expect(inspect(transcript, { depth: null })).not.toMatch(/Is anybody|a-r/)
    expect(published).toHaveLength(givenUp)
  })
})
