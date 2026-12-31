import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileEditSessionContext } from '@renderer/hooks/useFileEditSession'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useAddKnowledgeItems } from '@renderer/hooks/useKnowledgeItems'
import { FileEditSessionManager } from '@renderer/services/fileEdit/FileEditSessionManager'
import { analyzeMessagesContent, processMessagesContent } from '@renderer/services/knowledgeContent'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { FileMetadata } from '@renderer/types/file'
import type { MessageExportView } from '@renderer/types/messageExport'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import type { NotesTreeNode } from '@shared/types/note'

import { createEditTransport } from '../../../../tests/helpers/file/editTransport'

const mocks = vi.hoisted(() => ({
  getMessageTitle: vi.fn(),
  processMessageContent: vi.fn(),
  submitKnowledgeItems: vi.fn(),
  ipcRequest: vi.fn()
}))

// This suite renders the real popup under a real PopupHost, so opt out of the
// global services/popup mock installed in tests/renderer.setup.ts.
vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())

vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: vi.fn()
}))

vi.mock('@renderer/hooks/useKnowledgeItems', () => ({
  useAddKnowledgeItems: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/services/ExportService', () => ({
  getMessageTitle: mocks.getMessageTitle
}))

vi.mock('@renderer/utils/knowledge', () => ({
  CONTENT_TYPES: {
    TEXT: 'text',
    CODE: 'code',
    THINKING: 'thinking',
    TOOL_USE: 'tools',
    CITATION: 'citations',
    TRANSLATION: 'translations',
    ERROR: 'errors',
    FILE: 'files',
    IMAGES: 'images'
  },
  analyzeMessageContent: (message: MessageExportView & { testFiles?: FileMetadata[] }) => ({
    text: message.parts.some((part) => part.type === 'text') ? 1 : 0,
    code: 0,
    thinking: 0,
    images: 0,
    files: message.testFiles?.length ?? 0,
    tools: 0,
    citations: 0,
    translations: 0,
    errors: 0
  }),
  processMessageContent: mocks.processMessageContent
}))

vi.mock('@renderer/services/knowledgeContent', () => ({
  analyzeMessagesContent: vi.fn(() => ({
    text: 0,
    code: 0,
    thinking: 0,
    images: 0,
    files: 0,
    tools: 0,
    citations: 0,
    translations: 0,
    errors: 0,
    messages: 0
  })),
  analyzeTopicContent: vi.fn(),
  processMessagesContent: vi.fn(),
  processTopicContent: vi.fn()
}))

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn()
  },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key)
  })
}))

vi.mock('lucide-react', () => ({
  Check: () => <span data-testid="check-icon" />
}))

vi.mock('@renderer/components/tags/CustomTag', () => ({
  default: ({ children }: { children: React.ReactNode }) => <span>{children}</span>
}))

vi.mock('@renderer/components/KnowledgeBaseSelector', () => ({
  KnowledgeBaseSelector: ({
    onChange,
    options = [],
    value
  }: {
    onChange: (value: string) => void
    options?: { label: string; value: string; disabled?: boolean }[]
    value?: string
  }) => (
    <select aria-label="knowledge-base" onChange={(event) => onChange(event.target.value)} value={value ?? ''}>
      {options.map((option) => (
        <option key={option.value} disabled={option.disabled} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}))

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, loading, ...props }: React.ComponentProps<'button'> & { loading?: boolean }) => (
    <button type="button" {...props}>
      {loading ? 'loading' : children}
    </button>
  ),
  ColFlex: ({ children, ...props }: React.ComponentProps<'div'>) => <div {...props}>{children}</div>,
  Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    closeOnOverlayClick,
    ...props
  }: React.ComponentProps<'div'> & { closeOnOverlayClick?: boolean }) => {
    return <div {...props}>{children}</div>
  },
  DialogFooter: ({ children, ...props }: React.ComponentProps<'div'>) => <div {...props}>{children}</div>,
  DialogHeader: ({ children, ...props }: React.ComponentProps<'div'>) => <div {...props}>{children}</div>,
  DialogTitle: ({ children, ...props }: React.ComponentProps<'h2'>) => <h2 {...props}>{children}</h2>,
  Flex: ({ children, ...props }: React.ComponentProps<'div'>) => <div {...props}>{children}</div>,
  HelpTooltip: () => null,
  Label: ({ children, ...props }: React.ComponentProps<'label'>) => <label {...props}>{children}</label>
}))

import { PopupHost } from '@renderer/components/PopupHost'

import SaveToKnowledgePopup from '../SaveToKnowledgePopup'

function renderPopup(source: MessageExportView) {
  render(<PopupHost />)

  let promise!: ReturnType<typeof SaveToKnowledgePopup.show>
  act(() => {
    promise = SaveToKnowledgePopup.show({ source: { type: 'message', data: source } })
  })

  return { promise }
}

async function saveNote(readNote: (path: string) => Promise<string>, manager: FileEditSessionManager | null = null) {
  mocks.ipcRequest.mockImplementation(async (route: string, input: { path: string }) =>
    route === 'file.read_text' ? readNote(input.path) : undefined
  )
  const note = { id: 'note-1', name: 'My note', externalPath: '/notes/my-note.md' } as NotesTreeNode

  render(
    <FileEditSessionContext value={manager}>
      <PopupHost />
    </FileEditSessionContext>
  )
  let promise!: ReturnType<typeof SaveToKnowledgePopup.showForNote>
  act(() => {
    promise = SaveToKnowledgePopup.showForNote(note)
  })

  await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
    await promise
  })

  return promise
}

function createFile(path: string, id: string): FileMetadata {
  return {
    id,
    name: `${id}.pdf`,
    origin_name: `${id}.pdf`,
    path,
    size: 1024,
    ext: '.pdf',
    type: 'document',
    created_at: '2026-05-27T00:00:00.000Z',
    count: 1
  }
}

function createMessageWithFiles(files: FileMetadata[]): MessageExportView {
  return {
    id: 'message-1',
    role: 'user',
    assistantId: 'assistant-1',
    topicId: 'topic-1',
    createdAt: '2026-05-27T00:00:00.000Z',
    status: 'success',
    parts: [],
    testFiles: files
  } as MessageExportView & { testFiles: FileMetadata[] }
}

describe('SaveToKnowledgePopup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPreferenceService._resetMockState()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    })
    mocks.processMessageContent.mockImplementation((message: MessageExportView & { testFiles?: FileMetadata[] }) => ({
      text: '',
      files: message.testFiles ?? []
    }))
    mocks.getMessageTitle.mockResolvedValue('All tools are working')
    ;(useKnowledgeBases as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValue({
      bases: [{ id: 'base-1', name: 'Knowledge Base', status: 'completed' }]
    })
    ;(useAddKnowledgeItems as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValue({
      submit: mocks.submitKnowledgeItems
    })
    mocks.submitKnowledgeItems.mockResolvedValue(undefined)
    mocks.ipcRequest.mockImplementation(async (route: string, handle?: { path?: string }) => {
      if (route !== 'file.get_metadata') {
        return undefined
      }
      const path = handle?.path
      if (!path || path.includes('missing')) {
        return null
      }
      return {
        kind: 'file',
        type: 'document',
        mime: 'application/pdf',
        size: 1024,
        createdAt: 0,
        modifiedAt: 0
      }
    })
    Object.assign(window, {
      api: { file: {} }
    })
  })

  afterEach(() => {
    // Unmount the host first so draining leftover entries fires no React update on a
    // still-mounted host, then settle+drain the singleton store for the next test. Fake
    // timers fire the exit phase synchronously (no wall-clock wait).
    cleanup()
    vi.useFakeTimers()
    for (const entry of [...popupService.getSnapshot()]) {
      popupService.settle(entry.instanceId, null)
    }
    vi.advanceTimersByTime(POPUP_EXIT_MS)
    vi.useRealTimers()
  })

  it('uses the translated conversation fallback for blank message group source titles', async () => {
    const message = createMessageWithFiles([])

    ;(analyzeMessagesContent as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValueOnce({
      text: 1,
      code: 0,
      thinking: 0,
      images: 0,
      files: 0,
      tools: 0,
      citations: 0,
      translations: 0,
      errors: 0,
      messages: 1
    })
    ;(processMessagesContent as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValueOnce({
      text: 'Saved conversation',
      files: []
    })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessages>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessages([message], '   ')
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.submitKnowledgeItems).toHaveBeenCalledWith([
      {
        type: 'note',
        data: {
          source: 'chat.save.topic.knowledge.source_fallback',
          content: 'Saved conversation'
        }
      }
    ])
    await expect(promise).resolves.toEqual({ success: true, savedCount: 1 })
  })

  it('uses the readable message title as the note source', async () => {
    const message = {
      ...createMessageWithFiles([]),
      role: 'assistant',
      parts: [{ type: 'text', text: 'All tools are working' }]
    } as MessageExportView
    mocks.processMessageContent.mockReturnValue({ text: 'All tools are working', files: [] })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.getMessageTitle).toHaveBeenCalledWith(message)
    expect(mocks.submitKnowledgeItems).toHaveBeenCalledWith([
      {
        type: 'note',
        data: {
          source: 'All tools are working',
          content: 'All tools are working'
        }
      }
    ])
  })

  it('saves resolvable files and warns about failed files', async () => {
    const { promise } = renderPopup(
      createMessageWithFiles([createFile('/tmp/ok.pdf', 'ok'), createFile('bad.pdf', 'bad')])
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.submitKnowledgeItems).toHaveBeenCalledWith([
      {
        type: 'file',
        data: {
          source: '/tmp/ok.pdf',
          path: '/tmp/ok.pdf'
        }
      }
    ])
    expect(toast.warning).toHaveBeenCalledWith('chat.save.knowledge.error.file_partial_failed:{"count":1}')

    await expect(promise).resolves.toEqual({ success: true, savedCount: 1 })
  })

  it('preselects the last-used knowledge base when it is still available', async () => {
    ;(useKnowledgeBases as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValue({
      bases: [
        { id: 'base-1', name: 'Base One', status: 'completed' },
        { id: 'base-2', name: 'Base Two', status: 'completed' }
      ]
    })
    await mockPreferenceService.set('chat.save.knowledge.last_base_id', 'base-2')

    const message = {
      ...createMessageWithFiles([]),
      parts: [{ type: 'text', text: 'All tools are working' }]
    } as MessageExportView

    render(<PopupHost />)
    act(() => {
      void SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'knowledge-base' })).toHaveValue('base-2'))
  })

  it('falls back to the first available base when the last-used base is gone or unusable', async () => {
    ;(useKnowledgeBases as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValue({
      bases: [
        { id: 'base-1', name: 'Base One', status: 'completed' },
        { id: 'base-2', name: 'Base Two', status: 'pending' }
      ]
    })
    await mockPreferenceService.set('chat.save.knowledge.last_base_id', 'base-2')

    const message = {
      ...createMessageWithFiles([]),
      parts: [{ type: 'text', text: 'All tools are working' }]
    } as MessageExportView

    render(<PopupHost />)
    act(() => {
      void SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'knowledge-base' })).toHaveValue('base-1'))
  })

  it('persists the selected base after a successful save', async () => {
    ;(useKnowledgeBases as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockReturnValue({
      bases: [
        { id: 'base-1', name: 'Base One', status: 'completed' },
        { id: 'base-2', name: 'Base Two', status: 'completed' }
      ]
    })
    const message = {
      ...createMessageWithFiles([]),
      parts: [{ type: 'text', text: 'All tools are working' }]
    } as MessageExportView
    mocks.processMessageContent.mockReturnValue({ text: 'All tools are working', files: [] })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    fireEvent.change(screen.getByRole('combobox', { name: 'knowledge-base' }), { target: { value: 'base-2' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mockPreferenceService.set).toHaveBeenCalledWith('chat.save.knowledge.last_base_id', 'base-2')
    await expect(mockPreferenceService.get('chat.save.knowledge.last_base_id')).resolves.toBe('base-2')
  })

  it('reports failure and does not persist the last-used base when a save produces zero knowledge items', async () => {
    // Every file fails metadata resolution and the message has no text, so the
    // save produces zero knowledge items and must not report success.
    const { promise } = renderPopup(createMessageWithFiles([createFile('bad.pdf', 'bad')]))

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith('chat.save.knowledge.error.file_partial_failed:{"count":1}')
    await expect(promise).resolves.toEqual({ success: false, savedCount: 0 })
    expect(mockPreferenceService.set).not.toHaveBeenCalled()
    await expect(mockPreferenceService.get('chat.save.knowledge.last_base_id')).resolves.toBeNull()
  })

  it('shows a translated explanation when a note is empty', async () => {
    mocks.ipcRequest.mockResolvedValueOnce('   ')
    render(<PopupHost />)
    act(() => {
      void SaveToKnowledgePopup.showForNote({
        createdAt: '2026-05-27T00:00:00.000Z',
        externalPath: '/tmp/Empty.md',
        id: 'note-1',
        name: 'Empty',
        treePath: 'Empty.md',
        type: 'file',
        updatedAt: '2026-05-27T00:00:00.000Z'
      })
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ localizedErrorMessage: 'chat.save.knowledge.error.note_empty' }),
          title: 'chat.save.knowledge.error.note_empty'
        })
      )
    })
    expect(toast.error).not.toHaveBeenCalledWith('Note content is empty. Cannot export empty notes to knowledge base.')
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
  })

  it('keeps the original read error when a note file cannot be opened', async () => {
    const readError = new Error('EACCES /tmp/note.md')
    mocks.ipcRequest.mockRejectedValueOnce(readError)
    render(<PopupHost />)
    act(() => {
      void SaveToKnowledgePopup.showForNote({
        createdAt: '2026-05-27T00:00:00.000Z',
        externalPath: '/tmp/note.md',
        id: 'note-1',
        name: 'Note',
        treePath: 'note.md',
        type: 'file',
        updatedAt: '2026-05-27T00:00:00.000Z'
      })
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: readError,
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'EACCES /tmp/note.md',
              operation: 'knowledge.note.read'
            }),
            localizedErrorMessage: 'chat.save.knowledge.error.note_read_failed'
          }),
          title: 'chat.save.knowledge.error.note_read_failed'
        })
      )
    })
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
  })

  it('saves remaining text and files when an absolute referenced file is missing', async () => {
    const files = [createFile('/tmp/ok.pdf', 'ok'), createFile('E:\\Documents\\missing.docx', 'missing')]
    const message = {
      ...createMessageWithFiles(files),
      role: 'assistant',
      parts: [{ type: 'text', text: 'Keep this conversation note' }]
    } as MessageExportView
    mocks.processMessageContent.mockReturnValue({
      text: 'Keep this conversation note',
      files
    })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.submitKnowledgeItems).toHaveBeenCalledWith([
      {
        type: 'note',
        data: {
          source: 'All tools are working',
          content: 'Keep this conversation note'
        }
      },
      {
        type: 'file',
        data: {
          source: '/tmp/ok.pdf',
          path: '/tmp/ok.pdf'
        }
      }
    ])
    expect(toast.warning).toHaveBeenCalledWith('chat.save.knowledge.error.file_partial_failed:{"count":1}')
    expect(toast.error).not.toHaveBeenCalled()
    await expect(promise).resolves.toEqual({ success: true, savedCount: 2 })
  })

  it('does not treat an IPC probe failure as a skippable missing file', async () => {
    const files = [createFile('/tmp/ok.pdf', 'ok'), createFile('/tmp/probe-fail.pdf', 'probe-fail')]
    mocks.ipcRequest.mockImplementation(async (route: string, handle?: { path?: string }) => {
      if (route !== 'file.get_metadata') {
        return undefined
      }
      if (handle?.path?.includes('probe-fail')) {
        throw new IpcError(IpcErrorCode.INTERNAL, 'IpcApi returned a malformed result')
      }
      return {
        kind: 'file',
        type: 'document',
        mime: 'application/pdf',
        size: 1024,
        createdAt: 0,
        modifiedAt: 0
      }
    })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(createMessageWithFiles(files))
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    await expect(promise).resolves.toEqual({ success: false, savedCount: 0 })
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat.save.knowledge.error.save_failed' })
    )
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('settles a file-only transport failure instead of leaving the save promise pending', async () => {
    mocks.ipcRequest.mockRejectedValue(new IpcError(IpcErrorCode.INTERNAL, 'IpcApi returned a malformed result'))

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(
        createMessageWithFiles([createFile('/tmp/probe-fail.pdf', 'probe')])
      )
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    await expect(promise).resolves.toEqual({ success: false, savedCount: 0 })
    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat.save.knowledge.error.save_failed' })
    )
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
  })

  it('does not save conversation notes when a file probe fails with a transport error', async () => {
    const files = [createFile('/tmp/probe-fail.pdf', 'probe-fail')]
    const message = {
      ...createMessageWithFiles(files),
      role: 'assistant',
      parts: [{ type: 'text', text: 'Keep this conversation note' }]
    } as MessageExportView
    mocks.processMessageContent.mockReturnValue({
      text: 'Keep this conversation note',
      files
    })
    mocks.ipcRequest.mockRejectedValue(new IpcError(IpcErrorCode.INTERNAL, 'IpcApi returned a malformed result'))

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat.save.knowledge.error.save_failed' })
    )
    expect(toast.warning).not.toHaveBeenCalled()
    await expect(promise).resolves.toEqual({ success: false, savedCount: 0 })
  })

  it.each([
    ['/notes/my-note.md', 'Monday'],
    ['/other/my-note.md', 'Friday']
  ])('only exports a failed-save draft from the matching note (%s)', async (path, expected) => {
    const manager = new FileEditSessionManager()
    const content = new TextEncoder().encode('Friday')
    mocks.ipcRequest.mockImplementation(
      createEditTransport(async (route) => {
        if (route === 'file.edit.write') throw new Error('No space left on device')
        return { content, version: { mtime: 1, size: content.length } }
      })
    )
    const lease = await manager.acquire('notes', { kind: 'path', path: AbsoluteFilePathSchema.parse(path) })
    lease.acceptEdit('Monday')
    await expect(lease.flush()).rejects.toThrow('No space')
    await saveNote(async () => 'Friday', manager)
    expect(mocks.submitKnowledgeItems).toHaveBeenCalledWith([
      { type: 'note', data: { source: 'My note', content: expected } }
    ])
    lease.release()
  })

  it('shows a translated error instead of raw English when the note is empty', async () => {
    const result = await saveNote(vi.fn().mockResolvedValue('   \n'))

    expect(toast.error).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.save.knowledge.error.note_empty' }))
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
    expect(result).toEqual({ success: false, savedCount: 0 })
  })

  it('shows a translated error instead of raw English when the note file cannot be read', async () => {
    const result = await saveNote(vi.fn().mockRejectedValue(new Error('ENOENT: no such file or directory')))

    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat.save.knowledge.error.note_read_failed' })
    )
    expect(mocks.submitKnowledgeItems).not.toHaveBeenCalled()
    expect(result).toEqual({ success: false, savedCount: 0 })
  })

  it('does not surface raw error messages that happen to contain "empty"', async () => {
    mocks.submitKnowledgeItems.mockRejectedValue(new Error('Request body is empty'))
    const message = {
      ...createMessageWithFiles([]),
      parts: [{ type: 'text', text: 'All tools are working' }]
    } as MessageExportView
    mocks.processMessageContent.mockReturnValue({ text: 'All tools are working', files: [] })

    render(<PopupHost />)
    let promise!: ReturnType<typeof SaveToKnowledgePopup.showForMessage>
    act(() => {
      promise = SaveToKnowledgePopup.showForMessage(message)
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'common.save' })).not.toBeDisabled())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.save' }))
      await promise
    })

    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'chat.save.knowledge.error.save_failed' })
    )
    await expect(promise).resolves.toEqual({ success: false, savedCount: 0 })
  })
})
