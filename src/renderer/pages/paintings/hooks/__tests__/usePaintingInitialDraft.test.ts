import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'

import type { PaintingData } from '../../model/types/paintingData'
import {
  PAINTING_MODEL_PARAMS_CACHE_KEY,
  writePersistedPaintingParams
} from '../../model/utils/persistedPaintingParams'
import { usePaintingInitialDraft } from '../usePaintingInitialDraft'

function makeDraft(providerId: string): PaintingData {
  return { id: `draft-${providerId}`, providerId, mode: 'generate', prompt: '', files: [], params: {} }
}

type Props = Parameters<typeof usePaintingInitialDraft>[0]

describe('usePaintingInitialDraft', () => {
  beforeEach(() => {
    cacheService.setPersist(PAINTING_MODEL_PARAMS_CACHE_KEY, {})
  })

  it('re-seeds the untouched draft on the resolved provider once options resolve (fresh user)', () => {
    const draft = makeDraft('zhipu')
    const setCurrentPainting = vi.fn()
    const { rerender } = renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'zhipu' },
        setCurrentPainting
      }
    })

    // Provider still matches the draft → nothing to do.
    expect(setCurrentPainting).not.toHaveBeenCalled()

    // Options resolve to a different default provider.
    rerender({
      currentPainting: draft,
      draftDefaults: { providerId: 'openai' },
      setCurrentPainting
    })

    expect(setCurrentPainting).toHaveBeenCalledTimes(1)
    const reseeded = setCurrentPainting.mock.calls[0][0]
    expect(reseeded.providerId).toBe('openai')
    expect(reseeded).not.toBe(draft)
  })

  it('re-seeds immediately when the resolved provider differs on mount', () => {
    const draft = makeDraft('zhipu')
    const setCurrentPainting = vi.fn()
    renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'openai' },
        setCurrentPainting
      }
    })

    expect(setCurrentPainting).toHaveBeenCalledTimes(1)
    expect(setCurrentPainting.mock.calls[0][0].providerId).toBe('openai')
    expect(setCurrentPainting.mock.calls[0][0]).not.toBe(draft)
  })

  it('re-seeds the untouched bootstrap draft when its configured model resolves', () => {
    const draft = makeDraft('openai')
    const setCurrentPainting = vi.fn()
    const { rerender } = renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'openai' },
        setCurrentPainting
      }
    })

    rerender({
      currentPainting: draft,
      draftDefaults: { providerId: 'openai', modelId: 'dall-e-3' },
      setCurrentPainting
    })

    expect(setCurrentPainting).toHaveBeenCalledTimes(1)
    expect(setCurrentPainting.mock.calls[0][0]).toMatchObject({ providerId: 'openai', model: 'dall-e-3' })
  })

  it('does not replace an edited unsaved draft when the provider resolves', () => {
    const draft = makeDraft('zhipu')
    const editedDraft = { ...draft, prompt: 'edited prompt' }
    const setCurrentPainting = vi.fn()
    const { rerender } = renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'zhipu' },
        setCurrentPainting
      }
    })

    rerender({
      currentPainting: editedDraft,
      draftDefaults: { providerId: 'openai' },
      setCurrentPainting
    })

    expect(setCurrentPainting).not.toHaveBeenCalled()
  })

  it('does not replace a user-created blank draft when the provider resolves', () => {
    const initialDraft = makeDraft('zhipu')
    const userCreatedDraft = { ...makeDraft('zhipu'), id: 'user-created-draft' }
    const setCurrentPainting = vi.fn()
    const { rerender } = renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: initialDraft,
        draftDefaults: { providerId: 'zhipu' },
        setCurrentPainting
      }
    })

    rerender({
      currentPainting: userCreatedDraft,
      draftDefaults: { providerId: 'openai' },
      setCurrentPainting
    })

    expect(setCurrentPainting).not.toHaveBeenCalled()
  })

  it('does not re-seed an explicit new blank draft', () => {
    const draft = makeDraft('zhipu')
    const newDraft = makeDraft('openai')
    const setCurrentPainting = vi.fn()
    const { rerender } = renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'zhipu' },
        setCurrentPainting
      }
    })

    rerender({
      currentPainting: newDraft,
      draftDefaults: { providerId: 'gemini' },
      setCurrentPainting
    })

    expect(setCurrentPainting).not.toHaveBeenCalled()
  })

  it('hydrates persisted params when draft defaults resolve to the configured model', () => {
    writePersistedPaintingParams('openai', 'gpt-image-2.6-flare', { quality: 'low', size: '1536x1024' })
    const draft = makeDraft('zhipu')
    const setCurrentPainting = vi.fn()
    renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'openai', modelId: 'gpt-image-2.6-flare' },
        setCurrentPainting
      }
    })

    expect(setCurrentPainting).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        model: 'gpt-image-2.6-flare',
        params: { quality: 'low', size: '1536x1024' }
      })
    )
  })

  it('still re-seeds when params were auto-hydrated on the placeholder provider before defaults resolved', () => {
    writePersistedPaintingParams('openai', 'gpt-image-2.6-flare', { quality: 'low' })
    const draft = { ...makeDraft('zhipu'), params: { quality: 'high' } }
    const setCurrentPainting = vi.fn()
    renderHook<void, Props>((props) => usePaintingInitialDraft(props), {
      initialProps: {
        currentPainting: draft,
        draftDefaults: { providerId: 'openai', modelId: 'gpt-image-2.6-flare' },
        setCurrentPainting,
        isParamsAutoHydrated: true
      }
    })

    expect(setCurrentPainting).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        model: 'gpt-image-2.6-flare',
        params: { quality: 'low' }
      })
    )
  })
})
