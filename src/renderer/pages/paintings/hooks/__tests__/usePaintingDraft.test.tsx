import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'

import { TabIdContext } from '@renderer/hooks/tab'

import { usePaintingDraft } from '../usePaintingDraft'

const visit = (providerId = 'openai', modelId = 'gpt-image-1', tabId = 'tab-1') =>
  renderHook(() => usePaintingDraft({ providerId, modelId }), {
    wrapper: ({ children }: { children: ReactNode }) => <TabIdContext value={tabId}>{children}</TabIdContext>
  })

describe('usePaintingDraft', () => {
  beforeEach(() => MockCacheUtils.resetMocks())

  it('restores the model, parameters and mask chosen for the draft', () => {
    const page = visit()
    const choices = { providerId: 'gemini', model: 'nano', params: { size: '1:1' }, maskDataUrl: 'data:image/png,x' }
    act(() => page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk', ...choices })))
    const { id } = page.result.current.currentPainting
    page.unmount()

    expect(visit().result.current.currentPainting).toMatchObject({ id, prompt: 'Dusk', files: [], ...choices })
  })

  it('follows changed defaults when nothing was entered', () => {
    visit().unmount()

    expect(visit('gemini', 'nano').result.current.currentPainting).toMatchObject({
      providerId: 'gemini',
      model: 'nano',
      prompt: ''
    })
  })

  it('gives a prompt written without a model the model that became available', () => {
    const page = visit('zhipu', '')
    act(() => page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
    page.unmount()

    expect(visit().result.current.currentPainting).toMatchObject({
      providerId: 'openai',
      model: 'gpt-image-1',
      prompt: 'Dusk'
    })
  })

  it('does not bring back a draft whose generation started, even after the page was left', () => {
    const page = visit()
    act(() => page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
    const draft = page.result.current.currentPainting
    page.unmount()
    page.result.current.setCurrentPainting({ ...draft, id: 'record', persistedAt: '2026-01-01T00:00:00.000Z' })

    expect(visit().result.current.currentPainting.prompt).toBe('')
  })

  it.each([
    ['keeps', 'Dusk, but edited', 'Dusk, but edited', 'after the second visit'],
    ['still drops', 'Dusk', '', 'after the second visit'],
    ['keeps', 'Dusk, but edited', 'Dusk, but edited', 'during the second visit'],
    ['still drops', 'Dusk', '', 'during the second visit']
  ])(
    '%s a restored draft of "%s" (then "%s") when the earlier generation gets its record %s',
    (_, second, kept, arrives) => {
      const first = visit()
      act(() => first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
      const sent = first.result.current.currentPainting
      first.unmount()
      const next = visit()
      act(() => next.result.current.setCurrentPainting((current) => ({ ...current, prompt: second })))
      const recordArrives = () =>
        first.result.current.setCurrentPainting({ ...sent, id: 'record', persistedAt: '2026-01-01T00:00:00.000Z' })
      if (arrives === 'during the second visit') recordArrives()
      next.unmount()
      if (arrives === 'after the second visit') recordArrives()

      expect(visit().result.current.currentPainting.prompt).toBe(kept)
    }
  )

  it('leaves the draft out of other tabs', () => {
    const page = visit()
    act(() => page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
    page.unmount()

    expect(visit('openai', 'gpt-image-1', 'tab-2').result.current.currentPainting.prompt).toBe('')
  })
})
