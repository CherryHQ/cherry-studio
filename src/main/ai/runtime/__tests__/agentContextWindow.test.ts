import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Model } from '@shared/data/types/model'

import { resolveAgentContextWindow } from '../agentContextWindow'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@logger', () => ({ loggerService: { withContext: () => ({ warn }) } }))

beforeEach(() => warn.mockClear())

const modelWith = (contextWindow: unknown) => ({ id: 'p::m', contextWindow }) as unknown as Model

describe('resolveAgentContextWindow', () => {
  it('keeps a declared positive window', () => {
    expect(resolveAgentContextWindow(modelWith(128_000))).toBe(128_000)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([undefined, 0, -1, Infinity])(
    'reports the window used for a missing or invalid declaration (%s)',
    (value) => {
      expect(resolveAgentContextWindow(modelWith(value))).toBe(256_000)
      expect(warn).toHaveBeenCalledWith(expect.any(String), { modelId: 'p::m', contextWindow: 256_000 })
    }
  )
})
