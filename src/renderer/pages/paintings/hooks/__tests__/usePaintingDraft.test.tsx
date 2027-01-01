import { Blob as NodeBlob } from 'node:buffer'

import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { TabIdContext } from '@renderer/hooks/tab'
import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import { FILE_TYPE } from '@shared/types/file'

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

  it('does not transfer a restored draft after its earlier submission gets a record', async () => {
    const first = visit()
    act(() => first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
    const sent = first.result.current.currentPainting
    first.unmount()
    visit()
    first.result.current.setCurrentPainting({ ...sent, id: 'record', persistedAt: '2026-01-01T00:00:00.000Z' })

    expect(
      (await paintingDraftTransferService.snapshot({ id: 'tab-1', type: 'route', url: '/app/paintings', title: '' }))
        .paintingDraft
    ).toBeNull()
  })

  it('carries in-memory reference images as bytes and restores their contents', async () => {
    vi.stubGlobal('Blob', NodeBlob)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const page = visit()
    act(() => {
      page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' }))
      page.result.current.setAttachments([
        {
          fileTokenSourceId: 'reference-image',
          blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
          name: 'reference.png',
          origin_name: 'reference.png',
          ext: '.png',
          size: 3,
          type: FILE_TYPE.IMAGE
        }
      ])
    })

    const transfer = await paintingDraftTransferService.snapshot({
      id: 'tab-1',
      type: 'route',
      url: '/app/paintings',
      title: ''
    })
    expect(transfer.paintingDraft?.attachments[0]).not.toHaveProperty('blob')
    expect(transfer.paintingDraft?.attachments[0]).toMatchObject({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'image/png'
    })
    page.unmount()
    MockCacheUtils.resetMocks()
    paintingDraftTransferService.restore(transfer)
    const restored = visit().result.current.restoredAttachments?.[0]

    expect(restored?.blob?.type).toBe('image/png')
    expect(new Uint8Array(await restored!.blob!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('leaves the draft out of other tabs', () => {
    const page = visit()
    act(() => page.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk' })))
    page.unmount()

    expect(visit('openai', 'gpt-image-1', 'tab-2').result.current.currentPainting.prompt).toBe('')
  })
})
