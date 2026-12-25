import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import type { Provider } from '@shared/data/types/provider'

let list: React.ComponentProps<typeof CherryUiModule.ReorderableList<Provider>>

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryUiModule>()),
  ReorderableList: (props: typeof list) => {
    list = props
    return null
  }
}))

import { reorderVisibleSubset } from '../../../../../../../packages/ui/src/components/composites/reorderable-list/reorder-visible-subset'
import ProviderListContent from '../ProviderListContent'

function provider(id: string, presetProviderId: string, isEnabled = true): Provider {
  return {
    id,
    name: id,
    presetProviderId,
    apiKeys: [],
    authType: 'api-key',
    reportsActualCost: false,
    settings: {},
    isEnabled
  } as unknown as Provider
}

function move(fromIndex: number, toIndex: number) {
  const { items, visibleItems, getId, onReorder } = list
  return onReorder(reorderVisibleSubset({ items, visibleItems, getId, fromIndex, toIndex }))
}

describe('ProviderListContent', () => {
  it.each([
    [1, 2],
    [2, 0]
  ])('keeps displayed enabled order for cross-status flat drop %s to %s', async (oldIndex, newIndex) => {
    const all = [provider('d', 'd', false), provider('a', 'a'), provider('b', 'a')]
    const visible = [all[1], all[2], all[0]]
    const onReorder = vi.fn()
    render(
      <ProviderListContent
        providers={all}
        visibleProviders={visible}
        onDragStateChange={() => {}}
        onReorder={onReorder}
        renderItem={() => null}
      />
    )
    await move(oldIndex, newIndex)
    const next = onReorder.mock.calls[0]?.[0] as Provider[] | undefined
    expect((next ?? all).filter((p) => p.isEnabled).map((p) => p.id)).toEqual(['a', 'b'])
    expect((next ?? all).map((p) => p.id).sort()).toEqual(['a', 'b', 'd'])
  })

  it('persists an enabled-only move without displacing untouched disabled storage slots', async () => {
    const all = [provider('d', 'd', false), provider('a', 'a'), provider('b', 'a')]
    const onReorder = vi.fn()
    render(
      <ProviderListContent
        providers={all}
        visibleProviders={[all[1], all[2]]}
        onDragStateChange={() => {}}
        onReorder={onReorder}
        renderItem={() => null}
      />
    )
    await move(0, 1)
    expect(onReorder.mock.calls[0][0].map((p: Provider) => p.id)).toEqual(['d', 'b', 'a'])
  })
})
