import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ChunkMessage = { type: 'pcm'; startFrame: number; samples: Float32Array }

interface Processor {
  port: { onmessage: (event: { data: { type: 'ack'; frames: number } | { type: 'stop' } }) => void }
  process(inputs: Float32Array[][]): boolean
}

let ProcessorClass: new () => Processor
let messages: ChunkMessage[]

beforeEach(async () => {
  vi.resetModules()
  messages = []
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      port = { onmessage: () => {}, postMessage: (value: ChunkMessage) => messages.push(value) }
    }
  )
  vi.stubGlobal('registerProcessor', (_name: string, constructor: typeof ProcessorClass) => {
    ProcessorClass = constructor
  })
  await import('../interpretationCaptureProcessor')
})

afterEach(() => vi.unstubAllGlobals())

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
})
