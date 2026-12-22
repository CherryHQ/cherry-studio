import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentType, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { safeOpen } from '@renderer/utils/file/safeOpen'
import { normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import type { AbsoluteFilePath } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

const mocks = vi.hoisted(() => ({
  ipcApiRequest: vi.fn(),
  textPreview: vi.fn(),
  selectionGate: null as Promise<void> | null
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcApiRequest }
}))

vi.mock('@cherrystudio/ui', async () => ({
  ErrorBoundary: (await import('@cherrystudio/ui/components/primitives/error-boundary')).ErrorBoundary,
  EmptyState: ({
    icon: Icon,
    title,
    description,
    actionLabel,
    onAction,
    detail
  }: {
    icon?: ComponentType<{ size?: number }>
    title?: string
    description?: string
    actionLabel?: string
    onAction?: () => void
    detail?: ReactNode
  }) => (
    <div data-testid="empty-state">
      {Icon ? <Icon /> : null}
      <div>{title}</div>
      <div>{description}</div>
      {actionLabel && onAction ? (
        <button type="button" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
      {detail}
    </div>
  ),
  Button: MockCherrystudioUI.Button,
  ScrollArea: MockCherrystudioUI.ScrollArea
}))

vi.mock('@renderer/utils/file/safeOpen', () => ({
  safeOpen: vi.fn(() => Promise.resolve())
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('../plugins/text/textFilePreviewPlugin', () => ({
  textFilePreviewPlugin: {
    id: 'text',
    extensions: [],
    load: async () => ({
      default: ({ onSelectionReference }: { onSelectionReference?: (reference: unknown) => void }) => {
        mocks.textPreview()
        return (
          <div data-testid="text-file-preview">
            <button
              type="button"
              onClick={async () => {
                if (mocks.selectionGate) await mocks.selectionGate
                onSelectionReference?.(SELECTION_REFERENCE_FIXTURE)
              }}>
              report-selection
            </button>
          </div>
        )
      }
    })
  }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { FilePreview } from '../FilePreview'

const SELECTION_REFERENCE_FIXTURE = {
  path: '/tmp/notes.txt',
  anchor: { format: 'docx', paragraph: 0 },
  excerpt: 'hello',
  fileStamp: { size: 1, mtimeMs: 1 }
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

beforeEach(() => {
  mocks.selectionGate = null
  mocks.ipcApiRequest.mockResolvedValue({
    kind: 'file',
    type: 'other',
    size: 1,
    createdAt: 1,
    modifiedAt: 1,
    mime: 'application/octet-stream'
  })
})

describe('FilePreview', () => {
  it('rejects old async selections while refreshed metadata is pending and accepts new selections afterwards', async () => {
    const user = userEvent.setup()
    const metadata = { kind: 'file', type: 'text', size: 1, modifiedAt: 1 }
    mocks.ipcApiRequest.mockResolvedValue(metadata)
    const capture = vi.fn()
    const props = { filePath: '/tmp/notes.txt' as AbsoluteFilePath, onSelectionReference: capture }
    const view = render(<FilePreview {...props} refreshKey={0} />)
    let finishSelection!: () => void
    mocks.selectionGate = new Promise<void>((resolve) => {
      finishSelection = resolve
    })
    await user.click(await screen.findByRole('button', { name: 'report-selection' }))

    let finishMetadata!: (value: typeof metadata) => void
    mocks.ipcApiRequest.mockReturnValueOnce(
      new Promise<typeof metadata>((resolve) => {
        finishMetadata = resolve
      })
    )
    view.rerender(<FilePreview {...props} refreshKey={1} />)
    await act(async () => {
      finishSelection()
    })
    expect(capture).not.toHaveBeenCalled()

    await act(async () => {
      finishMetadata(metadata)
    })
    mocks.selectionGate = null
    await user.click(screen.getByRole('button', { name: 'report-selection' }))
    await waitFor(() => expect(capture).toHaveBeenCalledExactlyOnceWith(SELECTION_REFERENCE_FIXTURE))
  })

  it('shows unsupported state for an existing binary file without a preview plugin', async () => {
    render(<FilePreview filePath={'/tmp/report.zip' as AbsoluteFilePath} />)

    expect(await screen.findByText('file_preview.unsupported.title')).toBeInTheDocument()
    expect(screen.getByText('file_preview.unsupported.description')).toBeInTheDocument()
    expect(screen.getByText('file_preview.unsupported.title').closest('[data-ui~="file-preview.view"]')).not.toBeNull()
  })

  it('contains invalid paths in an inline state', () => {
    render(<FilePreview filePath={'relative/report.pdf' as AbsoluteFilePath} />)

    expect(screen.getByText('file_preview.invalid_path.title')).toBeInTheDocument()
    expect(screen.getByText('file_preview.invalid_path.description')).toBeInTheDocument()
  })

  it('opens unsupported files with the default app through safeOpen', async () => {
    const path = '/tmp/report.zip'
    render(<FilePreview filePath={path as AbsoluteFilePath} />)

    fireEvent.click(await screen.findByRole('button', { name: 'file_preview.unsupported.action' }))

    expect(safeOpen).toHaveBeenCalledWith(createFilePathHandle(normalizeFilePreviewPath(path)))
  })

  it('does not offer an external open for invalid paths', () => {
    render(<FilePreview filePath={'relative/report.pdf' as AbsoluteFilePath} />)

    expect(screen.queryByRole('button', { name: 'file_preview.unsupported.action' })).not.toBeInTheDocument()
  })

  it('keeps directories out of file preview plugins', async () => {
    mocks.ipcApiRequest.mockResolvedValueOnce({
      kind: 'directory',
      size: 0,
      createdAt: 1,
      modifiedAt: 1
    })

    render(<FilePreview filePath={'/tmp/artifacts.md' as AbsoluteFilePath} />)

    expect(await screen.findByText('file_preview.directory.title')).toBeInTheDocument()
    expect(mocks.ipcApiRequest).toHaveBeenCalledOnce()
  })

  it('shows an unavailable state when metadata cannot be read', async () => {
    mocks.ipcApiRequest.mockRejectedValueOnce(new Error('ENOENT'))

    render(<FilePreview filePath={'/tmp/missing.txt' as AbsoluteFilePath} />)

    expect(await screen.findByText('file_preview.unavailable.title')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'file_preview.unsupported.action' })).not.toBeInTheDocument()
  })

  it.each(['absent', 'rejected'])('shows the in-app description when internal metadata is %s', async (result) => {
    if (result === 'absent') {
      mocks.ipcApiRequest.mockResolvedValueOnce(null)
    } else {
      mocks.ipcApiRequest.mockRejectedValueOnce(new Error('EACCES'))
    }

    render(<FilePreview filePath={'/data/Files/id.pdf' as AbsoluteFilePath} origin="internal" />)

    expect(await screen.findByText('file_preview.unavailable.title')).toBeInTheDocument()
    expect(screen.getByText('file_preview.unavailable.internal_description')).toBeInTheDocument()
    expect(screen.queryByText('file_preview.unavailable.description')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'file_preview.unsupported.action' })).not.toBeInTheDocument()
  })

  it.each(['external', undefined] as const)(
    'keeps the generic unavailable description for origin %s',
    async (origin) => {
      mocks.ipcApiRequest.mockResolvedValueOnce(null)

      render(<FilePreview filePath={'/tmp/missing.txt' as AbsoluteFilePath} {...(origin ? { origin } : {})} />)

      expect(await screen.findByText('file_preview.unavailable.title')).toBeInTheDocument()
      expect(screen.getByText('file_preview.unavailable.description')).toBeInTheDocument()
    }
  )

  it('falls back to text preview for text content with an unknown extension', async () => {
    mocks.ipcApiRequest.mockResolvedValueOnce({
      kind: 'file',
      type: 'text',
      size: 1,
      createdAt: 1,
      modifiedAt: 1,
      mime: 'text/plain'
    })

    render(<FilePreview filePath={'/tmp/Dockerfile.generated' as AbsoluteFilePath} />)

    expect(await screen.findByTestId('text-file-preview')).toBeInTheDocument()
    expect(mocks.textPreview).toHaveBeenCalledTimes(1)
  })

  it('forwards plugin selection references to the host callback verbatim', async () => {
    mocks.ipcApiRequest.mockResolvedValueOnce({
      kind: 'file',
      type: 'text',
      size: 1,
      createdAt: 1,
      modifiedAt: 1,
      mime: 'text/plain'
    })
    const onSelectionReference = vi.fn()

    render(<FilePreview filePath={'/tmp/notes.txt' as AbsoluteFilePath} onSelectionReference={onSelectionReference} />)

    fireEvent.click(await screen.findByRole('button', { name: 'report-selection' }))

    expect(onSelectionReference).toHaveBeenCalledWith(SELECTION_REFERENCE_FIXTURE)
  })
})

vi.mock('@renderer/services/fileObservation', async () => {
  const { mockFileObservationService } = await import('@test-mocks/renderer/FileObservationService')
  return { fileObservationService: mockFileObservationService }
})
