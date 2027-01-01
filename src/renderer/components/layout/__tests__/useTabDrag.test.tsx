import { Blob as NodeBlob } from 'node:buffer'

import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'

import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import { IpcChannel } from '@shared/IpcChannel'
import { FILE_TYPE } from '@shared/types/file'

import { useTabDrag } from '../useTabDrag'

const ipc = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: ipc.request } }))

const tab = { id: 'painting-tab', type: 'route' as const, url: '/app/paintings', title: 'Drawing' }

function DraggableTab() {
  const [open, setOpen] = useState(true)
  const drag = useTabDrag({
    pinnedTabs: [],
    normalTabs: open ? [tab] : [],
    canDetach: true,
    reorderTabs: () => {},
    closeTab: () => setOpen(false),
    setActiveTab: () => {}
  })
  return (
    <div ref={drag.tabBarRef}>
      <div ref={drag.tabListRef}>
        {open && (
          <button
            type="button"
            ref={(element) => {
              if (element) drag.tabRefs.current.set(tab.id, element)
            }}
            onPointerDown={(event) => drag.handlePointerDown(event, tab, 'normal')}>
            Drawing tab
          </button>
        )}
      </div>
    </div>
  )
}

function pointer(target: Element | Document, type: string, screenX: number, screenY: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: screenX, clientY: screenY, screenX, screenY })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  fireEvent(target, event)
}

it('waits for attachment reading and window creation before moving a released tab to its latest position', async () => {
  vi.stubGlobal('Blob', NodeBlob)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
  const read = Promise.withResolvers<ArrayBuffer>()
  const detach = Promise.withResolvers<void>()
  const readBlob = vi.spyOn(blob, 'arrayBuffer').mockReturnValue(read.promise)
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    right: 800,
    top: 0,
    bottom: 30,
    width: 800,
    height: 30,
    toJSON: () => ({})
  })
  onTestFinished(() => {
    readBlob.mockRestore()
    geometry.mockRestore()
  })
  const unregister = paintingDraftTransferService.register(tab.id, () => ({
    id: 'draft',
    mode: 'generate',
    prompt: 'Dusk',
    attachments: [
      {
        fileTokenSourceId: 'reference-image',
        blob,
        name: 'reference.png',
        origin_name: 'reference.png',
        ext: '.png',
        size: 3,
        type: FILE_TYPE.IMAGE
      }
    ]
  }))
  onTestFinished(unregister)
  ipc.request.mockReset().mockImplementation((route) => (route === 'tab.detach' ? detach.promise : Promise.resolve()))
  const send = vi.spyOn(window.electron.ipcRenderer, 'send').mockClear()
  onTestFinished(() => send.mockRestore())
  render(<DraggableTab />)
  const button = screen.getByRole('button', { name: 'Drawing tab' })
  Object.defineProperties(button, {
    setPointerCapture: { value: vi.fn() },
    releasePointerCapture: { value: vi.fn() }
  })

  pointer(button, 'pointerdown', 100, 10)
  pointer(document, 'pointermove', 700, 100)
  pointer(document, 'pointermove', 800, 150)
  pointer(document, 'pointerup', 900, 200)

  expect(send).not.toHaveBeenCalled()
  expect(ipc.request).not.toHaveBeenCalled()
  expect(button).toBeInTheDocument()
  await act(async () => read.resolve(new Uint8Array([1, 2, 3]).buffer))
  expect(ipc.request).toHaveBeenCalledWith('tab.detach', expect.objectContaining({ id: tab.id, x: 500, y: 180 }))
  expect(send).not.toHaveBeenCalled()
  expect(button).toBeInTheDocument()

  await act(async () => detach.resolve())

  expect(send).toHaveBeenCalledWith(IpcChannel.Tab_MoveWindow, { tabId: tab.id, x: 500, y: 180 })
  expect(ipc.request).toHaveBeenCalledWith('tab.drag_end')
  expect(screen.queryByRole('button', { name: 'Drawing tab' })).not.toBeInTheDocument()
})
