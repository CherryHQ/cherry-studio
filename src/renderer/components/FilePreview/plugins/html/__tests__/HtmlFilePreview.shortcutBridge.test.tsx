import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider, CommandFocusScope, CommandProvider } from '@renderer/components/command'
import { useCommandHandler } from '@renderer/hooks/command'
import type { AbsoluteFilePath } from '@shared/types/file'
import { FILE_PREVIEW_FRAME_NAME_PREFIX, type FilePreviewFrameKeydownPayload } from '@shared/utils/webviewKey'

import HtmlFilePreview from '../HtmlFilePreview'

const frameKeydown = 'file.preview_frame_keydown'

vi.mock('@renderer/utils/platform', () => ({ platform: 'win32' }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/components/FileEditor', () => ({ default: () => <textarea aria-label="HTML source" /> }))

function Attachment({ name, onClose }: { name: string; onClose: () => void }) {
  useCommandHandler('tab.close', onClose)
  return (
    <HtmlFilePreview
      filePath={`/tmp/${name}.html` as AbsoluteFilePath}
      fileName={`${name}.html`}
      metadata={{ size: 32, modifiedAt: 1 }}
      refreshKey={0}
      type="file"
    />
  )
}

function AttachmentTab({ name }: { name: string }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(true)
  if (!open) return null
  return (
    <CommandFocusScope rootRef={rootRef}>
      <div ref={rootRef}>
        <span>{name} file tab</span>
        <Attachment name={name} onClose={() => setOpen(false)} />
      </div>
    </CommandFocusScope>
  )
}

function Conversation({ owner, active, children }: { owner: boolean; active: boolean; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(true)
  useCommandHandler('tab.close', () => setOpen(false))
  return (
    <>
      {open && <span>Active conversation</span>}
      <span>Other conversation</span>
      <button type="button">Outside Files</button>
      <CommandFocusScope rootRef={rootRef} active={active} context={owner ? { 'preview.pane': true } : undefined}>
        <div ref={rootRef}>{children}</div>
      </CommandFocusScope>
    </>
  )
}

function renderAttachments({ owner = true, active = true } = {}) {
  return render(
    <CommandContextKeyProvider>
      <CommandProvider>
        <Conversation owner={owner} active={active}>
          <AttachmentTab name="First" />
          <AttachmentTab name="Second" />
        </Conversation>
      </CommandProvider>
    </CommandContextKeyProvider>
  )
}

async function getFrame(name: string): Promise<HTMLIFrameElement> {
  const frame = await screen.findByTitle(`${name}.html`)
  expect(frame).toBeInstanceOf(HTMLIFrameElement)
  return frame as HTMLIFrameElement
}

describe('restricted HTML preview shortcut bridge', () => {
  const transport = new EventTarget()
  const on = vi.fn((channel: string, callback: (payload: unknown) => void) => {
    const listener = (event: Event) => callback((event as CustomEvent<unknown>).detail)
    transport.addEventListener(channel, listener)
    return () => transport.removeEventListener(channel, listener)
  })

  function deliver(frameName: string) {
    const payload: FilePreviewFrameKeydownPayload = {
      frameName,
      key: 'w',
      code: 'KeyW',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false
    }
    act(() => {
      transport.dispatchEvent(new CustomEvent(frameKeydown, { detail: payload }))
    })
  }

  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    on.mockClear()
    vi.stubGlobal('api', {
      ...window.api,
      ipcApi: { ...window.api.ipcApi, on },
      fs: { readText: vi.fn().mockResolvedValue('<h1>Restricted HTML</h1>') }
    })
  })

  it('closes only the focused, named attachment through the typed IPC listener', async () => {
    renderAttachments()
    const first = await getFrame('First')
    const second = await getFrame('Second')
    expect(first.name.startsWith(FILE_PREVIEW_FRAME_NAME_PREFIX)).toBe(true)
    expect(second.name.startsWith(FILE_PREVIEW_FRAME_NAME_PREFIX)).toBe(true)
    expect(first.name).not.toBe(second.name)
    expect(first).toHaveAttribute('sandbox', '')
    expect(first.getAttribute('srcdoc')).toContain("default-src 'none'")

    first.focus()
    expect(document.activeElement).toBe(first)
    deliver(first.name)

    expect(screen.queryByText('First file tab')).not.toBeInTheDocument()
    expect(screen.getByText('Second file tab')).toBeInTheDocument()
    expect(screen.getByText('Active conversation')).toBeInTheDocument()
    expect(screen.getByText('Other conversation')).toBeInTheDocument()
  })

  it('drops mismatched names and late events after focus moves from A to B or outside Files', async () => {
    renderAttachments()
    const first = await getFrame('First')
    const second = await getFrame('Second')
    first.focus()
    deliver(`${first.name}:other`)
    second.focus()
    expect(document.activeElement).toBe(second)
    deliver(first.name)
    screen.getByRole('button', { name: 'Outside Files' }).focus()
    deliver(second.name)

    expect(screen.getByText('First file tab')).toBeInTheDocument()
    expect(screen.getByText('Second file tab')).toBeInTheDocument()
    expect(screen.getByText('Active conversation')).toBeInTheDocument()
  })

  it('drops delivery to a disconnected frame or a frame moved outside its owning scope', async () => {
    renderAttachments()
    const first = await getFrame('First')
    const parent = first.parentElement!
    const replay = vi.fn()
    window.addEventListener('keydown', replay)
    try {
      first.remove()
      expect(first.isConnected).toBe(false)
      deliver(first.name)
      document.body.append(first)
      first.focus()
      expect(document.activeElement).toBe(first)
      deliver(first.name)
      expect(replay).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', replay)
      parent.append(first)
    }
    expect(screen.getByText('First file tab')).toBeInTheDocument()
    expect(screen.getByText('Active conversation')).toBeInTheDocument()
  })

  it('drops delivery when the owning pane is inactive', async () => {
    renderAttachments({ active: false })
    const first = await getFrame('First')
    first.focus()
    expect(document.activeElement).toBe(first)
    const replay = vi.fn()
    window.addEventListener('keydown', replay)
    try {
      deliver(first.name)
      expect(replay).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', replay)
    }
    expect(screen.getByText('First file tab')).toBeInTheDocument()
    expect(screen.getByText('Active conversation')).toBeInTheDocument()
  })

  it('unsubscribes when switching to source and when the preview unmounts', async () => {
    const user = userEvent.setup()
    const { unmount } = renderAttachments()
    const first = await getFrame('First')
    const second = await getFrame('Second')
    const received = vi.spyOn(transport, 'removeEventListener')
    try {
      await user.click(screen.getAllByRole('button', { name: 'file_preview.html.mode.source' })[0])
      expect(await screen.findByRole('textbox', { name: 'HTML source' })).toBeInTheDocument()
      deliver(first.name)
      expect(screen.getByText('First file tab')).toBeInTheDocument()
      expect(received).toHaveBeenCalledTimes(1)

      unmount()
      deliver(second.name)
      expect(received).toHaveBeenCalledTimes(2)
    } finally {
      received.mockRestore()
    }
  })

  it('leaves an attachment outside the Files pane unnamed and unsubscribed', async () => {
    renderAttachments({ owner: false })
    expect(await getFrame('First')).not.toHaveAttribute('name')
    expect(await getFrame('Second')).not.toHaveAttribute('name')
    expect(on).not.toHaveBeenCalledWith(frameKeydown, expect.any(Function))
  })
})
