import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const assistantCatalogMocks = vi.hoisted(() => ({
  language: 'en-US',
  read: vi.fn(),
  resourcesPath: '/resources'
}))

vi.mock('@data/hooks/useCache', () => ({
  useCache: () => [assistantCatalogMocks.resourcesPath]
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: assistantCatalogMocks.language },
    t: (key: string) => key
  })
}))

import {
  ASSISTANT_CATALOG_MY_TAB,
  filterAssistantCatalogPresets,
  toCreateAssistantDtoFromCatalogPreset,
  useAssistantCatalogPresets
} from '../useAssistantCatalogPresets'

function createSwrWrapper() {
  const cache = new Map()
  return function SwrWrapper({ children }: PropsWithChildren) {
    return createElement(SWRConfig, { value: { provider: () => cache, dedupingInterval: 0 } }, children)
  }
}

describe('assistant catalog presets', () => {
  beforeEach(() => {
    assistantCatalogMocks.language = 'en-US'
    assistantCatalogMocks.read.mockReset()
    assistantCatalogMocks.read.mockResolvedValue('[]')
    Object.assign(window, {
      api: {
        ...window.api,
        ipcApi: {
          ...window.api.ipcApi,
          request: async (route: string, input: { path: string }) => {
            if (route !== 'file.read_text') throw new Error(`Unexpected request: ${route}`)
            return { ok: true, data: await assistantCatalogMocks.read(input.path) }
          }
        }
      }
    })
  })

  it('loads every local assistant catalog preset for picker reuse', async () => {
    assistantCatalogMocks.read.mockResolvedValue(
      JSON.stringify([
        { id: 'preset-product', name: 'Product Manager', group: ['Career'] },
        { id: 'invalid-missing-name' },
        { id: 'preset-business', name: 'Business Helper', group: ['Business'] }
      ])
    )

    const { result } = renderHook(() => useAssistantCatalogPresets(), { wrapper: createSwrWrapper() })

    await waitFor(() => expect(result.current.presets).toHaveLength(2))
    expect(assistantCatalogMocks.read).toHaveBeenCalledWith('/resources/data/agents-en.json')
    expect(result.current.presets.map((preset) => preset.id)).toEqual(['preset-product', 'preset-business'])
    expect(result.current.isLoading).toBe(false)
    expect(result.current.isLoaded).toBe(true)
  })

  it('reads again after a failed open and caches the recovered presets', async () => {
    const preset = { id: 'writer', name: 'Writer', group: ['Featured'] }
    assistantCatalogMocks.read
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(JSON.stringify([preset]))
    const { result, rerender } = renderHook((enabled) => useAssistantCatalogPresets({ enabled }), {
      initialProps: false,
      wrapper: createSwrWrapper()
    })

    rerender(true)
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error))
    expect(result.current.presets).toEqual([])
    rerender(false)
    rerender(true)
    await waitFor(() => expect(assistantCatalogMocks.read).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.presets).toMatchObject([preset]))
    expect(result.current.error).toBeNull()

    rerender(false)
    rerender(true)
    expect(result.current.presets).toMatchObject([preset])
    expect(assistantCatalogMocks.read).toHaveBeenCalledTimes(2)
  })

  it('does not load assistant presets while disabled', () => {
    const { result } = renderHook(() => useAssistantCatalogPresets({ enabled: false }), { wrapper: createSwrWrapper() })

    expect(assistantCatalogMocks.read).not.toHaveBeenCalled()
    expect(result.current).toEqual({
      error: null,
      retry: expect.any(Function),
      isLoading: false,
      isLoaded: false,
      presets: []
    })
  })

  it('filters only the active system group by name or description', () => {
    const presets = filterAssistantCatalogPresets(
      [
        { id: 'preset-product', name: 'Product Manager', description: 'Plan requirements', group: ['Career'] },
        { id: 'preset-marketing', name: 'Marketing Planner', description: 'Campaign ideas', group: ['Business'] },
        { id: 'preset-research', name: 'Research Writer', description: 'Long-form product analysis', group: ['Career'] }
      ],
      'Career',
      'product'
    )

    expect(presets.map((preset) => preset.name)).toEqual(['Product Manager', 'Research Writer'])
    expect(filterAssistantCatalogPresets(presets, ASSISTANT_CATALOG_MY_TAB, 'product')).toEqual([])
  })

  it('searches preset names by initials within the selected category without romanizing prompts', () => {
    const presets = [
      { id: 'name', name: '知识库助手', group: ['Career'] },
      { id: 'prompt', name: 'Other', prompt: '知识库助手', group: ['Career'] },
      { id: 'category', name: '知识库助手', group: ['Business'] }
    ]
    expect(filterAssistantCatalogPresets(presets, 'Career', 'ZSKZS').map((preset) => preset.id)).toEqual(['name'])
    expect(filterAssistantCatalogPresets(presets, 'Career', '知识').map((preset) => preset.id)).toEqual([
      'name',
      'prompt'
    ])
    expect(filterAssistantCatalogPresets(presets, 'Career', 'zk')).toEqual([])
  })

  it('builds a DataApi create payload from a catalog preset without legacy fields', () => {
    const dto = toCreateAssistantDtoFromCatalogPreset({
      id: '550e8400-e29b-41d4-a716-446655440000',
      name: ' Product Manager ',
      prompt: ' You are a product manager. ',
      description: ' Plan requirements ',
      emoji: ' PM ',
      group: ['Career'],
      defaultModel: {
        id: 'gpt-4o',
        provider: 'openai',
        name: 'GPT-4o',
        group: 'OpenAI'
      }
    })

    expect(dto).toEqual({
      name: 'Product Manager',
      prompt: 'You are a product manager.',
      description: 'Plan requirements',
      emoji: 'PM',
      modelId: 'openai::gpt-4o'
    })
  })
})
