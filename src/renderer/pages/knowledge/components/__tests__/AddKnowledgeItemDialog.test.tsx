import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

import AddKnowledgeItemDialog from '../AddKnowledgeItemDialog'

const mockSubmitKnowledgeItems = vi.fn()
const mockUseKnowledgePage = vi.fn()
const mockUseAddKnowledgeItems = vi.fn()
const mockFileSelect = vi.fn()
const mockSelectFolder = vi.fn()
const mockGetPathForFile = vi.fn()
const mockReadNote = vi.fn()
const mockUseDirectoryTree = vi.fn()
const mockProjectNotesTree = vi.fn()
const preflightControl = { autoContinue: true }

const createNoteNode = (name: string, externalPath: string) => ({
  id: externalPath,
  name,
  type: 'file' as const,
  treePath: `/${name}`,
  externalPath,
  createdAt: '',
  updatedAt: ''
})

// Native picker returns FileMetadata; only `path` + `origin_name`/`name` are read downstream.
const createSelectedFile = (name: string, path = `/picked/${name}`) => ({ name, origin_name: name, path }) as never

const createMockFile = (name: string, size: number) =>
  new File([new Uint8Array(size)], name, { type: 'application/octet-stream' })

vi.mock('../../KnowledgePageProvider', () => ({
  useKnowledgePage: () => mockUseKnowledgePage()
}))

vi.mock('../addKnowledgeItemDialog/KnowledgeFilePreflightDialog', async () => {
  const { useEffect } = await import('react')
  return {
    KnowledgeFilePreflightDialog: ({ results, onContinue }: { results: unknown; onContinue: () => void }) => {
      useEffect(() => {
        if (results && preflightControl.autoContinue) onContinue()
      }, [results, onContinue])
      return results && !preflightControl.autoContinue ? (
        <div data-testid="manual-preflight">
          <pre>{JSON.stringify(results)}</pre>
          <button type="button" onClick={onContinue}>
            Continue preflight
          </button>
        </div>
      ) : null
    }
  }
})

vi.mock('@renderer/hooks/useKnowledgeItems', () => ({
  useAddKnowledgeItems: (...args: unknown[]) => mockUseAddKnowledgeItems(...args)
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn(async (route: string, handle?: { path?: string }) => {
      if (route === 'knowledge.preflight_files') {
        return (handle as unknown as { paths: string[] }).paths.map((path) => ({
          path,
          processor: 'pdf',
          reason: /\.(png|exe)$/i.test(path) ? 'unsupported_format' : 'ok'
        }))
      }
      if (route === 'file.select_folder') {
        return mockSelectFolder(handle)
      }
      if (route === 'file.read_text') {
        return mockReadNote(handle?.path)
      }
      if (route !== 'file.get_metadata') {
        return undefined
      }
      const path = handle?.path
      if (!path || path.includes('missing')) {
        return null
      }
      if (path.includes('directory')) {
        return {
          kind: 'directory',
          size: 0,
          createdAt: 0,
          modifiedAt: 0
        }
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
  }
}))

// The note picker's real data layer (useNotesSettings → NotesService → @renderer/utils)
// pulls in the i18n bootstrap at module load, which throws under the react-i18next mock.
// Stub the three note modules so the dialog graph stays bootstrap-free and the note list
// is fully controllable from each test.
vi.mock('@renderer/hooks/useNotesSettings', () => ({
  useNotesSettings: () => ({ notesPath: '/notes' })
}))

vi.mock('@renderer/hooks/useDirectoryTree', () => ({
  useDirectoryTree: () => mockUseDirectoryTree()
}))

vi.mock('@renderer/services/NotesService', () => ({
  projectNotesTree: () => mockProjectNotesTree()
}))

// The real RichEditor boots Tiptap (and its extension graph) on mount, which is far more
// than this dialog's contract needs. Stand in a textarea that speaks the same
// `initialContent` / `onMarkdownChange` protocol.
vi.mock('@renderer/components/RichEditor/RichEditor', () => ({
  default: ({
    initialContent,
    placeholder,
    onMarkdownChange,
    enableImageInsertion
  }: {
    initialContent?: string
    placeholder?: string
    onMarkdownChange?: (markdown: string) => void
    enableImageInsertion?: boolean
  }) => (
    <textarea
      defaultValue={initialContent}
      placeholder={placeholder}
      data-images-enabled={enableImageInsertion ?? true}
      onChange={(event) => onMarkdownChange?.(event.target.value)}
    />
  )
}))

vi.mock('@cherrystudio/ui', async () => {
  const React = await import('react')
  const Textarea = await import('@cherrystudio/ui/components/primitives/textarea')

  const DialogContext = React.createContext<{ onOpenChange: (open: boolean) => void; open: boolean }>({
    onOpenChange: () => undefined,
    open: false
  })

  return {
    Textarea,
    Button: ({
      children,
      type = 'button',
      ...props
    }: {
      children: React.ReactNode
      loading?: boolean
      type?: 'button' | 'submit' | 'reset'
      [key: string]: unknown
    }) => (
      <button type={type} {...props}>
        {children}
      </button>
    ),
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Label: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => (
      <label {...props}>{children}</label>
    ),
    SegmentedControl: ({
      options,
      value,
      onValueChange
    }: {
      options: { value: string; label: React.ReactNode }[]
      value?: string
      onValueChange?: (value: string) => void
    }) => (
      <div role="radiogroup">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            onClick={() => onValueChange?.(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
    ),
    Checkbox: ({
      checked,
      onCheckedChange,
      ...props
    }: {
      checked?: boolean
      onCheckedChange?: (checked: boolean) => void
      [key: string]: unknown
    }) => (
      <input
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
        {...props}
      />
    ),
    Dialog: ({
      children,
      open,
      onOpenChange
    }: {
      children: React.ReactNode
      open: boolean
      onOpenChange: (open: boolean) => void
    }) => <DialogContext value={{ open, onOpenChange }}>{children}</DialogContext>,
    DialogClose: ({
      asChild,
      children,
      ...props
    }: {
      asChild?: boolean
      children: React.ReactElement<{ onClick?: (event: React.MouseEvent<HTMLElement>) => void }>
      [key: string]: unknown
    }) => {
      const { onOpenChange } = React.use(DialogContext)

      if (asChild) {
        return (
          <span role="presentation" {...props} onClick={() => onOpenChange(false)}>
            {children}
          </span>
        )
      }

      return (
        <button type="button" {...props}>
          {children}
        </button>
      )
    },
    DialogContent: ({
      children,
      size,
      ...props
    }: {
      children: React.ReactNode
      showCloseButton?: boolean
      size?: string
      [key: string]: unknown
    }) => {
      const { open } = React.use(DialogContext)
      const dialogProps = { ...props }
      delete dialogProps.closeOnOverlayClick
      delete dialogProps.showCloseButton

      return open ? (
        <div role="dialog" data-size={size} {...dialogProps}>
          {children}
        </div>
      ) : null
    },
    DialogFooter: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
    DialogHeader: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
    DialogTitle: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => (
      <h1 {...props}>{children}</h1>
    ),
    DialogDescription: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => (
      <p {...props}>{children}</p>
    )
  }
})

vi.mock('react-i18next', () => {
  // A single stable `t` reference (like the real react-i18next), so effects that depend
  // on `t` are not re-triggered every render.
  const t = (
    key: string,
    options?: {
      count?: number
      defaultValue?: string
      file_types?: string
      line?: number
      index?: number
      value?: string
      accepted?: number
      invalid?: number
    }
  ) => {
    const translations = {
      'common.add': '添加',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.delete': '删除',
      'common.select_all': '全选',
      'knowledge.data_source.add_dialog.conflict_dialog.title': '存在同名数据源',
      'knowledge.data_source.add_dialog.conflict_dialog.description': `有 ${options?.count ?? 0} 个数据源与知识库中已存在的项目同名，请选择处理方式。`,
      'knowledge.data_source.add_dialog.conflict_dialog.keep_all': '全部保留',
      'knowledge.data_source.add_dialog.conflict_dialog.replace': '替换',
      'knowledge.data_source.add_dialog.footer.selected_notes': `已选 ${options?.count ?? 0} 个笔记`,
      'knowledge.data_source.add_dialog.note.description': '选择已有笔记作为知识库数据源',
      'knowledge.data_source.add_dialog.note.empty_description': '请先在「笔记」功能中创建笔记，再回到这里选择。',
      'knowledge.data_source.add_dialog.note.empty_title': '未找到笔记',
      'knowledge.data_source.add_dialog.note.loading': '正在加载笔记…',
      'knowledge.data_source.add_dialog.note.mode.import': '导入笔记',
      'knowledge.data_source.add_dialog.note.mode.create': '新建笔记',
      'knowledge.data_source.add_dialog.note.create.title_label': '标题',
      'knowledge.data_source.add_dialog.note.create.title_placeholder': '为这篇笔记取个名字',
      'knowledge.data_source.add_dialog.note.create.content_placeholder': '在此输入笔记内容…',
      'notes.tree_load_failed': '加载笔记目录失败',
      'knowledge.data_source.add_dialog.sources.directory': '目录',
      'knowledge.data_source.add_dialog.sources.file': '文件',
      'knowledge.data_source.add_dialog.sources.note': '笔记',
      'knowledge.data_source.add_dialog.sources.url': '链接',
      'knowledge.data_source.add_dialog.submit.error': '添加数据源失败',
      'knowledge.data_source.add_dialog.title': '添加数据源',
      'knowledge.data_source.add_dialog.unsupported_files_skipped': `已跳过 ${options?.count ?? 0} 个不支持的文件`,
      'chat.save.knowledge.error.file_partial_failed': `${options?.count ?? 0} file(s) could not be saved`,
      'knowledge.data_source.add_dialog.url.description': '输入网页链接：',
      'knowledge.data_source.add_dialog.footer.selected_urls': `${options?.count} 个合法链接待添加`,
      'knowledge.data_source.add_dialog.url.invalid_entry': `第 ${options?.line} 行，第 ${options?.index} 项：${options?.value} — 请输入完整 HTTP(S) URL。`,
      'knowledge.data_source.add_dialog.url.partial_success': `已接受 ${options?.accepted} 项 / 待修正 ${options?.invalid} 项`,
      'knowledge.data_source.add_dialog.url.valid_preview': 'Parsed URLs to add:',
      'knowledge.data_source.add_dialog.url.more_entries': `+${options?.count} more`,
      'knowledge.data_source.add_dialog.url.more_errors': `+${options?.count} more`,
      'knowledge.data_source.add_dialog.url.help':
        '使用换行、英文逗号或空白字符分隔链接。英文逗号会分隔链接；链接本身包含逗号时请用 %2C。仅接受完整的 HTTP 或 HTTPS URL。非法项会跳过，合法项将进入处理队列。',
      'knowledge.data_source.add_dialog.url.placeholder': 'https://example.com',
      'library.import_dialog.error.invalid_url': '无效的 URL'
    } satisfies Record<string, string>

    return translations[key] ?? options?.defaultValue ?? key
  }

  return { useTranslation: () => ({ t }) }
})

describe('AddKnowledgeItemDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    preflightControl.autoContinue = true
    mockUseKnowledgePage.mockReturnValue({ selectedBaseId: 'base-1', pendingAddSource: 'file' })
    mockUseAddKnowledgeItems.mockReturnValue({
      submit: mockSubmitKnowledgeItems,
      isSubmitting: false,
      error: undefined
    })
    mockSubmitKnowledgeItems.mockResolvedValue({ status: 'added' })
    // Default: picker cancelled, so a render that does not arrange a selection just closes.
    mockFileSelect.mockResolvedValue(null)
    mockSelectFolder.mockResolvedValue(null)
    mockGetPathForFile.mockImplementation((file: File) => `/external/${file.name}`)
    mockUseDirectoryTree.mockReturnValue({ root: {}, isLoading: false, error: null })
    mockProjectNotesTree.mockReturnValue([])
    ;(window as any).api = {
      file: {
        select: mockFileSelect,
        getPathForFile: mockGetPathForFile
      }
    }
  })

  const setPendingAddSource = (pendingAddSource: 'file' | 'note' | 'directory' | 'url') => {
    mockUseKnowledgePage.mockReturnValue({ selectedBaseId: 'base-1', pendingAddSource })
  }

  const setPendingAddFiles = (pendingAddFiles: File[]) => {
    mockUseKnowledgePage.mockReturnValue({ selectedBaseId: 'base-1', pendingAddSource: 'file', pendingAddFiles })
  }

  describe('file source (native picker, no panel)', () => {
    it('opens the OS file picker on mount instead of rendering a panel', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf')])
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(mockFileSelect).toHaveBeenCalledWith(
          expect.objectContaining({ properties: ['openFile', 'multiSelections'] })
        )
      })
      // No "添加数据源" panel for the file source.
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: '添加数据源' })).not.toBeInTheDocument()
    })

    it('opens a fresh native picker when reopened during the exit phase', async () => {
      const onOpenChange = vi.fn()
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await waitFor(() => expect(mockFileSelect).toHaveBeenCalledTimes(1))

      rerender(<AddKnowledgeItemDialog open={false} onOpenChange={onOpenChange} />)
      rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => expect(mockFileSelect).toHaveBeenCalledTimes(2))
    })

    it('submits picked files via detect and closes when added', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf', '/docs/alpha.pdf')])
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'file', data: { source: '/docs/alpha.pdf', path: '/docs/alpha.pdf' } }],
          'detect'
        )
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('closes without submitting when the picker is cancelled', async () => {
      mockFileSelect.mockResolvedValueOnce(null)
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
    })

    it('omits files rejected by main-process preflight', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf'), createSelectedFile('photo.png')])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'file', data: { source: '/picked/alpha.pdf', path: '/picked/alpha.pdf' } }],
          'detect'
        )
      })
    })

    it('submits remaining files when one picked file is missing', async () => {
      mockFileSelect.mockResolvedValueOnce([
        createSelectedFile('alpha.pdf', '/docs/alpha.pdf'),
        createSelectedFile('gone.pdf', '/docs/missing.pdf')
      ])
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'file', data: { source: '/docs/alpha.pdf', path: '/docs/alpha.pdf' } }],
          'detect'
        )
      })
      expect(toast.warning).toHaveBeenCalledWith('1 file(s) could not be saved')
      expect(toast.error).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
    })

    it('closes without submitting when every picked file is missing', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('gone.pdf', '/docs/missing.pdf')])
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(toast.warning).toHaveBeenCalledWith('1 file(s) could not be saved')
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('submits page-level pending files without opening the picker', async () => {
      setPendingAddFiles([createMockFile('external.pdf', 1024), createMockFile('external.exe', 1024)])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'file', data: { source: '/external/external.pdf', path: '/external/external.pdf' } }],
          'detect'
        )
      })
      expect(mockFileSelect).not.toHaveBeenCalled()
    })

    it('submits remaining pending files when one local file is missing', async () => {
      setPendingAddFiles([createMockFile('external.pdf', 1024), createMockFile('missing.pdf', 1024)])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'file', data: { source: '/external/external.pdf', path: '/external/external.pdf' } }],
          'detect'
        )
      })
      expect(mockFileSelect).not.toHaveBeenCalled()
      expect(toast.warning).toHaveBeenCalledWith('1 file(s) could not be saved')
    })

    it('submits a large pick as one detect call so conflicts cover the whole selection', async () => {
      const picked = Array.from({ length: 150 }, (_, index) => createSelectedFile(`doc-${index}.pdf`))
      mockFileSelect.mockResolvedValueOnce(picked)
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(mockSubmitKnowledgeItems).toHaveBeenCalledTimes(1)
      const [items, strategy] = mockSubmitKnowledgeItems.mock.calls[0]
      expect(strategy).toBe('detect')
      expect(items).toHaveLength(150)
      expect(items[149]).toEqual({ type: 'file', data: { source: '/picked/doc-149.pdf', path: '/picked/doc-149.pdf' } })
      expect(toast.warning).not.toHaveBeenCalled()
    })

    it('toasts and closes when the submit rejects (no panel to fall back to)', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf')])
      mockSubmitKnowledgeItems.mockRejectedValueOnce(new Error('create failed'))
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith('添加数据源失败: create failed')
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
    })
  })

  describe('directory source (native picker, no panel)', () => {
    it('opens the OS folder picker and submits the chosen folder via detect', async () => {
      setPendingAddSource('directory')
      mockSelectFolder.mockResolvedValueOnce('/Users/me/docs')
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'directory', data: { source: '/Users/me/docs' } }],
          'detect'
        )
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('closes without submitting when the folder picker is cancelled', async () => {
      setPendingAddSource('directory')
      mockSelectFolder.mockResolvedValueOnce(null)
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
    })
  })

  describe('dropped directories', () => {
    it('folder-only drop opens a picker: submits typed directory roots without selecting files or folders', async () => {
      mockUseKnowledgePage.mockReturnValue({
        selectedBaseId: 'base-1',
        pendingAddSource: 'file',
        pendingAddDirectoryPaths: ['/host/FolderDropFixture', '/host/DocsPdf.pdf']
      })
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([
        [
          [
            { type: 'directory', data: { source: '/host/FolderDropFixture' } },
            { type: 'directory', data: { source: '/host/DocsPdf.pdf' } }
          ],
          'detect'
        ]
      ])
      expect(mockFileSelect).not.toHaveBeenCalled()
      expect(mockSelectFolder).not.toHaveBeenCalled()
      expect(mockGetPathForFile).not.toHaveBeenCalled()
      expect(toast.warning).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('imports a ready folder when the only loose file is unsupported', async () => {
      mockUseKnowledgePage.mockReturnValue({
        selectedBaseId: 'base-1',
        pendingAddSource: 'file',
        pendingAddFiles: [createMockFile('photo.png', 10)],
        pendingAddDirectoryPaths: ['/host/FolderDropFixture']
      })
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() =>
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledWith(
          [{ type: 'directory', data: { source: '/host/FolderDropFixture' } }],
          'detect'
        )
      )
      expect(ipcApi.request).toHaveBeenCalledWith('knowledge.preflight_files', {
        baseId: 'base-1',
        paths: ['/external/photo.png', '/host/FolderDropFixture']
      })
    })
    it('releases a pending picker guard when the selected base changes', async () => {
      const first = Promise.withResolvers<unknown>()
      const request = vi.mocked(ipcApi.request)
      const original = request.getMockImplementation()!
      request.mockImplementationOnce(async () => first.promise)
      mockUseKnowledgePage.mockReturnValue({ selectedBaseId: 'base-1', pendingAddSource: 'file' })
      mockFileSelect.mockResolvedValue([createSelectedFile('fresh.md')])
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() => expect(request).toHaveBeenCalled())
      request.mockImplementation(original)
      mockUseKnowledgePage.mockReturnValue({ selectedBaseId: 'base-2', pendingAddSource: 'file' })
      rerender(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() => expect(mockSubmitKnowledgeItems).toHaveBeenCalled())
      await act(async () => first.resolve(undefined))
    })
    it('a slower drop finishing after a base switch cannot overwrite the newer review', async () => {
      const slow = Promise.withResolvers<unknown>()
      const request = vi.mocked(ipcApi.request)
      const original = request.getMockImplementation()!
      preflightControl.autoContinue = false
      // Drop A: its file metadata hangs.
      request.mockImplementationOnce(() => slow.promise)
      mockUseKnowledgePage.mockReturnValue({
        selectedBaseId: 'base-1',
        pendingAddSource: 'file',
        pendingAddFiles: [createMockFile('slow.md', 10)]
      })
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() => expect(request).toHaveBeenCalledWith('file.get_metadata', expect.anything()))
      // Base switch opens drop B's session; keep its review awaiting Continue.
      request.mockImplementation(original)
      mockUseKnowledgePage.mockReturnValue({
        selectedBaseId: 'base-2',
        pendingAddSource: 'file',
        pendingAddFiles: [createMockFile('fresh.md', 10)]
      })
      rerender(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() => expect(screen.getByTestId('manual-preflight')).toHaveTextContent('/external/fresh.md'))
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
      await act(async () => slow.resolve({ kind: 'file', size: 10, createdAt: 0, modifiedAt: 0 }))
      expect(screen.getByTestId('manual-preflight')).toHaveTextContent('/external/fresh.md')
      expect(screen.getByTestId('manual-preflight')).not.toHaveTextContent('/external/slow.md')
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
      await userEvent.setup().click(screen.getByRole('button', { name: 'Continue preflight' }))
      await waitFor(() => expect(mockSubmitKnowledgeItems).toHaveBeenCalledTimes(1))
      expect(mockSubmitKnowledgeItems.mock.calls[0][0]).toEqual([
        { type: 'file', data: expect.objectContaining({ source: '/external/fresh.md' }) }
      ])
    })
    it.each([
      { label: '全部保留', strategy: 'rename' },
      { label: '替换', strategy: 'replace' }
    ])(
      'mixed drop splits conflicts or loses roots on retry: $strategy retains the complete batch',
      async ({ label, strategy }) => {
        const user = userEvent.setup()
        const plain = createMockFile('plain.md', 10)
        const unsupported = createMockFile('bad.exe', 10)
        mockUseKnowledgePage.mockReturnValue({
          selectedBaseId: 'base-1',
          pendingAddSource: 'file',
          pendingAddFiles: [plain, unsupported],
          pendingAddDirectoryPaths: ['/host/FolderDropFixture', '/host/DocsPdf.pdf']
        })
        mockSubmitKnowledgeItems.mockResolvedValueOnce({
          status: 'conflicts',
          conflicts: [{ type: 'directory', title: 'FolderDropFixture' }]
        })
        const onOpenChange = vi.fn()
        render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

        await user.click(await screen.findByRole('button', { name: label }))
        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))

        const items = [
          { type: 'file', data: { source: '/external/plain.md', path: '/external/plain.md' } },
          { type: 'directory', data: { source: '/host/FolderDropFixture' } },
          { type: 'directory', data: { source: '/host/DocsPdf.pdf' } }
        ]
        expect(mockSubmitKnowledgeItems.mock.calls).toEqual([
          [items, 'detect'],
          [items, strategy]
        ])
        expect(mockFileSelect).not.toHaveBeenCalled()
        expect(mockSelectFolder).not.toHaveBeenCalled()
        expect(toast.error).not.toHaveBeenCalled()
        expect(toast.success).not.toHaveBeenCalled()
      }
    )
  })

  describe('note source (panel)', () => {
    it('updates selectable notes after mutations to an existing directory tree', () => {
      setPendingAddSource('note')
      const root = {}
      const onOpenChange = vi.fn()
      mockUseDirectoryTree.mockReturnValue({ root, version: 0, isLoading: false, error: null })
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      expect(screen.getByText('未找到笔记')).toBeVisible()

      mockProjectNotesTree.mockReturnValue([createNoteNode('New note', '/notes/New note.md')])
      mockUseDirectoryTree.mockReturnValue({ root, version: 1, isLoading: false, error: null })
      rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      expect(screen.getByRole('checkbox', { name: /New note/ })).toBeVisible()
      expect(screen.queryByText('未找到笔记')).not.toBeInTheDocument()

      mockProjectNotesTree.mockReturnValue([createNoteNode('Renamed note', '/notes/Renamed note.md')])
      mockUseDirectoryTree.mockReturnValue({ root, version: 2, isLoading: false, error: null })
      rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      expect(screen.getByRole('checkbox', { name: /Renamed note/ })).toBeVisible()
      expect(screen.queryByRole('checkbox', { name: /New note/ })).not.toBeInTheDocument()

      mockProjectNotesTree.mockReturnValue([])
      mockUseDirectoryTree.mockReturnValue({ root, version: 3, isLoading: false, error: null })
      rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      expect(screen.getByText('未找到笔记')).toBeVisible()
      expect(screen.queryByRole('checkbox', { name: /Renamed note/ })).not.toBeInTheDocument()
    })

    it('renders the note picker and reflects selection in the footer', () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([
        createNoteNode('Meeting notes', '/notes/Meeting notes.md'),
        createNoteNode('Ideas', '/notes/Ideas.md')
      ])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      expect(screen.getByText('Meeting notes')).toBeInTheDocument()
      expect(screen.getByText('Ideas')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()

      fireEvent.click(screen.getByRole('checkbox', { name: /Meeting notes/ }))

      expect(screen.getByText('已选 1 个笔记')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeEnabled()
    })

    it('selects and deselects every note from the list header', () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([
        createNoteNode('Meeting notes', '/notes/Meeting notes.md'),
        createNoteNode('Ideas', '/notes/Ideas.md')
      ])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      const selectAll = screen.getByRole('checkbox', { name: '全选' })
      fireEvent.click(selectAll)

      expect(screen.getByText('已选 2 个笔记')).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: /Meeting notes/ })).toBeChecked()
      expect(screen.getByRole('checkbox', { name: /Ideas/ })).toBeChecked()

      fireEvent.click(selectAll)

      expect(screen.queryByText('已选 2 个笔记')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
      expect(screen.getByRole('checkbox', { name: /Meeting notes/ })).not.toBeChecked()
      expect(screen.getByRole('checkbox', { name: /Ideas/ })).not.toBeChecked()
    })

    it('submits note source body through the generic hook', async () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([createNoteNode('Meeting notes', '/notes/Meeting notes.md')])
      mockReadNote.mockResolvedValueOnce('# Meeting\n\nbody')
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      fireEvent.click(screen.getByRole('checkbox', { name: /Meeting notes/ }))
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenLastCalledWith(
          [{ type: 'note', data: { source: 'Meeting notes', content: '# Meeting\n\nbody' } }],
          'detect'
        )
      })
      expect(mockReadNote).toHaveBeenCalledWith('/notes/Meeting notes.md')
    })

    it('submits every selected note in one call when more than 20 are selected', async () => {
      setPendingAddSource('note')
      mockReadNote.mockResolvedValue('body')
      const notes = Array.from({ length: 25 }, (_, index) => createNoteNode(`Note ${index}`, `/notes/Note ${index}.md`))
      mockProjectNotesTree.mockReturnValue(notes)
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenCalledTimes(1)
      })
      const [items, strategy] = mockSubmitKnowledgeItems.mock.calls[0]
      expect(strategy).toBe('detect')
      expect(items).toHaveLength(25)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('surfaces a note tree load error instead of the empty state', () => {
      setPendingAddSource('note')
      mockUseDirectoryTree.mockReturnValue({ root: null, isLoading: false, error: new Error('read failed') })
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      expect(screen.getByText('加载笔记目录失败')).toBeInTheDocument()
      expect(screen.queryByText('未找到笔记')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    })

    it('shows an inline error naming the note when its content cannot be read', async () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([createNoteNode('Meeting notes', '/notes/Meeting notes.md')])
      mockReadNote.mockRejectedValueOnce(new Error('ENOENT'))
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      fireEvent.click(screen.getByRole('checkbox', { name: /Meeting notes/ }))
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('添加数据源失败: Meeting notes: ENOENT')
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
    })
  })

  describe('note source — create mode', () => {
    const switchToCreateMode = () => fireEvent.click(screen.getByRole('radio', { name: '新建笔记' }))

    it('can submit a note after switching away from an unfinished file inspection', async () => {
      const pending = Promise.withResolvers<unknown>()
      const request = vi.mocked(ipcApi.request)
      const original = request.getMockImplementation()!
      request.mockImplementation((route, ...args) =>
        route === 'knowledge.preflight_files' ? pending.promise : original(route, ...args)
      )
      mockUseKnowledgePage.mockReturnValue({
        selectedBaseId: 'base-1',
        pendingAddSource: 'file',
        pendingAddFiles: [createMockFile('pending.md', 10)]
      })
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await waitFor(() => expect(request).toHaveBeenCalledWith('knowledge.preflight_files', expect.anything()))
      setPendingAddSource('note')
      rerender(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      switchToCreateMode()
      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: 'Ideas' } })
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: 'body' } })
      await act(async () => pending.resolve([]))
      request.mockImplementation(original)
      expect(screen.getByRole('button', { name: '添加' })).toBeEnabled()
      await userEvent.setup().click(screen.getByRole('button', { name: '添加' }))
      await waitFor(() => expect(mockSubmitKnowledgeItems).toHaveBeenCalledTimes(1))
    })

    it('starts on the import list and swaps to the draft form on demand', () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([createNoteNode('Meeting notes', '/notes/Meeting notes.md')])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      expect(screen.getByRole('radio', { name: '导入笔记' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByText('Meeting notes')).toBeInTheDocument()
      expect(screen.queryByPlaceholderText('为这篇笔记取个名字')).not.toBeInTheDocument()

      switchToCreateMode()

      expect(screen.getByPlaceholderText('为这篇笔记取个名字')).toBeInTheDocument()
      expect(screen.getByPlaceholderText('在此输入笔记内容…')).toBeInTheDocument()
      expect(screen.getByPlaceholderText('在此输入笔记内容…')).toHaveAttribute('data-images-enabled', 'false')
      // The picker list is gone, so a stale pick cannot ride along with the draft.
      expect(screen.queryByText('Meeting notes')).not.toBeInTheDocument()
    })

    it('requires both a title and a body before the draft can be added', () => {
      setPendingAddSource('note')
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      switchToCreateMode()

      const addButton = screen.getByRole('button', { name: '添加' })
      expect(addButton).toBeDisabled()

      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: 'Ideas' } })
      expect(addButton).toBeDisabled()

      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: 'body' } })
      expect(addButton).toBeEnabled()

      // Whitespace-only input is not a body.
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: '   ' } })
      expect(addButton).toBeDisabled()
    })

    it('rejects a whitespace-only title even with a real body', () => {
      setPendingAddSource('note')
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      switchToCreateMode()

      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: 'body' } })
      // The title becomes the item's `source`, which the schema requires to be non-empty
      // *after* trimming — so spaces must not pass the gate.
      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: '   ' } })

      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    })

    it('submits the draft as a single note item with a trimmed title', async () => {
      setPendingAddSource('note')
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      switchToCreateMode()

      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: '  Ideas  ' } })
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: '# Ideas\n\nbody' } })
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenLastCalledWith(
          [{ type: 'note', data: { source: 'Ideas', content: '# Ideas\n\nbody' } }],
          'detect'
        )
      })
      // A drafted note never touches the notes directory.
      expect(mockReadNote).not.toHaveBeenCalled()
    })

    it('ignores notes picked before the switch and keeps the footer count quiet', async () => {
      setPendingAddSource('note')
      mockProjectNotesTree.mockReturnValue([createNoteNode('Meeting notes', '/notes/Meeting notes.md')])
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)

      fireEvent.click(screen.getByRole('checkbox', { name: /Meeting notes/ }))
      expect(screen.getByText('已选 1 个笔记')).toBeInTheDocument()

      switchToCreateMode()

      expect(screen.queryByText('已选 1 个笔记')).not.toBeInTheDocument()

      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: 'Ideas' } })
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: 'body' } })
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenLastCalledWith(
          [{ type: 'note', data: { source: 'Ideas', content: 'body' } }],
          'detect'
        )
      })
    })

    it('keeps the panel open and the draft intact when the submit fails', async () => {
      setPendingAddSource('note')
      mockSubmitKnowledgeItems.mockRejectedValueOnce(new Error('create failed'))
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      switchToCreateMode()

      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: 'Ideas' } })
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: '# Ideas\n\nbody' } })
      fireEvent.click(screen.getByRole('button', { name: '添加' }))

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('添加数据源失败: create failed')
      // The draft is the only copy of what the user just wrote, so a failure must not
      // close the dialog or clear the form.
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(screen.getByPlaceholderText('为这篇笔记取个名字')).toHaveValue('Ideas')
      expect(screen.getByPlaceholderText('在此输入笔记内容…')).toHaveValue('# Ideas\n\nbody')
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('keeps the draft when switching modes back and forth', () => {
      setPendingAddSource('note')
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      switchToCreateMode()

      fireEvent.change(screen.getByPlaceholderText('为这篇笔记取个名字'), { target: { value: 'Ideas' } })
      fireEvent.change(screen.getByPlaceholderText('在此输入笔记内容…'), { target: { value: 'body' } })

      fireEvent.click(screen.getByRole('radio', { name: '导入笔记' }))
      switchToCreateMode()

      expect(screen.getByPlaceholderText('为这篇笔记取个名字')).toHaveValue('Ideas')
      expect(screen.getByPlaceholderText('在此输入笔记内容…')).toHaveValue('body')
    })
  })

  describe('url source (panel)', () => {
    const urlInput = () => screen.getByRole('textbox', { name: '输入网页链接：' })
    const urlItems = (urls: string[]) => urls.map((url) => ({ type: 'url', data: { source: url, url } }))
    const urls = Array.from({ length: 10 }, (_, i) => `https://example.com/${i}`)

    it('shows the parsed target and rejected comma-separated token', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      await user.paste('https://example.com/a,b')
      const preview = document.getElementById('knowledge-source-url-valid')!
      const errors = document.getElementById('knowledge-source-url-errors')!
      expect(within(preview).getByText('https://example.com/a')).toBeInTheDocument()
      expect(within(errors).getByText('第 1 行，第 2 项：b — 请输入完整 HTTP(S) URL。')).toBeInTheDocument()
      expect(urlInput()).toHaveAttribute(
        'aria-describedby',
        'knowledge-source-url-help knowledge-source-url-valid knowledge-source-url-errors'
      )
    })

    it('does not show a preview for a single valid URL', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      await user.paste('https://example.com')
      expect(document.getElementById('knowledge-source-url-valid')).not.toBeInTheDocument()
    })

    it('shows the heading and all ten parsed URLs', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      await user.paste(urls.join('\n'))
      const preview = document.getElementById('knowledge-source-url-valid')!
      expect(within(preview).getByText('Parsed URLs to add:')).toBeInTheDocument()
      expect(within(preview).getAllByRole('listitem')).toHaveLength(11)
      for (const url of urls) expect(within(preview).getByText(url)).toBeInTheDocument()
    })

    it('limits the preview to 100 URLs and reports the remainder', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      const entries = Array.from({ length: 101 }, (_, i) => `https://example.com/${i}`)
      await user.click(urlInput())
      await user.paste(entries.join('\n'))
      const preview = document.getElementById('knowledge-source-url-valid')!
      expect(within(preview).getAllByRole('listitem')).toHaveLength(102)
      for (const url of entries.slice(0, 100)) expect(within(preview).getByText(url)).toBeInTheDocument()
      expect(within(preview).getByText('+1 more')).toBeInTheDocument()
      expect(within(preview).queryByText(entries[100])).not.toBeInTheDocument()
    })

    it.each(['', ' ,\r\n \t,, '])('disables submit for empty or separator-only input: %j', async (value) => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      if (value) await user.paste(value)
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
      expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
    })

    it('submits ten distinct URLs once through detect and closes after acceptance', async () => {
      setPendingAddSource('url')
      const onOpenChange = vi.fn()
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await user.click(urlInput())
      await user.paste(
        urls.slice(0, 3).join('\r\n') + ', ' + urls.slice(3, 6).join('\t') + '\n' + urls.slice(6).join(' ')
      )
      expect(screen.getByText('10 个合法链接待添加')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: '添加' }))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems(urls), 'detect']])
    })

    it('trims a single URL, submits its exact original value, and closes', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await user.click(urlInput())
      await user.paste(' https://example.com ')
      await user.click(screen.getByRole('button', { name: '添加' }))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems(['https://example.com']), 'detect']])
    })

    it('accepts nine valid entries, retains the invalid token, and submits only its correction next', async () => {
      setPendingAddSource('url')
      const onOpenChange = vi.fn()
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      const dialog = screen.getByRole('dialog')
      await user.click(urlInput())
      await user.paste([...urls.slice(0, 4), 'not-a-url', ...urls.slice(4, 9)].join('\n'))
      expect(screen.getByText('第 5 行，第 5 项：not-a-url — 请输入完整 HTTP(S) URL。')).toBeInTheDocument()
      expect(screen.getByText('9 个合法链接待添加')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeEnabled()
      await user.click(screen.getByRole('button', { name: '添加' }))
      expect(await screen.findByRole('status')).toHaveTextContent('已接受 9 项 / 待修正 1 项')
      expect(screen.getByRole('dialog')).toBe(dialog)
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(urlInput()).toHaveValue('not-a-url')
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems(urls.slice(0, 9)), 'detect']])
      await user.clear(urlInput())
      await user.paste(urls[9])
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: '添加' }))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([
        [urlItems(urls.slice(0, 9)), 'detect'],
        [urlItems([urls[9]]), 'detect']
      ])
    })

    it.each(['not-a-url', 'localhost:3000/docs', 'file:///etc/passwd'])(
      'shows all-invalid input immediately without enabling submit: %s',
      async (value) => {
        setPendingAddSource('url')
        const onOpenChange = vi.fn()
        const user = userEvent.setup()
        render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
        await user.type(urlInput(), value)
        expect(screen.getByText(`第 1 行，第 1 项：${value} — 请输入完整 HTTP(S) URL。`)).toBeInTheDocument()
        expect(urlInput()).toHaveAttribute('aria-describedby', 'knowledge-source-url-help knowledge-source-url-errors')
        expect(screen.getByRole('list')).toHaveAttribute('id', 'knowledge-source-url-errors')
        expect(screen.getByRole('list')).toHaveAttribute('aria-live', 'polite')
        expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
        expect(mockSubmitKnowledgeItems).not.toHaveBeenCalled()
        expect(onOpenChange).not.toHaveBeenCalled()
        await user.clear(urlInput())
        expect(urlInput()).toHaveAttribute('aria-describedby', 'knowledge-source-url-help')
        expect(screen.queryByRole('list')).not.toBeInTheDocument()
      }
    )

    it('bounds invalid feedback to 100 entries and reports the remainder', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      await user.paste(Array.from({ length: 105 }, (_, i) => `bad-${i}`).join('\n'))
      expect(screen.getAllByRole('listitem')).toHaveLength(101)
      expect(screen.getByText('+5 more')).toBeInTheDocument()
      expect(within(screen.getByRole('list')).queryByText(/bad-100/)).not.toBeInTheDocument()
    })

    it('keeps the batch unchanged and shows a footer error if submission fails', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      mockSubmitKnowledgeItems.mockRejectedValueOnce(new Error('create failed'))
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      const value = 'https://example.com\nnot-a-url'
      await user.click(urlInput())
      await user.paste(value)
      await user.click(screen.getByRole('button', { name: '添加' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('添加数据源失败: create failed')
      expect(urlInput()).toHaveValue(value)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems(['https://example.com']), 'detect']])
      expect(toast.error).not.toHaveBeenCalled()
      expect(onOpenChange).not.toHaveBeenCalled()
    })

    it('disables editing while the submission is pending', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      let finish!: (result: { status: string }) => void
      mockSubmitKnowledgeItems.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        })
      )
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await user.click(urlInput())
      await user.paste(urls[0])
      await user.click(screen.getByRole('button', { name: '添加' }))
      await waitFor(() => expect(urlInput()).toBeDisabled())
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
      await waitFor(() => expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems([urls[0]]), 'detect']]))
      finish({ status: 'added' })
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    })

    it.each(['added', 'partial', 'conflicts', 'error'])(
      'ignores a late %s result after closing and reopening the URL dialog',
      async (outcome) => {
        setPendingAddSource('url')
        const user = userEvent.setup()
        let finish!: (result: unknown) => void
        let fail!: (error: Error) => void
        mockSubmitKnowledgeItems.mockReturnValueOnce(
          new Promise((resolve, reject) => {
            finish = resolve
            fail = reject
          })
        )
        const onOpenChange = vi.fn()
        const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
        await user.click(urlInput())
        await user.paste(outcome === 'partial' ? `${urls[0]}\nnot-a-url` : urls[0])
        await user.click(screen.getByRole('button', { name: '添加' }))
        await waitFor(() => expect(mockSubmitKnowledgeItems.mock.calls).toHaveLength(1))
        await user.click(screen.getByRole('button', { name: '取消' }))
        expect(onOpenChange).toHaveBeenCalledWith(false)
        rerender(<AddKnowledgeItemDialog open={false} onOpenChange={onOpenChange} />)
        rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
        onOpenChange.mockClear()
        await user.click(urlInput())
        await user.paste(urls[1])

        await act(async () => {
          if (outcome === 'error') {
            fail(new Error('old submission failed'))
          } else {
            finish(
              outcome === 'conflicts'
                ? { status: 'conflicts', conflicts: [{ type: 'url', title: urls[0] }] }
                : { status: 'added' }
            )
          }
        })

        expect(onOpenChange).not.toHaveBeenCalled()
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        expect(urlInput()).toHaveValue(urls[1])
        expect(screen.queryByText('存在同名数据源')).not.toBeInTheDocument()
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(toast.error).not.toHaveBeenCalled()
      }
    )

    it.each([
      ['全部保留', 'rename'],
      ['替换', 'replace']
    ])('replays the valid snapshot on %s without the invalid token', async (label, strategy) => {
      setPendingAddSource('url')
      mockSubmitKnowledgeItems.mockResolvedValueOnce({
        status: 'conflicts',
        conflicts: [{ type: 'url', title: urls[0] }]
      })
      const onOpenChange = vi.fn()
      const user = userEvent.setup()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      const original = `${urls[0]}\n${urls[0]}\nnot-a-url`
      const items = urlItems([urls[0], urls[0]])
      await user.click(urlInput())
      await user.paste(original)
      await user.click(screen.getByRole('button', { name: '添加' }))
      const resolve = await screen.findByRole('button', { name: label })
      expect(urlInput()).toBeDisabled()
      expect(urlInput()).toHaveValue(original)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(onOpenChange).not.toHaveBeenCalled()
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[items, 'detect']])
      await user.click(resolve)
      expect(await screen.findByRole('status')).toHaveTextContent('已接受 2 项 / 待修正 1 项')
      expect(urlInput()).toHaveValue('not-a-url')
      expect(urlInput()).toBeEnabled()
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([
        [items, 'detect'],
        [items, strategy]
      ])
      expect(onOpenChange).not.toHaveBeenCalled()
    })

    it('restores the untouched original input when URL conflict selection is cancelled', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      mockSubmitKnowledgeItems.mockResolvedValueOnce({
        status: 'conflicts',
        conflicts: [{ type: 'url', title: urls[0] }]
      })
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      const original = `${urls[0]}, ${urls[0]}\nnot-a-url`
      await user.click(urlInput())
      await user.paste(original)
      await user.click(screen.getByRole('button', { name: '添加' }))
      await screen.findByText('存在同名数据源')
      await user.click(screen.getAllByRole('button', { name: '取消' }).at(-1)!)
      await waitFor(() => expect(urlInput()).toBeEnabled())
      expect(urlInput()).toHaveValue(original)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(mockSubmitKnowledgeItems.mock.calls).toEqual([[urlItems([urls[0], urls[0]]), 'detect']])
      expect(onOpenChange).not.toHaveBeenCalled()
    })

    it('clears URL input, errors and partial acceptance when reopened', async () => {
      setPendingAddSource('url')
      const user = userEvent.setup()
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      await user.click(urlInput())
      await user.paste(`${urls[0]}\nnot-a-url`)
      await user.click(screen.getByRole('button', { name: '添加' }))
      await screen.findByRole('status')
      rerender(<AddKnowledgeItemDialog open={false} onOpenChange={vi.fn()} />)
      rerender(<AddKnowledgeItemDialog open onOpenChange={vi.fn()} />)
      expect(urlInput()).toHaveValue('')
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    })
  })

  describe('same-name conflict resolution', () => {
    it('surfaces the conflict dialog after a file pick and resolves with keep all', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf')])
      mockSubmitKnowledgeItems
        .mockResolvedValueOnce({ status: 'conflicts', conflicts: [{ type: 'file', title: 'alpha.pdf' }] })
        .mockResolvedValueOnce({ status: 'added' })
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      const keepAll = await screen.findByRole('button', { name: '全部保留' })
      expect(screen.getByText('存在同名数据源')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '替换' })).toBeInTheDocument()
      // The first pass is always a detect; nothing is added yet.
      expect(mockSubmitKnowledgeItems).toHaveBeenNthCalledWith(1, expect.any(Array), 'detect')
      expect(onOpenChange).not.toHaveBeenCalledWith(false)

      fireEvent.click(keepAll)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenNthCalledWith(2, expect.any(Array), 'rename')
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
    })

    it('ignores a late file conflict from the previous knowledge base', async () => {
      let resolve!: (value: unknown) => void
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf')]).mockResolvedValueOnce(null)
      mockSubmitKnowledgeItems.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      const onOpenChange = vi.fn()
      const { rerender } = render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await waitFor(() => expect(mockSubmitKnowledgeItems).toHaveBeenCalledOnce())
      const previous = mockUseKnowledgePage.getMockImplementation()!
      mockUseKnowledgePage.mockImplementation(() => ({ ...previous(), selectedBaseId: 'base-b' }))
      rerender(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)
      await act(async () => resolve({ status: 'conflicts', conflicts: [{ type: 'file', title: 'alpha.pdf' }] }))
      expect(screen.queryByRole('button', { name: '替换' })).not.toBeInTheDocument()
      expect(mockSubmitKnowledgeItems).toHaveBeenCalledOnce()
    })

    it('resolves the conflict dialog with replace', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile(' alpha.pdf')])
      mockSubmitKnowledgeItems
        .mockResolvedValueOnce({ status: 'conflicts', conflicts: [{ type: 'file', title: ' alpha.pdf' }] })
        .mockResolvedValueOnce({ status: 'added' })
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      const replace = await screen.findByRole('button', { name: '替换' })
      expect(screen.getByText('␣alpha.pdf')).toBeVisible()
      fireEvent.click(replace)

      await waitFor(() => {
        expect(mockSubmitKnowledgeItems).toHaveBeenNthCalledWith(2, expect.any(Array), 'replace')
      })
      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
    })

    it('cancelling the conflict on a direct-pick source closes the whole flow', async () => {
      mockFileSelect.mockResolvedValueOnce([createSelectedFile('alpha.pdf')])
      mockSubmitKnowledgeItems.mockResolvedValueOnce({
        status: 'conflicts',
        conflicts: [{ type: 'file', title: 'alpha.pdf' }]
      })
      const onOpenChange = vi.fn()
      render(<AddKnowledgeItemDialog open onOpenChange={onOpenChange} />)

      fireEvent.click(await screen.findByRole('button', { name: '取消' }))

      await waitFor(() => {
        expect(onOpenChange).toHaveBeenCalledWith(false)
      })
      // Only the detect pass ran; nothing was added.
      expect(mockSubmitKnowledgeItems).toHaveBeenCalledTimes(1)
    })
  })
})
