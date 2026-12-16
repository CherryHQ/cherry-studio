import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import type { Model } from '@shared/data/types/model'

import { createSWRTestWrapper } from '../../data/hooks/__tests__/testUtils'
import { useModelById, useModelMutations } from '../useModel'

vi.unmock('@data/hooks/useDataApi')
afterEach(() => vi.restoreAllMocks())

it.each(['single', 'bulk'] as const)(
  'refreshes the open model after a %s reasoning configuration save',
  async (mode) => {
    let stored: Model = {
      id: 'relay::model',
      providerId: 'relay',
      name: 'Model',
      capabilities: ['reasoning'],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    vi.spyOn(dataApiService, 'get').mockImplementation(async () => stored)
    vi.spyOn(dataApiService, 'patch').mockImplementation(async () => {
      stored = { ...stored, reasoningOverrides: { model: { levels: ['low', 'high'] } } }
      return mode === 'single' ? stored : [stored]
    })
    const { Wrapper } = createSWRTestWrapper()
    const { result } = renderHook(() => ({ read: useModelById('relay::model'), write: useModelMutations() }), {
      wrapper: Wrapper
    })
    await waitFor(() => expect(result.current.read.model?.name).toBe('Model'))
    await act(async () => {
      const patch = { reasoningOverrides: { model: { levels: ['low', 'high'] as ('low' | 'high')[] } } }
      if (mode === 'single') await result.current.write.updateModel('relay', 'model', patch)
      else await result.current.write.updateModels([{ uniqueModelId: 'relay::model', patch }])
    })
    await waitFor(() => expect(result.current.read.model?.reasoningOverrides?.model?.levels).toEqual(['low', 'high']))
  }
)
