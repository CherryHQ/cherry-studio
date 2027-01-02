import { describe, expect, it } from 'vitest'

import type { Provider } from '@shared/data/types/provider'

import { restoreProviderStatusSlots } from '../providerOrder'

function provider(id: string): Provider {
  return {
    id,
    name: id,
    apiKeys: [],
    authType: 'api-key',
    reportsActualCost: false,
    settings: {},
    isEnabled: true
  } as unknown as Provider
}

describe('restoreProviderStatusSlots', () => {
  it('preserves interleaved storage slots while reordering both partitions', () => {
    const a = provider('a'),
      b = provider('b'),
      d = { ...provider('d'), isEnabled: false },
      e = { ...provider('e'), isEnabled: false }
    const all = [d, a, e, b]
    expect(restoreProviderStatusSlots(all, [b, a, e, d]).map((p) => p.id)).toEqual(['e', 'b', 'd', 'a'])
  })
  it('returns the stored baseline for a display-only cross-status move', () => {
    const a = provider('a'),
      b = provider('b'),
      d = { ...provider('d'), isEnabled: false }
    const all = [d, a, b]
    expect(restoreProviderStatusSlots(all, [a, d, b])).toBe(all)
  })
})
