import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ChunkMessage = { type: 'pcm'; startFrame: number; capturedAt: number; samples: Float32Array }
type StoppedMessage = { type: 'stopped'; frames: number }

interface Processor {
  port: { onmessage: (event: { data: { type: 'ack'; frames: number } | { type: 'stop' } }) => void }
  process(inputs: Float32Array[][]): boolean
}

let ProcessorClass: new () => Processor
let messages: ChunkMessage[]
let stopped: StoppedMessage[]

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ['Date'] })
  messages = []
  stopped = []
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      port = {
        onmessage: () => {},
        postMessage: (value: ChunkMessage | StoppedMessage) =>
          value.type === 'pcm' ? messages.push(value) : stopped.push(value)
      }
    }
  )
  vi.stubGlobal('registerProcessor', (_name: string, constructor: typeof ProcessorClass) => {
    ProcessorClass = constructor
  })
  await import('../interpretationCaptureProcessor')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('interpretationCaptureProcessor', () => {
  it('continues past 300 seconds without stopping when chunks are acknowledged', () => {
    const processor = new ProcessorClass()
    const chunk = new Float32Array(1_600)
    for (let i = 0; i < 3_500; i++) {
      expect(processor.process([[chunk]])).toBe(true)
      processor.port.onmessage({ data: { type: 'ack', frames: 1_600 } })
    }
    expect(messages).toHaveLength(3_500)
    expect(messages.at(-1)?.startFrame).toBe(3_499 * 1_600)
  })

  it('says when each chunk was complete', () => {
    const processor = new ProcessorClass()
    vi.setSystemTime(5_000)
    processor.process([[new Float32Array(1_500)]])
    expect(messages).toEqual([])
    vi.setSystemTime(5_010)
    processor.process([[new Float32Array(160)]])
    expect(messages.map(({ capturedAt }) => capturedAt)).toEqual([5_010])
  })

  it('buffers 10 seconds of unacknowledged audio, drops overflow while advancing startFrame, and resumes', () => {
    const processor = new ProcessorClass()
    const chunk = new Float32Array(1_600)
    for (let i = 0; i < 105; i++) {
      expect(processor.process([[chunk]])).toBe(true)
    }
    expect(messages).toHaveLength(100)
    expect(messages.at(-1)?.startFrame).toBe(99 * 1_600)

    processor.port.onmessage({ data: { type: 'ack', frames: 1_600 } })
    expect(processor.process([[chunk]])).toBe(true)
    expect(messages).toHaveLength(101)
    expect(messages.at(-1)?.startFrame).toBe(105 * 1_600)
  })

  it('stops processing after receiving stop', () => {
    const processor = new ProcessorClass()
    processor.port.onmessage({ data: { type: 'stop' } })
    expect(processor.process([[new Float32Array(128)]])).toBe(false)
  })

  /** 128 frames, 8 ms of audio, as the browser hands them over. */
  const run = (processor: Processor, blocks: number, stepMs = 8) => {
    for (let i = 0; i < blocks; i++) {
      processor.process([[new Float32Array(128)]])
      vi.setSystemTime(Date.now() + stepMs)
    }
  }

  it('answers a stop with all frames in whole chunks, also those that were dropped', () => {
    const processor = new ProcessorClass()
    // 208 blocks are 26,624 frames: 16 chunks and a started one. No chunk is a whole number of blocks.
    run(processor, 208)
    processor.port.onmessage({ data: { type: 'stop' } })
    expect(stopped).toEqual([{ type: 'stopped', frames: 25_600 }])

    const waiting = new ProcessorClass()
    for (let i = 0; i < 105; i++) waiting.process([[new Float32Array(1_600)]])
    waiting.port.onmessage({ data: { type: 'stop' } })
    expect(stopped.at(-1)).toEqual({ type: 'stopped', frames: 105 * 1_600 })
  })

  it('counts the time in which the audio engine stood still, so the main process sees a gap', () => {
    const processor = new ProcessorClass()
    run(processor, 25)
    expect(messages.map(({ startFrame }) => startFrame)).toEqual([0, 1_600])

    vi.setSystemTime(Date.now() + 2_000)
    run(processor, 25)
    // 3,200 frames before, then 2 s without audio.
    expect(messages.slice(2).map(({ startFrame }) => startFrame)).toEqual([35_200, 36_800])
  })

  it('does not take uneven calls or a changed computer clock for lost audio', () => {
    const processor = new ProcessorClass()
    run(processor, 25)
    vi.setSystemTime(Date.now() + 300)
    run(processor, 25, 0)
    vi.setSystemTime(Date.now() + 3_600_000)
    run(processor, 25)
    vi.setSystemTime(Date.now() - 3_600_000)
    run(processor, 25)
    expect(messages.map(({ startFrame }) => startFrame)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => i * 1_600))
  })
})
