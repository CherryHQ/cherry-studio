import { describe, expect, it } from 'vitest'

import { getModelBundle } from '../../../catalog/catalog'
import { type ChatModelHost, chatModelMemoryFit } from '../memoryFit'

const runtime = getModelBundle('qwen3.5-4b-q4_k_m').runtime!.chat!
const host: ChatModelHost = {
  backend: 'metal',
  cpu: 'Apple M5',
  engineVersion: '3.22.1',
  totalBytes: 24 * 1024 ** 3,
  availableBytes: 12 * 1024 ** 3
}

describe('chatModelMemoryFit', () => {
  it('distinguishes insufficient memory from unknown capacity or unmatched tool-loop evidence', () => {
    expect(chatModelMemoryFit(runtime, { ...host, availableBytes: runtime.memoryBytes!.minContext })).toBe(
      'not_recommended'
    )
    expect(chatModelMemoryFit(runtime, { ...host, availableBytes: 0 })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, backend: 'cuda' })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, cpu: 'Apple M1' })).toBe('unverified')
  })

  it('counts shared memory once and keeps unknown GPU capacity distinct from an empty budget', () => {
    const desktop = { ...host, backend: 'vulkan' as const, availableBytes: 6e9 }
    expect(chatModelMemoryFit(runtime, { ...desktop, gpuMemory: { kind: 'shared' } }, 7e9)).toBe('not_recommended')
    expect(chatModelMemoryFit(runtime, { ...desktop, gpuMemory: { kind: 'dedicated', freeBytes: 3e9 } }, 7e9)).toBe(
      'unverified'
    )
    expect(chatModelMemoryFit(runtime, desktop, 7e9)).toBe('unverified')
  })

  it('requires matching interactive timings as well as a successful tool loop to recommend', () => {
    expect(chatModelMemoryFit(runtime, host)).toBe('runnable')
    const measured = {
      ...runtime,
      agentTrial: { ...runtime.agentTrial!, medianFirstTokenMs: 4800, medianTokensPerSecond: 12 }
    }
    expect(chatModelMemoryFit(measured, host)).toBe('recommended')
    expect(chatModelMemoryFit(measured, { ...host, availableBytes: runtime.memoryBytes!.maxContext + 1 })).toBe(
      'runnable'
    )
  })
})
