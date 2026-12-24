import { describe, expect, it } from 'vitest'

import type { ChatModelRuntime } from '../../../runtime/modelRuntime'
import { type ChatModelHost, planChatMemory } from '../memoryFit'

const runtime = {
  maxContextSize: 65_536,
  sampling: { temperature: 1, topP: 0.95, topK: 20, presencePenalty: 1.5 },
  memoryBytes: { maxContext: 6_187_757_632, minContext: 4_129_402_944 },
  agentTrial: { cpu: 'Apple M5', memoryBytes: 24 * 1024 ** 3, engineVersion: '3.22.1', backend: 'metal' }
} satisfies ChatModelRuntime
const host: ChatModelHost = {
  backend: 'metal',
  availableBytes: 20 * 1024 ** 3,
  cpu: 'Apple M5',
  engineVersion: '3.22.1',
  totalBytes: 24 * 1024 ** 3
}

const GiB = 1024 ** 3
const gpu = { kind: 'dedicated' as const, totalBytes: 16 * GiB, freeBytes: 8 * GiB }
const desktop = { ...host, backend: 'cuda' as const, gpuMemory: gpu }

describe('planChatMemory', () => {
  it('does not recommend a slot smaller than the default Agent prompt and tool definitions', () => {
    expect(planChatMemory(undefined, desktop, 2 * GiB, { contextSize: 16384 }).fit).toBe('runnable')
    expect(planChatMemory(undefined, desktop, 2 * GiB, { contextSize: 32768 }).fit).toBe('recommended')
  })

  it('reserves desktop headroom even when a large adapter could hold the raw weights', () => {
    expect(planChatMemory(undefined, desktop, 7 * GiB)).toMatchObject({ fit: 'not_recommended', budgetBytes: 6 * GiB })
    expect(planChatMemory(undefined, { ...desktop, gpuMemory: { ...gpu, freeBytes: 0 } }, GiB).fit).toBe(
      'not_recommended'
    )
    expect(planChatMemory(undefined, { ...desktop, gpuMemory: { ...gpu, freeBytes: undefined } }, GiB).fit).toBe(
      'unverified'
    )
    expect(planChatMemory(undefined, { ...desktop, gpuMemory: { ...gpu, freeBytes: undefined } }, 10 * GiB).fit).toBe(
      'not_recommended'
    )
    expect(planChatMemory(undefined, { ...desktop, gpuMemory: undefined }, GiB).fit).toBe('unverified')
  })

  it('offers a shorter window without changing the requested one and requires opt-in for a larger pool', () => {
    const card = { ...desktop, gpuMemory: { ...gpu, freeBytes: 16 * GiB } }
    expect(planChatMemory(undefined, card, 6 * GiB)).toMatchObject({
      fit: 'not_recommended',
      contextSize: 32768,
      suggestedContextSize: 16384,
      budgetBytes: 8 * GiB
    })
    expect(planChatMemory(undefined, card, 6 * GiB, { mode: 'performance' })).toMatchObject({
      fit: 'recommended',
      budgetBytes: Math.floor(12.8 * GiB)
    })
    expect(planChatMemory(undefined, { ...card, backend: 'cpu' }, 6 * GiB)).toMatchObject({
      fit: 'runnable',
      budgetBytes: 12 * GiB
    })
  })

  it('budgets the shared pool once and allocates only full contexts for parallel slots', () => {
    const shared = {
      ...desktop,
      backend: 'vulkan' as const,
      totalBytes: 58 * GiB,
      availableBytes: 36 * GiB,
      gpuMemory: { kind: 'shared' as const }
    }
    const options = { modelId: 'qwen3-6-35b-a3b', parallel: true }
    const weight = 18 * GiB
    expect(planChatMemory(undefined, shared, weight, options)).toMatchObject({
      slots: 4,
      budgetBytes: 27 * GiB,
      bytes: Math.ceil(weight * 1.12 + 4 * 640 * 1024 ** 2)
    })
    expect(planChatMemory(undefined, { ...shared, availableBytes: 29 * GiB }, weight, options).slots).toBe(2)
    expect(planChatMemory(undefined, { ...shared, availableBytes: 28 * GiB }, weight, options).slots).toBe(1)
    expect(
      planChatMemory(undefined, { ...shared, gpuMemory: { kind: 'shared', limitBytes: 16 * GiB } }, weight, options).fit
    ).toBe('not_recommended')
    expect(
      planChatMemory(undefined, { ...shared, availableBytes: 58 * GiB }, weight, { mode: 'performance' }).budgetBytes
    ).toBe(Math.floor(58 * GiB * 0.7))
    expect(planChatMemory(undefined, { ...shared, totalBytes: 8 * GiB }, 4 * GiB).fit).toBe('not_recommended')
  })

  it('requires matching interactive timings as well as a successful tool loop to recommend', () => {
    expect(planChatMemory(runtime, host).fit).toBe('runnable')
    const measured = {
      ...runtime,
      agentTrial: { ...runtime.agentTrial, medianFirstTokenMs: 4800, medianTokensPerSecond: 12 }
    }
    expect(planChatMemory(measured, host).fit).toBe('recommended')
    const limited = { ...measured, memoryBytes: { ...runtime.memoryBytes, maxContext: host.totalBytes - 1 } }
    expect(planChatMemory(limited, host).fit).toBe('not_recommended')
  })
})
