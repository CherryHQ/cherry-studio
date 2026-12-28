import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Editor } from '@tiptap/core'
import { AllSelection, NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import { EditorContent, useEditor } from '@tiptap/react'
import { Folder } from 'lucide-react'
import { type HTMLAttributes, type ReactNode, type TextareaHTMLAttributes, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUI from '@cherrystudio/ui'
import { COMPOSER_FILE_KIND, type FileMetadata } from '@renderer/types/file'
import { type AbsoluteFilePath, FILE_TYPE } from '@shared/types/file'

import { serializeComposerDocument } from '../composerDraft'
import { insertComposerTokenAtCursor } from '../composerInputAdapter'
import { createComposerEditorPreset } from '../composerPreset'
import { COMPOSER_TOKEN_NODE_NAME } from '../ComposerTokenNode'
import { createPromptVariableContent, selectPromptVariableToken } from '../promptVariables'
import { PromptVariableToken } from '../PromptVariableToken'
import {
  ACTIVE_COMPOSER_INPUT_TOKEN_KINDS,
  type ComposerDraftToken,
  createComposerSkillCommandToken,
  type PromptVariableComposerInputToken
} from '../tokens'
import { composerInputTokenComponentByKind, ComposerToken, FileComposerToken } from '../tokenView'
import { buildComposerQueuedPayload } from '../variants/shared/composerQueuedPayload'

const ipcRequestMock = vi.hoisted(() => vi.fn())
const imagePreviewShowMock = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: ipcRequestMock
  }
}))

vi.mock('@renderer/services/ImagePreviewService', () => ({
  ImagePreviewService: {
    show: imagePreviewShowMock
  }
}))

vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: ({ hostname, alt }: { hostname: string; alt: string }) => (
    <img data-testid="favicon" data-hostname={hostname} alt={alt} />
  )
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { Button } = await importOriginal<typeof CherryUI>()
  const React = await import('react')
  const PopoverContext = React.createContext<{
    open: boolean
    triggerRef: { current: HTMLElement | null }
  }>({ open: false, triggerRef: { current: null } })

  return {
    Button,
    ScrollArea: MockCherrystudioUI.ScrollArea,
    NormalTooltip: ({
      children,
      content,
      contentProps,
      showArrow
    }: {
      children: ReactNode
      content: ReactNode
      contentProps?: { className?: string }
      showArrow?: boolean
    }) => {
      const trigger = React.isValidElement(children)
        ? // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Radix asChild slot behavior
          React.cloneElement(children, { 'data-tooltip-trigger': 'true' } as Record<string, unknown>)
        : children

      return (
        <span
          data-content-class-name={contentProps?.className}
          data-show-arrow={String(showArrow)}
          data-testid="composer-token-tooltip">
          {trigger}
          <span data-testid="composer-token-tooltip-content">{content}</span>
        </span>
      )
    },
    Popover: ({ children, open }: { children: ReactNode; open?: boolean }) => {
      const triggerRef = React.useRef<HTMLElement | null>(null)

      return (
        <PopoverContext value={{ open: Boolean(open), triggerRef }}>
          <span data-open={String(Boolean(open))} data-testid="composer-token-popover">
            {children}
          </span>
        </PopoverContext>
      )
    },
    PopoverContent: ({
      ref,
      children,
      className,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      collisionPadding: _collisionPadding,
      onOpenAutoFocus,
      onCloseAutoFocus,
      onEscapeKeyDown: _onEscapeKeyDown,
      ...props
    }: HTMLAttributes<HTMLDivElement> & {
      align?: string
      side?: string
      sideOffset?: number
      collisionPadding?: number
      onOpenAutoFocus?: (event: { preventDefault: () => void }) => void
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void
      onEscapeKeyDown?: () => void
    } & { ref?: { current: HTMLDivElement | null } }) => {
      const { open, triggerRef } = React.use(PopoverContext)
      const contentRef = React.useRef<HTMLDivElement | null>(null)
      const previousOpenRef = React.useRef(open)

      React.useEffect(() => {
        if (!open) return

        let defaultPrevented = false
        onOpenAutoFocus?.({
          preventDefault: () => {
            defaultPrevented = true
          }
        })

        if (!defaultPrevented) {
          contentRef.current
            ?.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
            ?.focus()
        }
      }, [onOpenAutoFocus, open])

      React.useEffect(() => {
        if (previousOpenRef.current && !open) {
          let defaultPrevented = false
          onCloseAutoFocus?.({
            preventDefault: () => {
              defaultPrevented = true
            }
          })

          if (!defaultPrevented) {
            triggerRef.current?.focus()
          }
        }
        previousOpenRef.current = open
      }, [onCloseAutoFocus, open, triggerRef])

      if (!open) return null

      const setContentRef = (node: HTMLDivElement | null) => {
        contentRef.current = node
        if (ref) {
          ref.current = node
        }
      }

      return (
        <div {...props} ref={setContentRef} className={className} data-testid="composer-token-popover-content">
          {children}
        </div>
      )
    },
    PopoverAnchor: ({ children }: { children: ReactNode }) => <>{children}</>,
    Textarea: {
      Input: ({
        ref,
        ...props
      }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) => (
        <textarea ref={ref} {...props} />
      )
    },
    PopoverTrigger: ({ children, asChild: _asChild }: { children: ReactNode; asChild?: boolean }) => {
      const { triggerRef } = React.use(PopoverContext)

      if (!React.isValidElement(children)) return children

      const childRef = (children.props as { ref?: React.Ref<HTMLElement> }).ref
      const setTriggerRef = (node: HTMLElement | null) => {
        triggerRef.current = node
        if (typeof childRef === 'function') {
          childRef(node)
        } else if (childRef && 'current' in childRef) {
          childRef.current = node
        }
      }

      // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Radix asChild slot behavior
      return React.cloneElement(children, {
        'data-popover-trigger': 'true',
        ref: setTriggerRef
      } as Record<string, unknown>)
    }
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const readPastedTextMock = vi.fn()

beforeEach(() => {
  MockCacheUtils.resetMocks()
  ipcRequestMock.mockReset()
  ipcRequestMock.mockImplementation(async (route: string, input: { path: string }) =>
    route === 'file.read_text' ? readPastedTextMock(input.path) : undefined
  )
  imagePreviewShowMock.mockReset()
  imagePreviewShowMock.mockResolvedValue(undefined)
  readPastedTextMock.mockReset()
  readPastedTextMock.mockResolvedValue('第一段粘贴文本\n第二段粘贴文本')
})

const promptVariableToken: PromptVariableComposerInputToken = {
  id: 'prompt-variable:0:city',
  kind: 'promptVariable',
  label: 'city',
  description: '${city}',
  promptText: '${city}'
}

function createFileMetadata(overrides: Partial<FileMetadata>): FileMetadata {
  return {
    id: 'file-1',
    name: 'file-1.txt',
    origin_name: 'file-1.txt',
    path: '/tmp/file-1.txt',
    size: 1024,
    ext: '.txt',
    type: FILE_TYPE.TEXT,
    created_at: '2026-05-29T00:00:00.000Z',
    count: 1,
    ...overrides
  }
}

function ComposerEditorHarness({
  onEditor,
  text = 'go ${city}'
}: {
  onEditor: (editor: Editor) => void
  text?: string
}) {
  const editor = useEditor({
    extensions: createComposerEditorPreset(),
    content: createPromptVariableContent(text)
  })

  useEffect(() => {
    if (editor) onEditor(editor)
  }, [editor, onEditor])

  return <EditorContent editor={editor} />
}

function findComposerTokenPosition(editor: Editor): number {
  let tokenPosition = -1
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === COMPOSER_TOKEN_NODE_NAME) tokenPosition = position
  })
  return tokenPosition
}

function getRenderedFileToken(container: HTMLElement) {
  const token = container.querySelector('[data-composer-token-kind="file"]')
  expect(token).toBeInTheDocument()
  return token as HTMLElement
}

function getFileTokenTrigger(container: HTMLElement) {
  return getTokenTrigger(container, 'file')
}

function getTokenTrigger(container: HTMLElement, kind: string) {
  const token = container.querySelector(`[data-composer-token-kind="${kind}"]`)
  expect(token).toBeInTheDocument()
  const trigger = token?.closest('[data-popover-trigger="true"]')
  expect(trigger).toBeInTheDocument()
  return trigger as HTMLElement
}

async function openFileTokenPopover(container: HTMLElement) {
  const user = userEvent.setup()
  const trigger = getFileTokenTrigger(container)
  await user.hover(trigger)
  await waitFor(() => expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'true'))
  return trigger
}

function expectNoComposerTokenPopover(container: HTMLElement) {
  expect(container.querySelector('[data-popover-trigger="true"]')).toBeNull()
  expect(screen.queryByTestId('composer-token-popover')).toBeNull()
  expect(screen.queryByTestId('composer-token-popover-content')).toBeNull()
}

function expectFileTokenVariant(container: HTMLElement, variant: string) {
  const token = getRenderedFileToken(container)
  expect(token).toHaveAttribute('data-file-token-variant', variant)
  expect(token.querySelector(`[data-file-token-icon="${variant}"]`)).toBeInTheDocument()
  return token
}

function expectTokenPathTooltip(container: HTMLElement, path: string, sizeLabel?: string) {
  expectNoComposerTokenPopover(container)

  const tooltipContent = screen.getByTestId('composer-token-tooltip-content')
  const pathText = tooltipContent.querySelector('[data-token-path]')
  const sizeText = tooltipContent.querySelector('[data-token-size]')

  expect(pathText).toHaveTextContent(path)
  if (sizeLabel) {
    expect(sizeText).toHaveTextContent(sizeLabel)
  } else {
    expect(sizeText).toBeNull()
  }
}

describe('ComposerToken', () => {
  it('maps active composer token kinds to explicit components', () => {
    expect(Object.keys(composerInputTokenComponentByKind).toSorted()).toEqual(
      [...ACTIVE_COMPOSER_INPUT_TOKEN_KINDS].toSorted()
    )
  })

  it('renders image file tokens with image variant metadata and preview', async () => {
    const { container } = render(
      <ComposerToken
        token={{
          id: 'file:image',
          kind: 'file',
          label: 'avatar-preview.png',
          payload: createFileMetadata({
            id: 'image-file',
            name: 'avatar-preview.png',
            origin_name: 'avatar-preview.png',
            path: '/tmp/avatar-preview.png',
            size: 1536,
            ext: '.png',
            type: FILE_TYPE.IMAGE
          })
        }}
      />
    )

    expectFileTokenVariant(container, 'image')
    await openFileTokenPopover(container)
    const popoverContent = screen.getByTestId('composer-token-popover-content')

    const imagePreview = screen.getByAltText('avatar-preview.png')
    expect(imagePreview).toHaveAttribute('src', 'file:///tmp/avatar-preview.png')

    fireEvent.error(imagePreview)
    expect(screen.queryByAltText('avatar-preview.png')).not.toBeInTheDocument()
    expect(popoverContent).toHaveTextContent('chat.input.image_preview_failed')
  })

  it('keeps screenshot previews usable across token removal and undo without leaking URLs', async () => {
    const user = userEvent.setup()
    const createUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:first')
      .mockReturnValueOnce('blob:undo')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const blob = new Blob(['image'], { type: 'image/png' })
    const token = {
      id: 'file:shot',
      kind: 'file' as const,
      label: 'shot.png',
      payload: {
        fileTokenSourceId: 'shot',
        name: 'shot.png',
        origin_name: 'shot.png',
        type: FILE_TYPE.IMAGE,
        ext: '.png',
        size: blob.size,
        blob
      }
    }

    try {
      const first = render(<FileComposerToken token={token} />)
      await openFileTokenPopover(first.container)
      expect(screen.getByAltText('shot.png')).toHaveAttribute('src', 'blob:first')
      first.unmount()
      expect(revokeUrl).toHaveBeenCalledWith('blob:first')

      const restored = render(<FileComposerToken token={token} />)
      await openFileTokenPopover(restored.container)
      expect(screen.getByAltText('shot.png')).toHaveAttribute('src', 'blob:undo')
      expect(createUrl).toHaveBeenLastCalledWith(blob)
      await user.click(getFileTokenTrigger(restored.container))
      expect(imagePreviewShowMock).toHaveBeenCalledWith(blob)
      restored.unmount()
      expect(revokeUrl).toHaveBeenCalledWith('blob:undo')
    } finally {
      createUrl.mockRestore()
      revokeUrl.mockRestore()
    }
  })

  it('previews image chips and removes them with mouse and keyboard', async () => {
    const user = userEvent.setup()
    const onRemove = vi.fn()
    const { container } = render(
      <FileComposerToken
        selected
        onRemove={onRemove}
        removeLabel="删除"
        token={{
          id: 'file:image-icon-preview',
          kind: 'file',
          label: 'avatar-preview.png',
          payload: createFileMetadata({
            id: 'image-icon-preview-file',
            name: 'avatar-preview.png',
            origin_name: 'avatar-preview.png',
            path: '/tmp/avatar-preview.png',
            ext: '.png',
            type: FILE_TYPE.IMAGE
          })
        }}
      />
    )

    const token = getRenderedFileToken(container)
    expect(token).toHaveTextContent('avatar-preview.png')

    const removeButton = screen.getByRole('button', { name: '删除' })

    const trigger = await openFileTokenPopover(container)
    expect(screen.getByAltText('avatar-preview.png')).toBeInTheDocument()

    await user.click(trigger)
    expect(imagePreviewShowMock).toHaveBeenCalledWith('file:///tmp/avatar-preview.png')
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'false')

    await user.click(removeButton)
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(imagePreviewShowMock).toHaveBeenCalledTimes(1)

    onRemove.mockClear()
    removeButton.focus()
    await user.keyboard('{Enter}')
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(imagePreviewShowMock).toHaveBeenCalledTimes(1)
  })

  it('activates a sent image preview from the keyboard instead of opening its hover card', () => {
    const onActivate = vi.fn()
    const { container } = render(
      <FileComposerToken
        readOnly
        onReadOnlyFilePreviewActivate={onActivate}
        readOnlyFilePreview={{ url: 'file:///tmp/avatar-preview.png', mediaType: 'image/png' }}
        token={{
          id: 'file:sent-image',
          kind: 'file',
          label: 'avatar-preview.png',
          payload: createFileMetadata({
            name: 'avatar-preview.png',
            origin_name: 'avatar-preview.png',
            path: '/tmp/avatar-preview.png',
            ext: '.png',
            type: FILE_TYPE.IMAGE
          })
        }}
      />
    )

    const trigger = getFileTokenTrigger(container)
    fireEvent.keyDown(trigger, { key: 'Enter' })

    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'false')
  })

  it('uses a type icon for sent images through the generic composer token entry', () => {
    const { container } = render(
      <ComposerToken
        readOnly
        readOnlyFilePreview={{ url: 'file:///tmp/sent-image.png', mediaType: 'image/png' }}
        token={{ id: 'file:sent-image', kind: 'file', label: 'sent-image.png' }}
      />
    )

    const token = getRenderedFileToken(container)
    expect(token).toHaveTextContent('sent-image.png')
    expect(token.querySelector('img')).toBeNull()
    expect(token.querySelector('[data-icon]')).toHaveAttribute('data-icon', 'material-icon-theme:image')
  })

  it('renders the type glyph from the app-wide file icon mapping', () => {
    const { container } = render(<ComposerToken token={{ id: 'file:ts', kind: 'file', label: 'agents.ts' }} />)

    const iconSlot = container.querySelector('[data-file-token-icon="code"]')
    expect(iconSlot?.querySelector('[data-icon]')).toHaveAttribute('data-icon', 'material-icon-theme:typescript')
  })

  it('opens an editable Markdown attachment with the injected file preview action by pointer or keyboard', async () => {
    const user = userEvent.setup()
    const previewInputFile = vi.fn()
    render(
      <ComposerToken
        onFilePreviewActivate={previewInputFile}
        token={{
          id: 'file:markdown',
          kind: 'file',
          label: 'requirements.md',
          payload: createFileMetadata({
            name: 'managed-file.md',
            origin_name: 'requirements.md',
            path: '/tmp/managed-file.md',
            ext: '.md',
            type: FILE_TYPE.TEXT
          })
        }}
      />
    )

    const attachment = screen.getByRole('button', { name: 'requirements.md' })
    await user.click(attachment)

    expect(previewInputFile).toHaveBeenCalledWith({
      displayName: 'requirements.md',
      previewPath: '/tmp/managed-file.md'
    })

    previewInputFile.mockClear()
    attachment.focus()
    await user.keyboard('{Enter}')

    expect(previewInputFile).toHaveBeenCalledWith({
      displayName: 'requirements.md',
      previewPath: '/tmp/managed-file.md'
    })
  })

  it('opens an editable Office attachment with the injected file preview action', async () => {
    const user = userEvent.setup()
    const previewInputFile = vi.fn()
    render(
      <ComposerToken
        onFilePreviewActivate={previewInputFile}
        token={{
          id: 'file:docx',
          kind: 'file',
          label: 'report.docx',
          payload: createFileMetadata({
            name: 'report.docx',
            origin_name: 'report.docx',
            path: '/tmp/report.docx',
            ext: '.docx',
            type: FILE_TYPE.DOCUMENT
          })
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'report.docx' }))

    expect(previewInputFile).toHaveBeenCalledWith({
      displayName: 'report.docx',
      previewPath: '/tmp/report.docx'
    })
  })

  it('opens a sent Markdown attachment from its managed file URL with the injected file preview action', async () => {
    const user = userEvent.setup()
    const previewInputFile = vi.fn()
    render(
      <FileComposerToken
        readOnly
        onFilePreviewActivate={previewInputFile}
        readOnlyFilePreview={{ url: 'file:///tmp/message-files/managed-file.md', mediaType: 'text/markdown' }}
        token={{
          id: 'file:sent-markdown',
          kind: 'file',
          label: 'requirements.md',
          payload: createFileMetadata({
            name: 'managed-file.md',
            origin_name: 'requirements.md',
            path: '/tmp/original-file.md',
            ext: '.md',
            type: FILE_TYPE.TEXT
          })
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'requirements.md' }))

    expect(previewInputFile).toHaveBeenCalledWith({
      displayName: 'requirements.md',
      previewPath: '/tmp/message-files/managed-file.md',
      mediaType: 'text/markdown'
    })
  })

  it('opens a sent Office attachment from its managed file URL with the injected file preview action', async () => {
    const user = userEvent.setup()
    const previewInputFile = vi.fn()
    render(
      <FileComposerToken
        readOnly
        onFilePreviewActivate={previewInputFile}
        readOnlyFilePreview={{
          url: 'file:///tmp/message-files/report.docx',
          mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }}
        token={{
          id: 'file:sent-docx',
          kind: 'file',
          label: 'report.docx'
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'report.docx' }))

    expect(previewInputFile).toHaveBeenCalledWith({
      displayName: 'report.docx',
      previewPath: '/tmp/message-files/report.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
  })

  it.each([
    [39_321_576, '37 MiB (39,321,576 B)'],
    [39_321_577, '37 MiB (39,321,577 B)'],
    [40_000_000, '38 MiB (40,000,000 B)']
  ])('shows the exact WAV size at %i bytes for comparison with the audio limit', (size, expected) => {
    const file = createFileMetadata({
      name: 'clip.wav',
      origin_name: 'clip.wav',
      path: '/tmp/clip.wav',
      size,
      ext: '.wav',
      type: FILE_TYPE.AUDIO
    })
    const { container } = render(
      <ComposerToken token={{ id: 'file:audio', kind: 'file', label: 'clip.wav', payload: file }} />
    )

    expectTokenPathTooltip(container, file.path, expected)
  })

  it('renders text and code file tokens with code variant metadata', () => {
    const { container } = render(
      <ComposerToken
        token={{
          id: 'file:text',
          kind: 'file',
          label: 'config.schema.ts',
          payload: createFileMetadata({
            name: 'config.schema.ts',
            origin_name: 'config.schema.ts',
            path: '/tmp/config.schema.ts',
            size: 3072,
            ext: '.ts',
            type: FILE_TYPE.TEXT
          })
        }}
      />
    )

    expectTokenPathTooltip(container, '/tmp/config.schema.ts', '3.0 KiB (3,072 B)')
  })

  it('shows pasted text preview with a right-aligned restore action', async () => {
    const onRemove = vi.fn()
    const onShowInInput = vi.fn()
    const { container } = render(
      <div data-testid="editor-keydown-boundary">
        <FileComposerToken
          token={{
            id: 'file:pasted-text',
            kind: 'file',
            label: '已粘贴的文本.txt',
            payload: createFileMetadata({
              name: 'pasted_text.txt',
              origin_name: '已粘贴的文本.txt',
              path: '/tmp/pasted_text.txt',
              size: 23552,
              ext: '.txt',
              type: FILE_TYPE.TEXT,
              composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
            })
          }}
          onRemove={onRemove}
          removeLabel="删除"
          tooltipActions={
            <button type="button" onClick={onShowInInput}>
              在文本框中显示
            </button>
          }
        />
      </div>
    )

    const trigger = getFileTokenTrigger(container)
    expect(trigger).toHaveAttribute('role', 'button')
    expect(trigger).toHaveAttribute('tabindex', '0')
    expect(trigger).toHaveAccessibleName('已粘贴的文本.txt')
    const removeButton = container.querySelector('[data-composer-token-remove]') as HTMLButtonElement
    expect(removeButton).toBeInTheDocument()
    expect(removeButton).toHaveAttribute('aria-label', '删除')
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'false')
    const nativeEditorKeyDown = vi.fn()
    screen.getByTestId('editor-keydown-boundary').addEventListener('keydown', nativeEditorKeyDown)

    fireEvent.focus(trigger)
    fireEvent.keyDown(trigger, { key: 'Enter' })
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'true')
    expect(nativeEditorKeyDown).not.toHaveBeenCalled()

    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'false')
    expect(screen.queryByTestId('composer-token-popover-content')).toBeNull()
    expect(nativeEditorKeyDown).not.toHaveBeenCalled()

    fireEvent.keyDown(trigger, { key: ' ' })
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'true')
    expect(nativeEditorKeyDown).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('composer-token-popover-content')).toHaveTextContent('第一段粘贴文本')
    )
    expect(readPastedTextMock).toHaveBeenCalledWith('/tmp/pasted_text.txt')
    expect(screen.getByTestId('composer-token-popover-content')).toHaveTextContent('第二段粘贴文本')

    const textScrollbar = document.querySelector('[data-file-token-text-scrollbar]')!

    const textPreview = textScrollbar.querySelector('pre')
    expect(textPreview).toHaveTextContent('第一段粘贴文本')
    const showInInputButton = screen.getByRole('button', { name: '在文本框中显示' })
    expect(showInInputButton).toBeInTheDocument()
    expect(showInInputButton).toHaveFocus()

    fireEvent.blur(trigger, { relatedTarget: showInInputButton })
    fireEvent.focus(showInInputButton)
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'true')

    fireEvent.click(showInInputButton)
    expect(onShowInInput).toHaveBeenCalledTimes(1)

    fireEvent.click(removeButton)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('reloads pasted text after the bounded preview cache expires', async () => {
    let now = 1_800_000_000_000
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const token = {
      id: 'file:pasted-text-cache-expiry',
      kind: 'file' as const,
      label: 'cache-expiry.txt',
      payload: createFileMetadata({
        name: 'cache-expiry.txt',
        origin_name: 'cache-expiry.txt',
        path: '/tmp/cache-expiry.txt',
        ext: '.txt',
        type: FILE_TYPE.TEXT,
        composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
      })
    }

    try {
      const first = render(<FileComposerToken token={token} />)
      await openFileTokenPopover(first.container)
      await waitFor(() => expect(readPastedTextMock).toHaveBeenCalledTimes(1))
      first.unmount()

      now += 5 * 60 * 1000 + 1
      readPastedTextMock.mockResolvedValueOnce('refreshed pasted text')
      const second = render(<FileComposerToken token={token} />)
      await openFileTokenPopover(second.container)

      await waitFor(() => {
        expect(readPastedTextMock).toHaveBeenCalledTimes(2)
        expect(screen.getByTestId('composer-token-popover-content')).toHaveTextContent('refreshed pasted text')
      })
    } finally {
      dateNow.mockRestore()
    }
  })

  it('keeps sent pasted-text hover preview while click opens the external preview target', async () => {
    const user = userEvent.setup()
    const onActivate = vi.fn()
    const { container } = render(
      <FileComposerToken
        readOnly
        onReadOnlyFilePreviewActivate={onActivate}
        readOnlyFilePreview={{
          url: 'file:///tmp/pasted_text.txt',
          mediaType: 'text/plain',
          composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
        }}
        token={{
          id: 'file:pasted-text',
          kind: 'file',
          label: '已粘贴的文本.txt',
          payload: createFileMetadata({
            name: 'pasted_text.txt',
            origin_name: '已粘贴的文本.txt',
            path: '/tmp/pasted_text.txt',
            size: 23552,
            ext: '.txt',
            type: FILE_TYPE.TEXT,
            composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
          })
        }}
      />
    )

    const trigger = getFileTokenTrigger(container)
    await user.hover(trigger)
    await waitFor(() => expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'true'))
    await waitFor(() =>
      expect(screen.getByTestId('composer-token-popover-content')).toHaveTextContent('第一段粘贴文本')
    )

    fireEvent.click(trigger)

    expect(onActivate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'file:///tmp/pasted_text.txt',
        mediaType: 'text/plain',
        composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
      }),
      expect.objectContaining({ id: 'file:pasted-text', label: '已粘贴的文本.txt' })
    )

    fireEvent.keyDown(trigger, { key: 'Enter' })

    expect(onActivate).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('composer-token-popover')).toHaveAttribute('data-open', 'false')
  })

  it('shows the original local path on a sent file and still activates the managed preview', () => {
    const onActivate = vi.fn()
    const onFilePreviewActivate = vi.fn()
    const { container } = render(
      <FileComposerToken
        readOnly
        onFilePreviewActivate={onFilePreviewActivate}
        onReadOnlyFilePreviewActivate={onActivate}
        readOnlyFilePreview={{
          url: 'file:///tmp/message-files/managed-file.md',
          mediaType: 'text/markdown',
          originalPath: '/Users/alice/requirements.md' as AbsoluteFilePath
        }}
        token={{
          id: 'file:sent-markdown',
          kind: 'file',
          label: 'requirements.md'
        }}
      />
    )

    expectTokenPathTooltip(container, '/Users/alice/requirements.md')

    fireEvent.click(screen.getByRole('button', { name: 'requirements.md' }))

    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(onActivate).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'file:///tmp/message-files/managed-file.md',
        originalPath: '/Users/alice/requirements.md'
      }),
      expect.objectContaining({ id: 'file:sent-markdown', label: 'requirements.md' })
    )
    expect(onFilePreviewActivate).not.toHaveBeenCalled()
  })

  it('shows the decoded managed file URL when a sent file has no original path', () => {
    const { container } = render(
      <FileComposerToken
        readOnly
        readOnlyFilePreview={{
          url: 'file:///tmp/message-files/managed%20file.md',
          mediaType: 'text/markdown'
        }}
        token={{
          id: 'file:sent-markdown',
          kind: 'file',
          label: 'managed file.md'
        }}
      />
    )

    expectTokenPathTooltip(container, '/tmp/message-files/managed file.md')
  })

  it('activates sent generic file previews with click and keyboard without adding a hover card', () => {
    const onActivate = vi.fn()

    render(
      <FileComposerToken
        readOnly
        onReadOnlyFilePreviewActivate={onActivate}
        readOnlyFilePreview={{
          url: 'file:///tmp/report.pdf',
          mediaType: 'application/pdf'
        }}
        token={{
          id: 'file:report',
          kind: 'file',
          label: 'report.pdf'
        }}
      />
    )

    const trigger = screen.getByRole('button', { name: 'report.pdf' })
    expect(screen.queryByTestId('composer-token-popover')).toBeNull()

    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.keyDown(trigger, { key: ' ' })

    expect(onActivate).toHaveBeenCalledTimes(3)
    expect(onActivate).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'file:///tmp/report.pdf', mediaType: 'application/pdf' }),
      expect.objectContaining({ id: 'file:report', label: 'report.pdf' })
    )
  })

  it('delays file token popover hover transitions so adjacent tokens do not steal the preview immediately', async () => {
    vi.useFakeTimers()

    try {
      const onRemove = vi.fn()
      const { container } = render(
        <>
          <button type="button">Before token</button>
          <FileComposerToken
            token={{
              id: 'file:1',
              kind: 'file',
              label: 'preview.png',
              payload: createFileMetadata({
                name: 'preview.png',
                origin_name: 'preview.png',
                path: '/tmp/preview.png',
                ext: '.png',
                type: FILE_TYPE.IMAGE
              })
            }}
            onRemove={onRemove}
            removeLabel="删除"
          />
        </>
      )
      const trigger = getFileTokenTrigger(container)
      const popover = screen.getByTestId('composer-token-popover')
      const previousFocus = screen.getByRole('button', { name: 'Before token' })
      previousFocus.focus()

      expect(popover).toHaveAttribute('data-open', 'false')

      fireEvent.mouseEnter(trigger)
      expect(popover).toHaveAttribute('data-open', 'false')

      await act(() => vi.advanceTimersByTime(119))
      expect(popover).toHaveAttribute('data-open', 'false')

      await act(() => vi.advanceTimersByTime(1))
      expect(popover).toHaveAttribute('data-open', 'true')
      expect(previousFocus).toHaveFocus()

      fireEvent.mouseLeave(trigger)
      await act(() => vi.advanceTimersByTime(159))
      expect(popover).toHaveAttribute('data-open', 'true')

      await act(() => vi.advanceTimersByTime(1))
      expect(popover).toHaveAttribute('data-open', 'false')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not restore focus to a pointer-open file token after hover close', async () => {
    vi.useFakeTimers()

    try {
      const { container } = render(
        <>
          <FileComposerToken
            token={{
              id: 'file:1',
              kind: 'file',
              label: 'preview.png',
              payload: createFileMetadata({
                name: 'preview.png',
                origin_name: 'preview.png',
                path: '/tmp/preview.png',
                ext: '.png',
                type: FILE_TYPE.IMAGE
              })
            }}
          />
          <button type="button">Next token target</button>
        </>
      )
      const trigger = getFileTokenTrigger(container)
      const popover = screen.getByTestId('composer-token-popover')
      const nextTarget = screen.getByRole('button', { name: 'Next token target' })

      fireEvent.mouseEnter(trigger, { clientX: 12, clientY: 12 })
      await act(() => vi.advanceTimersByTime(120))
      expect(popover).toHaveAttribute('data-open', 'true')

      nextTarget.focus()
      fireEvent.mouseLeave(trigger)
      await act(() => vi.advanceTimersByTime(160))

      expect(popover).toHaveAttribute('data-open', 'false')
      expect(nextTarget).toHaveFocus()
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the chip box to the paragraph line box so descenders are not clipped', () => {
    const { container } = render(<ComposerToken token={{ id: 'file:1', kind: 'file', label: 'agent.ts' }} />)

    const token = container.querySelector('[data-composer-token-kind="file"]')
    const label = token?.lastElementChild

    // `truncate` clips at the label's content box: a `line-height` below the font's own height cuts
    // the descender off (`g`, `y`, `p`), so the label inherits the paragraph line-height instead.
    expect(label).toHaveClass('leading-[inherit]', 'truncate')
    expect(label).not.toHaveClass('leading-none')
    expect(token).not.toHaveClass('border', 'border-transparent', 'py-px')
  })

  it('pins a token-provided icon glyph to the chip icon slot', () => {
    // Agent file and folder mentions pass their own 16px glyph, which used to overflow the 0.9em slot.
    const { container } = render(
      <ComposerToken token={{ id: 'folder:1', kind: 'folder', label: 'docs', icon: <Folder size={16} /> }} />
    )

    const iconSlot = container.querySelector('[data-folder-token-icon]')
    const wrapper = iconSlot?.querySelector('span')
    expect(wrapper).toHaveClass('[&>svg]:size-full')
    expect(iconSlot?.querySelector('svg')).toBeInTheDocument()
  })

  it('gives every wrapper in the icon chain a size', () => {
    // A glyph that fills "100% of its parent" resolves against an auto-sized box when any wrapper in
    // the chain is unsized, and then falls back to the glyph's own intrinsic size (lucide draws at
    // 24px), which is what made the folder token look oversized. Every wrapper must carry `size-full`.
    const { container } = render(
      <ComposerToken token={{ id: 'folder:2', kind: 'folder', label: 'docs' }} onRemove={vi.fn()} />
    )

    const iconBox = container.querySelector('[data-folder-token-icon]')
    const slot = iconBox?.firstElementChild
    const iconWrapper = slot?.firstElementChild

    expect(iconBox).toHaveClass('size-[0.9em]')
    expect(slot).toHaveClass('size-full')
    expect(iconWrapper).toHaveClass('size-full')
    expect(iconWrapper?.querySelector('svg')).toHaveClass('size-full')
  })

  it('does not render a popover for file tokens without an attachment path', () => {
    const { container } = render(<ComposerToken token={{ id: 'file:1', kind: 'file', label: 'notes.md' }} />)

    expectNoComposerTokenPopover(container)
    expect(screen.queryByTestId('composer-token-tooltip')).toBeNull()
  })

  it('wraps quoted text inline in both editable and read-only tokens while unwrapping it for the tooltip fallback', () => {
    const token = {
      id: 'quote:1',
      kind: 'quote' as const,
      label: 'Quote',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>'
    }
    const { container, rerender } = render(<ComposerToken token={token} />)

    // Regression: quote chips previously used inline-flex + truncate, keeping long quotes on one
    // overflowing line instead of wrapping inline across lines.
    const expectWrappingQuoteChip = () => {
      const chip = container.querySelector('[data-composer-token-kind="quote"]')
      const preview = container.querySelector('[data-composer-token-preview="quote"]')
      expect(chip).toHaveClass('inline')
      expect(chip).not.toHaveClass('inline-flex')
      expect(preview).toHaveTextContent('Selected message text')
      expect(preview).toHaveClass('wrap-anywhere', 'whitespace-normal')
      expect(preview).not.toHaveClass('truncate')
    }

    expectWrappingQuoteChip()
    expect(container).not.toHaveTextContent('Quote')
    expect(screen.getByTestId('composer-token-tooltip-content')).toHaveTextContent('Selected message text')
    expect(screen.getByTestId('composer-token-tooltip-content')).not.toHaveTextContent('<blockquote>')

    rerender(<ComposerToken token={token} readOnly />)
    expectWrappingQuoteChip()
  })

  it('renders skill tokens without a popover and exposes inline remove on the icon', () => {
    const onRemove = vi.fn()
    const { container } = render(
      <ComposerToken
        token={{
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF Reader',
          description: 'Read and summarize PDF files.',
          promptText: 'Use the PDF Reader skill.'
        }}
        onRemove={onRemove}
        removeLabel="删除"
      />
    )

    expectNoComposerTokenPopover(container)
    const removeButton = container.querySelector('[data-composer-token-remove]') as HTMLButtonElement
    expect(removeButton).toHaveAttribute('aria-label', '删除')

    fireEvent.click(removeButton)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('renders pasted links with an identifiable label and removable open action', () => {
    const url = 'https://www.example.com/docs'
    const onRemove = vi.fn()
    const { container } = render(
      <ComposerToken
        token={{
          id: 'link-token-1',
          kind: 'link',
          label: 'example.com/docs',
          promptText: url
        }}
        onRemove={onRemove}
        removeLabel="删除"
      />
    )

    const link = screen.getByRole('link', { name: url })
    expect(link).toHaveTextContent('example.com/docs')
    fireEvent.click(link)
    expect(ipcRequestMock).toHaveBeenCalledWith('system.shell.open_website', url)

    fireEvent.click(container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(ipcRequestMock).toHaveBeenCalledTimes(1)
  })

  it('keeps modified sent-link clicks on the global opener when a host opener is present', async () => {
    const user = userEvent.setup()
    const url = 'https://www.example.com/docs'
    const onOpenLink = vi.fn()
    render(
      <ComposerToken
        token={{ id: 'link-token-1', kind: 'link', label: 'example.com/docs', promptText: url }}
        readOnly
        onOpenLink={onOpenLink}
      />
    )
    const link = screen.getByRole('link', { name: url })
    for (const modifier of ['Control', 'Meta', 'Shift', 'Alt']) {
      ipcRequestMock.mockClear()
      await user.keyboard(`{${modifier}>}`)
      await user.click(link)
      await user.keyboard(`{/${modifier}}`)
      expect(ipcRequestMock).toHaveBeenCalledExactlyOnceWith('system.shell.open_website', url)
    }
    expect(onOpenLink).not.toHaveBeenCalled()
  })

  it('renders knowledge tokens without a popover and exposes inline remove on the icon', () => {
    const onRemove = vi.fn()
    const { container } = render(
      <ComposerToken
        token={{
          id: 'knowledge:base-1',
          kind: 'knowledge',
          label: 'Product Docs',
          payload: {
            description: 'Release notes and product specifications.'
          }
        }}
        onRemove={onRemove}
        removeLabel="删除"
      />
    )

    expectNoComposerTokenPopover(container)
    const removeButton = container.querySelector('[data-composer-token-remove]') as HTMLButtonElement
    expect(removeButton).toHaveAttribute('aria-label', '删除')

    fireEvent.click(removeButton)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('renders no knowledge chip when no knowledge reference is selected', () => {
    const { container } = render(
      <ComposerToken
        token={{
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF Reader',
          description: 'Read and summarize PDF files.'
        }}
      />
    )

    expect(container.querySelector('[data-composer-token-kind="knowledge"]')).toBeNull()
    expect(container.querySelector('[data-composer-token-remove]')).toBeNull()
  })

  it('renders multiple knowledge chips with independent remove actions', async () => {
    const user = userEvent.setup()
    const onRemoveFirst = vi.fn()
    const onRemoveSecond = vi.fn()
    render(
      <>
        <ComposerToken
          token={{ id: 'knowledge:base-1', kind: 'knowledge', label: 'Product Docs' }}
          onRemove={onRemoveFirst}
          removeLabel="Remove Product Docs"
        />
        <ComposerToken
          token={{ id: 'knowledge:base-2', kind: 'knowledge', label: 'API Guide' }}
          onRemove={onRemoveSecond}
          removeLabel="Remove API Guide"
        />
      </>
    )

    expect(screen.getByText('Product Docs')).toBeInTheDocument()
    expect(screen.getByText('API Guide')).toBeInTheDocument()

    const removeButtons = screen.getAllByRole('button', { name: /remove/i })
    expect(removeButtons).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: 'Remove Product Docs' }))
    expect(onRemoveFirst).toHaveBeenCalledTimes(1)
    expect(onRemoveSecond).not.toHaveBeenCalled()
    expect(screen.getByText('API Guide')).toBeInTheDocument()
  })

  it.each([
    [
      'skill',
      {
        id: 'skill:pdf',
        kind: 'skill' as const,
        label: 'PDF Reader',
        description: 'Read and summarize PDF files.'
      }
    ],
    [
      'knowledge',
      {
        id: 'knowledge:base-1',
        kind: 'knowledge' as const,
        label: 'Product Docs',
        payload: {
          description: 'Release notes and product specifications.'
        }
      }
    ],
    [
      'folder',
      {
        id: 'folder:project-notes',
        kind: 'folder' as const,
        label: 'Project Notes',
        promptText: '/Users/jd/Notes/Project Notes'
      }
    ]
  ])('lets keyboard users focus and activate the inline remove button for %s tokens', async (_label, token) => {
    const user = userEvent.setup()
    const onRemove = vi.fn()
    render(<ComposerToken token={token} onRemove={onRemove} removeLabel="删除" />)

    const removeButton = screen.getByRole('button', { name: '删除' })

    await user.tab()
    expect(removeButton).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('rejects unsupported token kinds', () => {
    expect(() =>
      render(<ComposerToken token={{ id: 'command:run', kind: 'command', label: 'Run' } as never} />)
    ).toThrow()
  })

  it('does not render a prompt variable input unless the token is editing', () => {
    const onPromptVariableEditRequest = vi.fn()

    render(
      <PromptVariableToken
        token={promptVariableToken}
        selected
        onCommit={vi.fn()}
        onEditRequest={onPromptVariableEditRequest}
      />
    )

    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.mouseDown(screen.getByText('city'))
    expect(onPromptVariableEditRequest).toHaveBeenCalled()
  })

  it('renders a selected prompt variable as an editable textarea without committing IME intermediates', () => {
    const onPromptVariableCommit = vi.fn()

    render(<PromptVariableToken token={promptVariableToken} selected editing onCommit={onPromptVariableCommit} />)

    const input = screen.getByRole<HTMLTextAreaElement>('textbox')
    expect(input.tagName).toBe('TEXTAREA')
    expect(input.value).toBe('city')

    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'sh' } })
    expect(onPromptVariableCommit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '上海' } })
    fireEvent.compositionEnd(input, { data: '上海' })
    expect(onPromptVariableCommit).not.toHaveBeenCalled()

    fireEvent.blur(input)
    expect(onPromptVariableCommit).toHaveBeenCalledWith('上海', 'blur', { dirty: true })
  })

  it('does not enter prompt variable editing from selection alone', async () => {
    let editor: Editor | null = null
    render(<ComposerEditorHarness onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())
    const promptVariablePosition = findComposerTokenPosition(editor!)

    act(() => {
      editor!.chain().focus().setNodeSelection(promptVariablePosition).run()
    })

    await waitFor(() => expect(editor!.state.selection.from).toBe(promptVariablePosition))
    expect(screen.queryByLabelText('${city}')).toBeNull()
  })

  it('selects and edits a prompt variable when its rendered label is clicked', async () => {
    let editor: Editor | null = null
    render(<ComposerEditorHarness onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())
    const promptVariablePosition = findComposerTokenPosition(editor!)

    fireEvent.mouseDown(screen.getByText('city'))

    const input = await screen.findByLabelText<HTMLTextAreaElement>('${city}')
    await waitFor(() => expect(editor!.state.selection.from).toBe(promptVariablePosition))
    expect(input.value).toBe('city')
  })

  it('commits the current prompt variable and moves to the next or previous variable on Tab', async () => {
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="go ${from} to ${to}" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      selectPromptVariableToken(editor!, 1)
    })

    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('${from}')))
    const fromInput = screen.getByLabelText<HTMLTextAreaElement>('${from}')
    fireEvent.change(fromInput, { target: { value: '上海' } })
    fireEvent.keyDown(fromInput, { key: 'Tab' })

    await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('go 上海 to ${to}'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('${to}')))
    const toInput = screen.getByLabelText<HTMLTextAreaElement>('${to}')

    fireEvent.change(toInput, { target: { value: '北京' } })
    fireEvent.keyDown(toInput, { key: 'Tab', shiftKey: true })

    await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('go 上海 to 北京'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('${from}')))
    const previousInput = screen.getByLabelText<HTMLTextAreaElement>('${from}')
    expect(previousInput.value).toBe('上海')
  })

  it('removes an inserted quote token with Backspace without leaving quote newlines', async () => {
    const quoteToken: ComposerDraftToken = {
      id: 'quote:1',
      kind: 'quote',
      label: 'Quote',
      description: 'Selected message text',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>\n'
    }
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="Reply" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().setTextSelection(1).insertComposerToken(quoteToken).insertContent(' ').run()
    })

    const quotePosition = findComposerTokenPosition(editor!)
    expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected message text\n</blockquote> Reply')

    act(() => {
      editor!
        .chain()
        .focus()
        .command(({ tr, dispatch }) => {
          dispatch?.(tr.setSelection(NodeSelection.create(tr.doc, quotePosition)))
          return true
        })
        .run()
      editor!.commands.keyboardShortcut('Backspace')
    })

    expect(serializeComposerDocument(editor!).text).toBe('Reply')
  })

  it('keeps normal token Backspace behavior on the shared insertion path', async () => {
    const fileToken: ComposerDraftToken = {
      id: 'file:1',
      kind: 'file',
      label: 'notes.md',
      promptText: 'notes.md'
    }
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="Reply" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().setTextSelection(1).insertComposerToken(fileToken).insertContent(' ').run()
    })

    const filePosition = findComposerTokenPosition(editor!)
    expect(serializeComposerDocument(editor!).text).toBe('notes.md Reply')

    act(() => {
      editor!
        .chain()
        .focus()
        .command(({ tr, dispatch }) => {
          dispatch?.(tr.setSelection(NodeSelection.create(tr.doc, filePosition)))
          return true
        })
        .run()
      editor!.commands.keyboardShortcut('Backspace')
    })

    expect(serializeComposerDocument(editor!).text).toBe('Reply')
  })

  it('removes a file token from the default node view action', async () => {
    const fileToken: ComposerDraftToken = {
      id: 'file:1',
      kind: 'file',
      label: 'notes.md',
      promptText: 'notes.md'
    }
    let editor: Editor | null = null
    const { container } = render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(fileToken).run()
    })

    await waitFor(() => expect(container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
    const removeButton = container.querySelector('[data-composer-token-remove]')
    expect(removeButton).toBeInTheDocument()
    fireEvent.click(removeButton as HTMLButtonElement)

    await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe(''))
  })

  it('removes a knowledge token from the default node view action', async () => {
    const knowledgeToken: ComposerDraftToken = {
      id: 'knowledge:base-1',
      kind: 'knowledge',
      label: 'Product Docs'
    }
    let editor: Editor | null = null
    const { container } = render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(knowledgeToken).run()
    })

    await waitFor(() => expect(container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
    fireEvent.click(container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)

    await waitFor(() => expect(serializeComposerDocument(editor!).tokens).toEqual([]))
  })

  it('does not expose a trailing quote newline after Backspace removes the inserted separator', async () => {
    const quoteToken: ComposerDraftToken = {
      id: 'quote:1',
      kind: 'quote',
      label: 'Quote',
      description: 'Selected message text',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>\n'
    }
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(quoteToken).insertContent(' ').run()
    })

    expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected message text\n</blockquote> ')

    act(() => {
      editor!
        .chain()
        .focus()
        .command(({ tr, dispatch }) => {
          dispatch?.(tr.setSelection(Selection.atEnd(tr.doc)))
          return true
        })
        .run()
      const cursor = editor!.state.selection.from
      editor!
        .chain()
        .focus()
        .deleteRange({ from: cursor - 1, to: cursor })
        .run()
    })

    expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected message text\n</blockquote>')
  })

  it('previews a reply token and reopens its draft to edit in place', async () => {
    const replyToken: ComposerDraftToken = {
      id: 'reply:1',
      kind: 'reply',
      label: 'Reply',
      description: 'Selected message text',
      sourceMessageId: 'source-message',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>\nFirst reply'
    }
    let editor: Editor | null = null
    const { container } = render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(replyToken).run()
    })

    const chip = container.querySelector('[data-composer-token-kind="reply"]') as HTMLElement
    const previewText = chip.querySelector('[data-composer-token-preview="reply"]')
    expect(chip).not.toHaveTextContent('Reply')
    expect(chip).not.toHaveTextContent('Selected message text')
    // Regression: reply chips and their PopoverAnchor wrapper previously used inline-flex + truncate,
    // preventing long reply text from wrapping across lines inside the composer.
    expect(chip).toHaveClass('inline')
    expect(chip).not.toHaveClass('inline-flex')
    expect(chip.closest('[data-composer-token-node]')?.querySelector('.inline-flex[class*="max-w-full"]')).toBeNull()
    expect(chip.querySelector('[data-composer-token-preview="quote"]')).toBeNull()
    expect(previewText).toHaveTextContent('First reply')
    expect(previewText).toHaveClass('wrap-anywhere', 'whitespace-normal')
    expect(previewText).not.toHaveClass('truncate')
    expect(screen.getByTestId('composer-token-tooltip')).toHaveAttribute(
      'data-content-class-name',
      expect.stringContaining('bg-popover')
    )
    const preview = screen.getByTestId('composer-token-tooltip-content')
    expect(preview).toHaveTextContent('Selected message text')
    expect(preview).toHaveTextContent('First reply')

    fireEvent.click(chip)
    const input = await screen.findByRole('textbox', { name: 'chat.message.reply' })
    expect(input).toHaveValue('First reply')

    fireEvent.change(input, { target: { value: 'Updated reply' } })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() =>
      expect(serializeComposerDocument(editor!).text).toBe(
        '<blockquote>\n\nSelected message text\n</blockquote>\nUpdated reply'
      )
    )
    expect(screen.queryByRole('textbox', { name: 'chat.message.reply' })).not.toBeInTheDocument()
  })

  it('wraps reply preview text inline in read-only messages', () => {
    const { container } = render(
      <ComposerToken
        readOnly
        token={{
          id: 'reply:readonly',
          kind: 'reply',
          label: 'Reply',
          description: 'Selected message text',
          sourceMessageId: 'source-message',
          promptText: '<blockquote>\n\nSelected message text\n</blockquote>\nA long read-only reply'
        }}
      />
    )

    const chip = container.querySelector('[data-composer-token-kind="reply"]')
    const preview = container.querySelector('[data-composer-token-preview="reply"]')
    expect(chip).toHaveClass('inline')
    expect(chip).not.toHaveClass('inline-flex')
    expect(preview).toHaveTextContent('A long read-only reply')
    expect(preview).toHaveClass('wrap-anywhere', 'whitespace-normal')
    expect(preview).not.toHaveClass('truncate')
  })

  it('removes a quote token with Backspace when the cursor is after the token', async () => {
    const quoteToken: ComposerDraftToken = {
      id: 'quote:1',
      kind: 'quote',
      label: 'Quote',
      description: 'Selected message text',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>\n'
    }
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(quoteToken).run()
    })

    const quotePosition = findComposerTokenPosition(editor!)
    const quoteNode = editor!.state.doc.nodeAt(quotePosition)!
    expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected message text\n</blockquote>')

    act(() => {
      editor!
        .chain()
        .focus()
        .setTextSelection(quotePosition + quoteNode.nodeSize)
        .run()
      editor!.commands.keyboardShortcut('Backspace')
    })

    expect(serializeComposerDocument(editor!).text).toBe('')
  })

  it('removes a quote token with Delete when the cursor is before the token', async () => {
    const quoteToken: ComposerDraftToken = {
      id: 'quote:1',
      kind: 'quote',
      label: 'Quote',
      description: 'Selected message text',
      promptText: '<blockquote>\n\nSelected message text\n</blockquote>\n'
    }
    let editor: Editor | null = null
    render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!.chain().focus().insertComposerToken(quoteToken).run()
    })

    const quotePosition = findComposerTokenPosition(editor!)
    expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected message text\n</blockquote>')

    act(() => {
      editor!.chain().focus().setTextSelection(quotePosition).run()
      editor!.commands.keyboardShortcut('Delete')
    })

    expect(serializeComposerDocument(editor!).text).toBe('')
  })

  it('does not create a prompt variable input when the whole composer is selected', async () => {
    let editor: Editor | null = null
    render(<ComposerEditorHarness onEditor={(nextEditor) => (editor = nextEditor)} />)

    await waitFor(() => expect(editor).not.toBeNull())

    act(() => {
      editor!
        .chain()
        .focus()
        .command(({ tr, dispatch }) => {
          dispatch?.(tr.setSelection(new AllSelection(tr.doc)))
          return true
        })
        .run()
    })

    await waitFor(() => expect(editor!.state.selection).toBeInstanceOf(AllSelection))
    expect(screen.queryByLabelText('${city}')).toBeNull()
  })

  it.each(['Backspace', 'Delete'])(
    'collapses an all-selection after deleting the whole composer with %s',
    async (key) => {
      let editor: Editor | null = null
      render(<ComposerEditorHarness text="draft" onEditor={(nextEditor) => (editor = nextEditor)} />)

      await waitFor(() => expect(editor).not.toBeNull())

      fireEvent.keyDown(editor!.view.dom, { key: 'a', ctrlKey: true })
      expect(editor!.state.selection).toBeInstanceOf(AllSelection)

      fireEvent.keyDown(editor!.view.dom, { key })

      expect(serializeComposerDocument(editor!).text).toBe('')
      expect(editor!.state.selection).toBeInstanceOf(TextSelection)
      expect(editor!.state.selection.empty).toBe(true)
    }
  )

  it('locates a line-comment reference token on click, Enter, and Space when callback is provided', () => {
    const onLocateFileRange = vi.fn()
    const lineCommentToken = {
      id: 'line-comment:/workspace/demo.md:1',
      kind: 'reference',
      icon: 'comment',
      label: 'demo.md · L4–8',
      description: 'Tighten this paragraph',
      promptText: '`/workspace/demo.md:4-8`\n```\nline 4\n```\nTighten this paragraph'
    } as const

    const { rerender } = render(
      <ComposerToken token={lineCommentToken} readOnly onLocateFileRange={onLocateFileRange} />
    )
    const chip = screen.getByRole('link', { name: 'demo.md · L4–8' })

    fireEvent.click(chip)
    fireEvent.keyDown(chip, { key: 'Enter' })
    fireEvent.keyDown(chip, { key: ' ' })
    expect(onLocateFileRange).toHaveBeenCalledTimes(3)
    expect(onLocateFileRange).toHaveBeenLastCalledWith('/workspace/demo.md', { line: 4, endLine: 8 })

    rerender(<ComposerToken token={lineCommentToken} readOnly />)
    expect(screen.queryByRole('link', { name: 'demo.md · L4–8' })).toBeNull()

    rerender(
      <ComposerToken
        token={{ ...lineCommentToken, id: 'excerpt-comment:/workspace/demo.md:1', promptText: '`/workspace/demo.md`' }}
        readOnly
        onLocateFileRange={onLocateFileRange}
      />
    )
    expect(screen.queryByRole('link', { name: 'demo.md · L4–8' })).toBeNull()
  })

  it.each([
    { before: '', after: '', insertSeparator: true, expected: '' },
    { before: '', after: '', insertSeparator: false, expected: '' },
    { before: 'hello ', after: 'world', insertSeparator: true, expected: 'hello world' },
    { before: 'hello', after: 'world', insertSeparator: true, expected: 'hello world' },
    { before: 'hello', after: '', insertSeparator: true, expected: 'hello' }
  ])(
    'cleans token separator space safely (before=$before, after=$after, sep=$insertSeparator)',
    async ({ before, after, insertSeparator, expected }) => {
      const createRange = document.createRange.bind(document)
      const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
        const rect = new DOMRect(0, 0, 100, 20)
        return Object.assign(createRange(), {
          getBoundingClientRect: () => rect,
          getClientRects: () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
        })
      })
      const fileToken: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'notes.txt' }
      let editor: Editor | null = null
      try {
        const { container } = render(
          <ComposerEditorHarness text={before + after} onEditor={(nextEditor) => (editor = nextEditor)} />
        )
        await waitFor(() => expect(editor).not.toBeNull())
        act(() => {
          editor!
            .chain()
            .focus()
            .setTextSelection(1 + before.length)
            .run()
          insertComposerTokenAtCursor(editor!, fileToken, { insertSeparator })
        })
        await waitFor(() => expect(container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
        fireEvent.click(container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
        await waitFor(() => expect(serializeComposerDocument(editor!).tokens).toEqual([]))
        expect(serializeComposerDocument(editor!).text).toBe(expected)
      } finally {
        rangeSpy.mockRestore()
      }
    }
  )

  const mockEditorRangeRects = () => {
    const createRange = document.createRange.bind(document)
    const scrollSpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined)
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const rect = new DOMRect(0, 0, 100, 20)
      return Object.assign(createRange(), {
        getBoundingClientRect: () => rect,
        getClientRects: () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
      })
    })
    return {
      mockRestore: () => {
        rangeSpy.mockRestore()
        scrollSpy.mockRestore()
      }
    }
  }

  const fillPromptVariable = async (label: string, value: string) => {
    fireEvent.mouseDown(screen.getByText(label))
    const input =
      screen.queryByLabelText<HTMLTextAreaElement>(`\${${label}}`) ??
      (await screen.findByLabelText<HTMLTextAreaElement>(`\${${label}}`))
    fireEvent.change(input, { target: { value } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  const findTokenPositionById = (editor: Editor, tokenId: string): number => {
    let found = -1
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === COMPOSER_TOKEN_NODE_NAME && node.attrs.id === tokenId) found = position
    })
    return found
  }

  it.each(['button', 'backspace'] as const)(
    'preserves the word boundary between a filled prompt variable and following text when removing a file via %s',
    async (method) => {
      const rangeSpy = mockEditorRangeRects()
      const fileToken: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'notes.txt' }
      let editor: Editor | null = null
      try {
        const { container } = render(
          <ComposerEditorHarness text="${city}" onEditor={(nextEditor) => (editor = nextEditor)} />
        )
        await waitFor(() => expect(editor).not.toBeNull())

        await fillPromptVariable('city', 'Paris')
        await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('Paris'))

        act(() => {
          insertComposerTokenAtCursor(editor!, fileToken)
          editor!.chain().focus().insertContent('weather').run()
        })
        expect(serializeComposerDocument(editor!).text).toBe('Paris weather')

        if (method === 'button') {
          await waitFor(() => expect(container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
          fireEvent.click(container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
        } else {
          const filePosition = findTokenPositionById(editor!, fileToken.id)
          expect(filePosition).toBeGreaterThanOrEqual(0)
          act(() => {
            editor!
              .chain()
              .focus()
              .setTextSelection(filePosition + 1)
              .run()
            editor!.commands.keyboardShortcut('Backspace')
          })
        }

        await waitFor(() =>
          expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
        )
        const draft = serializeComposerDocument(editor!)
        expect(draft.text).toBe('Paris weather')
        expect(
          buildComposerQueuedPayload(draft, { files: [], fileTokenId: (file) => `file:${file.fileTokenSourceId}` })
            ?.text
        ).toBe('Paris weather')
      } finally {
        rangeSpy.mockRestore()
      }
    }
  )

  it('preserves the word boundary before a filled prompt variable on the right when removing a file', async () => {
    const rangeSpy = mockEditorRangeRects()
    const fileToken: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'notes.txt' }
    let editor: Editor | null = null
    try {
      const { container } = render(
        <ComposerEditorHarness text="weather${city}" onEditor={(nextEditor) => (editor = nextEditor)} />
      )
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('city', 'Paris')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('weatherParis'))

      act(() => {
        editor!
          .chain()
          .focus()
          .setTextSelection(1 + 'weather'.length)
          .run()
        insertComposerTokenAtCursor(editor!, fileToken)
      })
      expect(serializeComposerDocument(editor!).text).toBe('weather Paris')

      await waitFor(() => expect(container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
      fireEvent.click(container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)

      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('weather Paris')
    } finally {
      rangeSpy.mockRestore()
    }
  })

  it('preserves the word boundary between text-bearing tokens on both sides when removing a file', async () => {
    const rangeSpy = mockEditorRangeRects()
    const fileToken: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'notes.txt' }
    try {
      let editor: Editor | null = null
      const variablesView = render(
        <ComposerEditorHarness text="${city}${topic}" onEditor={(nextEditor) => (editor = nextEditor)} />
      )
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('city', 'Paris')
      await fillPromptVariable('topic', 'weather')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('Parisweather'))

      const cityPos = findTokenPositionById(editor!, 'prompt-variable:0:city')
      act(() => {
        editor!
          .chain()
          .focus()
          .setTextSelection(cityPos + 1)
          .run()
        insertComposerTokenAtCursor(editor!, fileToken)
      })
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')

      await waitFor(() =>
        expect(variablesView.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument()
      )
      fireEvent.click(variablesView.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')
      variablesView.unmount()

      editor = null
      const skillToken = createComposerSkillCommandToken('/review')
      const skillView = render(
        <ComposerEditorHarness text="${topic}" onEditor={(nextEditor) => (editor = nextEditor)} />
      )
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('topic', 'notes')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('notes'))

      act(() => {
        editor!.chain().focus().setTextSelection(1).insertComposerToken(skillToken).run()
        insertComposerTokenAtCursor(editor!, fileToken)
      })
      expect(serializeComposerDocument(editor!).text).toBe('/review notes')

      await waitFor(() => expect(skillView.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2))
      const removeButtons = skillView.container.querySelectorAll('[data-composer-token-remove]')
      fireEvent.click(removeButtons[1])
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('/review notes')
      skillView.unmount()
    } finally {
      rangeSpy.mockRestore()
    }
  })

  it('swallows the separator space when the preceding text-bearing token already ends in whitespace', async () => {
    const rangeSpy = mockEditorRangeRects()
    const fileToken: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'notes.txt' }
    try {
      let editor: Editor | null = null
      const variableView = render(
        <ComposerEditorHarness text="${city}" onEditor={(nextEditor) => (editor = nextEditor)} />
      )
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('city', 'Paris ')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('Paris '))

      act(() => {
        insertComposerTokenAtCursor(editor!, fileToken)
        editor!.chain().focus().insertContent('weather').run()
      })
      expect(serializeComposerDocument(editor!).text).toBe('Paris  weather')

      await waitFor(() =>
        expect(variableView.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument()
      )
      fireEvent.click(variableView.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')
      variableView.unmount()

      editor = null
      const quoteToken: ComposerDraftToken = {
        id: 'quote:restored',
        kind: 'quote',
        label: 'Quote',
        description: 'Selected',
        promptText: '<blockquote>\n\nSelected\n</blockquote>',
        payload: { restoredTextSuffix: ' ' }
      }
      const quoteView = render(<ComposerEditorHarness text="" onEditor={(nextEditor) => (editor = nextEditor)} />)
      await waitFor(() => expect(editor).not.toBeNull())

      act(() => {
        editor!.chain().focus().insertComposerToken(quoteToken).run()
        insertComposerTokenAtCursor(editor!, fileToken)
        editor!.chain().focus().insertContent('weather').run()
      })
      expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected\n</blockquote>  weather')

      await waitFor(() => expect(quoteView.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2))
      const removeButtons = quoteView.container.querySelectorAll('[data-composer-token-remove]')
      fireEvent.click(removeButtons[1])
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileToken.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('<blockquote>\n\nSelected\n</blockquote> weather')
      quoteView.unmount()
    } finally {
      rangeSpy.mockRestore()
    }
  })

  it('penetrates zero-text tokens on either side when preserving word boundaries', async () => {
    const rangeSpy = mockEditorRangeRects()
    const fileOne: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'one.txt' }
    const fileTwo: ComposerDraftToken = { id: 'file:2', kind: 'file', label: 'two.txt' }
    try {
      let editor: Editor | null = null
      const leftView = render(<ComposerEditorHarness text="${city}" onEditor={(nextEditor) => (editor = nextEditor)} />)
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('city', 'Paris')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('Paris'))

      act(() => {
        insertComposerTokenAtCursor(editor!, fileOne, { insertSeparator: false })
        insertComposerTokenAtCursor(editor!, fileTwo)
        editor!.chain().focus().insertContent('weather').run()
      })
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')

      await waitFor(() => expect(leftView.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2))
      fireEvent.click(leftView.container.querySelectorAll('[data-composer-token-remove]')[1])
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileTwo.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')
      leftView.unmount()

      editor = null
      const rightView = render(
        <ComposerEditorHarness text="${city}${topic}" onEditor={(nextEditor) => (editor = nextEditor)} />
      )
      await waitFor(() => expect(editor).not.toBeNull())

      await fillPromptVariable('city', 'Paris')
      await fillPromptVariable('topic', 'weather')
      await waitFor(() => expect(serializeComposerDocument(editor!).text).toBe('Parisweather'))

      const cityPos = findTokenPositionById(editor!, 'prompt-variable:0:city')
      act(() => {
        editor!
          .chain()
          .focus()
          .setTextSelection(cityPos + 1)
          .run()
        insertComposerTokenAtCursor(editor!, fileOne)
        insertComposerTokenAtCursor(editor!, fileTwo, { insertSeparator: false })
      })
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')

      await waitFor(() => expect(rightView.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2))
      fireEvent.click(rightView.container.querySelectorAll('[data-composer-token-remove]')[0])
      await waitFor(() =>
        expect(serializeComposerDocument(editor!).tokens.some((token) => token.id === fileOne.id)).toBe(false)
      )
      expect(serializeComposerDocument(editor!).text).toBe('Paris weather')
      rightView.unmount()
    } finally {
      rangeSpy.mockRestore()
    }
  })
})

describe('HEIF token previews', () => {
  const png = { content: new Uint8Array([137, 80, 78, 71]) }
  const token = {
    id: 'file:heif',
    kind: 'file' as const,
    label: 'photo.heic',
    payload: {
      fileTokenSourceId: 'heif',
      name: 'photo.heic',
      origin_name: 'photo.heic',
      path: '/tmp/photo.heic',
      ext: '.heic',
      type: FILE_TYPE.IMAGE,
      size: 674
    }
  }

  it('uses decoded PNG for hover and activation while preserving the original token', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:token-png')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    ipcRequestMock.mockResolvedValueOnce(png)
    try {
      const view = render(<FileComposerToken token={token} />)
      await openFileTokenPopover(view.container)
      expect(await screen.findByRole('img', { name: 'photo.heic' })).toHaveAttribute('src', 'blob:token-png')
      await userEvent.setup().click(getFileTokenTrigger(view.container))
      expect(imagePreviewShowMock).toHaveBeenCalledWith('blob:token-png')
      expect(token.payload.path).toBe('/tmp/photo.heic')
      view.unmount()
      expect(revokeUrl).toHaveBeenCalledWith('blob:token-png')
    } finally {
      createUrl.mockRestore()
      revokeUrl.mockRestore()
    }
  })

  it('shows a HEIF conversion message and never the raw source after decode fails', async () => {
    ipcRequestMock.mockRejectedValueOnce(new Error('invalid heif'))
    const view = render(<FileComposerToken token={token} />)
    await openFileTokenPopover(view.container)
    expect(await screen.findByText('error.heif_detail_convert')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'photo.heic' })).toBeNull()
  })

  it('does not create a URL for a token removed before conversion completes', async () => {
    let complete!: (value: typeof png) => void
    ipcRequestMock.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve
      })
    )
    const createUrl = vi.spyOn(URL, 'createObjectURL')
    try {
      const view = render(<FileComposerToken token={token} />)
      view.unmount()
      await act(async () => complete(png))
      expect(createUrl).not.toHaveBeenCalled()
    } finally {
      createUrl.mockRestore()
    }
  })
})

it('converts a pasted HEIF Blob before hover and passes only its PNG URL to the popup', async () => {
  const blob = new Blob(['heif'], { type: 'image/heic' })
  Object.defineProperty(blob, 'arrayBuffer', { value: async () => new Uint8Array([1, 2]).buffer })
  ipcRequestMock.mockResolvedValueOnce({ content: new Uint8Array([137, 80, 78, 71]) })
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pasted-png')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  try {
    const view = render(
      <FileComposerToken
        token={{
          id: 'file:heif-blob',
          kind: 'file',
          label: 'pasted.heic',
          payload: {
            fileTokenSourceId: 'heif-blob',
            name: 'pasted.heic',
            origin_name: 'pasted.heic',
            blob,
            ext: '.heic',
            type: FILE_TYPE.IMAGE,
            size: blob.size
          }
        }}
      />
    )
    await openFileTokenPopover(view.container)
    expect(await screen.findByRole('img', { name: 'pasted.heic' })).toHaveAttribute('src', 'blob:pasted-png')
    expect(createUrl.mock.calls[0][0]).not.toBe(blob)
    expect(createUrl.mock.calls[0][0]).toMatchObject({ type: 'image/png' })
    await userEvent.setup().click(getFileTokenTrigger(view.container))
    expect(imagePreviewShowMock).toHaveBeenCalledWith('blob:pasted-png')
    view.unmount()
    expect(revokeUrl).toHaveBeenCalledWith('blob:pasted-png')
  } finally {
    createUrl.mockRestore()
    revokeUrl.mockRestore()
  }
})
