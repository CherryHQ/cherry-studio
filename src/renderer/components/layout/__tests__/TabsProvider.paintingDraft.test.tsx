import { Blob as NodeBlob } from 'node:buffer'

import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { type Dispatch, type SetStateAction, useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { TabIdContext, useTabs, type TabsContextValue } from '@renderer/hooks/tab'
import { usePaintingDraft } from '@renderer/pages/paintings/hooks/usePaintingDraft'
import type { PaintingData } from '@renderer/pages/paintings/model/types/paintingData'
import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { SubWindowAppShell } from '@renderer/windows/subWindow/SubWindowAppShell'
import type { Tab } from '@shared/data/cache/cacheValueTypes'
import { tabRequestSchemas } from '@shared/ipc/schemas/tab'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import { TabsProvider } from '../TabsProvider'

const ipc = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipc.request }, useIpcOn: vi.fn() }))
vi.mock('@renderer/components/AgentBrowserRuntimeHost', () => ({ AgentBrowserRuntimeHost: () => null }))
vi.mock('@renderer/components/MiniApp/MiniAppTabsPool', () => ({ default: () => null }))
vi.mock('@renderer/components/layout/TabRouter', () => ({
  TabRouter: ({ tab }: { tab: Tab }) => <DetachedDraft tabId={tab.id} />
}))

const paintingTab: Tab = { id: 'painting-tab', type: 'route', url: '/app/paintings', title: 'Drawing' }
const otherTab: Tab = { ...paintingTab, id: 'other-painting-tab' }
let tabs: TabsContextValue
let attachmentBlob: Blob
const draftControllers = new Map<
  string,
  { currentPainting: PaintingData; setCurrentPainting: Dispatch<SetStateAction<PaintingData>> }
>()

function AttachmentsTray({
  tabId,
  initialAttachments,
  onChange
}: {
  tabId: string
  initialAttachments?: ComposerAttachment[]
  onChange: (attachments: ComposerAttachment[]) => void
}) {
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() => initialAttachments ?? [])
  const update = (next: ComposerAttachment[]) => {
    setAttachments(next)
    onChange(next)
  }
  return (
    <>
      <output aria-label={`Attachments ${tabId}`}>{attachments.length}</output>
      <button
        type="button"
        onClick={() =>
          update([
            {
              fileTokenSourceId: 'reference-image',
              blob: attachmentBlob,
              name: 'reference.png',
              origin_name: 'reference.png',
              ext: '.png',
              size: 3,
              type: FILE_TYPE.IMAGE
            }
          ])
        }>
        Attach reference image {tabId}
      </button>
      <button
        type="button"
        onClick={() =>
          update([
            {
              fileTokenSourceId: 'local-reference-image',
              path: '/tmp/reference.png' as AbsoluteFilePath,
              name: 'reference.png',
              origin_name: 'reference.png',
              ext: '.png',
              size: 10,
              type: FILE_TYPE.IMAGE
            }
          ])
        }>
        Attach local reference image {tabId}
      </button>
    </>
  )
}

function Draft({ tabId }: { tabId: string }) {
  const { currentPainting, setCurrentPainting, restoredAttachments, setAttachments } = usePaintingDraft({
    providerId: 'openai',
    modelId: 'image-model'
  })
  useEffect(() => {
    draftControllers.set(tabId, { currentPainting, setCurrentPainting })
  }, [tabId, currentPainting, setCurrentPainting])
  return (
    <>
      <AttachmentsTray
        key={currentPainting.id}
        tabId={tabId}
        initialAttachments={restoredAttachments}
        onChange={setAttachments}
      />
      <textarea
        aria-label={`Prompt ${tabId}`}
        value={currentPainting.prompt}
        onChange={(event) => setCurrentPainting((current) => ({ ...current, prompt: event.target.value }))}
      />
    </>
  )
}

function DetachedDraft({ tabId }: { tabId: string }) {
  const [visible, setVisible] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setVisible((value) => !value)}>
        Switch page
      </button>
      {visible && (
        <TabIdContext value={tabId}>
          <Draft tabId={tabId} />
        </TabIdContext>
      )}
    </>
  )
}

function CaptureTabs() {
  tabs = useTabs()
  return null
}

function WindowContents() {
  tabs = useTabs()
  const [visible, setVisible] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setVisible((value) => !value)}>
        Switch page
      </button>
      <button type="button" onClick={() => tabs.detachTab(paintingTab.id)}>
        Open in New Window
      </button>
      {visible &&
        tabs.tabs
          .filter((tab) => tab.url === '/app/paintings')
          .map((tab) => (
            <TabIdContext key={tab.id} value={tab.id}>
              <Draft tabId={tab.id} />
            </TabIdContext>
          ))}
    </>
  )
}

function mountWindow(detached = false) {
  return render(
    <TabsProvider initialDefaultTab={null} includePinnedTabs={false}>
      <CaptureTabs />
      {detached ? <SubWindowAppShell /> : <WindowContents />}
    </TabsProvider>
  )
}

function saveWindowCache() {
  const state = MockCacheUtils.getCurrentState()
  return {
    memory: [...state.memoryCache].map(([key, entry]) => [key, entry.value] as [string, unknown]),
    persist: [...state.persistCache]
  }
}

function saveSharedCache(): Array<[string, unknown]> {
  const state = MockCacheUtils.getCurrentState()
  return [...state.sharedCache].map(([key, entry]) => [key, entry.value])
}

function replaySharedCache(entries: Array<[string, unknown]>) {
  act(() => {
    for (const [key, value] of entries) {
      cacheService.setShared(key as never, value as never)
    }
  })
}

const prompt = () => screen.getByRole('textbox', { name: `Prompt ${paintingTab.id}` })
const attachmentCount = () => screen.getByLabelText(`Attachments ${paintingTab.id}`)

async function switchAwayAndBack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Switch page' }))
  await user.click(screen.getByRole('button', { name: 'Switch page' }))
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  MockCacheUtils.resetMocks()
  draftControllers.clear()
  ipc.request.mockReset().mockResolvedValue(undefined)
})

describe('painting draft tab transfer', () => {
  it.each(['detach', 'return'])(
    'keeps the source tab open when an image cannot be serialized for %s',
    async (direction) => {
      vi.stubGlobal('Blob', NodeBlob)
      onTestFinished(() => {
        vi.unstubAllGlobals()
      })
      attachmentBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
      const read = vi
        .spyOn(attachmentBlob, 'arrayBuffer')
        .mockRejectedValueOnce(new Error('Unreadable reference image'))
      onTestFinished(() => read.mockRestore())
      const user = userEvent.setup()
      if (direction === 'return') {
        ipc.request.mockImplementation(async (route) =>
          route === 'window.get_init_data' ? { ...paintingTab, tabId: paintingTab.id } : undefined
        )
      }
      mountWindow(direction === 'return')
      if (direction === 'detach') act(() => tabs.attachTab(paintingTab))
      await screen.findByRole('textbox', { name: `Prompt ${paintingTab.id}` })
      await user.type(prompt(), 'Keep this draft')
      await user.click(screen.getByRole('button', { name: `Attach reference image ${paintingTab.id}` }))

      await user.click(
        screen.getByRole('button', { name: direction === 'detach' ? 'Open in New Window' : 'Back to Main Window' })
      )

      expect(prompt()).toHaveValue('Keep this draft')
      expect(ipc.request).not.toHaveBeenCalledWith('tab.detach', expect.anything())
      expect(ipc.request).not.toHaveBeenCalledWith('tab.attach', expect.anything())
    }
  )

  it.each([
    ['A lighthouse at dusk', 'A lighthouse after rain'],
    ['Paper cranes above a lake', 'Paper cranes beneath the moon'],
    ['A sky full of stars', '']
  ])('carries "%s" to a new window and brings its latest edit back', async (original, edited) => {
    const user = userEvent.setup()
    const main = mountWindow()
    act(() => {
      tabs.attachTab(paintingTab)
      tabs.attachTab(otherTab)
      tabs.setActiveTab(paintingTab.id)
    })
    await user.type(prompt(), original)
    await user.type(screen.getByRole('textbox', { name: `Prompt ${otherTab.id}` }), 'Independent draft')
    await switchAwayAndBack(user)
    expect(prompt()).toHaveValue(original)
    await user.type(prompt(), ', revised before detaching')
    const carried = `${original}, revised before detaching`

    await user.click(screen.getByRole('button', { name: 'Open in New Window' }))
    const detachedPayload = ipc.request.mock.calls.find(([route]) => route === 'tab.detach')?.[1]
    // oxlint-disable-next-line no-restricted-globals -- Model Electron's structured-clone window handoff.
    const received = tabRequestSchemas['tab.detach'].input.parse(structuredClone(detachedPayload))
    main.unmount()
    const mainCache = saveWindowCache()

    // Each renderer has its own memory cache; no source-window entries are available here.
    MockCacheUtils.resetMocks()
    ipc.request.mockImplementation(async (route) =>
      route === 'window.get_init_data' ? { ...received, tabId: received.id } : undefined
    )
    const child = mountWindow(true)
    await screen.findByRole('textbox', { name: `Prompt ${paintingTab.id}` })
    expect.soft(ipc.request).toHaveBeenCalledWith('tab.ack_transfer', { tabId: paintingTab.id })
    expect.soft(prompt()).toHaveValue(carried)
    await user.clear(prompt())
    await user.type(prompt(), 'Temporary child edit')
    await switchAwayAndBack(user)
    expect(prompt()).toHaveValue('Temporary child edit')
    await user.clear(prompt())
    if (edited) await user.type(prompt(), edited)

    await user.click(screen.getByRole('button', { name: 'Back to Main Window' }))
    const attachedPayload = ipc.request.mock.calls.find(([route]) => route === 'tab.attach')?.[1]
    // oxlint-disable-next-line no-restricted-globals -- Model Electron's structured-clone window handoff.
    const returned = tabRequestSchemas['tab.attach'].input.parse(structuredClone(attachedPayload))
    child.unmount()

    MockCacheUtils.setInitialState(mainCache)
    mountWindow()
    act(() => {
      tabs.attachTab(returned)
      tabs.attachTab(otherTab)
    })
    expect(prompt()).toHaveValue(edited)
    expect(tabs.tabs.find((tab) => tab.id === paintingTab.id)).not.toHaveProperty('paintingDraft')
    expect(screen.getByRole('textbox', { name: `Prompt ${otherTab.id}` })).toHaveValue('Independent draft')
    await switchAwayAndBack(user)
    expect(prompt()).toHaveValue(edited)
  })

  it('does not revive an in-flight submitted draft in the detached window or after returning to main', async () => {
    const user = userEvent.setup()
    const main = mountWindow()
    act(() => {
      tabs.attachTab(paintingTab)
      tabs.attachTab(otherTab)
      tabs.setActiveTab(paintingTab.id)
    })
    await user.type(prompt(), 'Secret in-flight prompt')
    await user.click(screen.getByRole('button', { name: `Attach local reference image ${paintingTab.id}` }))
    await user.type(screen.getByRole('textbox', { name: `Prompt ${otherTab.id}` }), 'Independent draft')
    const sourceController = draftControllers.get(paintingTab.id)!
    expect(attachmentCount()).toHaveTextContent('1')

    await user.click(screen.getByRole('button', { name: 'Open in New Window' }))
    const detachedPayload = ipc.request.mock.calls.find(([route]) => route === 'tab.detach')?.[1]
    // oxlint-disable-next-line no-restricted-globals -- Model Electron's structured-clone window handoff.
    const received = tabRequestSchemas['tab.detach'].input.parse(structuredClone(detachedPayload))
    main.unmount()

    // Simulate source import + createPainting finishing after detach/unmount.
    act(() => {
      sourceController.setCurrentPainting({
        ...sourceController.currentPainting,
        id: 'record-1',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const mainCache = saveWindowCache()
    const sharedEntries = saveSharedCache()
    expect(JSON.stringify(sharedEntries)).not.toContain('Secret in-flight prompt')

    // Child window cold-starts before SharedCache sync arrives from main.
    MockCacheUtils.setInitialState({ memory: [], shared: [] })
    ipc.request.mockImplementation(async (route) =>
      route === 'window.get_init_data' ? { ...received, tabId: received.id } : undefined
    )
    const child = mountWindow(true)
    await screen.findByRole('textbox', { name: `Prompt ${paintingTab.id}` })
    expect(prompt()).toHaveValue('Secret in-flight prompt')
    expect(attachmentCount()).toHaveTextContent('1')

    // SharedCache sent marker arrives while the child page is mounted.
    replaySharedCache(sharedEntries)
    expect(prompt()).toHaveValue('')
    expect(attachmentCount()).toHaveTextContent('0')

    await switchAwayAndBack(user)
    expect(prompt()).toHaveValue('')
    expect(attachmentCount()).toHaveTextContent('0')

    await user.click(screen.getByRole('button', { name: 'Back to Main Window' }))
    const attachedPayload = ipc.request.mock.calls.find(([route]) => route === 'tab.attach')?.[1]
    // oxlint-disable-next-line no-restricted-globals -- Model Electron's structured-clone window handoff.
    const returned = tabRequestSchemas['tab.attach'].input.parse(structuredClone(attachedPayload))
    child.unmount()

    MockCacheUtils.setInitialState({ ...mainCache, shared: sharedEntries })
    mountWindow()
    act(() => {
      tabs.attachTab(returned)
      tabs.attachTab(otherTab)
    })
    expect(prompt()).toHaveValue('')
    expect(attachmentCount()).toHaveTextContent('0')
    expect(tabs.tabs.find((tab) => tab.id === paintingTab.id)).not.toHaveProperty('paintingDraft')
    expect(screen.getByRole('textbox', { name: `Prompt ${otherTab.id}` })).toHaveValue('Independent draft')
    await switchAwayAndBack(user)
    expect(prompt()).toHaveValue('')
    expect(attachmentCount()).toHaveTextContent('0')
  })

  it('drops a sent draft even when the destination never mounts the painting page', async () => {
    const user = userEvent.setup()
    const main = mountWindow()
    act(() => {
      tabs.attachTab(paintingTab)
      tabs.setActiveTab(paintingTab.id)
    })
    await user.type(prompt(), 'Never mounted in child')
    await user.click(screen.getByRole('button', { name: `Attach local reference image ${paintingTab.id}` }))
    const sourceController = draftControllers.get(paintingTab.id)!

    await user.click(screen.getByRole('button', { name: 'Open in New Window' }))
    const detachedPayload = ipc.request.mock.calls.find(([route]) => route === 'tab.detach')?.[1]
    // oxlint-disable-next-line no-restricted-globals -- Model Electron's structured-clone window handoff.
    const received = tabRequestSchemas['tab.detach'].input.parse(structuredClone(detachedPayload))
    main.unmount()

    act(() => {
      sourceController.setCurrentPainting({
        ...sourceController.currentPainting,
        id: 'record-2',
        persistedAt: '2026-01-01T00:00:00.000Z',
        generationStatus: 'running'
      })
    })
    const sharedEntries = saveSharedCache()

    // Destination restores before SharedCache sync, never mounts PaintingPage, then receives sent marker.
    MockCacheUtils.setInitialState({ memory: [], shared: [] })
    paintingDraftTransferService.restore({ ...paintingTab, paintingDraft: received.paintingDraft })
    replaySharedCache(sharedEntries)
    const returned = await paintingDraftTransferService.snapshot(paintingTab)
    expect(returned.paintingDraft).toBeNull()

    // A stale transfer arriving in a window that already has the sent marker must clear cache, not restore.
    MockCacheUtils.setInitialState({ memory: [], shared: sharedEntries })
    paintingDraftTransferService.restore({ ...paintingTab, paintingDraft: received.paintingDraft })
    mountWindow()
    act(() => {
      tabs.attachTab(paintingTab)
    })
    expect(prompt()).toHaveValue('')
    expect(attachmentCount()).toHaveTextContent('0')
  })
})
