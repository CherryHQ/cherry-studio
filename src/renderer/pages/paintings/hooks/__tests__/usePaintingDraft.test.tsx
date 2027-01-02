import { Blob as NodeBlob } from 'node:buffer'

import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, render, renderHook, screen } from '@testing-library/react'
import { Activity, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { TabIdContext } from '@renderer/hooks/tab'
import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import { usePaintingDraft } from '../usePaintingDraft'

const paintingTab = { id: 'tab-1', type: 'route' as const, url: '/app/paintings', title: '' }

function captureSharedCache(): Array<[string, unknown]> {
  return [...MockCacheUtils.getCurrentState().sharedCache].map(([key, entry]) => [key, entry.value])
}

function replaySharedCache(entries: Array<[string, unknown]>) {
  act(() => {
    for (const [key, value] of entries) {
      cacheService.setShared(key as never, value as never)
    }
  })
}

function ActivityDraft({ hidden }: { hidden: boolean }) {
  return (
    <TabIdContext value="tab-1">
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        <ActivityDraftInner />
      </Activity>
    </TabIdContext>
  )
}

function ActivityDraftInner() {
  const { currentPainting, restoredAttachments } = usePaintingDraft({
    providerId: 'openai',
    modelId: 'gpt-image-1'
  })
  return (
    <>
      <output aria-label="activity-prompt">{currentPainting.prompt}</output>
      <output aria-label="activity-attachments">{restoredAttachments?.length ?? 0}</output>
    </>
  )
}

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
        act(() => {
          first.result.current.setCurrentPainting({ ...sent, id: 'record', persistedAt: '2026-01-01T00:00:00.000Z' })
        })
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
    act(() => {
      first.result.current.setCurrentPainting({ ...sent, id: 'record', persistedAt: '2026-01-01T00:00:00.000Z' })
    })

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

  it('drops an in-flight transferred draft in another window after the source record arrives post-unmount', async () => {
    vi.stubGlobal('Blob', NodeBlob)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const attachments: ComposerAttachment[] = [
      {
        fileTokenSourceId: 'local-ref',
        path: '/tmp/ref.png' as AbsoluteFilePath,
        name: 'ref.png',
        origin_name: 'ref.png',
        ext: '.png',
        size: 10,
        type: FILE_TYPE.IMAGE
      },
      {
        fileTokenSourceId: 'blob-ref',
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
        name: 'blob.png',
        origin_name: 'blob.png',
        ext: '.png',
        size: 3,
        type: FILE_TYPE.IMAGE
      }
    ]
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Dusk over harbor' }))
      first.result.current.setAttachments(attachments)
    })
    const sent = first.result.current.currentPainting
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)
    first.unmount()

    act(() => {
      first.result.current.setCurrentPainting({
        ...sent,
        id: 'record',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const sharedEntries = captureSharedCache()
    expect(JSON.stringify(sharedEntries)).not.toContain('Dusk over harbor')

    MockCacheUtils.setInitialState({ memory: [], shared: sharedEntries })
    paintingDraftTransferService.restore(transfer)
    const destination = visit()
    expect(destination.result.current.currentPainting.prompt).toBe('')
    expect(destination.result.current.restoredAttachments).toBeUndefined()
  })

  it('handles the in-mount race where the generation record arrives between snapshot and unmount', async () => {
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Race prompt' }))
      first.result.current.setAttachments([
        {
          fileTokenSourceId: 'local-ref',
          path: '/tmp/race.png' as AbsoluteFilePath,
          name: 'race.png',
          origin_name: 'race.png',
          ext: '.png',
          size: 5,
          type: FILE_TYPE.IMAGE
        }
      ])
    })
    const sent = first.result.current.currentPainting
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)

    act(() => {
      first.result.current.setCurrentPainting({
        ...sent,
        id: 'record',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    expect(first.result.current.currentPainting.id).toBe('record')
    expect(first.result.current.currentPainting.persistedAt).toBe('2026-01-01T00:00:00.000Z')
    first.unmount()

    const sharedEntries = captureSharedCache()
    MockCacheUtils.setInitialState({ memory: [], shared: sharedEntries })
    paintingDraftTransferService.restore(transfer)
    const destination = visit()
    expect(destination.result.current.currentPainting.prompt).toBe('')
    expect(destination.result.current.restoredAttachments).toBeUndefined()
  })

  it('clears a mounted unedited destination draft immediately when the sent marker arrives', async () => {
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'In-flight prompt' }))
      first.result.current.setAttachments([
        {
          fileTokenSourceId: 'local-ref',
          path: '/tmp/ref.png' as AbsoluteFilePath,
          name: 'ref.png',
          origin_name: 'ref.png',
          ext: '.png',
          size: 5,
          type: FILE_TYPE.IMAGE
        }
      ])
    })
    const sent = first.result.current.currentPainting
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)
    first.unmount()

    act(() => {
      first.result.current.setCurrentPainting({
        ...sent,
        id: 'record',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const sharedEntries = captureSharedCache()

    MockCacheUtils.setInitialState({ memory: [], shared: [] })
    paintingDraftTransferService.restore(transfer)
    const dest = visit()
    expect(dest.result.current.currentPainting.prompt).toBe('In-flight prompt')
    expect(dest.result.current.restoredAttachments).toHaveLength(1)

    replaySharedCache(sharedEntries)
    expect(dest.result.current.currentPainting.prompt).toBe('')
    expect(dest.result.current.restoredAttachments).toBeUndefined()
  })

  it('preserves a destination draft edited before the sent marker arrives', async () => {
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'In-flight prompt' }))
    })
    const sent = first.result.current.currentPainting
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)
    first.unmount()

    act(() => {
      first.result.current.setCurrentPainting({
        ...sent,
        id: 'record',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const sharedEntries = captureSharedCache()

    MockCacheUtils.setInitialState({ memory: [], shared: [] })
    paintingDraftTransferService.restore(transfer)
    const dest = visit()
    act(() => {
      dest.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Edited in new window' }))
    })

    replaySharedCache(sharedEntries)
    expect(dest.result.current.currentPainting.prompt).toBe('Edited in new window')
    dest.unmount()
    expect(visit().result.current.currentPainting.prompt).toBe('Edited in new window')
  })

  it('clears a hidden Activity draft when it becomes visible after the sent marker arrives', async () => {
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Hidden activity prompt' }))
      first.result.current.setAttachments([
        {
          fileTokenSourceId: 'local-ref',
          path: '/tmp/activity.png' as AbsoluteFilePath,
          name: 'activity.png',
          origin_name: 'activity.png',
          ext: '.png',
          size: 5,
          type: FILE_TYPE.IMAGE
        }
      ])
    })
    const sent = first.result.current.currentPainting
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)
    first.unmount()

    act(() => {
      first.result.current.setCurrentPainting({
        ...sent,
        id: 'record',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const sharedEntries = captureSharedCache()

    MockCacheUtils.setInitialState({ memory: [], shared: [] })
    paintingDraftTransferService.restore(transfer)
    const view = render(<ActivityDraft hidden={false} />)
    expect(screen.getByLabelText('activity-prompt')).toHaveTextContent('Hidden activity prompt')
    expect(screen.getByLabelText('activity-attachments')).toHaveTextContent('1')

    view.rerender(<ActivityDraft hidden={true} />)
    replaySharedCache(sharedEntries)
    view.rerender(<ActivityDraft hidden={false} />)

    expect(screen.getByLabelText('activity-prompt')).toBeEmptyDOMElement()
    expect(screen.getByLabelText('activity-attachments')).toHaveTextContent('0')
  })

  it('keeps a transferred draft when no generation record is created', async () => {
    const first = visit()
    act(() => {
      first.result.current.setCurrentPainting((current) => ({ ...current, prompt: 'Still unsent' }))
      first.result.current.setAttachments([
        {
          fileTokenSourceId: 'local-ref',
          path: '/tmp/unsent.png' as AbsoluteFilePath,
          name: 'unsent.png',
          origin_name: 'unsent.png',
          ext: '.png',
          size: 5,
          type: FILE_TYPE.IMAGE
        }
      ])
    })
    const transfer = await paintingDraftTransferService.snapshot(paintingTab)
    first.unmount()
    const sharedEntries = captureSharedCache()

    MockCacheUtils.setInitialState({ memory: [], shared: sharedEntries })
    paintingDraftTransferService.restore(transfer)
    const dest = visit()
    expect(dest.result.current.currentPainting.prompt).toBe('Still unsent')
    expect(dest.result.current.restoredAttachments).toHaveLength(1)
    dest.unmount()

    const revisited = visit()
    expect(revisited.result.current.currentPainting.prompt).toBe('Still unsent')
    expect(revisited.result.current.restoredAttachments).toHaveLength(1)
  })
})
