import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { createSWRTestWrapper } from '@data/hooks/__tests__/testUtils'
import { useKnowledgeItems, useMoveKnowledgeItemToRoot } from '@renderer/hooks/useKnowledgeItems'
import { createNoteItem } from '@renderer/pages/knowledge/panels/dataSource/__tests__/testUtils'

vi.unmock('@data/hooks/useDataApi')
const { get, request } = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }))
vi.mock('@data/DataApiService', () => ({ dataApiService: { get } }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

it('refreshes the second pages of both the directory and the previously visited root after a move', async () => {
  const movableId = 'movable-51'
  const rows = [null, 'dir-1'].flatMap((groupId) =>
    Array.from({ length: 52 }, (_, index) => ({
      ...createNoteItem({ id: groupId && index === 50 ? movableId : `${groupId ?? 'root'}-${index + 1}` }),
      groupId
    }))
  )
  get.mockImplementation(async (_path, { query: { groupId, cursor, limit } }) => {
    const group = rows.filter((row) => row.groupId === groupId)
    const start = cursor ? group.findIndex((row) => row.id === cursor) + 1 : 0
    const items = group.slice(start, start + limit)
    return {
      items,
      total: group.length,
      nextCursor: start + limit < group.length ? items.at(-1)?.id : null,
      movableToRootItemIds: groupId && items.some((item) => item.id === movableId) ? [movableId] : []
    }
  })
  request.mockImplementation(async (_command, { itemId }) => {
    const index = rows.findIndex((row) => row.id === itemId)
    rows[index] = { ...rows[index], groupId: null }
  })

  const { result, rerender } = renderHook(
    (groupId: string | null) => ({
      ...useKnowledgeItems('base-1', groupId),
      ...useMoveKnowledgeItemToRoot('base-1')
    }),
    { wrapper: createSWRTestWrapper().Wrapper, initialProps: null as string | null }
  )
  const loadBothPages = async () => {
    await waitFor(() => expect(result.current.items).toHaveLength(50))
    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.items).toHaveLength(52))
    expect(result.current.total).toBe(52)
  }
  const listState = () => ({
    total: result.current.total,
    loaded: result.current.items.length,
    containsMovedItem: result.current.items.some((item) => item.id === movableId),
    movable: result.current.movableToRootItemIds.has(movableId)
  })

  await loadBothPages()
  expect(listState().containsMovedItem).toBe(false)
  rerender('dir-1')
  await loadBothPages()
  expect(result.current.movableToRootItemIds.has(movableId)).toBe(true)
  const item = result.current.items[50]
  expect(item.id).toBe(movableId)
  await act(async () => result.current.moveItemToRoot(item))
  await waitFor(() => expect(result.current.total).toBe(51))
  const directory = listState()

  rerender(null)
  await waitFor(() => expect(result.current.total).toBe(53))
  expect({ directory, root: listState() }).toEqual({
    directory: { total: 51, loaded: 51, containsMovedItem: false, movable: false },
    root: { total: 53, loaded: 53, containsMovedItem: true, movable: false }
  })
})
