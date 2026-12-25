import { describe, expect, it } from 'vitest'

import { LocalModelReleaseSchema } from '@cherrystudio/provider-registry'
import { bundledLocalModels } from '@cherrystudio/provider-registry/data'

import { chatRuntime, type ChatModelRuntime } from '../../../runtime/modelRuntime'
import { type ChatModelHost, assessChatMemory } from '../memoryFit'

const runtime = {
  maxContextSize: 65_536,
  sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 },
  memoryBytes: { backend: 'metal', maxContext: 6_187_757_632, minContext: 4_129_402_944 },
  agentTrial: { cpu: 'Apple M5', memoryBytes: 24 * 1024 ** 3, engineVersion: '3.22.1', backend: 'metal' }
} satisfies ChatModelRuntime
const host: ChatModelHost = {
  backend: 'metal',
  cpu: 'Apple M5',
  engineVersion: '3.22.1',
  totalBytes: 24 * 1024 ** 3
}

function chatModelMemoryFit(...args: Parameters<typeof assessChatMemory>) {
  return assessChatMemory(...args).fit
}

describe('chatModelMemoryFit', () => {
  it('carries backend measurements through the release into the configured execution window', () => {
    const release = LocalModelReleaseSchema.parse({
      ...bundledLocalModels.models[0],
      contextSize: runtime.maxContextSize,
      contextWindow: runtime.maxContextSize,
      memoryBytes: runtime.memoryBytes,
      agentTrial: { ...runtime.agentTrial, medianFirstTokenMs: 3000, medianTokensPerSecond: 15 }
    })
    const { config } = chatRuntime(release)
    expect(assessChatMemory(config, host)).toMatchObject({ fit: 'recommended', bytes: runtime.memoryBytes.maxContext })
    expect(assessChatMemory(config, host, 0, 8192)).toMatchObject({
      fit: 'runnable',
      bytes: runtime.memoryBytes.minContext
    })
  })

  it('uses a memory estimate when no matching Metal trial exists', () => {
    expect(chatModelMemoryFit(runtime, { ...host, totalBytes: runtime.memoryBytes.minContext })).toBe('not_recommended')
    expect(chatModelMemoryFit(runtime, { ...host, totalBytes: 0 })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, backend: 'cuda' })).toBe('unverified')
    expect(chatModelMemoryFit(runtime, { ...host, cpu: 'Apple M1' })).toBe('runnable')
  })

  it('estimates a full GPU fit and rates a split or CPU fit as runnable', () => {
    const GiB = 1024 ** 3
    const desktop = { ...host, backend: 'vulkan' as const, totalBytes: 12 * GiB }
    const weights = 4 * GiB
    expect(
      chatModelMemoryFit(
        undefined,
        { ...desktop, gpuMemory: { kind: 'dedicated', totalBytes: 8 * GiB, freeBytes: 0 } },
        weights
      )
    ).toBe('runnable')
    expect(
      chatModelMemoryFit(undefined, { ...desktop, gpuMemory: { kind: 'dedicated', totalBytes: 3 * GiB } }, weights)
    ).toBe('runnable')
    expect(chatModelMemoryFit(undefined, { ...desktop, backend: 'cpu' }, weights)).toBe('runnable')
    expect(chatModelMemoryFit(undefined, { ...desktop, gpuMemory: { kind: 'shared' } }, weights)).toBe('runnable')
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

  it('charges for the selected context and separates VRAM pressure from capacity', () => {
    const gpu = {
      ...host,
      backend: 'vulkan' as const,
      gpuMemory: { kind: 'dedicated' as const, totalBytes: 8 * 1024 ** 3, freeBytes: 0 }
    }
    const small = assessChatMemory(undefined, gpu, 3 * 1024 ** 3, 4096, 'gpu')
    const large = assessChatMemory(undefined, gpu, 3 * 1024 ** 3, 32768, 'gpu')
    expect(small.bytes).toBeLessThan(large.bytes!)
    expect(large).toMatchObject({ fit: 'runnable', pressure: true })
    expect(assessChatMemory(undefined, gpu, 3 * 1024 ** 3, 32768, 'split').fit).toBe('unverified')
    expect(assessChatMemory(undefined, gpu, 7 * 1024 ** 3, 32768, 'gpu').fit).toBe('unverified')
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
