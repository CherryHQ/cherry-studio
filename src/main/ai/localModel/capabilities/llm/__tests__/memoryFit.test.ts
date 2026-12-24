import { describe, expect, it } from 'vitest'

import type { ChatModelRuntime } from '../../../runtime/modelRuntime'
import { type ChatModelHost, chatModelMemoryFit } from '../memoryFit'

const runtime = {
  maxContextSize: 65_536,
  sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 },
  memoryBytes: { maxContext: 6_187_757_632, minContext: 4_129_402_944 },
  agentTrial: { cpu: 'Apple M5', memoryBytes: 24 * 1024 ** 3, engineVersion: '3.22.1', backend: 'metal' }
} satisfies ChatModelRuntime
const host: ChatModelHost = {
  backend: 'metal',
  cpu: 'Apple M5',
  engineVersion: '3.22.1',
  totalBytes: 24 * 1024 ** 3
}

describe('chatModelMemoryFit', () => {
  it('uses a memory estimate when no matching Metal trial exists', () => {
    expect(chatModelMemoryFit(runtime, { ...host, totalBytes: runtime.memoryBytes.minContext })).toBe('not_recommended')
    expect(chatModelMemoryFit(runtime, { ...host, totalBytes: 0 })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, backend: 'cuda' })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, cpu: 'Apple M1' })).toBe('recommended')
  })

  it('recommends a full GPU fit and rates a split or CPU fit as runnable', () => {
    const GiB = 1024 ** 3
    const desktop = { ...host, backend: 'vulkan' as const, totalBytes: 12 * GiB }
    const weights = 4 * GiB
    expect(
      chatModelMemoryFit(
        undefined,
        { ...desktop, gpuMemory: { kind: 'dedicated', totalBytes: 8 * GiB, freeBytes: 0 } },
        weights
      )
    ).toBe('recommended')
    expect(
      chatModelMemoryFit(undefined, { ...desktop, gpuMemory: { kind: 'dedicated', totalBytes: 3 * GiB } }, weights)
    ).toBe('runnable')
    expect(chatModelMemoryFit(undefined, { ...desktop, backend: 'cpu' }, weights)).toBe('runnable')
    expect(chatModelMemoryFit(undefined, { ...desktop, gpuMemory: { kind: 'shared' } }, weights)).toBe('recommended')
    expect(
      chatModelMemoryFit(
        undefined,
        { ...desktop, totalBytes: GiB, gpuMemory: { kind: 'dedicated', totalBytes: 8 * GiB, freeBytes: 0 } },
        weights
      )
    ).toBe('unverified')
  })

  it('rates dedicated GPUs by capacity even when current free VRAM is unavailable', () => {
    const desktop: ChatModelHost = {
      ...host,
      backend: 'cuda',
      totalBytes: 8e9,
      gpuMemory: { kind: 'dedicated', totalBytes: 4e9 }
    }
    expect(chatModelMemoryFit(undefined, desktop, 13e9)).toBe('not_recommended')
    expect(chatModelMemoryFit(undefined, desktop, 2e9)).toBe('runnable')
    expect(chatModelMemoryFit(undefined, { ...desktop, backend: 'cpu' }, 9e9)).toBe('not_recommended')
  })

  it('counts shared memory once and keeps unknown GPU capacity distinct from an empty budget', () => {
    const desktop = { ...host, backend: 'vulkan' as const, totalBytes: 6e9 }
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
      agentTrial: { ...runtime.agentTrial, medianFirstTokenMs: 4800, medianTokensPerSecond: 12 }
    }
    expect(chatModelMemoryFit(measured, host)).toBe('recommended')
    const limited = { ...measured, memoryBytes: { ...runtime.memoryBytes, maxContext: host.totalBytes - 1 } }
    expect(chatModelMemoryFit(limited, host)).toBe('runnable')
  })
})
