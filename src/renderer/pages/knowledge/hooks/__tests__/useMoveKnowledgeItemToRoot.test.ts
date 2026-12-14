import { act, renderHook } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { useMoveKnowledgeItemToRoot } from '@renderer/hooks/useKnowledgeItems'
import { createNoteItem } from '@renderer/pages/knowledge/panels/dataSource/__tests__/testUtils'

const { request, invalidate } = vi.hoisted(() => ({ request: vi.fn(), invalidate: vi.fn() }))
vi.mock('@data/hooks/useDataApi', () => ({ useInvalidateCache: () => invalidate }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))

const item = createNoteItem({ id: 'note', content: 'body' })

beforeEach(() => {
  vi.clearAllMocks()
})

it.each([true, false])('refreshes both lists after a root move (success %s)', async (success) => {
  const failure = new Error('move failed')
  if (!success) request.mockRejectedValueOnce(failure)
  const { result } = renderHook(() => useMoveKnowledgeItemToRoot('base'))
  await act(async () => {
    const move = result.current.moveItemToRoot(item)
    if (success) await expect(move).resolves.toBeUndefined()
    else await expect(move).rejects.toBe(failure)
  })
  expect(request).toHaveBeenCalledWith('knowledge.move_item_to_root', { baseId: 'base', itemId: 'note' })
  expect(invalidate).toHaveBeenCalledWith(['/knowledge-bases/base/items', '/knowledge-bases'])
  expect(result.current.error).toBe(success ? undefined : failure)
  expect(result.current.isMoving).toBe(false)
})

it('rejects a missing base before IPC', async () => {
  const { result } = renderHook(() => useMoveKnowledgeItemToRoot(''))
  await expect(result.current.moveItemToRoot(item)).rejects.toThrow('Knowledge base id is required')
  expect(request).not.toHaveBeenCalled()
})
