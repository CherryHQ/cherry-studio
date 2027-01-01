import { Blob as NodeBlob } from 'node:buffer'

import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useState } from 'react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { TabIdContext, useTabs, type TabsContextValue } from '@renderer/hooks/tab'
import { usePaintingDraft } from '@renderer/pages/paintings/hooks/usePaintingDraft'
import { SubWindowAppShell } from '@renderer/windows/subWindow/SubWindowAppShell'
import type { Tab } from '@shared/data/cache/cacheValueTypes'
import { tabRequestSchemas } from '@shared/ipc/schemas/tab'
import { FILE_TYPE } from '@shared/types/file'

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

function Draft({ tabId }: { tabId: string }) {
  const { currentPainting, setCurrentPainting, setAttachments } = usePaintingDraft({
    providerId: 'openai',
    modelId: 'image-model'
  })
  return (
    <>
      <button
        type="button"
        onClick={() =>
          setAttachments([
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

const prompt = () => screen.getByRole('textbox', { name: `Prompt ${paintingTab.id}` })

async function switchAwayAndBack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Switch page' }))
  await user.click(screen.getByRole('button', { name: 'Switch page' }))
}

beforeEach(async () => {
  await i18n.changeLanguage('en-US')
  MockCacheUtils.resetMocks()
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
})
