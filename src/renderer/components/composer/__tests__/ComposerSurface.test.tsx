import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Editor } from '@tiptap/core'
import { Mapping } from '@tiptap/pm/transform'
import type * as TiptapReact from '@tiptap/react'
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode } from 'react'
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Button as ToolbarButton } from '@cherrystudio/ui/components/primitives/button'
import type { QuickPanelInputAdapter, QuickPanelInputEvent, QuickPanelListItem } from '@renderer/components/QuickPanel'
import { CodeStyleContext } from '@renderer/hooks/useCodeStyle'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import { voiceTargetManager } from '@renderer/services/voice'
import { VoiceTargetManager } from '@renderer/services/voice/VoiceTargetManager'
import { COMPOSER_FILE_KIND, type FileMetadata } from '@renderer/types/file'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import {
  COMPOSER_CLIPBOARD_FRAGMENT_MIME,
  createComposerClipboardFragment,
  readComposerClipboardFragment,
  writeComposerRichClipboardContent
} from '@renderer/utils/message/composerClipboard'
import { FILE_TYPE } from '@shared/types/file'

import { ComposerContextProvider, ComposerLayerActiveProvider } from '../ComposerContext'
import { COMPOSER_INPUT_MAX_LENGTH, serializeComposerDocument } from '../composerDraft'
import type * as ComposerPreset from '../composerPreset'
import DeferredComposerSurface from '../ComposerSurface'
import ComposerSurface, { type ComposerSurfaceActions, type ComposerSurfaceProps } from '../ComposerSurfaceRuntime'
import type * as PasteHandling from '../paste/pasteHandling'
import type * as PasteHandler from '../paste/usePasteHandler'
import { COMPOSER_SUPPRESS_SUGGESTION_META } from '../quickPanel/suggestionExtension'
import type { ComposerSerializedDraft } from '../tokens'

const mocks = vi.hoisted(() => ({
  handleMarkdownCodeKey: vi.fn(() => false),
  handleMarkdownFormatKey: vi.fn(() => false),
  editorOptions: undefined as any,
  editorInstance: undefined as any,
  currentView: undefined as any,
  stabilizeEditor: false,
  simulateDeferredEditorStyle: false,
  editorAbsent: false,
  actions: undefined as ComposerSurfaceActions | undefined,
  editorClientHeight: 28,
  deferredEditorMinHeight: 46,
  editorContentLineCount: 1,
  editorViewComposing: false,
  editorViewDom: undefined as HTMLElement | undefined,
  viewState: undefined as any,
  editorScrollHeight: 28,
  insertContent: vi.fn(),
  insertContentAt: vi.fn(),
  insertComposerToken: vi.fn(),
  deleteRange: vi.fn(),
  deleteSelection: vi.fn(),
  setMeta: vi.fn(),
  setContent: vi.fn(),
  splitComposerLine: vi.fn(),
  setNodeSelection: vi.fn(),
  setTextSelection: vi.fn(),
  chainRun: vi.fn(),
  docContentSize: 0,
  docDescendants: vi.fn(),
  docTextBetween: vi.fn(),
  focus: vi.fn(),
  viewFocus: vi.fn(),
  fsReadText: vi.fn(),
  getJSON: vi.fn(),
  dispatch: vi.fn(),
  pasteHandler: vi.fn(),
  useRealPasteHandler: false,
  pasteHandlerOptions: undefined as any,
  editorIsFocused: false,
  docTextContent: '',
  fileDragDropOptions: undefined as any,
  preferences: {
    'chat.input.send_message_shortcut': 'Enter'
  } as Record<string, unknown>,
  editorPresetOptions: undefined as any,
  quickPanelClose: vi.fn(),
  quickPanelDispatchKeyDown: vi.fn(),
  quickPanelGeneration: 0,
  quickPanelIsVisible: false,
  quickPanelInitialSearchText: undefined as string | undefined,
  quickPanelList: [] as QuickPanelListItem[],
  quickPanelOpen: vi.fn(),
  quickPanelParentPanel: undefined as { symbol: string } | undefined,
  quickPanelQueryAnchor: undefined as number | undefined,
  quickPanelSymbol: '',
  quickPanelTriggerInfo: undefined as any,
  quickPanelUpdateList: vi.fn(),
  pinnedLauncherIds: [] as string[],
  selection: { from: 1 } as any,
  translate: (key: string) => (key === 'chat.input.ai_disclaimer' ? '内容由 AI 生成，仅供参考' : key),
  transaction: undefined as any
}))

function getMockEditorMinHeight(node: HTMLElement) {
  if (!mocks.simulateDeferredEditorStyle) return mocks.editorClientHeight

  const inheritedMinHeight = Number.parseFloat(
    node.closest<HTMLElement>('[data-slot="scroll-area"]')?.style.getPropertyValue('--composer-editor-min-height') ?? ''
  )
  return Number.isFinite(inheritedMinHeight) ? inheritedMinHeight : mocks.deferredEditorMinHeight
}

function getMockEditorScrollHeight(node: HTMLElement) {
  if (!mocks.simulateDeferredEditorStyle) return mocks.editorScrollHeight

  const contentHeight = mocks.editorContentLineCount > 1 ? 42 : 26
  return Math.max(getMockEditorMinHeight(node), contentHeight)
}

vi.mock('@cherrystudio/ui', () => ({
  Kbd: ({ children, ...props }: HTMLAttributes<HTMLElement>) => <kbd {...props}>{children}</kbd>,
  Button: ({
    children,
    size,
    variant: _variant,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => {
    void _variant

    return (
      <button type="button" data-size={size} {...props}>
        {children}
      </button>
    )
  },
  ScrollArea: MockCherrystudioUI.ScrollArea,
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <span data-testid="popover-content">{children}</span>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  NormalTooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  Skeleton: ({ className, ...props }: HTMLAttributes<HTMLDivElement>) => (
    <div {...props} data-slot="skeleton" className={className} />
  ),
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
}))

vi.mock('@cherrystudio/ui/lib/utils', () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(' ')
}))

vi.mock('@renderer/components/chat/layout/ChatLayoutModeContext', () => ({
  useChatLayoutMode: () => {
    throw new Error('ComposerSurface should not read the chat wide-layout override')
  }
}))

vi.mock('@renderer/components/chat/layout/NarrowLayout', () => ({
  default: ({
    children,
    narrowMode,
    withSidePadding,
    style
  }: {
    children: ReactNode
    narrowMode?: boolean
    withSidePadding?: boolean
    style?: CSSProperties
  }) => (
    <div
      data-testid="narrow-layout"
      data-narrow-mode={String(Boolean(narrowMode))}
      data-with-side-padding={String(Boolean(withSidePadding))}
      style={style}>
      {children}
    </div>
  )
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  QuickPanelView: () => <div data-testid="quick-panel-view" />,
  useQuickPanel: () => ({
    close: mocks.quickPanelClose,
    dispatchKeyDown: mocks.quickPanelDispatchKeyDown,
    getPanelGeneration: () => mocks.quickPanelGeneration,
    isVisible: mocks.quickPanelIsVisible,
    initialSearchText: mocks.quickPanelInitialSearchText,
    list: mocks.quickPanelList,
    open: mocks.quickPanelOpen,
    parentPanel: mocks.quickPanelParentPanel,
    queryAnchor: mocks.quickPanelQueryAnchor,
    symbol: mocks.quickPanelSymbol,
    triggerInfo: mocks.quickPanelTriggerInfo,
    updateList: mocks.quickPanelUpdateList
  })
}))

vi.mock('@renderer/components/RichEditor/useRichTextEditorKernel', () => ({
  useRichTextEditorKernel: (options: any) => {
    mocks.editorOptions = options
    // The real kernel answers null before the view exists (SSR guard); the runtime assigns the
    // ref from this return value, so `true` simulates the mount-frame window where the guard's
    // editor branch is unreachable.
    if (mocks.editorAbsent) return null
    const editor = {
      isDestroyed: false,
      isEditable: true,
      get isFocused() {
        return mocks.editorIsFocused
      },
      getJSON: mocks.getJSON,
      commands: {
        focus: mocks.focus,
        setContent: mocks.setContent,
        scrollIntoView: () => true,
        splitComposerLine: mocks.splitComposerLine,
        setNodeSelection: mocks.setNodeSelection
      },
      chain: () => {
        const chain: Record<string, (...args: unknown[]) => any> = {
          insertContent: (...args: unknown[]) => {
            mocks.insertContent(...args)
            return { run: mocks.chainRun }
          },
          insertComposerLines: (...args: unknown[]) => {
            mocks.insertContent(...args)
            return { run: mocks.chainRun }
          },
          insertContentAt: (...args: unknown[]) => {
            mocks.insertContentAt(...args)
            return { run: mocks.chainRun }
          },
          insertComposerToken: (...args: unknown[]) => {
            mocks.insertComposerToken(...args)
            return chain
          },
          setMeta: (...args: unknown[]) => {
            mocks.setMeta(...args)
            return chain
          },
          deleteRange: (...args: unknown[]) => {
            mocks.deleteRange(...args)
            return chain
          },
          setNodeSelection: (...args: unknown[]) => {
            mocks.setNodeSelection(...args)
            return { run: mocks.chainRun }
          },
          setTextSelection: (...args: unknown[]) => {
            mocks.setTextSelection(...args)
            return { run: mocks.chainRun }
          },
          deleteSelection: () => {
            mocks.deleteSelection()
            return { run: mocks.chainRun }
          },
          run: mocks.chainRun
        }
        chain.focus = () => chain
        return chain
      },
      view: {
        focus: mocks.viewFocus,
        get composing() {
          return mocks.editorViewComposing
        },
        get dom() {
          return mocks.editorViewDom
        },
        get state() {
          return mocks.viewState
        },
        dispatch: mocks.dispatch
      },
      state: {
        get selection() {
          return mocks.selection
        },
        get tr() {
          return mocks.transaction
        },
        doc: {
          content: {
            get size() {
              return mocks.docContentSize
            }
          },
          get textContent() {
            return mocks.docTextContent
          },
          descendants: mocks.docDescendants,
          textBetween: mocks.docTextBetween
        }
      }
    }
    mocks.currentView = { dom: { editor } }

    if (!mocks.stabilizeEditor) return editor
    if (!mocks.editorInstance) {
      mocks.editorInstance = editor
    }

    return mocks.editorInstance
  }
}))

vi.mock('@tiptap/react', async (importOriginal) => ({
  ...(await importOriginal<typeof TiptapReact>()),
  EditorContent: ({ style, onFocus }: { style?: React.CSSProperties; onFocus?: () => void }) => (
    <div data-testid="editor-content" style={style} onFocus={onFocus}>
      <div
        ref={(node) => {
          if (!node) return
          Object.defineProperties(node, {
            clientHeight: { configurable: true, get: () => getMockEditorMinHeight(node) },
            scrollHeight: { configurable: true, get: () => getMockEditorScrollHeight(node) }
          })
        }}
        data-testid="composer-editor"
        className={mocks.editorOptions?.editorProps?.attributes?.class}
        data-editor-style={mocks.editorOptions?.editorProps?.attributes?.style}
      />
    </div>
  )
}))

vi.mock('../markdownLivePreview/codeBlockKeys', () => ({
  handleMarkdownCodeKey: mocks.handleMarkdownCodeKey
}))

vi.mock('../markdownLivePreview/selectionFormatKeys', () => ({
  handleMarkdownFormatKey: mocks.handleMarkdownFormatKey
}))

vi.mock('../ComposerToolRuntime', () => ({
  ComposerToolFooterActionsSync: () => null,
  ComposerToolMenu: () => <button type="button">add tool</button>,
  useComposerPinnedTools: () => mocks.pinnedLauncherIds
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => [mocks.preferences[key]]
}))

vi.mock('@renderer/components/composer/paste/useFileDragDrop', () => ({
  useFileDragDrop: (options: any) => {
    mocks.fileDragDropOptions = options

    return {
      handleDragEnter: vi.fn(),
      handleDragLeave: vi.fn(),
      handleDragOver: vi.fn(),
      handleDrop: vi.fn(),
      isDragging: false
    }
  }
}))

vi.mock('@renderer/components/composer/paste/usePasteHandler', async (importOriginal) => {
  const actual = await importOriginal<typeof PasteHandler>()
  return {
    usePasteHandler: (options: any) => {
      mocks.pasteHandlerOptions = options
      const real = actual.usePasteHandler(options)
      return { handlePaste: mocks.useRealPasteHandler ? real.handlePaste : mocks.pasteHandler }
    }
  }
})

// Only the default export's side-effecting registration is mocked; the paste-routing predicates
// stay real so a delegation test exercises the actual decision, not a stand-in for it.
vi.mock('@renderer/components/composer/paste/pasteHandling', async (importOriginal) => {
  const actual = await importOriginal<typeof PasteHandling>()
  return {
    ...actual,
    default: {
      ...actual.default,
      init: vi.fn(),
      registerHandler: vi.fn(),
      unregisterHandler: vi.fn(),
      setLastFocusedComponent: vi.fn()
    }
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn()
  },
  useTranslation: () => ({ t: mocks.translate })
}))

vi.mock('../composerPreset', () => ({
  createComposerEditorPreset: (options: any) => {
    mocks.editorPresetOptions = options
    return []
  }
}))

const baseProps: ComposerSurfaceProps = {
  text: '',
  onTextChange: vi.fn(),
  tokens: [],
  managedTokenKinds: [],
  onTokensChange: vi.fn(),
  placeholder: 'Message',
  sendDisabled: false,
  isLoading: false,
  onSendDraft: vi.fn(),
  onPause: vi.fn(),
  supportedExts: [],
  setFiles: vi.fn(),
  filesCount: 0,
  isExpanded: false,
  onExpandedChange: vi.fn(),
  quickPanelEnabled: false,
  enableDragDrop: false,
  enableSpellCheck: false,
  fontSize: 14,
  narrowMode: false
}

const Harness = () => {
  const [isExpanded, setIsExpanded] = useState(false)

  return (
    <ComposerSurface
      {...baseProps}
      isExpanded={isExpanded}
      onExpandedChange={setIsExpanded}
      onActionsChange={(actions) => {
        mocks.actions = actions
      }}
    />
  )
}

function createClipboardDataMock() {
  const data = new Map<string, string>()

  return {
    clearData: vi.fn(() => data.clear()),
    getData: vi.fn((type: string) => data.get(type) ?? ''),
    setData: vi.fn((type: string, value: string) => {
      data.set(type, value)
    })
  }
}

function createComposerCopyView(content: unknown[], options: { empty?: boolean } = {}) {
  return {
    state: {
      selection: {
        empty: options.empty ?? false,
        content: () => ({
          content: {
            toJSON: () => content
          }
        })
      }
    }
  }
}

async function primeComposerClipboardSessionCache(plainText: string, fragment: string) {
  Object.defineProperty(window, 'ClipboardItem', {
    configurable: true,
    value: class {
      constructor(_items: Record<string, Blob>) {
        void _items
      }
    }
  })
  const clipboard = {
    write: vi.fn(async () => {}),
    read: vi.fn(async () => [])
  }
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: clipboard
  })
  await writeComposerRichClipboardContent({
    plainText,
    html: '<div>rich copy</div>',
    customFormats: { [COMPOSER_CLIPBOARD_FRAGMENT_MIME]: fragment }
  })
  return clipboard
}

describe('ComposerSurface', () => {
  let hasFocusSpy: ReturnType<typeof vi.spyOn> | undefined

  beforeEach(() => {
    // jsdom reports an unfocused document, which would short-circuit every focus-restore path.
    hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    mocks.editorOptions = undefined
    mocks.editorInstance = undefined
    mocks.currentView = undefined
    mocks.stabilizeEditor = false
    mocks.simulateDeferredEditorStyle = false
    mocks.editorAbsent = false
    mocks.actions = undefined
    mocks.editorClientHeight = 28
    mocks.deferredEditorMinHeight = 46
    mocks.editorContentLineCount = 1
    mocks.editorViewComposing = false
    mocks.editorViewDom = document.createElement('div')
    mocks.viewState = { doc: { textBetween: mocks.docTextBetween } }
    mocks.editorScrollHeight = 28
    mocks.insertContent.mockReset()
    mocks.insertComposerToken.mockReset()
    mocks.deleteRange.mockReset()
    mocks.deleteSelection.mockReset()
    mocks.setMeta.mockReset()
    mocks.setContent.mockReset()
    mocks.splitComposerLine.mockReset()
    mocks.setNodeSelection.mockReset()
    mocks.setTextSelection.mockReset()
    mocks.chainRun.mockReset()
    mocks.docContentSize = 0
    mocks.docDescendants.mockReset()
    mocks.docTextBetween.mockReset()
    mocks.docTextBetween.mockReturnValue('')
    mocks.focus.mockReset()
    mocks.viewFocus.mockReset()
    mocks.fsReadText.mockReset()
    mocks.fsReadText.mockResolvedValue('')
    mocks.getJSON.mockReset()
    mocks.getJSON.mockReturnValue({ type: 'doc', content: [{ type: 'paragraph' }] })
    mocks.dispatch.mockReset()
    mocks.pasteHandler.mockReset()
    mocks.useRealPasteHandler = false
    mocks.pasteHandlerOptions = undefined
    mocks.editorIsFocused = false
    mocks.docTextContent = ''
    mocks.insertContentAt.mockReset()
    mocks.fileDragDropOptions = undefined
    mocks.preferences = {
      'chat.input.send_message_shortcut': 'Enter'
    }
    mocks.editorPresetOptions = undefined
    mocks.quickPanelClose.mockReset()
    mocks.quickPanelDispatchKeyDown.mockReset()
    mocks.quickPanelGeneration = 0
    mocks.quickPanelIsVisible = false
    mocks.quickPanelInitialSearchText = undefined
    mocks.quickPanelList = []
    mocks.quickPanelOpen.mockReset()
    mocks.quickPanelParentPanel = undefined
    mocks.quickPanelQueryAnchor = undefined
    mocks.quickPanelSymbol = ''
    mocks.quickPanelTriggerInfo = undefined
    mocks.quickPanelUpdateList.mockReset()
    mocks.pinnedLauncherIds = []
    mocks.selection = { from: 1, to: 1, $to: {} }
    mocks.transaction = {
      getMeta: () => undefined,
      mapping: new Mapping(),
      steps: [],
      doc: {},
      docChanged: false,
      delete: vi.fn(() => mocks.transaction),
      setNodeMarkup: vi.fn(() => mocks.transaction),
      setSelection: vi.fn(() => mocks.transaction)
    }
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        ...window.api,
        file: {
          getPathForFile: vi.fn().mockReturnValue('')
        }
      }
    })
    vi.mocked(window.api.ipcApi.request)
      .mockReset()
      .mockImplementation(async (route, input) => ({
        ok: true,
        data:
          route === 'file.read_text'
            ? await mocks.fsReadText((input as { path: string }).path)
            : { kind: 'file', type: 'other', size: 4, createdAt: 0, modifiedAt: 0, mime: 'application/octet-stream' }
      }))
    Object.defineProperty(window, 'toast', {
      configurable: true,
      value: {
        error: vi.fn()
      }
    })
  })

  it('keeps fallback dictation literal when the rich composer mounts', async () => {
    function DeferredHarness() {
      const [text, setText] = useState('')
      return (
        <DeferredComposerSurface
          {...baseProps}
          text={text}
          onTextChange={setText}
          voiceTarget={{ targetId: 'deferred-dictation', sourceEntityId: 'topic' }}
        />
      )
    }
    const view = render(<DeferredHarness />)
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
    voiceTargetManager.markCurrent('deferred-dictation')
    act(() => {
      expect(voiceTargetManager.insertIntoCurrent('echo ${HOME}\nnext line', 'user_recovery')).toBe('inserted')
    })
    await screen.findByTestId('composer-editor')
    expect(serializeComposerDocument(mocks.editorOptions.content)).toEqual({
      text: 'echo ${HOME}\nnext line',
      tokens: []
    })
    view.unmount()
  })

  it('restores a quote after typing before it while the native composer is visible', async () => {
    const promptText = '<blockquote>\n\nA quoted sentence\n</blockquote>'
    const token = { id: 'quote', kind: 'quote' as const, label: 'Quote', promptText, index: 0, textOffset: 7 }

    function DeferredHarness() {
      const [draft, setDraft] = useState<ComposerSerializedDraft>({
        text: `Before ${promptText} After`,
        tokens: [token]
      })
      return (
        <DeferredComposerSurface
          {...baseProps}
          text={draft.text}
          draftTokens={draft.tokens}
          onTextChange={(text, tokens) => setDraft({ text, tokens: tokens ?? [] })}
        />
      )
    }

    render(<DeferredHarness />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: `Typed Before ${promptText} After` }
    })

    await screen.findByTestId('composer-editor')
    const draft = serializeComposerDocument(mocks.editorOptions.content)
    expect(draft.tokens).toEqual([expect.objectContaining({ id: 'quote', textOffset: 13 })])
    expect(draft.text).toContain('Typed Before')
    expect(draft.text).toContain('After')
  })

  it('makes the keyboard-focused rich composer toolbar the current voice target', async () => {
    const manager = new VoiceTargetManager()
    for (const targetId of ['previous-composer', 'composer']) {
      manager.bind({
        targetId,
        owner: window,
        sourceEntityId: `${targetId}-topic`,
        captureReplaceRange: () => ({ from: 0, to: 0 }),
        replaceRange: () => true
      })
    }
    manager.markCurrent('previous-composer')
    render(
      <ComposerSurface
        {...baseProps}
        onVoiceTargetInteraction={() => {
          manager.markCurrent('composer')
        }}
        renderLeftControls={() => (
          <>
            <ToolbarButton>Previous toolbar control</ToolbarButton>
            <ToolbarButton>Dictate locally</ToolbarButton>
          </>
        )}
      />
    )
    screen.getByRole('button', { name: 'Previous toolbar control' }).focus()
    manager.markCurrent('previous-composer')

    await userEvent.setup().tab()

    expect(screen.getByRole('button', { name: 'Dictate locally' })).toHaveFocus()
    expect(manager.captureCurrent()).toMatchObject({ targetId: 'composer', sourceEntityId: 'composer-topic' })
  })

  it('retains a requested panel until its launchers register', async () => {
    mocks.stabilizeEditor = true
    vi.useFakeTimers()
    const deferredIntent = { openPanel: {} }
    const launcher = {
      id: 'mcp-prompts',
      kind: 'panel' as const,
      icon: 'mcp',
      label: 'MCP Prompts',
      sources: ['root-panel' as const],
      order: 1,
      action: () => {}
    }
    const view = render(
      <ComposerSurface {...baseProps} quickPanelEnabled deferredIntent={deferredIntent} getToolLaunchers={() => []} />
    )
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(deferredIntent.openPanel).toEqual({})
      view.rerender(
        <ComposerSurface
          {...baseProps}
          quickPanelEnabled
          deferredIntent={deferredIntent}
          getToolLaunchers={() => [launcher]}
          toolLaunchersVersion={1}
        />
      )
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(mocks.quickPanelOpen.mock.lastCall?.[0].list).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'mcp-prompts', label: 'MCP Prompts' })])
      )
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('delivers a deferred paste once after a render interrupts its pending replay', async () => {
    mocks.stabilizeEditor = true
    const viewDom = mocks.editorViewDom!
    document.body.appendChild(viewDom)
    class FakeClipboardEvent extends Event {
      clipboardData: unknown
      constructor(type: string, init: EventInit & { clipboardData?: unknown }) {
        super(type, init)
        this.clipboardData = init.clipboardData
      }
    }
    const originalClipboardEvent = globalThis.ClipboardEvent
    vi.stubGlobal('ClipboardEvent', FakeClipboardEvent)
    const pasted = 'Deferred clipboard text'
    const documentPastes: string[] = []
    const onView = (event: Event) => {
      viewDom.textContent += (event as ClipboardEvent).clipboardData!.getData('text/plain')
    }
    const onDocument = (event: Event) => {
      documentPastes.push((event as ClipboardEvent).clipboardData!.getData('text/plain'))
    }
    viewDom.addEventListener('paste', onView)
    document.addEventListener('paste', onDocument)
    vi.useFakeTimers()
    const deferredIntent = {
      transfer: { kind: 'paste' as const, data: { files: [], getData: () => pasted } as unknown as DataTransfer }
    }
    const view = render(<ComposerSurface {...baseProps} deferredIntent={deferredIntent} getToolLaunchers={() => []} />)
    try {
      view.rerender(<ComposerSurface {...baseProps} deferredIntent={deferredIntent} getToolLaunchers={() => []} />)
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(viewDom).toHaveTextContent(pasted)
      view.rerender(<ComposerSurface {...baseProps} deferredIntent={deferredIntent} getToolLaunchers={() => []} />)
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(viewDom.textContent).toBe(pasted)
      expect(documentPastes).toEqual([])
    } finally {
      view.unmount()
      vi.useRealTimers()
      document.removeEventListener('paste', onDocument)
      viewDom.remove()
      vi.stubGlobal('ClipboardEvent', originalClipboardEvent)
    }
  })

  it('restores the caret the fallback left behind instead of collapsing to the end', () => {
    mocks.docContentSize = 10
    mocks.docTextBetween.mockImplementation((_from: number, to: number) => 'x'.repeat(Math.max(0, to)))

    render(<ComposerSurface {...baseProps} text="draft" initialTextSelection={{ start: 3, end: 3 }} />)

    expect(mocks.setTextSelection).toHaveBeenCalledWith({ from: 3, to: 3 })
    expect(mocks.focus).not.toHaveBeenCalled()
  })

  it('does not render a visual focus reminder', () => {
    render(<ComposerSurface {...baseProps} />)

    expect(screen.queryByText('chat.input.focus_hint')).not.toBeInTheDocument()
    expect(screen.queryByText('聚焦输入框')).not.toBeInTheDocument()
  })

  it('renders the AI-generated content disclaimer when the composer enables it', () => {
    const view = render(<ComposerSurface {...baseProps} />)

    expect(screen.queryByText('内容由 AI 生成，仅供参考')).not.toBeInTheDocument()

    view.rerender(<ComposerSurface {...baseProps} showAiDisclaimer />)

    expect(screen.getByText('内容由 AI 生成，仅供参考')).toBeInTheDocument()
  })

  it('applies the transferred text selection when the editor is created', async () => {
    const text = 'previous chat prompt'
    const textEndPosition = text.length + 1
    mocks.stabilizeEditor = true
    mocks.docContentSize = text.length + 2
    mocks.docTextBetween.mockImplementation((_from: number, to: number) => text.slice(0, Math.max(0, to - 1)))
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true)

    try {
      render(
        <ComposerSurface {...baseProps} text={text} initialTextSelection={{ start: text.length, end: text.length }} />
      )

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())
      act(() => {
        mocks.editorOptions.onCreate({ editor: mocks.editorInstance })
      })

      await waitFor(() =>
        expect(mocks.setTextSelection).toHaveBeenCalledWith({ from: textEndPosition, to: textEndPosition })
      )
    } finally {
      hasFocusSpy.mockRestore()
    }
  })

  afterEach(() => {
    hasFocusSpy?.mockRestore()
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  })

  it('keeps the active editor panel open and releases it only when the composer layer changes', () => {
    mocks.quickPanelIsVisible = true

    const layer = (active: boolean) => (
      <ComposerContextProvider value={{ overrides: [{ id: 'edit', render: () => null }] }}>
        <ComposerLayerActiveProvider value={active}>
          <ComposerSurface {...baseProps} quickPanelEnabled />
        </ComposerLayerActiveProvider>
      </ComposerContextProvider>
    )
    const view = render(layer(true))
    expect(mocks.quickPanelClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('quick-panel-view')).toBeInTheDocument()

    view.rerender(layer(false))
    expect(mocks.quickPanelClose).toHaveBeenCalledWith('composer_override')
    expect(screen.queryByTestId('quick-panel-view')).not.toBeInTheDocument()
    mocks.quickPanelClose = vi.fn()
    view.rerender(layer(false))
    expect(mocks.quickPanelClose).not.toHaveBeenCalled()

    view.rerender(layer(true))
    expect(screen.getByTestId('quick-panel-view')).toBeInTheDocument()
  })

  it.each(['/', '@'])('lets only the active composer control %s suggestions', async (trigger) => {
    const suggestionSources = [{ pluginKey: 'resource', char: '@', items: () => [] }]
    const layer = (active: boolean) => (
      <ComposerLayerActiveProvider value={active}>
        <ComposerSurface {...baseProps} quickPanelEnabled suggestionSources={suggestionSources} />
      </ComposerLayerActiveProvider>
    )
    const view = render(layer(false))
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset(mocks.editorPresetOptions) })

    try {
      await act(async () => {
        editor.commands.insertContent(trigger)
      })
      expect(mocks.quickPanelOpen).not.toHaveBeenCalled()

      view.rerender(layer(true))
      await act(async () => {
        editor.commands.insertContent('a')
      })
      expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          triggerInfo: expect.objectContaining({ originalText: `${trigger}a` })
        })
      )

      mocks.quickPanelIsVisible = true
      mocks.quickPanelSymbol = mocks.quickPanelOpen.mock.lastCall![0].symbol
      view.rerender(layer(true))
      vi.useFakeTimers()
      await act(async () => {
        editor.commands.clearContent()
      })
      view.rerender(layer(false))
      mocks.quickPanelClose.mockClear()
      act(() => {
        vi.runOnlyPendingTimers()
      })
      expect(mocks.quickPanelClose).not.toHaveBeenCalled()

      view.rerender(layer(true))
      await act(async () => {
        editor.commands.insertContent(trigger)
      })
      await act(async () => {
        editor.commands.clearContent()
      })
      mocks.quickPanelClose.mockClear()
      mocks.quickPanelGeneration += 1
      act(() => {
        vi.runOnlyPendingTimers()
      })
      expect(mocks.quickPanelClose).not.toHaveBeenCalled()
    } finally {
      editor.destroy()
      vi.useRealTimers()
    }
  })

  it('keeps regular editor padding independent of the overlay corner control', () => {
    render(<ComposerSurface {...baseProps} />)

    const editorScrollArea = screen.getByTestId('editor-content').closest<HTMLElement>('[data-slot="scroll-area"]')
    expect(editorScrollArea?.style.getPropertyValue('--composer-editor-padding')).toBe('6px 15px 0')
    expect(document.querySelector('[data-composer-expand-corner]')).not.toBeNull()
  })

  it('turns on Markdown live preview only for surfaces that ask for it', async () => {
    const { unmount } = render(<ComposerSurface {...baseProps} />)
    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())
    expect(mocks.editorPresetOptions.markdownLivePreview).toBe(false)
    unmount()

    render(<ComposerSurface {...baseProps} markdownLivePreview />)
    await waitFor(() => expect(mocks.editorPresetOptions.markdownLivePreview).toBe(true))
  })

  describe('Markdown code stays literal', () => {
    let editor: Editor

    afterEach(() => {
      editor.destroy()
    })

    async function renderDraft(text: string, props: Partial<ComposerSurfaceProps> = {}) {
      const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
      editor = new Editor({ extensions: createComposerEditorPreset({ markdownLivePreview: true }) })
      mocks.stabilizeEditor = true
      mocks.editorInstance = editor
      render(<ComposerSurface {...baseProps} text={text} markdownLivePreview {...props} />)
      await waitFor(() => expect(serializeComposerDocument(editor).text).toBe(text))
    }

    const caretOnLine = (line: number) => {
      let position = 1
      editor.state.doc.forEach((_block, offset, index) => {
        if (index === line) position = offset + 1
      })
      editor.commands.setTextSelection(position)
    }

    const paste = (text: string, clipboard: Record<string, unknown> = {}) => {
      const event = {
        preventDefault: vi.fn(),
        clipboardData: { getData: (type: string) => (type === 'text/plain' ? text : ''), ...clipboard }
      }
      return { event, handled: mocks.editorOptions.handlePaste(editor.view, event) }
    }

    const markerProps = {
      resolveSkillMarker: (marker: string) =>
        marker === 'pdf' ? ({ id: 'skill:pdf', kind: 'skill', label: 'PDF' } as const) : null,
      resolveKnowledgeBaseMarker: (marker: string) =>
        marker === 'docs' ? ({ id: 'knowledge:docs', kind: 'knowledge', label: 'Docs' } as const) : null
    }

    it.each([
      ['a URL', 'https://example.com/a'],
      ['a skill marker', '/pdf/ x'],
      ['a knowledge-base marker', '#docs# x'],
      ['a prompt variable', '${name}']
    ])('pastes %s as plain text with the caret inside a block', async (_name, pasted) => {
      await renderDraft('```\n\n```', markerProps)
      caretOnLine(1)

      expect(paste(pasted).handled).toBe(true)

      expect(serializeComposerDocument(editor)).toEqual({ text: `\`\`\`\n${pasted}\n\`\`\``, tokens: [] })
    })

    it('restores markers when a pasted fence follows existing prose', async () => {
      await renderDraft('intro ', markerProps)
      editor.commands.setTextSelection(7)

      paste('```\n/pdf/ #docs#\n```')

      expect(serializeComposerDocument(editor).tokens.map((token) => token.id)).toEqual(['skill:pdf', 'knowledge:docs'])
    })

    it('classifies pasted markers after removing the selected fence', async () => {
      await renderDraft('```\n```', markerProps)
      editor.commands.selectAll()

      paste('/pdf/ #docs#')

      expect(serializeComposerDocument(editor).tokens.map((token) => token.id)).toEqual(['skill:pdf', 'knowledge:docs'])
    })

    it('keeps markers literal when the prefix completes a pasted opening fence', async () => {
      await renderDraft('``', markerProps)
      editor.commands.setTextSelection(3)

      paste('`\n/pdf/ #docs#\n```')

      expect(serializeComposerDocument(editor).tokens).toEqual([])
    })

    it('still turns a URL into a link token outside the block', async () => {
      await renderDraft('plain\n```\n\n```')
      caretOnLine(0)

      paste('https://example.com/a')

      expect(serializeComposerDocument(editor).tokens.map((token) => token.kind)).toEqual(['link'])
    })

    it('keeps variables literal in a pasted fenced block and tokenizes the ones around it', async () => {
      await renderDraft('')

      paste('${a}\n```\n${b}\n```')

      const { text, tokens } = serializeComposerDocument(editor)
      expect(tokens.map((token) => token.label)).toEqual(['a'])
      expect(text.endsWith('```\n${b}\n```')).toBe(true)
    })

    it('still hands long text to the file handler inside a block', async () => {
      mocks.preferences['chat.input.paste_long_text_as_file'] = true
      mocks.preferences['chat.input.paste_long_text_threshold'] = 1500
      await renderDraft('```\n\n```', { supportedExts: ['.txt'] })
      caretOnLine(1)

      const { event } = paste('a'.repeat(2001))

      expect(mocks.pasteHandler).toHaveBeenCalledWith(event)
      expect(serializeComposerDocument(editor).text).toBe('```\n\n```')
    })

    it('still attaches clipboard files inside a block', async () => {
      await renderDraft('```\n\n```', { supportedExts: ['.png'] })
      caretOnLine(1)

      const { event } = paste('screenshot.png', { files: [{ name: 'screenshot.png', type: 'image/png' }] })

      expect(mocks.pasteHandler).toHaveBeenCalledWith(event)
      expect(serializeComposerDocument(editor).text).toBe('```\n\n```')
    })

    it('keeps dropped text literal inside a block', async () => {
      await renderDraft('```\n\n```')
      caretOnLine(1)

      act(() => {
        mocks.fileDragDropOptions.onTextDropped('${a}')
      })

      expect(serializeComposerDocument(editor)).toEqual({ text: '```\n${a}\n```', tokens: [] })
    })

    it('still tokenizes dropped text outside a block', async () => {
      await renderDraft('plain\n```\n\n```')
      caretOnLine(0)

      act(() => {
        mocks.fileDragDropOptions.onTextDropped('${a}')
      })

      expect(serializeComposerDocument(editor).tokens.map((token) => token.label)).toEqual(['a'])
    })

    it('keeps expanded file text literal inside a block', async () => {
      const pastedFile = {
        id: 'file-1',
        name: 'pasted_text.txt',
        origin_name: '已粘贴的文本.txt',
        path: '/tmp/pasted_text.txt',
        composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
      }
      const pastedToken = { id: 'file:file-1', kind: 'file' as const, label: 'pasted.txt', payload: pastedFile }
      mocks.fsReadText.mockResolvedValue('${a}')
      await renderDraft('```\n\n```')
      caretOnLine(1)
      await waitFor(() => expect(mocks.editorPresetOptions?.renderToken).toBeDefined())

      render(
        <>
          {mocks.editorPresetOptions.renderToken(pastedToken, {
            selected: false,
            nodeViewProps: { getPos: () => undefined, node: { nodeSize: 1 } }
          })}
        </>
      )
      fireEvent.click(screen.getByRole('button', { name: 'chat.input.paste_text_file' }))

      await waitFor(() => expect(serializeComposerDocument(editor).text).toBe('```\n${a}\n```'))
      expect(serializeComposerDocument(editor).tokens).toEqual([])
    })

    it('restores a draft without turning fenced variables into tokens', async () => {
      await renderDraft('```\n${a}\n```')

      expect(serializeComposerDocument(editor).tokens).toEqual([])
    })
  })

  describe('Markdown code blocks', () => {
    const pressEnter = async (props: Partial<ComposerSurfaceProps>) => {
      const onSendDraft = vi.fn()
      render(<ComposerSurface {...baseProps} text="hello" {...props} onSendDraft={onSendDraft} />)
      await waitFor(() => expect(mocks.editorOptions).toBeDefined())
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)
      return { event, handled, onSendDraft }
    }

    beforeEach(() => {
      mocks.handleMarkdownCodeKey.mockReset()
    })

    it('never sends when a code block takes Enter', async () => {
      mocks.handleMarkdownCodeKey.mockReturnValue(true)

      const { event, handled, onSendDraft } = await pressEnter({ markdownLivePreview: true })

      expect(handled).toBe(true)
      expect(event.defaultPrevented).toBe(true)
      expect(onSendDraft).not.toHaveBeenCalled()
    })

    it('sends as configured when Enter is outside a code block', async () => {
      const { onSendDraft } = await pressEnter({ markdownLivePreview: true })

      await waitFor(() => expect(onSendDraft).toHaveBeenCalledTimes(1))
    })

    it('keeps Enter unchanged on surfaces without live preview', async () => {
      mocks.handleMarkdownCodeKey.mockReturnValue(true)

      const { onSendDraft } = await pressEnter({})

      await waitFor(() => expect(onSendDraft).toHaveBeenCalledTimes(1))
    })

    describe('selection formatting keys', () => {
      async function pressFormatKey(props: Partial<ComposerSurfaceProps>) {
        render(<ComposerSurface {...baseProps} text="hello" {...props} />)
        await waitFor(() => expect(mocks.editorOptions).toBeDefined())
        const reachedApp = vi.fn()
        window.addEventListener('keydown', reachedApp)
        const target = document.createElement('div')
        target.addEventListener('keydown', (event) => mocks.editorOptions.editorProps.handleKeyDown(null, event))
        document.body.append(target)
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', metaKey: true, bubbles: true, cancelable: true }))
        target.remove()
        window.removeEventListener('keydown', reachedApp)
        return reachedApp
      }

      beforeEach(() => {
        mocks.handleMarkdownFormatKey.mockReset()
      })

      it('keeps a handled key away from the app shortcut handler', async () => {
        mocks.handleMarkdownFormatKey.mockReturnValue(true)

        expect(await pressFormatKey({ markdownLivePreview: true })).not.toHaveBeenCalled()
      })

      it('passes an unhandled key on to the app shortcut handler', async () => {
        expect(await pressFormatKey({ markdownLivePreview: true })).toHaveBeenCalledTimes(1)
      })

      it('leaves surfaces without live preview alone', async () => {
        mocks.handleMarkdownFormatKey.mockReturnValue(true)

        expect(await pressFormatKey({})).toHaveBeenCalledTimes(1)
      })
    })

    it('follows the code theme palette on live-preview surfaces only', async () => {
      const withPalette = (color: string, props: Partial<ComposerSurfaceProps>) => (
        <CodeStyleContext value={{ codeBlockStyle: { '--code-syntax-keyword': color } } as never}>
          <ComposerSurface {...baseProps} {...props} />
        </CodeStyleContext>
      )
      const keywordColor = () =>
        screen
          .getByTestId('editor-content')
          .closest<HTMLElement>('[data-slot="scroll-area"]')
          ?.style.getPropertyValue('--code-syntax-keyword')

      const { rerender, unmount } = render(withPalette('red', { markdownLivePreview: true }))
      await waitFor(() => expect(keywordColor()).toBe('red'))
      rerender(withPalette('blue', { markdownLivePreview: true }))
      await waitFor(() => expect(keywordColor()).toBe('blue'))
      unmount()

      render(withPalette('red', {}))
      await waitFor(() => expect(mocks.editorOptions).toBeDefined())
      expect(keywordColor()).toBe('')
    })
  })

  it('leaves sizing to an embedding host: no resize handle or expand control', () => {
    render(<ComposerSurface {...baseProps} embedded />)

    expect(screen.queryByRole('separator', { name: 'chat.input.resize_height' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'chat.input.expand' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'chat.input.send' })).toBeInTheDocument()
  })

  it('uses temporary manual height while dragging and restores the default height from the corner control', async () => {
    render(<Harness />)

    const resizeHandle = screen.getByRole('separator', { name: 'chat.input.resize_height' })
    const editorContent = screen.getByTestId('editor-content')
    const editorContainer = editorContent.closest('[data-composer-editor-frame]') as HTMLElement

    fireEvent.mouseDown(resizeHandle, { clientY: 200 })
    expect(document.body.style.cursor).toBe('row-resize')

    fireEvent.mouseMove(document, { clientY: 100 })

    expect(editorContainer).toHaveStyle({ height: '146px' })
    expect(screen.getByRole('button', { name: 'chat.input.restore' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.mouseUp(document)
    expect(document.body.style.cursor).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'chat.input.restore' }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'chat.input.expand' })).toHaveAttribute('aria-pressed', 'false')
    )
    await waitFor(() => expect(editorContainer).toHaveStyle({ height: '46px' }))
    fireEvent.transitionEnd(editorContainer, { propertyName: 'height' })

    expect(editorContainer.style.height).toBe('')
  })

  it('clamps pointer drag height to the editor minimum and expanded maximum', () => {
    render(<Harness />)

    const resizeHandle = screen.getByRole('separator', { name: 'chat.input.resize_height' })
    const editorContainer = screen.getByTestId('editor-content').closest('[data-composer-editor-frame]') as HTMLElement
    const expandedHeight = `${window.innerHeight}px`

    fireEvent.mouseDown(resizeHandle, { clientY: 200 })
    fireEvent.mouseMove(document, { clientY: -1000 })
    expect(editorContainer).toHaveStyle({ height: expandedHeight })

    fireEvent.mouseMove(document, { clientY: 1000 })
    expect(editorContainer).toHaveStyle({ height: '46px' })
  })

  it('converts expanded height to manual height when dragging from the expanded state', async () => {
    render(<Harness />)

    const editorContainer = screen.getByTestId('editor-content').closest('[data-composer-editor-frame]') as HTMLElement
    const expandedHeight = window.innerHeight

    fireEvent.click(screen.getByRole('button', { name: 'chat.input.expand' }))
    await waitFor(() => expect(editorContainer).toHaveStyle({ height: `${expandedHeight}px` }))

    fireEvent.mouseDown(screen.getByRole('separator', { name: 'chat.input.resize_height' }), { clientY: 200 })
    fireEvent.mouseMove(document, { clientY: 260 })

    expect(editorContainer).toHaveStyle({ height: `${expandedHeight - 60}px` })
    expect(screen.queryByRole('button', { name: 'chat.input.collapse' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'chat.input.restore' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('clears manual height when an external expand is collapsed with Escape', async () => {
    render(<Harness />)

    const editorContent = screen.getByTestId('editor-content')
    const editorContainer = editorContent.closest('[data-composer-editor-frame]') as HTMLElement
    const expandedHeight = `${window.innerHeight}px`

    fireEvent.mouseDown(screen.getByRole('separator', { name: 'chat.input.resize_height' }), { clientY: 200 })
    fireEvent.mouseMove(document, { clientY: 100 })
    fireEvent.mouseUp(document)

    expect(editorContainer).toHaveStyle({ height: '146px' })

    act(() => {
      mocks.actions?.toggleExpanded(true)
    })

    await waitFor(() => expect(editorContainer).toHaveStyle({ height: expandedHeight }))
    fireEvent.transitionEnd(editorContainer, { propertyName: 'height' })

    expect(editorContainer).toHaveStyle({ height: `${window.innerHeight}px` })

    let handled = false
    act(() => {
      const event = new KeyboardEvent('keydown', { key: 'Escape' })
      handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)
    })
    expect(handled).toBe(true)

    await waitFor(() => expect(editorContainer).toHaveStyle({ height: '46px' }))
    fireEvent.transitionEnd(editorContainer, { propertyName: 'height' })

    expect(editorContainer.style.height).toBe('')
    expect(screen.getByRole('button', { name: 'chat.input.expand' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('supports keyboard resizing through the horizontal separator', () => {
    mocks.focus.mockImplementation(() => {
      const activeElement = document.activeElement
      if (activeElement instanceof HTMLElement) activeElement.blur()
    })
    render(<Harness />)

    const resizeHandle = screen.getByRole('separator', { name: 'chat.input.resize_height' })
    const editorContainer = screen.getByTestId('editor-content').closest('[data-composer-editor-frame]') as HTMLElement
    const expandedHeight = window.innerHeight

    resizeHandle.focus()
    expect(resizeHandle).toHaveFocus()

    fireEvent.keyDown(resizeHandle, { key: 'End' })
    expect(editorContainer).toHaveStyle({ height: `${expandedHeight}px` })
    expect(screen.getByRole('button', { name: 'chat.input.restore' })).toBeInTheDocument()
    expect(resizeHandle).toHaveFocus()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' })
    expect(editorContainer).toHaveStyle({ height: `${expandedHeight - 16}px` })
    expect(resizeHandle).toHaveFocus()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Home' })
    expect(editorContainer).toHaveStyle({ height: '46px' })
  })

  it('renders editing controls in a full-width header inside the inputbar', () => {
    const onCancel = vi.fn()
    const onLocate = vi.fn()

    const view = render(
      <ComposerSurface
        {...baseProps}
        editingState={{
          messageId: 'message-1',
          onLocate,
          onCancel
        }}
      />
    )

    const locateButton = screen.getByRole('button', { name: 'chat.input.locate_editing_message' })

    fireEvent.click(locateButton)
    expect(onLocate).toHaveBeenCalledTimes(1)

    const cancelButton = screen.getByRole('button', { name: 'chat.input.cancel_editing' })

    fireEvent.click(cancelButton)

    expect(onCancel).toHaveBeenCalledTimes(1)

    view.rerender(<ComposerSurface {...baseProps} editingState={undefined} />)
  })

  it('keeps a text drop inside the reasoning textarea', () => {
    const onChange = vi.fn()
    const onComposerDrop = vi.fn()

    render(
      <div onDrop={onComposerDrop}>
        <ComposerSurface
          {...baseProps}
          editingState={{
            messageId: 'message-1',
            onCancel: vi.fn(),
            reasoning: {
              value: 'old thinking',
              label: 'thinking',
              actionLabel: 'edit thinking',
              title: 'edit thinking',
              placeholder: 'thinking',
              hint: 'hint',
              onChange
            }
          }}
        />
      </div>
    )

    fireEvent.click(screen.getByRole('button', { name: 'thinking' }))
    fireEvent.drop(screen.getByLabelText('thinking'), { dataTransfer: { getData: () => 'dropped' } })

    expect(onComposerDrop).not.toHaveBeenCalled()
  })

  it('focuses the editor when an editing session starts', async () => {
    const { rerender } = render(<ComposerSurface {...baseProps} editingState={undefined} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    mocks.focus.mockClear()

    rerender(
      <ComposerSurface
        {...baseProps}
        editingState={{
          messageId: 'message-1',
          highlightKey: 1,
          onCancel: vi.fn()
        }}
      />
    )

    await waitFor(() => expect(mocks.focus).toHaveBeenCalledTimes(1))
  })

  it('sets quick phrase text as prompt variable token content', async () => {
    render(<Harness />)

    await waitFor(() => expect(mocks.actions).toBeDefined())
    act(() => {
      mocks.actions?.onTextChange('plan ${from}')
    })

    expect(mocks.setContent).toHaveBeenCalledWith(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'plan ' },
              {
                type: 'composerToken',
                attrs: expect.objectContaining({
                  kind: 'promptVariable',
                  label: 'from',
                  promptText: '${from}'
                })
              }
            ]
          }
        ]
      },
      { emitUpdate: false }
    )
  })

  it('serves the last serialized draft after the editor is destroyed instead of a text-only pair', async () => {
    // A destroyed-editor getDraft() must never fabricate { text, tokens: [] }: callers persist that
    // pair verbatim, and text without its tokens strands managed chips' prompt sentences as prose.
    mocks.stabilizeEditor = true
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: { id: 'knowledge:kb-1', kind: 'knowledge', label: 'KB One', promptText: 'kb sentence' }
            },
            { type: 'text', text: ' tail' }
          ]
        }
      ]
    })

    render(<Harness />)

    await waitFor(() => expect(mocks.actions).toBeDefined())
    act(() => {
      mocks.editorOptions?.onUpdate({ transaction: mocks.transaction, editor: mocks.editorInstance })
    })

    const liveDraft = mocks.actions?.getDraft()
    expect(liveDraft?.tokens).toHaveLength(1)

    // After teardown a fresh serialization is impossible; the last serialized pair is the draft.
    mocks.getJSON.mockReturnValue({ type: 'doc', content: [{ type: 'paragraph' }] })
    if (mocks.editorInstance) mocks.editorInstance.isDestroyed = true

    expect(mocks.actions?.getDraft()).toEqual(liveDraft)
  })

  it('seeds the last serialized draft at editor creation, so a torn-down getDraft is still paired', async () => {
    // Initial content never fires onUpdate, so creation itself must record the serialization —
    // otherwise a getDraft() before the first keystroke still fabricates a text-only pair.
    mocks.stabilizeEditor = true
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: { id: 'knowledge:kb-1', kind: 'knowledge', label: 'KB One', promptText: 'kb sentence' }
            }
          ]
        }
      ]
    })

    render(<Harness />)

    await waitFor(() => expect(mocks.actions).toBeDefined())
    act(() => {
      mocks.editorOptions?.onCreate({ editor: mocks.editorInstance })
    })
    const seededDraft = mocks.actions?.getDraft()
    expect(seededDraft?.tokens).toHaveLength(1)

    if (mocks.editorInstance) mocks.editorInstance.isDestroyed = true

    expect(mocks.actions?.getDraft()).toEqual(seededDraft)
  })

  it('keeps token structure when an external text update matches the current content', async () => {
    // An external same-text update (e.g. a tool writing the text back) must skip the rebuild:
    // it only re-tokenizes prompt variables, so the quote token would degrade to plain text.
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: { id: 'quote-1', kind: 'quote', label: 'Quote', promptText: 'quoted text' }
            },
            { type: 'text', text: ' follow up' }
          ]
        }
      ]
    })
    const onTextChange = vi.fn()

    render(
      <ComposerSurface
        {...baseProps}
        text="quoted text follow up"
        onTextChange={onTextChange}
        onActionsChange={(actions) => {
          mocks.actions = actions
        }}
      />
    )

    await waitFor(() => expect(mocks.actions).toBeDefined())
    mocks.setContent.mockClear()

    act(() => {
      mocks.actions?.onTextChange('quoted text follow up')
    })

    expect(mocks.setContent).not.toHaveBeenCalled()
    expect(onTextChange).not.toHaveBeenCalled()
  })

  it('replaces same-text token content when an external draft replacement is requested', async () => {
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: { id: 'quote-1', kind: 'quote', label: 'Quote', promptText: 'quoted text' }
            },
            { type: 'text', text: ' follow up' }
          ]
        }
      ]
    })
    const onTextChange = vi.fn()

    render(
      <ComposerSurface
        {...baseProps}
        text="quoted text follow up"
        onTextChange={onTextChange}
        onActionsChange={(actions) => {
          mocks.actions = actions
        }}
      />
    )

    await waitFor(() => expect(mocks.actions).toBeDefined())
    mocks.setContent.mockClear()

    act(() => {
      mocks.actions?.replaceDraft({ text: 'quoted text follow up', tokens: [] })
    })

    expect(mocks.setContent).toHaveBeenCalledWith(
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted text follow up' }] }]
      },
      { emitUpdate: false }
    )
    expect(onTextChange).not.toHaveBeenCalled()
  })

  it('preserves prompt variables when replacing a draft that also contains another token', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        text=""
        onActionsChange={(actions) => {
          mocks.actions = actions
        }}
      />
    )

    await waitFor(() => expect(mocks.actions).toBeDefined())
    mocks.setContent.mockClear()

    act(() => {
      mocks.actions?.replaceDraft({
        text: '${city} https://example.com',
        tokens: [
          {
            id: 'prompt-variable:0:city',
            kind: 'promptVariable',
            label: 'city',
            promptText: '${city}',
            index: 0,
            textOffset: 0
          },
          {
            id: 'link-1',
            kind: 'link',
            label: 'example.com',
            promptText: 'https://example.com',
            index: 1,
            textOffset: 8
          }
        ]
      })
    })

    expect(mocks.setContent).toHaveBeenCalledWith(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'composerToken',
                attrs: expect.objectContaining({ kind: 'promptVariable', promptText: '${city}' })
              },
              { type: 'text', text: ' ' },
              {
                type: 'composerToken',
                attrs: expect.objectContaining({ kind: 'link', promptText: 'https://example.com' })
              }
            ]
          }
        ]
      },
      { emitUpdate: false }
    )
  })

  it('preserves external text updates beyond the former input limit', async () => {
    const onTextChange = vi.fn()

    render(
      <ComposerSurface
        {...baseProps}
        onTextChange={onTextChange}
        onActionsChange={(actions) => {
          mocks.actions = actions
        }}
      />
    )

    await waitFor(() => expect(mocks.actions).toBeDefined())
    act(() => {
      mocks.actions?.onTextChange('a'.repeat(250000) + 'tail')
    })

    expect(onTextChange).toHaveBeenCalledWith('a'.repeat(250000) + 'tail')
  })

  it('exposes a focus action for external composer targeting', async () => {
    render(<Harness />)

    await waitFor(() => expect(mocks.actions).toBeDefined())
    act(() => {
      mocks.actions?.focus()
    })

    expect(mocks.focus).toHaveBeenCalled()
  })

  it('pastes a copied directory into the draft as a folder token without attaching it', async () => {
    const path = '/tmp/Project Notes'
    const setFiles = vi.fn()
    vi.mocked(window.api.file.getPathForFile).mockReturnValue(path)
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({
      ok: true,
      data: { kind: 'directory', size: 0, createdAt: 0, modifiedAt: 0 }
    })
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset({}) })
    mocks.stabilizeEditor = true
    mocks.editorInstance = editor
    mocks.useRealPasteHandler = true
    render(<ComposerSurface {...baseProps} supportedExts={['*']} setFiles={setFiles} />)
    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    try {
      const event = {
        preventDefault: vi.fn(),
        clipboardData: {
          getData: (type: string) => (type === 'text/plain' ? 'Project Notes' : ''),
          files: [new File([], 'Project Notes')]
        }
      }
      await act(async () => {
        expect(mocks.editorOptions.handlePaste(editor.view, event)).toBe(true)
      })

      await waitFor(() =>
        expect(serializeComposerDocument(editor).tokens).toEqual([
          expect.objectContaining({ kind: 'folder', label: 'Project Notes', promptText: path, description: path })
        ])
      )
      expect(setFiles).not.toHaveBeenCalled()
      expect(event.preventDefault).toHaveBeenCalled()
    } finally {
      editor.destroy()
    }
  })

  it('inserts a folder token when a local directory path is dropped', async () => {
    render(<Harness />)

    await waitFor(() => expect(mocks.fileDragDropOptions).toBeDefined())

    act(() => {
      mocks.fileDragDropOptions.onFolderPathDropped('/Users/jd/Notes/Project Notes')
    })

    expect(mocks.insertComposerToken).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.any(String),
        kind: 'folder',
        label: 'Project Notes',
        description: '/Users/jd/Notes/Project Notes',
        promptText: '/Users/jd/Notes/Project Notes'
      })
    )

    expect(mocks.chainRun).toHaveBeenCalled()
  })

  it('handles Shift+Tab mode switching without intercepting modified shortcuts or composition', async () => {
    let mode = 'ordinary'
    render(
      <ComposerSurface
        {...baseProps}
        onShiftTab={() => {
          mode = mode === 'ordinary' ? 'plan' : 'ordinary'
        }}
      />
    )
    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const key = { key: 'Tab', shiftKey: true, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() }
    const handle = mocks.editorOptions.editorProps.handleKeyDown
    expect(handle(null, key)).toBe(true)
    expect(mode).toBe('plan')
    handle(null, { ...key, repeat: true })
    expect(mode).toBe('plan')
    handle(null, { ...key, ctrlKey: true })
    handle(null, { ...key, isComposing: true })
    expect(mode).toBe('plan')
    handle(null, key)
    expect(mode).toBe('ordinary')
  })

  it('uses Tab to select the next prompt variable token', async () => {
    mocks.docDescendants.mockImplementation((visit: (node: unknown, position: number) => void) => {
      visit(
        {
          type: { name: 'composerToken' },
          attrs: {
            id: 'prompt-variable:0:from',
            kind: 'promptVariable',
            label: 'from',
            promptText: '${from}'
          }
        },
        5
      )
    })
    render(<Harness />)

    await waitFor(() => expect(mocks.actions).toBeDefined())
    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, {
      key: 'Tab',
      shiftKey: false,
      isComposing: false,
      preventDefault,
      stopPropagation
    })

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(stopPropagation).toHaveBeenCalled()
    expect(mocks.setNodeSelection).toHaveBeenCalledWith(5)
  })

  it('commits IME composition to a selected prompt variable once composition ends', async () => {
    mocks.selection = {
      from: 5,
      node: {
        type: { name: 'composerToken' },
        attrs: {
          id: 'prompt-variable:0:city',
          kind: 'promptVariable',
          label: 'city',
          promptText: '${city}'
        }
      }
    }
    render(<Harness />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    expect(mocks.editorOptions.editorProps.handleDOMEvents.compositionstart()).toBe(false)

    mocks.editorViewComposing = true
    expect(mocks.editorOptions.editorProps.handleTextInput(null, 5, 6, 'sh')).toBe(true)
    expect(mocks.transaction.setNodeMarkup).not.toHaveBeenCalled()

    mocks.editorViewComposing = false
    expect(mocks.editorOptions.editorProps.handleDOMEvents.compositionend(null, { data: '上海' })).toBe(true)
    expect(mocks.transaction.setNodeMarkup).toHaveBeenCalledWith(
      5,
      undefined,
      expect.objectContaining({
        label: '上海',
        promptText: '上海'
      })
    )
    expect(mocks.dispatch).toHaveBeenCalledWith(mocks.transaction)

    expect(mocks.editorOptions.editorProps.handleTextInput(null, 5, 6, '上海')).toBe(true)
    expect(mocks.transaction.setNodeMarkup).toHaveBeenCalledTimes(1)
  })

  describe('IME input notifications', () => {
    let listener: ReturnType<typeof vi.fn<(event?: QuickPanelInputEvent) => void>>

    beforeEach(async () => {
      mocks.stabilizeEditor = true
      let inputAdapter: QuickPanelInputAdapter | undefined
      render(
        <ComposerSurface
          {...baseProps}
          renderLeftControls={(adapter) => {
            inputAdapter = adapter
            return null
          }}
        />
      )
      await waitFor(() => expect(inputAdapter).toBeDefined())
      listener = vi.fn<(event?: QuickPanelInputEvent) => void>()
      inputAdapter!.subscribeInput!(listener)
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('notifies input listeners once an IME composition ends without another edit', () => {
      mocks.editorViewComposing = true
      act(() => {
        mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: mocks.editorInstance })
      })
      expect(listener).toHaveBeenCalledWith({ isComposing: true, cause: 'user-input' })
      listener.mockClear()

      mocks.editorViewComposing = false
      act(() => {
        mocks.editorOptions.editorProps.handleDOMEvents.compositionend(null, { data: '知识' })
        vi.advanceTimersByTime(39)
      })
      expect(listener).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(listener).toHaveBeenCalledExactlyOnceWith({ isComposing: false, cause: 'user-input' })
    })

    it('waits for a restarted composition to end before notifying finalized input', () => {
      act(() => {
        mocks.editorOptions.editorProps.handleDOMEvents.compositionend(null, { data: '知' })
        mocks.editorViewComposing = true
        mocks.editorOptions.editorProps.handleDOMEvents.compositionstart()
        vi.advanceTimersByTime(40)
      })
      expect(listener).not.toHaveBeenCalled()

      act(() => {
        mocks.editorViewComposing = false
        mocks.editorOptions.editorProps.handleDOMEvents.compositionend(null, { data: '知识' })
        vi.advanceTimersByTime(40)
      })
      expect(listener).toHaveBeenCalledExactlyOnceWith({ isComposing: false, cause: 'user-input' })
    })

    it('does not repeat an input notification already emitted by the composition flush', () => {
      act(() => {
        mocks.editorOptions.editorProps.handleDOMEvents.compositionend(null, { data: '知识' })
        mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: mocks.editorInstance })
      })
      expect(listener).toHaveBeenCalledExactlyOnceWith({ isComposing: false, cause: 'user-input' })

      act(() => {
        vi.advanceTimersByTime(40)
      })
      expect(listener).toHaveBeenCalledExactlyOnceWith({ isComposing: false, cause: 'user-input' })
    })
  })

  it('allows typing, replacement and newlines beyond the former input limit', async () => {
    const draft = 'a'.repeat(250000)
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset() })
    mocks.stabilizeEditor = true
    mocks.editorInstance = editor

    try {
      render(<ComposerSurface {...baseProps} text={draft} />)
      await waitFor(() => expect(mocks.editorOptions).toBeDefined())
      editor.setOptions({ editorProps: mocks.editorOptions.editorProps })
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)

      expect(mocks.editorOptions.editorProps.handleTextInput(editor.view, 1, 1, 'bc')).toBe(false)
      expect(mocks.editorOptions.editorProps.handleTextInput(editor.view, 1, 2, 'replacement')).toBe(false)
      fireEvent.keyDown(editor.view.dom, { key: 'Enter', shiftKey: true })
      expect(editor.getText({ blockSeparator: '\n' })).toBe(draft + '\n')
    } finally {
      editor.destroy()
    }
  })

  it('opens the QuickPanel root from the slash suggestion bridge', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'generate-image',
            kind: 'command',
            label: 'Generate image',
            disabled: true,
            disabledReason: 'The model does not support generating images.',
            icon: 'image'
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]

    rootSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 6 },
      query: 'image',
      text: '/image',
      items: []
    })

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.quickPanel.title',
        list: [
          expect.objectContaining({
            label: 'Generate image',
            description: 'The model does not support generating images.',
            disabled: true,
            filterText: expect.stringContaining('The model does not support generating images.')
          })
        ],
        symbol: '/',
        queryAnchor: 0,
        triggerInfo: {
          type: 'input',
          position: 0,
          originalText: '/image'
        },
        trackInputQuery: true,
        sortFn: expect.any(Function)
      })
    )

    const event = new KeyboardEvent('keydown', { key: 'Enter' })
    expect(rootSource.onKeyDown({ event })).toBe(false)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
  })

  it.each([
    { command: '/plan', description: 'Create an implementation plan for the current project', label: '生成执行计划' },
    { command: '/goal', description: 'Draft the weekly goals summary', label: 'goal' }
  ])('completes $command with its display label and keeps the rest of the draft', async ({ label, ...command }) => {
    const onSend = vi.fn()
    render(
      <ComposerSurface
        {...baseProps}
        onSendDraft={onSend}
        quickPanelEnabled
        agentSlashCommands={[command]}
        getToolLaunchers={() =>
          command.command === '/plan'
            ? [
                {
                  id: 'slash-command:/plan',
                  kind: 'command',
                  label,
                  icon: 'plan-icon',
                  description: command.description
                }
              ]
            : []
        }
      />
    )
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset(mocks.editorPresetOptions) })
    try {
      await act(async () => {
        editor.commands.insertContent(`${command.command.slice(0, 3)}b existing objective`)
        editor.commands.setTextSelection(4)
      })
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      expect(panel?.list).toEqual([expect.objectContaining({ label, description: command.description })])
      await act(async () => panel.list[0].action())
      expect(editor.getText()).toBe(`${command.command} existing objective`)
      expect(onSend).not.toHaveBeenCalled()
    } finally {
      editor.destroy()
    }
  })

  it.each([
    ['/ski', '/skill:review', undefined],
    ['/skill:review', '/skill:review', undefined],
    ['/rev', '/$review', ['review']],
    ['/review', '/$review', ['review']]
  ])('inserts a Skill token from %s and preserves the argument and wire spelling', async (prefix, command, aliases) => {
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        agentSlashCommands={[{ command, description: 'Review changes', skill: true, aliases }]}
      />
    )
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset(mocks.editorPresetOptions) })
    try {
      await act(async () => {
        editor.commands.insertContent(`${prefix} existing argument`)
        editor.commands.setTextSelection(prefix.length + 1)
      })
      const item = mocks.quickPanelOpen.mock.lastCall?.[0].list[0]
      expect(item?.label).toBe('review')
      await act(async () => item.action())
      expect(serializeComposerDocument(editor)).toEqual({
        text: `${command} existing argument`,
        tokens: [expect.objectContaining({ kind: 'skill', label: 'review', promptText: command, textOffset: 0 })]
      })
    } finally {
      editor.destroy()
    }
  })

  it('completes only declared first arguments and keeps the draft on dismiss', async () => {
    const commands = [{ command: '/goal', subcommands: ['pause', 'resume', 'clear'] }, { command: '/deploy' }]
    const view = render(<ComposerSurface {...baseProps} quickPanelEnabled agentSlashCommands={[]} />)
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset(mocks.editorPresetOptions) })
    try {
      await act(async () => {
        editor.commands.insertContent('/goal ')
      })
      expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
      view.rerender(<ComposerSurface {...baseProps} quickPanelEnabled agentSlashCommands={commands} />)
      expect(mocks.quickPanelOpen.mock.lastCall?.[0].list.map((item: QuickPanelListItem) => item.label)).toEqual([
        'pause',
        'resume',
        'clear'
      ])
      await act(async () => {
        editor.commands.insertContent('pa')
      })
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      expect(panel?.list.map((item: QuickPanelListItem) => item.label)).toEqual(['pause'])
      await act(async () => panel.list[0].action())
      expect(editor.getText()).toBe('/goal pause')

      for (const text of ['/goal pause now', '/goal edit', '/deploy pa', '/unknown pa']) {
        mocks.quickPanelOpen.mockClear()
        await act(async () => {
          editor.commands.clearContent()
          editor.commands.insertContent(text)
        })
        expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
      }

      await act(async () => {
        editor.commands.clearContent()
        editor.commands.insertContent('/goal pa')
      })
      await act(async () => mocks.quickPanelOpen.mock.lastCall?.[0].onClose({ action: 'esc' }))
      expect(editor.getText()).toBe('/goal pa')
    } finally {
      editor.destroy()
    }
  })

  it('does not reopen the tracked root panel when "//" is typed on the first line', async () => {
    const emptyCommands: ComposerSurfaceProps['agentSlashCommands'] = []
    mocks.quickPanelOpen.mockImplementation(({ list, symbol, triggerInfo }) => {
      mocks.quickPanelList = list
      mocks.quickPanelSymbol = symbol
      mocks.quickPanelTriggerInfo = triggerInfo
      mocks.quickPanelIsVisible = true
    })
    mocks.quickPanelClose.mockImplementation(() => {
      mocks.quickPanelList = []
      mocks.quickPanelSymbol = ''
      mocks.quickPanelTriggerInfo = undefined
      mocks.quickPanelIsVisible = false
    })

    const view = render(
      <ComposerSurface {...baseProps} quickPanelEnabled agentSlashCommands={emptyCommands} toolLaunchersVersion={1} />
    )
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset(mocks.editorPresetOptions) })
    try {
      await act(async () => {
        editor.commands.insertContent('/')
      })
      expect(mocks.quickPanelOpen).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          symbol: '/',
          triggerInfo: expect.objectContaining({ type: 'input', originalText: '/' })
        })
      )
      view.rerender(
        <ComposerSurface {...baseProps} quickPanelEnabled agentSlashCommands={emptyCommands} toolLaunchersVersion={1} />
      )
      mocks.quickPanelOpen.mockClear()
      mocks.quickPanelClose.mockClear()

      await act(async () => {
        editor.commands.insertContent('/')
      })
      expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
      expect(mocks.quickPanelClose).toHaveBeenCalledWith('input_prefix_invalid')
      expect(mocks.quickPanelIsVisible).toBe(false)

      view.rerender(
        <ComposerSurface {...baseProps} quickPanelEnabled agentSlashCommands={emptyCommands} toolLaunchersVersion={2} />
      )
      expect(mocks.quickPanelOpen).not.toHaveBeenCalled()

      await act(async () => {
        editor.commands.insertContent('x')
      })
      expect(editor.getText()).toBe('//x')
      expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
    } finally {
      editor.destroy()
    }
  })

  describe('agent command completion', () => {
    const usage = { command: '/usage', description: zhCn['chat.input.slash_commands.commands.usage'] }
    const securityReview = {
      command: '/security-review',
      description: zhCn['chat.input.slash_commands.commands.security_review']
    }
    const customClear = { command: '/clear', description: 'Clear project files' }
    const builtinClear = { command: '/clear', description: 'Clear session', builtin: true, aliases: ['new'] }
    let editor: Editor | undefined

    async function openCompletion(text: string, props: Partial<ComposerSurfaceProps> = {}, cursor?: number) {
      const surfaceProps = { ...baseProps, quickPanelEnabled: true, agentSlashCommands: [usage], ...props }
      const { rerender } = render(<ComposerSurface {...surfaceProps} />)
      let renderCount = 0
      const refreshPanel = () => rerender(<ComposerSurface {...surfaceProps} placeholder={`Draft ${++renderCount}`} />)
      const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
      const realEditor = new Editor({
        extensions: createComposerEditorPreset(mocks.editorPresetOptions),
        editorProps: mocks.editorOptions.editorProps
      })
      editor = realEditor
      mocks.stabilizeEditor = true
      mocks.editorInstance = realEditor
      mocks.quickPanelOpen.mockImplementation(({ list, symbol, triggerInfo }) => {
        mocks.quickPanelList = list
        mocks.quickPanelSymbol = symbol
        mocks.quickPanelTriggerInfo = triggerInfo
        mocks.quickPanelIsVisible = true
      })
      mocks.quickPanelClose.mockImplementation(() => {
        mocks.quickPanelIsVisible = false
      })
      refreshPanel()
      await act(async () => {
        realEditor.commands.insertContent(text)
        if (cursor !== undefined) realEditor.commands.setTextSelection(cursor)
      })
      refreshPanel()
      return { editor: realEditor, refreshPanel }
    }

    afterEach(() => {
      editor?.destroy()
      editor = undefined
    })

    it('displays a localized prefix match and inserts its canonical name without a space', async () => {
      const { editor } = await openCompletion('/usa')
      expect(mocks.quickPanelIsVisible).toBe(true)
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      expect(panel?.list).toEqual([
        expect.objectContaining({ id: '/usage', label: 'usage', description: usage.description })
      ])
      await act(async () => panel.list[0].action())
      expect(editor.getText()).toBe('/usage')
    })

    it('shows only the first full /clear match when the custom and builtin names overlap', async () => {
      await openCompletion('/clear', { agentSlashCommands: [customClear, builtinClear] })
      expect(mocks.quickPanelIsVisible).toBe(true)
      expect(mocks.quickPanelList).toEqual([
        expect.objectContaining({ id: '/clear', label: 'clear', description: customClear.description })
      ])
    })

    it('selects an exact Skill with Enter and keeps it in the draft', async () => {
      const onSendDraft = vi.fn()
      const { editor } = await openCompletion('/skill:review', {
        agentSlashCommands: [{ command: '/skill:review', skill: true }],
        onSendDraft
      })
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      mocks.quickPanelDispatchKeyDown.mockImplementation((event: KeyboardEvent) => {
        if (event.key !== 'Enter') return false
        panel.list[0].action()
        return true
      })

      fireEvent.keyDown(editor.view.dom, { key: 'Enter' })
      expect(onSendDraft).not.toHaveBeenCalled()
      expect(serializeComposerDocument(editor)).toMatchObject({
        tokens: [{ kind: 'skill', promptText: '/skill:review' }]
      })
    })

    it.each(['', ' extra'])('keeps /security-review visible and preserves spacing before %j', async (suffix) => {
      const { editor } = await openCompletion(
        securityReview.command + suffix,
        { agentSlashCommands: [securityReview] },
        securityReview.command.length + 1
      )
      expect(mocks.quickPanelIsVisible).toBe(true)
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      expect(panel?.list).toEqual([
        expect.objectContaining({
          id: '/security-review',
          label: 'security-review',
          description: securityReview.description
        })
      ])
      await act(async () => panel.list[0].action())
      expect(editor.getText()).toBe('/security-review ' + suffix.trimStart())
    })

    it.each([
      { shortcut: 'Enter', event: { key: 'Enter' } },
      { shortcut: 'Ctrl+Enter', event: { key: 'Enter', ctrlKey: true } },
      { shortcut: 'Enter', event: { key: 'NumpadEnter', code: 'NumpadEnter' } }
    ])('sends the unchanged full /usage exactly once with $event', async ({ shortcut, event }) => {
      mocks.preferences['chat.input.send_message_shortcut'] = shortcut
      mocks.preferences['chat.input.newline_shortcut'] = 'Shift+Enter'
      let panelVisibleOnSend: boolean | undefined
      const onSendDraft = vi.fn(() => {
        panelVisibleOnSend = mocks.quickPanelIsVisible
      })
      const { editor } = await openCompletion('/usage', { onSendDraft })
      expect(mocks.quickPanelIsVisible).toBe(true)
      expect(mocks.quickPanelList).toEqual([
        expect.objectContaining({ id: '/usage', label: 'usage', description: usage.description })
      ])

      if (shortcut === 'Ctrl+Enter') {
        const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
        mocks.quickPanelDispatchKeyDown.mockImplementation((event: KeyboardEvent) => {
          if (event.key !== 'Enter' || event.ctrlKey || !mocks.quickPanelIsVisible) return false
          panel.list[0].action()
          return true
        })
        fireEvent.keyDown(editor.view.dom, { key: 'Enter' })
        expect(onSendDraft).not.toHaveBeenCalled()
        expect(editor.getText()).toBe('/usage')
        expect(mocks.quickPanelIsVisible).toBe(true)
      }

      fireEvent.keyDown(editor.view.dom, event)
      expect(onSendDraft).toHaveBeenCalledExactlyOnceWith({ text: '/usage', tokens: [] })
      expect(panelVisibleOnSend).toBe(false)
      expect(editor.getText()).toBe('/usage')
    })

    it('inserts a newline with Shift+Enter while the full command is visible', async () => {
      mocks.preferences['chat.input.send_message_shortcut'] = 'Ctrl+Enter'
      mocks.preferences['chat.input.newline_shortcut'] = 'Shift+Enter'
      const onSendDraft = vi.fn()
      const { editor } = await openCompletion('/usage', { onSendDraft })
      expect(mocks.quickPanelIsVisible).toBe(true)

      fireEvent.keyDown(editor.view.dom, { key: 'Enter', shiftKey: true })
      expect(editor.getText({ blockSeparator: '\n' })).toBe('/usage\n')
      expect(onSendDraft).not.toHaveBeenCalled()
    })

    it('switches mode with Shift+Tab and lets plain Tab insert the selected command', async () => {
      const onShiftTab = vi.fn()
      const { editor } = await openCompletion('/usage', { onShiftTab })
      expect(mocks.quickPanelIsVisible).toBe(true)
      const panel = mocks.quickPanelOpen.mock.lastCall?.[0]
      mocks.quickPanelDispatchKeyDown.mockImplementation((event: KeyboardEvent) => {
        if (event.key !== 'Tab' || event.shiftKey) return false
        panel.list[0].action()
        return true
      })

      fireEvent.keyDown(editor.view.dom, { key: 'Tab', shiftKey: true })
      expect(onShiftTab).toHaveBeenCalledTimes(1)
      expect(editor.getText()).toBe('/usage')

      fireEvent.keyDown(editor.view.dom, { key: 'Tab' })
      expect(editor.getText()).toBe('/usage ')
    })

    it.each([true, false])('routes ArrowUp to history when history handles it: %s', async (handled) => {
      const onInputHistoryNavigate = vi.fn(() => handled)
      const { editor } = await openCompletion('/usage', { onInputHistoryNavigate })
      expect(mocks.quickPanelIsVisible).toBe(true)
      vi.spyOn(editor.view, 'endOfTextblock').mockReturnValue(true)

      fireEvent.keyDown(editor.view.dom, { key: 'ArrowUp' })
      expect(onInputHistoryNavigate).toHaveBeenCalledExactlyOnceWith('up')
      expect(mocks.quickPanelDispatchKeyDown).not.toHaveBeenCalled()
      expect(mocks.quickPanelIsVisible).toBe(!handled)
    })

    it('closes completion for an exact alias and sends the alias unchanged', async () => {
      const onSendDraft = vi.fn()
      const { editor, refreshPanel } = await openCompletion('/ne', { agentSlashCommands: [builtinClear], onSendDraft })
      expect(mocks.quickPanelIsVisible).toBe(true)

      await act(async () => {
        editor.commands.insertContent('w')
      })
      expect(mocks.quickPanelIsVisible).toBe(false)
      refreshPanel()
      fireEvent.keyDown(editor.view.dom, { key: 'Enter' })
      expect(onSendDraft).toHaveBeenCalledExactlyOnceWith({ text: '/new', tokens: [] })
      expect(editor.getText()).toBe('/new')
    })
  })

  it('opens the unified QuickPanel from the plus control without inserting trigger text', async () => {
    const onTextChange = vi.fn()
    render(
      <ComposerSurface
        {...baseProps}
        text="hello"
        onTextChange={onTextChange}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          },
          {
            id: 'slash-command',
            kind: 'command',
            label: 'Slash command',
            icon: 'slash',
            sources: ['root-panel']
          },
          {
            id: 'both',
            kind: 'command',
            label: 'Both',
            icon: 'both',
            sources: ['popover', 'root-panel']
          }
        ]}
        renderLeftControls={(_inputAdapter, unifiedPanelControl) => (
          <button type="button" aria-label="open plus panel" onClick={() => unifiedPanelControl?.open()}>
            plus
          </button>
        )}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: 'open plus panel' }))

    expect(onTextChange).not.toHaveBeenCalled()
    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.quickPanel.title',
        symbol: '/',
        queryAnchor: 0,
        triggerInfo: {
          type: 'button',
          position: 0
        },
        trackInputQuery: true,
        list: [
          expect.objectContaining({ label: 'Attachment' }),
          expect.objectContaining({ label: 'Both' }),
          expect.objectContaining({ label: 'Slash command' })
        ]
      })
    )
  })

  it('opens the unified QuickPanel with an initial search or a launcher submenu', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'thinking',
            kind: 'group',
            label: 'Thinking',
            icon: 'thinking',
            sources: ['popover'],
            submenu: [
              {
                id: 'thinking-low',
                kind: 'command',
                label: 'Low',
                icon: 'low',
                sources: ['popover']
              }
            ]
          },
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
        renderLeftControls={(_inputAdapter, unifiedPanelControl) => (
          <>
            <button
              type="button"
              aria-label="open filtered panel"
              onClick={() => unifiedPanelControl?.open({ searchText: 'Skills' })}>
              skills
            </button>
            <button
              type="button"
              aria-label="open thinking panel"
              onClick={() => unifiedPanelControl?.open({ launcherId: 'thinking', searchText: 'Reasoning' })}>
              thinking
            </button>
          </>
        )}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: 'open filtered panel' }))

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: '/',
        initialSearchText: 'Skills',
        trackInputQuery: true
      })
    )

    mocks.quickPanelOpen.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'open thinking panel' }))

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Thinking',
        symbol: 'thinking',
        parentPanel: expect.objectContaining({
          symbol: '/',
          initialSearchText: 'Reasoning'
        }),
        list: [expect.objectContaining({ label: 'Low' })]
      })
    )
  })

  it('toggles a launcher panel closed by its declared panelSymbol, not its id', async () => {
    // Knowledge Base opens the '#' panel; the toggle must compare against panelSymbol.
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '#'
    mocks.quickPanelTriggerInfo = { type: 'button', position: 0 }

    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'knowledge-base',
            kind: 'panel',
            label: 'Knowledge Base',
            icon: 'kb',
            sources: ['popover'],
            panelSymbol: '#'
          }
        ]}
        renderLeftControls={(_inputAdapter, unifiedPanelControl) => (
          <button
            type="button"
            aria-label="open kb panel"
            onClick={() => unifiedPanelControl?.open({ launcherId: 'knowledge-base' })}>
            kb
          </button>
        )}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: 'open kb panel' }))

    expect(mocks.quickPanelClose).toHaveBeenCalledWith('toggle')
    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('closes a button-opened unified panel when the same control is clicked again', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = 'thinking'
    mocks.quickPanelTriggerInfo = { type: 'button', position: 0 }

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'thinking',
            kind: 'group',
            label: 'Thinking',
            icon: 'thinking',
            sources: ['popover'],
            submenu: [
              {
                id: 'thinking-low',
                kind: 'command',
                label: 'Low',
                icon: 'low',
                sources: ['popover']
              }
            ]
          }
        ]}
        renderLeftControls={(_inputAdapter, unifiedPanelControl) => (
          <button
            type="button"
            aria-label="open thinking panel"
            onClick={() => unifiedPanelControl?.open({ launcherId: 'thinking', searchText: 'Reasoning' })}>
            thinking
          </button>
        )}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: 'open thinking panel' }))

    expect(mocks.quickPanelClose).toHaveBeenCalledWith('toggle')
    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()

    mocks.quickPanelClose.mockClear()
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelInitialSearchText = 'Skills'
    mocks.quickPanelTriggerInfo = { type: 'button', position: 0 }
    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        rootPanelAdditionalItems={[{ id: 'skill:pdf', label: 'pdf', icon: 'skill', searchAliases: ['Skills'] }]}
        renderLeftControls={(_inputAdapter, unifiedPanelControl) => (
          <button
            type="button"
            aria-label="open filtered panel"
            onClick={() => unifiedPanelControl?.open({ searchText: 'Skills' })}>
            skills
          </button>
        )}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'open filtered panel' }))

    expect(mocks.quickPanelClose).toHaveBeenCalledWith('toggle')
    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('marks the unified panel unavailable when the root list would be empty', async () => {
    const renderLeftControls = (_inputAdapter: unknown, unifiedPanelControl?: { available: boolean }) =>
      unifiedPanelControl?.available ? <button type="button">available</button> : <span>unavailable</span>

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => []}
        renderLeftControls={renderLeftControls}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())
    expect(screen.getByText('unavailable')).toBeInTheDocument()

    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => []}
        rootPanelLeadingItems={[{ id: 'new-topic', label: 'New topic', icon: 'plus' }]}
        renderLeftControls={renderLeftControls}
      />
    )

    expect(screen.getByRole('button', { name: 'available' })).toBeInTheDocument()
  })

  it('hides resource items for empty unified panel searches and appends them after commands for non-empty searches', async () => {
    const resourceProvider = vi.fn(async () => [
      {
        id: 'file:notes',
        label: 'notes.md',
        description: '/workspace/notes.md',
        icon: 'file'
      }
    ])

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          },
          {
            id: 'slash-command',
            kind: 'command',
            label: 'Slash command',
            icon: 'slash',
            sources: ['root-panel']
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    const editor = {
      state: {
        doc: {
          textBetween: vi.fn(() => '')
        }
      }
    }

    rootSource.onActiveChange({ editor, range: { from: 1, to: 2 }, query: '', text: '/', items: [] })

    expect(resourceProvider).not.toHaveBeenCalled()

    rootSource.onActiveChange({ editor, range: { from: 1, to: 7 }, query: 'notes', text: '/notes', items: [] })

    mocks.docContentSize = 6
    mocks.docTextBetween.mockReturnValue('/notes')
    mocks.selection = { from: 6, to: 6, $to: {} }
    mocks.quickPanelGeneration = 1
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelQueryAnchor = 0
    mocks.quickPanelTriggerInfo = {
      type: 'input',
      position: 0,
      originalText: '/notes'
    }
    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          },
          {
            id: 'slash-command',
            kind: 'command',
            label: 'Slash command',
            icon: 'slash',
            sources: ['root-panel']
          }
        ]}
      />
    )

    await waitFor(() => expect(resourceProvider).toHaveBeenCalledTimes(1))
    expect(resourceProvider).toHaveBeenCalledWith('notes', expect.any(Object))
  })

  it('ignores resource search results after the root panel generation changes', async () => {
    let resolveResourceItems: (items: QuickPanelListItem[]) => void = () => undefined
    const resourceProvider = vi.fn(
      () =>
        new Promise<QuickPanelListItem[]>((resolve) => {
          resolveResourceItems = resolve
        })
    )

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    mocks.docContentSize = 6
    mocks.docTextBetween.mockReturnValue('/notes')
    mocks.selection = { from: 6, to: 6, $to: {} }
    mocks.quickPanelGeneration = 1
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelQueryAnchor = 0
    mocks.quickPanelTriggerInfo = {
      type: 'input',
      position: 0,
      originalText: '/notes'
    }

    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )

    await waitFor(() => expect(resourceProvider).toHaveBeenCalledTimes(1))
    mocks.quickPanelUpdateList.mockClear()

    mocks.quickPanelGeneration = 2
    await act(async () => {
      resolveResourceItems([{ id: 'file:notes', label: 'notes.md', icon: 'file' }])
      await Promise.resolve()
    })

    expect(mocks.quickPanelUpdateList).not.toHaveBeenCalled()
  })

  it('ignores pending resource search results after the root panel closes without reopening', async () => {
    let resolveResourceItems: (items: QuickPanelListItem[]) => void = () => undefined
    const resourceProvider = vi.fn(
      () =>
        new Promise<QuickPanelListItem[]>((resolve) => {
          resolveResourceItems = resolve
        })
    )

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    mocks.docContentSize = 6
    mocks.docTextBetween.mockReturnValue('/notes')
    mocks.selection = { from: 6, to: 6, $to: {} }
    mocks.quickPanelGeneration = 1
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelQueryAnchor = 0
    mocks.quickPanelTriggerInfo = {
      type: 'input',
      position: 0,
      originalText: '/notes'
    }

    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )

    await waitFor(() => expect(resourceProvider).toHaveBeenCalledTimes(1))
    mocks.quickPanelUpdateList.mockClear()

    mocks.quickPanelIsVisible = false
    mocks.quickPanelGeneration = 2
    await act(async () => {
      resolveResourceItems([{ id: 'file:notes', label: 'notes.md', icon: 'file' }])
      await Promise.resolve()
    })

    expect(mocks.quickPanelUpdateList).not.toHaveBeenCalled()
  })

  it('clears unified panel resources when the resource provider rejects', async () => {
    let rejectResourceItems: (error: Error) => void = () => undefined
    const resourceProvider = vi.fn(
      () =>
        new Promise<QuickPanelListItem[]>((_resolve, reject) => {
          rejectResourceItems = reject
        })
    )
    const renderSurface = () => (
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={resourceProvider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )
    const { rerender } = render(renderSurface())

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    mocks.docContentSize = 6
    mocks.docTextBetween.mockReturnValue('/notes')
    mocks.selection = { from: 6, to: 6, $to: {} }
    mocks.quickPanelGeneration = 1
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelQueryAnchor = 0
    mocks.quickPanelTriggerInfo = {
      type: 'input',
      position: 0,
      originalText: '/notes'
    }
    rerender(renderSurface())

    await waitFor(() => expect(resourceProvider).toHaveBeenCalledTimes(1))
    mocks.quickPanelUpdateList.mockClear()
    await act(async () => {
      rejectResourceItems(new Error('search failed'))
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(mocks.quickPanelUpdateList).toHaveBeenLastCalledWith([expect.objectContaining({ label: 'Attachment' })])
    )
  })

  it('ignores pending unified resource results after the resource provider becomes unavailable', async () => {
    let resolveResourceItems: (items: QuickPanelListItem[]) => void = () => undefined
    const resourceProvider = vi.fn(
      () =>
        new Promise<QuickPanelListItem[]>((resolve) => {
          resolveResourceItems = resolve
        })
    )
    const renderSurface = (provider?: ComposerSurfaceProps['resourceProvider']) => (
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        resourceProvider={provider}
        getToolLaunchers={() => [
          {
            id: 'attachment',
            kind: 'command',
            label: 'Attachment',
            icon: 'paperclip',
            sources: ['popover']
          }
        ]}
      />
    )
    const { rerender } = render(renderSurface(resourceProvider))

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    mocks.docContentSize = 6
    mocks.docTextBetween.mockReturnValue('/notes')
    mocks.selection = { from: 6, to: 6, $to: {} }
    mocks.quickPanelGeneration = 1
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.quickPanelQueryAnchor = 0
    mocks.quickPanelTriggerInfo = {
      type: 'input',
      position: 0,
      originalText: '/notes'
    }
    rerender(renderSurface(resourceProvider))

    await waitFor(() => expect(resourceProvider).toHaveBeenCalledTimes(1))

    rerender(renderSurface(undefined))
    await act(async () => {
      await Promise.resolve()
    })
    mocks.quickPanelUpdateList.mockClear()

    await act(async () => {
      resolveResourceItems([{ id: 'file:notes', label: 'notes.md', icon: 'file' }])
      await Promise.resolve()
    })

    expect(mocks.quickPanelUpdateList).not.toHaveBeenCalled()
  })

  it('opens the QuickPanel root from the ideographic comma suggestion bridge', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => [
          {
            id: 'generate-image',
            kind: 'command',
            label: 'Generate image',
            description: 'Generate an image',
            icon: 'image'
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const commaSource = mocks.editorPresetOptions.suggestionSources[1]

    commaSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 6 },
      query: 'image',
      text: '、image',
      items: []
    })

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.quickPanel.title',
        list: [expect.objectContaining({ label: 'Generate image', description: 'Generate an image' })],
        symbol: '/',
        queryAnchor: 0,
        triggerInfo: {
          type: 'input',
          position: 0,
          originalText: '、image'
        },
        trackInputQuery: true
      })
    )
  })

  it('bridges external suggestion sources into QuickPanel items', async () => {
    const command = vi.fn()
    const sourceOnKeyDown = vi.fn(() => false)
    const suggestionItem = {
      id: 'file:notes',
      label: 'notes.md',
      description: '/workspace/notes.md',
      icon: 'file',
      command
    }

    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        suggestionSources={[
          {
            pluginKey: 'resource-suggestion',
            char: '@',
            title: 'Resources',
            pageSize: 5,
            allowedPrefixes: [' ', '\n'],
            onKeyDown: sourceOnKeyDown,
            items: () => [suggestionItem]
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const resourceSource = mocks.editorPresetOptions.suggestionSources.find((source) => source.char === '@')
    expect(resourceSource).toBeDefined()

    const editor = {
      state: {
        doc: {
          textBetween: vi.fn((_from: number, to: number) => (to === 1 ? '' : '@doc'))
        },
        selection: {
          from: 5
        }
      }
    }
    const range = { from: 1, to: 5 }

    resourceSource?.onActiveChange({
      editor,
      range,
      query: 'doc',
      text: '@doc',
      items: [suggestionItem]
    })

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Resources',
        symbol: '@',
        pageSize: 5,
        queryAnchor: 0,
        manageListExternally: true,
        trackInputQuery: true,
        triggerInfo: {
          type: 'input',
          position: 0,
          originalText: '@doc'
        },
        list: [
          expect.objectContaining({
            id: 'file:notes',
            label: 'notes.md',
            description: '/workspace/notes.md',
            icon: 'file'
          })
        ]
      })
    )

    const openOptions = mocks.quickPanelOpen.mock.calls[0][0]
    openOptions.list[0].action({ action: 'enter', item: openOptions.list[0], context: openOptions })

    expect(command).toHaveBeenCalledWith({
      editor,
      range,
      item: suggestionItem,
      query: 'doc'
    })

    mocks.quickPanelDispatchKeyDown.mockReturnValue(true)
    const event = new KeyboardEvent('keydown', { key: 'Enter' })
    expect(resourceSource.onKeyDown({ event })).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(sourceOnKeyDown).not.toHaveBeenCalled()
  })

  it('updates the open QuickPanel root list when additional items change', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.stabilizeEditor = true

    const getToolLaunchers = () => [
      {
        id: 'generate-image',
        kind: 'command' as const,
        label: 'Generate image',
        description: 'Generate an image',
        icon: 'image'
      }
    ]

    // Stable (memoized) reference: passing the same array back must not trigger a redundant refresh.
    const pdfItems = [
      {
        id: 'skill:pdf',
        label: 'pdf',
        description: 'Read PDFs',
        icon: 'sparkles'
      }
    ]

    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={getToolLaunchers}
        rootPanelAdditionalItems={pdfItems}
      />
    )

    await waitFor(() => {
      expect(mocks.quickPanelUpdateList).toHaveBeenCalledWith([
        expect.objectContaining({ label: 'Generate image' }),
        expect.objectContaining({ id: 'skill:pdf', label: 'pdf', description: 'Read PDFs' })
      ])
    })

    mocks.quickPanelUpdateList.mockClear()

    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={getToolLaunchers}
        rootPanelAdditionalItems={pdfItems}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(mocks.quickPanelUpdateList).not.toHaveBeenCalled()

    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={getToolLaunchers}
        rootPanelAdditionalItems={[
          {
            id: 'skill:docx',
            label: 'docx',
            description: 'Read DOCX files',
            icon: 'sparkles'
          }
        ]}
      />
    )

    await waitFor(() => {
      expect(mocks.quickPanelUpdateList).toHaveBeenCalledWith([
        expect.objectContaining({ label: 'Generate image' }),
        expect.objectContaining({ id: 'skill:docx', label: 'docx', description: 'Read DOCX files' })
      ])
    })
  })

  it('updates the open QuickPanel root list when launcher state changes', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    mocks.stabilizeEditor = true
    let attachmentActive = false
    let attachmentDisabled = false
    const getToolLaunchers = () => [
      {
        id: 'attachment',
        kind: 'command' as const,
        label: 'Attachment',
        description: 'Attach files',
        icon: 'paperclip',
        sources: ['popover'] as const,
        active: attachmentActive,
        disabled: attachmentDisabled
      }
    ]

    const { rerender } = render(
      <ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={getToolLaunchers} toolLaunchersVersion={1} />
    )

    await waitFor(() => {
      expect(mocks.quickPanelUpdateList).toHaveBeenCalledWith([
        expect.objectContaining({ label: 'Attachment', isSelected: false, disabled: false })
      ])
    })

    mocks.quickPanelUpdateList.mockClear()
    attachmentActive = true
    attachmentDisabled = true

    rerender(
      <ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={getToolLaunchers} toolLaunchersVersion={2} />
    )

    await waitFor(() => {
      expect(mocks.quickPanelUpdateList).toHaveBeenCalledWith([
        expect.objectContaining({ label: 'Attachment', isSelected: true, disabled: true })
      ])
    })
  })

  it('makes a permission returned by ACP selectable in a menu opened before connection', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = 'permission-mode'
    mocks.quickPanelParentPanel = { symbol: '/' }
    const onToolLauncherSelect = vi.fn()
    const permissionMenu = (connected: boolean) => [
      {
        id: 'permission-mode',
        kind: 'group' as const,
        label: 'Permission Mode',
        icon: 'shield',
        submenu: connected
          ? [{ id: 'auto', kind: 'command' as const, label: 'Auto', icon: 'shield' }]
          : [{ id: 'loading', kind: 'command' as const, label: 'Loading...', icon: null, disabled: true }]
      }
    ]
    const { rerender } = render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => permissionMenu(false)}
        onToolLauncherSelect={onToolLauncherSelect}
        toolLaunchersVersion={1}
      />
    )

    await waitFor(() => {
      expect(mocks.quickPanelUpdateList.mock.lastCall?.[0]).toEqual([
        expect.objectContaining({ id: 'loading', disabled: true })
      ])
    })
    rerender(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        getToolLaunchers={() => permissionMenu(true)}
        onToolLauncherSelect={onToolLauncherSelect}
        toolLaunchersVersion={2}
      />
    )

    const auto = await waitFor(() => {
      const items: QuickPanelListItem[] = mocks.quickPanelUpdateList.mock.lastCall?.[0] ?? []
      expect(items).toHaveLength(1)
      const auto = items.find((item) => item.id === 'auto')
      expect(auto?.label).toBe('Auto')
      return auto!
    })
    const context = { triggerInfo: { type: 'button' } } as Parameters<NonNullable<typeof auto.action>>[0]['context']
    auto.action?.({ action: 'click', context, item: auto })
    expect(onToolLauncherSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'auto' }), expect.anything())
    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('syncs external managed file and skill tokens into the editor document', async () => {
    mocks.stabilizeEditor = true
    const fileToken = {
      id: 'file:file-1',
      kind: 'file' as const,
      label: 'notes.md'
    }
    const skillToken = {
      id: 'skill:pdf',
      kind: 'skill' as const,
      label: 'pdf',
      promptText: 'Use the pdf skill.'
    }

    render(<ComposerSurface {...baseProps} tokens={[fileToken, skillToken]} managedTokenKinds={['file', 'skill']} />)

    await waitFor(() => {
      expect(mocks.insertComposerToken).toHaveBeenCalledWith(fileToken)
      expect(mocks.insertComposerToken).toHaveBeenCalledWith(skillToken)
    })
    expect(mocks.insertContent).toHaveBeenCalledWith(' ')
  })

  it('reports an over-limit knowledge token back through onTokensChange so the selection unapplies', async () => {
    // Near the input limit the retrieval-token insertion refuses (length guard) without any document
    // change: no update event fires, so the runtime must report the actual tokens itself. Otherwise
    // the picker stays checked while the send paths silently drop the base's retrieval scope.
    mocks.stabilizeEditor = true
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(COMPOSER_INPUT_MAX_LENGTH) }] }]
    })
    const onTokensChange = vi.fn()
    const knowledgeToken = {
      id: 'knowledge:kb-1',
      kind: 'knowledge' as const,
      label: 'Retrieval · KB One',
      promptText: 'kb sentence'
    }

    render(
      <ComposerSurface
        {...baseProps}
        tokens={[knowledgeToken]}
        managedTokenKinds={['knowledge']}
        onTokensChange={onTokensChange}
      />
    )

    await waitFor(() => expect(onTokensChange).toHaveBeenCalledWith([]))
  })

  it('refreshes a restored knowledge token label in place, preserving its stored prompt', async () => {
    // The sync skips tokens whose id already exists in the document; a draft serialized before a
    // wording change would otherwise keep its old chip label forever.
    mocks.stabilizeEditor = true
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: { id: 'knowledge:kb-1', kind: 'knowledge', label: 'KB One', promptText: 'kb sentence' }
            },
            { type: 'text', text: ' tail' }
          ]
        }
      ]
    })
    mocks.docDescendants.mockImplementation((callback) => {
      callback(
        {
          type: { name: 'composerToken' },
          attrs: { id: 'knowledge:kb-1', kind: 'knowledge', label: 'KB One', promptText: 'kb sentence' },
          nodeSize: 2
        },
        1
      )
    })
    mocks.transaction.setNodeMarkup.mockImplementation(() => {
      mocks.transaction.docChanged = true
      return mocks.transaction
    })
    const knowledgeToken = {
      id: 'knowledge:kb-1',
      kind: 'knowledge' as const,
      label: 'Retrieval · KB One',
      promptText: 'kb sentence'
    }

    render(<ComposerSurface {...baseProps} tokens={[knowledgeToken]} managedTokenKinds={['knowledge']} />)

    await waitFor(() =>
      expect(mocks.transaction.setNodeMarkup).toHaveBeenCalledWith(
        1,
        undefined,
        expect.objectContaining({ label: 'Retrieval · KB One', promptText: 'kb sentence' })
      )
    )
    expect(mocks.dispatch).toHaveBeenCalledWith(mocks.transaction)
  })

  it('renders regular file tokens with a remove action', async () => {
    const fileToken = {
      id: 'file:file-1',
      kind: 'file' as const,
      label: 'notes.md',
      payload: {
        id: 'file-1',
        name: 'notes.md',
        origin_name: 'notes.md',
        path: '/tmp/notes.md'
      }
    }

    mocks.docDescendants.mockImplementation((visit: (node: any, position: number) => void) => {
      visit({ type: { name: 'composerToken' }, attrs: fileToken, nodeSize: 1 }, 3)
    })

    render(<ComposerSurface {...baseProps} tokens={[fileToken]} managedTokenKinds={['file']} />)

    await waitFor(() => expect(mocks.editorPresetOptions?.renderToken).toBeDefined())
    render(
      <>
        {mocks.editorPresetOptions.renderToken(fileToken, {
          selected: false,
          nodeViewProps: { getPos: () => 3, node: { nodeSize: 1 } }
        })}
      </>
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))

    expect(mocks.transaction.delete).toHaveBeenCalledWith(3, 4)
    expect(mocks.dispatch).toHaveBeenCalledWith(mocks.transaction)
  })

  it('activates the original mounted file token with the current preview action', async () => {
    const fileToken = {
      id: 'file:file-1',
      kind: 'file' as const,
      label: 'notes.md',
      payload: {
        id: 'file-1',
        name: 'notes.md',
        origin_name: 'notes.md',
        path: '/tmp/notes.md'
      }
    }
    const outcomes: string[] = []
    const selectFile = vi.fn(() => {
      outcomes.push('select')
    })
    const confirmLeave = vi.fn((input: { displayName: string; previewPath: string }) => {
      outcomes.push(`confirm:${input.displayName}:${input.previewPath}`)
    })
    const nodeViewProps = { selected: false, nodeViewProps: { getPos: () => 3, node: { nodeSize: 1 } } }
    const view = render(
      <ComposerSurface {...baseProps} previewInputFile={selectFile} tokens={[fileToken]} managedTokenKinds={['file']} />
    )

    await waitFor(() => expect(mocks.editorPresetOptions?.renderToken).toBeDefined())
    const retainedRenderToken = mocks.editorPresetOptions.renderToken
    render(<>{retainedRenderToken(fileToken, nodeViewProps)}</>)
    const chip = screen.getByRole('button', { name: 'notes.md' })

    view.rerender(
      <ComposerSurface
        {...baseProps}
        previewInputFile={confirmLeave}
        tokens={[fileToken]}
        managedTokenKinds={['file']}
      />
    )
    expect(chip.isConnected).toBe(true)

    fireEvent.click(chip)

    expect(outcomes).toEqual(['confirm:notes.md:/tmp/notes.md'])
    expect(selectFile).not.toHaveBeenCalled()
  })

  it('renders pasted text file tokens with a show-in-input action that replaces the token', async () => {
    const pastedFile = {
      id: 'file-1',
      name: 'pasted_text.txt',
      origin_name: '已粘贴的文本.txt',
      path: '/tmp/pasted_text.txt',
      composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
    }
    const pastedToken = {
      id: 'file:file-1',
      kind: 'file' as const,
      label: '已粘贴的文本.txt',
      payload: pastedFile
    }
    const setFiles = vi.fn()

    mocks.fsReadText.mockResolvedValue('long pasted text')
    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'composerToken', attrs: pastedToken }] }]
    })

    render(<ComposerSurface {...baseProps} tokens={[pastedToken]} managedTokenKinds={['file']} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorPresetOptions?.renderToken).toBeDefined())
    render(
      <>
        {mocks.editorPresetOptions.renderToken(pastedToken, {
          selected: false,
          nodeViewProps: { getPos: () => 3, node: { nodeSize: 1 } }
        })}
      </>
    )

    const showInInputButton = screen.getByRole('button', { name: 'chat.input.paste_text_file' })
    const deleteButton = screen.getByRole('button', { name: 'common.delete' })
    expect(deleteButton).toBeInTheDocument()

    fireEvent.click(showInInputButton)

    await waitFor(() => expect(mocks.fsReadText).toHaveBeenCalledWith('/tmp/pasted_text.txt'))
    expect(mocks.deleteRange).toHaveBeenCalledWith({ from: 3, to: 4 })
    expect(mocks.insertContent).toHaveBeenCalledWith([{ type: 'text', text: 'long pasted text' }])
    expect(mocks.chainRun).toHaveBeenCalled()

    const fileUpdater = setFiles.mock.calls[0]?.[0] as (files: (typeof pastedFile)[]) => (typeof pastedFile)[]
    expect(fileUpdater([pastedFile])).toEqual([])
  })

  it('expands the complete pasted text file beyond the former input limit', async () => {
    const pastedFile = {
      id: 'file-2',
      name: 'pasted_text.txt',
      origin_name: '已粘贴的文本.txt',
      path: '/tmp/pasted_text.txt',
      composerFileKind: COMPOSER_FILE_KIND.PASTED_TEXT
    }
    const pastedToken = {
      id: 'file:file-2',
      kind: 'file' as const,
      label: '已粘贴的文本.txt',
      payload: pastedFile
    }
    const setFiles = vi.fn()

    const fileText = 'x'.repeat(250000) + 'file tail'
    mocks.fsReadText.mockResolvedValue(fileText)
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({
      extensions: createComposerEditorPreset(),
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'composerToken', attrs: pastedToken }] }]
      }
    })
    mocks.stabilizeEditor = true
    mocks.editorInstance = editor

    try {
      render(<ComposerSurface {...baseProps} tokens={[pastedToken]} managedTokenKinds={['file']} setFiles={setFiles} />)
      await waitFor(() => expect(mocks.editorPresetOptions?.renderToken).toBeDefined())
      render(
        <>
          {mocks.editorPresetOptions.renderToken(pastedToken, {
            selected: false,
            nodeViewProps: { getPos: () => 1, node: { nodeSize: 1 } }
          })}
        </>
      )

      fireEvent.click(screen.getByRole('button', { name: 'chat.input.paste_text_file' }))

      await waitFor(() => expect(editor.getText()).toBe(fileText))
      const fileUpdater = setFiles.mock.calls[0]?.[0] as (files: (typeof pastedFile)[]) => (typeof pastedFile)[]
      expect(fileUpdater([pastedFile])).toEqual([])
    } finally {
      editor.destroy()
    }
  })

  it('does not notify token changes when only text changes', async () => {
    const onTextChange = vi.fn()
    const onTokensChange = vi.fn()
    render(
      <ComposerSurface
        {...baseProps}
        managedTokenKinds={['file']}
        onTextChange={onTextChange}
        onTokensChange={onTokensChange}
      />
    )

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    act(() => {
      mocks.editorOptions.onUpdate({
        transaction: mocks.transaction,
        editor: {
          getJSON: () => ({
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }]
          }),
          schema: { nodes: {} },
          state: {
            doc: {
              descendants: vi.fn()
            },
            tr: mocks.transaction
          },
          view: {
            composing: false,
            dispatch: mocks.dispatch
          }
        }
      })
    })

    expect(onTextChange).toHaveBeenCalledWith('hello', [])
    expect(onTokensChange).not.toHaveBeenCalled()
  })

  it('notifies managed token changes when a token text offset changes', async () => {
    const onTokensChange = vi.fn()
    const skillToken = {
      id: 'skill:pdf',
      kind: 'skill' as const,
      label: 'pdf',
      promptText: 'Use the pdf skill.'
    }
    const createEditor = (prefix = '') => ({
      getJSON: () => ({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [...(prefix ? [{ type: 'text', text: prefix }] : []), { type: 'composerToken', attrs: skillToken }]
          }
        ]
      }),
      schema: { nodes: {} },
      state: {
        doc: {
          descendants: vi.fn()
        },
        tr: mocks.transaction
      },
      view: {
        composing: false,
        dispatch: mocks.dispatch
      }
    })

    render(<ComposerSurface {...baseProps} managedTokenKinds={['skill']} onTokensChange={onTokensChange} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    act(() => {
      mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: createEditor() })
    })
    onTokensChange.mockClear()

    act(() => {
      mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: createEditor('hello ') })
    })

    expect(onTokensChange).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'skill:pdf',
        textOffset: 6
      })
    ])
  })

  it('notifies editor-owned token changes when prompt-backed token content changes', async () => {
    const onTokensChange = vi.fn()
    const createEditor = (promptText: string) => ({
      getJSON: () => ({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'composerToken',
                attrs: {
                  id: 'prompt-variable:0:city',
                  kind: 'promptVariable',
                  label: promptText,
                  promptText
                }
              }
            ]
          }
        ]
      }),
      schema: { nodes: {} },
      state: {
        doc: {
          descendants: vi.fn()
        },
        tr: mocks.transaction
      },
      view: {
        composing: false,
        dispatch: mocks.dispatch
      }
    })

    render(<ComposerSurface {...baseProps} managedTokenKinds={[]} onTokensChange={onTokensChange} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    act(() => {
      mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: createEditor('${city}') })
    })
    onTokensChange.mockClear()

    act(() => {
      mocks.editorOptions.onUpdate({ transaction: mocks.transaction, editor: createEditor('上海') })
    })

    expect(onTokensChange).toHaveBeenCalledWith([
      expect.objectContaining({
        kind: 'promptVariable',
        label: '上海',
        promptText: '上海'
      })
    ])
  })

  it('lets composer token shortcuts handle Backspace before removing attachments', async () => {
    const setFiles = vi.fn()
    render(<ComposerSurface {...baseProps} filesCount={1} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    mocks.selection = {
      empty: false,
      from: 1,
      to: 2,
      node: { type: { name: 'composerToken' } },
      $from: { nodeBefore: null }
    }
    const event = {
      key: 'Backspace',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(handled).toBe(false)
    expect(setFiles).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('does not detach a file whose chip is still in the draft when the caret is not behind it', async () => {
    // Two file chips and nothing else is what dropping two files leaves behind: each chip insert
    // appends a separator space, so the draft's text is whitespace and the node before the caret
    // is that space rather than a chip. The chip is still rendered, so detaching its attachment
    // would orphan it — visible in the composer, absent from every send.
    const setFiles = vi.fn()
    render(<ComposerSurface {...baseProps} filesCount={2} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'composerToken', attrs: { id: 'file:f-1', kind: 'file', label: 'a.png' } },
            { type: 'text', text: ' ' },
            { type: 'composerToken', attrs: { id: 'file:f-2', kind: 'file', label: 'b.png' } },
            { type: 'text', text: ' ' }
          ]
        }
      ]
    })
    mocks.selection = {
      empty: true,
      from: 4,
      to: 4,
      node: null,
      $from: { nodeBefore: { type: { name: 'text' } } }
    }
    const event = {
      key: 'Backspace',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(setFiles).not.toHaveBeenCalled()
    expect(handled).toBe(false)
  })

  it('does not detach an attachment when the draft holds prose and no chip at all', async () => {
    // The painting composer attaches uploads it never renders a chip for, so "files attached with
    // nothing in the document" is a state it produces on purpose. Measuring emptiness on chips
    // alone reads that draft as empty and detaches the attachment, leaving Backspace to delete
    // nothing — the character the keystroke was aimed at survives and the image disappears.
    const setFiles = vi.fn()
    render(<ComposerSurface {...baseProps} filesCount={1} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    mocks.getJSON.mockReturnValue({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'make it blue' }] }]
    })
    mocks.selection = {
      empty: true,
      from: 11,
      to: 11,
      node: null,
      $from: { nodeBefore: { type: { name: 'text' } } }
    }
    const event = {
      key: 'Backspace',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(setFiles).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(handled).toBe(false)
  })

  it('keeps an attachment when a mount-frame Backspace arrives while the draft holds prose', async () => {
    // The view answers keys before the passive effect assigns editorRef (tiptap renders
    // synchronously, the ref lands after commit). The merge base put the prose term ahead of
    // the `!editor` disjunct, so a draft restored with text must not lose its attachment to a
    // keystroke from that window.
    const setFiles = vi.fn()
    mocks.editorAbsent = true
    render(<ComposerSurface {...baseProps} text="make it blue" filesCount={1} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = {
      key: 'Backspace',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(setFiles).not.toHaveBeenCalled()
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(handled).toBe(false)
  })

  it('detaches an attachment on a mount-frame Backspace when the draft holds no prose', async () => {
    // The other direction of the same window: with nothing to delete, the keystroke falls
    // through to the attachment, exactly as it does once the editor exists.
    const setFiles = vi.fn()
    mocks.editorAbsent = true
    render(<ComposerSurface {...baseProps} text="" filesCount={1} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = {
      key: 'Backspace',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }

    const handled = mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(setFiles).toHaveBeenCalledWith(expect.any(Function))
    expect(event.preventDefault).toHaveBeenCalled()
    expect(handled).toBe(true)
  })

  it('opens the QuickPanel root when slash follows whitespace', async () => {
    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => 'hello ')
          }
        }
      },
      range: { from: 7, to: 8 },
      query: '',
      text: '/',
      items: []
    })

    expect(mocks.quickPanelOpen).toHaveBeenCalledWith(expect.objectContaining({ queryAnchor: 6, symbol: '/' }))
  })

  it('uses input-layer text for slash queries after skill tokens', async () => {
    const onToolLauncherSelect = vi.fn()
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        onToolLauncherSelect={onToolLauncherSelect}
        getToolLaunchers={() => [
          {
            id: 'test-command',
            kind: 'command',
            label: 'Test command',
            icon: 'test',
            sources: ['root-panel']
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const inputText = '21 21  /'
    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onActiveChange({
      editor: {
        getJSON: () => ({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: '21 21 ' },
                {
                  type: 'composerToken',
                  attrs: {
                    id: 'skill:find-skills',
                    kind: 'skill',
                    label: 'find-skills',
                    promptText: 'Use the find-skills skill.'
                  }
                },
                { type: 'text', text: ' /' }
              ]
            }
          ]
        }),
        state: {
          doc: {
            content: { size: 10 },
            textBetween: vi.fn((_from: number, to: number) => (to === 9 ? '21 21  ' : inputText))
          },
          selection: {
            from: 10
          }
        }
      },
      range: { from: 9, to: 10 },
      query: '',
      text: '/',
      items: []
    })

    const openOptions = mocks.quickPanelOpen.mock.calls[0][0]
    expect(openOptions.queryAnchor).toBe(7)
    openOptions.list[0].action({
      action: 'enter',
      context: openOptions,
      item: openOptions.list[0],
      parentPanel: openOptions,
      queryAnchor: openOptions.queryAnchor,
      searchText: ''
    })

    const actionOptions = onToolLauncherSelect.mock.calls[0][1]
    expect(actionOptions.inputAdapter.getText()).toBe(inputText)
    expect(actionOptions.inputAdapter.getCursorOffset()).toBe(inputText.length)
  })

  it('restores copied skill markers as composer tokens on paste', async () => {
    const resolveSkillMarker = vi.fn((marker: string) => {
      if (marker === 'find-skills') {
        return {
          id: 'skill:find-skills',
          kind: 'skill' as const,
          label: 'Find Skills',
          promptText: 'Use the Find Skills skill.'
        }
      }
      if (marker === 'pdf') {
        return {
          id: 'skill:pdf',
          kind: 'skill' as const,
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        }
      }
      return null
    })
    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const preventDefault = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? '/find-skills/ /pdf/ 你好' : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    await waitFor(() =>
      expect(mocks.insertContent).toHaveBeenCalledWith([
        {
          type: 'composerToken',
          attrs: {
            id: 'skill:find-skills',
            kind: 'skill',
            label: 'Find Skills',
            promptText: 'Use the Find Skills skill.'
          }
        },
        { type: 'text', text: ' ' },
        {
          type: 'composerToken',
          attrs: {
            id: 'skill:pdf',
            kind: 'skill',
            label: 'PDF',
            promptText: 'Use the PDF skill.'
          }
        },
        { type: 'text', text: ' 你好' }
      ])
    )
    expect(resolveSkillMarker).toHaveBeenCalledWith('find-skills')
    expect(resolveSkillMarker).toHaveBeenCalledWith('pdf')
  })

  it('writes rich composer clipboard data when copying selected skill tokens', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerToken',
            attrs: {
              id: 'skill:pdf',
              kind: 'skill',
              label: 'PDF',
              promptText: 'Use PDF'
            }
          },
          { type: 'text', text: ' now' }
        ]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.copy(view, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(clipboardData.clearData).toHaveBeenCalled()
    expect(clipboardData.getData('text/plain')).toBe('/pdf/ now')
    expect(clipboardData.getData('text/html')).not.toContain('data-composer-token')
    expect(readComposerClipboardFragment(clipboardData.getData(COMPOSER_CLIPBOARD_FRAGMENT_MIME))?.segments).toEqual([
      {
        type: 'token',
        fallbackText: '/pdf/',
        token: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use PDF'
        }
      },
      { type: 'text', text: ' now' }
    ])
  })

  it('writes rich clipboard data and deletes the selection when cutting composer tokens', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerToken',
            attrs: {
              id: 'skill:pdf',
              kind: 'skill',
              label: 'PDF',
              promptText: 'Use PDF'
            }
          },
          { type: 'text', text: ' now' }
        ]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.cut(view, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(clipboardData.getData('text/plain')).toBe('/pdf/ now')
    expect(
      readComposerClipboardFragment(clipboardData.getData(COMPOSER_CLIPBOARD_FRAGMENT_MIME))?.segments
    ).toContainEqual({
      type: 'token',
      fallbackText: '/pdf/',
      token: {
        id: 'skill:pdf',
        kind: 'skill',
        label: 'PDF',
        promptText: 'Use PDF'
      }
    })
    expect(mocks.deleteSelection).toHaveBeenCalled()
    expect(mocks.chainRun).toHaveBeenCalled()
  })

  it('lets ProseMirror handle plain text composer cut selections', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'plain text' }]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.cut(view, event)

    expect(handled).toBe(false)
    expect(clipboardData.setData).not.toHaveBeenCalled()
    expect(mocks.deleteSelection).not.toHaveBeenCalled()
  })

  it('lets ProseMirror handle plain text composer copy selections', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'plain text' }]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.copy(view, event)

    expect(handled).toBe(false)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(clipboardData.clearData).not.toHaveBeenCalled()
    expect(clipboardData.setData).not.toHaveBeenCalled()
  })

  it('keeps copied composer file paths private while preserving attachment restore data', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerToken',
            attrs: {
              id: 'file:file-1',
              kind: 'file',
              label: 'report.pdf',
              payload: {
                fileTokenSourceId: 'file-1',
                type: 'document',
                ext: '.pdf',
                name: 'report.pdf',
                origin_name: 'report.pdf',
                size: 4096,
                path: '/Users/example/private/report.pdf'
              }
            }
          },
          { type: 'text', text: ' after' }
        ]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.copy(view, event)

    const fragmentText = clipboardData.getData(COMPOSER_CLIPBOARD_FRAGMENT_MIME)
    expect(handled).toBe(true)
    expect(clipboardData.getData('text/plain')).toBe('report.pdf after')
    expect(clipboardData.getData('text/html')).not.toContain('/Users/example/private/report.pdf')
    expect(fragmentText).not.toContain('/Users/example/private/report.pdf')
    expect(readComposerClipboardFragment(fragmentText)?.segments[0]).toMatchObject({
      type: 'token',
      token: {
        id: 'file:file-1',
        kind: 'file',
        label: 'report.pdf',
        payload: {
          handle: expect.any(String)
        }
      }
    })
  })

  it('uses live file token payload when copying restored edited-message file tokens', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        tokens={[
          {
            id: 'file:file-1',
            kind: 'file',
            label: 'report.pdf',
            payload: {
              id: 'file-1',
              fileTokenSourceId: 'file-1',
              name: 'report.pdf',
              origin_name: 'report.pdf',
              path: '/Users/example/private/report.pdf',
              size: 4096,
              ext: '.pdf',
              type: 'document',
              created_at: '',
              count: 1
            }
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const event = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const view = createComposerCopyView([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerToken',
            attrs: {
              id: 'file:file-1',
              kind: 'file',
              label: 'report.pdf',
              payload: {
                type: 'document',
                ext: '.pdf',
                name: 'report.pdf',
                origin_name: 'report.pdf',
                size: 4096
              }
            }
          }
        ]
      }
    ])

    const handled = mocks.editorOptions.editorProps.handleDOMEvents.copy(view, event)
    const fragmentText = clipboardData.getData(COMPOSER_CLIPBOARD_FRAGMENT_MIME)

    expect(handled).toBe(true)
    expect(clipboardData.getData('text/plain')).toBe('report.pdf')
    expect(clipboardData.getData('text/html')).not.toContain('/Users/example/private/report.pdf')
    expect(readComposerClipboardFragment(fragmentText)?.segments[0]).toMatchObject({
      type: 'token',
      token: {
        id: 'file:file-1',
        kind: 'file',
        label: 'report.pdf',
        payload: {
          handle: expect.any(String)
        }
      }
    })
  })

  it('restores tokens from composer copy data pasted into another composer surface', async () => {
    const resolveSkillMarker = vi.fn((marker: string) =>
      marker === 'pdf'
        ? {
            id: 'skill:pdf',
            kind: 'skill' as const,
            label: 'PDF',
            promptText: 'Use PDF'
          }
        : null
    )
    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const clipboardData = createClipboardDataMock()
    const copyEvent = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const copyView = createComposerCopyView([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerToken',
            attrs: {
              id: 'skill:pdf',
              kind: 'skill',
              label: 'PDF',
              promptText: 'Use PDF'
            }
          }
        ]
      }
    ])

    expect(mocks.editorOptions.editorProps.handleDOMEvents.copy(copyView, copyEvent)).toBe(true)

    const pasteEvent = {
      preventDefault: vi.fn(),
      clipboardData
    }
    const handled = mocks.editorOptions.handlePaste(mocks.currentView, pasteEvent)

    expect(handled).toBe(true)
    expect(pasteEvent.preventDefault).toHaveBeenCalled()
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use PDF'
        }
      }
    ])
  })

  it('restores private clipboard skill fragments before parsing plain text markers', async () => {
    const resolveSkillMarker = vi.fn((marker: string) =>
      marker === 'pdf'
        ? {
            id: 'skill:pdf',
            kind: 'skill' as const,
            label: 'PDF',
            promptText: 'Use the PDF skill.'
          }
        : null
    )
    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const preventDefault = vi.fn()
    const fragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        },
        fallbackText: '/pdf/'
      },
      { type: 'text', text: ' private @scope/package' }
    ])
    const event = {
      preventDefault,
      clipboardData: {
        getData: vi.fn((type: string) => {
          if (type === COMPOSER_CLIPBOARD_FRAGMENT_MIME) return fragment
          if (type === 'text/plain') return '/missing/ plain'
          return ''
        })
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        }
      },
      { type: 'text', text: ' private @scope/package' }
    ])
    expect(mocks.setMeta).toHaveBeenCalledWith(COMPOSER_SUPPRESS_SUGGESTION_META, true)
    expect(resolveSkillMarker).toHaveBeenCalledWith('pdf')
  })

  it('restores private clipboard fragments from the session cache when paste data omits custom formats', async () => {
    const resolveSkillMarker = vi.fn((marker: string) =>
      marker === 'pdf'
        ? {
            id: 'skill:pdf',
            kind: 'skill' as const,
            label: 'PDF',
            promptText: 'Use the PDF skill.'
          }
        : null
    )
    const fragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        },
        fallbackText: '/plain-only/'
      }
    ])
    const clipboard = await primeComposerClipboardSessionCache('/plain-only/', fragment)

    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const preventDefault = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? '/plain-only/' : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        }
      }
    ])
    expect(clipboard.read).not.toHaveBeenCalled()
    expect(resolveSkillMarker).toHaveBeenCalledWith('pdf')
  })

  it.each(['private MIME', 'session cache'])('restores a 70,000-line draft and link token from %s', async (source) => {
    const text = 'x\n'.repeat(70000)
    const token = {
      id: 'link-token-large-paste',
      kind: 'link' as const,
      label: 'example.com/docs',
      promptText: 'https://example.com/docs'
    }
    const plainText = text + token.promptText
    const fragment = createComposerClipboardFragment([
      { type: 'text', text },
      { type: 'token', token, fallbackText: token.promptText }
    ])
    if (source === 'session cache') await primeComposerClipboardSessionCache(plainText, fragment)
    mocks.preferences['chat.input.paste_long_text_as_file'] = false
    render(<ComposerSurface {...baseProps} supportedExts={['.txt']} />)
    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ element: null, extensions: createComposerEditorPreset() })

    try {
      act(() => {
        mocks.editorOptions.handlePaste(
          { dom: Object.assign(document.createElement('div'), { editor }) },
          {
            preventDefault: () => undefined,
            clipboardData: {
              files: [],
              getData: (type: string) => {
                if (type === 'text/plain') return plainText
                if (type === COMPOSER_CLIPBOARD_FRAGMENT_MIME && source === 'private MIME') return fragment
                return ''
              }
            }
          }
        )
      })
      expect(editor.getText({ blockSeparator: '\n' })).toBe(plainText)
      const link = editor.state.doc.lastChild?.lastChild
      expect(link?.type.name).toBe('composerToken')
      expect(link?.attrs).toMatchObject(token)
    } finally {
      editor.destroy()
    }
  })

  it('matches the session cache across Windows clipboard line ending round-trips', async () => {
    const resolveSkillMarker = vi.fn((marker: string) =>
      marker === 'pdf'
        ? {
            id: 'skill:pdf',
            kind: 'skill' as const,
            label: 'PDF',
            promptText: 'Use the PDF skill.'
          }
        : null
    )
    const fragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        },
        fallbackText: '/pdf/'
      }
    ])
    const clipboard = await primeComposerClipboardSessionCache('line one\nline two', fragment)

    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'line one\r\nline two' : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'skill:pdf',
          kind: 'skill',
          label: 'PDF',
          promptText: 'Use the PDF skill.'
        }
      }
    ])
    expect(clipboard.read).not.toHaveBeenCalled()
  })

  it('inserts external plain text synchronously without reading the system clipboard', async () => {
    const read = vi.fn(async () => [])
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { read }
    })
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const preventDefault = vi.fn()
    const event = {
      preventDefault,
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'plain paste' : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(mocks.insertContent).toHaveBeenCalledWith([{ type: 'text', text: 'plain paste' }])
    expect(mocks.insertContent).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
  })

  it('inserts Excel clipboard text when HTML and plain text accompany a supported image', async () => {
    const setFiles = vi.fn()
    render(<ComposerSurface {...baseProps} supportedExts={['.png']} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const pastedText = 'Product\tUnits\nRevenue\t42'
    const pastedHtml =
      '<table><tbody><tr><td>Product</td><td>Units</td></tr><tr><td>Revenue</td><td>42</td></tr></tbody></table>'
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({
      extensions: createComposerEditorPreset(mocks.editorPresetOptions),
      editorProps: { handlePaste: mocks.editorOptions.handlePaste }
    })

    try {
      fireEvent.paste(editor.view.dom, {
        clipboardData: {
          getData: (type: string) => {
            if (type === 'text/plain') return pastedText
            if (type === 'text/html') return pastedHtml
            return ''
          },
          files: [new File(['png'], 'excel.png', { type: 'image/png' })]
        }
      })

      expect(editor.getText({ blockSeparator: '\n' })).toBe(pastedText)
      expect(setFiles).not.toHaveBeenCalled()
    } finally {
      editor.destroy()
    }
  })

  it.each([false, true])(
    'attaches a copied file without replacing draft text (selected token: %s)',
    async (selected) => {
      const file: FileMetadata = {
        id: 'model-file',
        name: 'model.onnx',
        origin_name: 'model.onnx',
        path: '/tmp/model.onnx',
        ext: '.onnx',
        type: FILE_TYPE.OTHER,
        size: 4,
        created_at: '2026-10-12T00:00:00.000Z',
        count: 1
      }
      vi.mocked(window.api.file.getPathForFile).mockReturnValue(file.path)
      if (selected) {
        mocks.selection = {
          empty: false,
          from: 1,
          to: 2,
          node: {
            type: { name: 'composerToken' },
            attrs: { id: 'prompt-variable:0:city', kind: 'promptVariable', label: '${city}', promptText: '${city}' }
          },
          $from: { nodeBefore: null }
        }
      }
      let files: ComposerAttachment[] = []
      const { handlePaste } = await vi.importActual<typeof PasteHandling>('../paste/pasteHandling')
      mocks.pasteHandler.mockImplementation((event) =>
        handlePaste(event, ['*'], (updater) => {
          files = updater(files)
        })
      )
      render(<ComposerSurface {...baseProps} supportedExts={['*']} text="Existing draft" />)
      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = {
        preventDefault: vi.fn(),
        clipboardData: {
          getData: (type: string) =>
            type === 'text/plain' ? file.name : type === 'text/html' ? `<b>${file.name}</b>` : '',
          files: [new File(['onnx'], file.name)]
        }
      }
      mocks.editorOptions.handlePaste(mocks.currentView, event)

      await waitFor(() => expect(files).toHaveLength(1))
      expect(files[0]).toMatchObject({ path: file.path, origin_name: file.name })
      expect(mocks.insertContent).not.toHaveBeenCalled()
      expect(mocks.dispatch).not.toHaveBeenCalled()
    }
  )

  it('suppresses composer suggestions when pasting scoped shell command text', async () => {
    const pastedText = "-lc 'exec npx -y @agentclientprotocol/claude-agent-acp'"
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? pastedText : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.setMeta).toHaveBeenCalledWith(COMPOSER_SUPPRESS_SUGGESTION_META, true)
    expect(mocks.insertContent).toHaveBeenCalledWith([{ type: 'text', text: pastedText }])
    expect(mocks.chainRun).toHaveBeenCalled()
  })

  it('prefers paste event private fragments over the session cache', async () => {
    const resolveSkillMarker = vi.fn((marker: string) =>
      marker === 'event'
        ? {
            id: 'skill:event',
            kind: 'skill' as const,
            label: 'Event Skill',
            promptText: 'Use event skill.'
          }
        : marker === 'cached'
          ? {
              id: 'skill:cached',
              kind: 'skill' as const,
              label: 'Cached Skill',
              promptText: 'Use cached skill.'
            }
          : null
    )
    const eventFragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'skill:event',
          kind: 'skill',
          label: 'Event Skill',
          promptText: 'Use event skill.'
        },
        fallbackText: '/event/'
      }
    ])
    const cachedFragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'skill:cached',
          kind: 'skill',
          label: 'Cached Skill',
          promptText: 'Use cached skill.'
        },
        fallbackText: '/cached/'
      }
    ])
    const clipboard = await primeComposerClipboardSessionCache('/event/', cachedFragment)
    render(<ComposerSurface {...baseProps} resolveSkillMarker={resolveSkillMarker} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => {
          if (type === COMPOSER_CLIPBOARD_FRAGMENT_MIME) return eventFragment
          if (type === 'text/plain') return '/event/'
          return ''
        })
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'skill:event',
          kind: 'skill',
          label: 'Event Skill',
          promptText: 'Use event skill.'
        }
      }
    ])
    expect(clipboard.read).not.toHaveBeenCalled()
    expect(resolveSkillMarker).toHaveBeenCalledWith('event')
    expect(resolveSkillMarker).not.toHaveBeenCalledWith('cached')
  })

  it('restores private clipboard file fragments with handles into file tokens and file state', async () => {
    const setFiles = vi.fn()
    render(<ComposerSurface {...baseProps} managedTokenKinds={['file']} setFiles={setFiles} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const fragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'file:file-1',
          kind: 'file',
          label: 'report.pdf',
          payload: {
            fileTokenSourceId: 'file-1',
            type: 'document',
            ext: '.pdf',
            name: 'report.pdf',
            origin_name: 'report.pdf',
            size: 4096,
            path: '/Users/example/private/report.pdf'
          }
        },
        fallbackText: 'report.pdf'
      }
    ])
    expect(fragment).not.toContain('/Users/example/private/report.pdf')
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => {
          if (type === COMPOSER_CLIPBOARD_FRAGMENT_MIME) return fragment
          if (type === 'text/plain') return 'report.pdf'
          return ''
        })
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(mocks.insertContent).toHaveBeenCalledWith([
      {
        type: 'composerToken',
        attrs: {
          id: 'file:file-1',
          kind: 'file',
          label: 'report.pdf',
          payload: expect.objectContaining({
            fileTokenSourceId: 'file-1',
            path: '/Users/example/private/report.pdf',
            type: 'document'
          })
        }
      }
    ])
    const updater = setFiles.mock.calls[0]?.[0] as (files: unknown[]) => unknown[]
    expect(updater([])).toEqual([
      expect.objectContaining({
        fileTokenSourceId: 'file-1',
        path: '/Users/example/private/report.pdf',
        type: 'document'
      })
    ])
  })

  it('downgrades private clipboard file fragments without paths to fallback text', async () => {
    render(<ComposerSurface {...baseProps} managedTokenKinds={['file']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const fragment = createComposerClipboardFragment([
      {
        type: 'token',
        token: {
          id: 'file:file-1',
          kind: 'file',
          label: 'report.pdf',
          payload: {
            type: 'document',
            ext: '.pdf',
            name: 'report.pdf'
          }
        },
        fallbackText: 'report.pdf'
      }
    ])
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => {
          if (type === COMPOSER_CLIPBOARD_FRAGMENT_MIME) return fragment
          if (type === 'text/plain') return 'report.pdf'
          return ''
        })
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(mocks.insertContent).toHaveBeenCalledWith([{ type: 'text', text: 'report.pdf' }])
    expect(baseProps.setFiles).not.toHaveBeenCalled()
  })

  it('restores serialized skill tokens when initializing draft content', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        text="Use the Find Skills skill. hello"
        draftTokens={[
          {
            id: 'skill:find-skills',
            kind: 'skill',
            label: 'Find Skills',
            promptText: 'Use the Find Skills skill.',
            index: 0,
            textOffset: 0
          }
        ]}
      />
    )

    expect(mocks.editorOptions.content).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: {
                id: 'skill:find-skills',
                kind: 'skill',
                label: 'Find Skills',
                promptText: 'Use the Find Skills skill.'
              }
            },
            { type: 'text', text: ' hello' }
          ]
        }
      ]
    })
  })

  it('rebuilds a chip from the live token when the draft seed is empty instead of leaking its prompt text', async () => {
    // A rebuilt editor keeps the live `text` (which already embeds the token's folded prompt text)
    // while its token seed was only read once at mount. The chip must come back from the live
    // token, not materialize the prompt text as plain prose.
    const promptText = 'The user attached knowledge base "Notes" (id: kb-1).'
    render(
      <ComposerSurface
        {...baseProps}
        text={`${promptText} `}
        tokens={[
          {
            id: 'knowledge:kb-1',
            kind: 'knowledge',
            label: 'Notes',
            promptText
          }
        ]}
        draftTokens={undefined}
      />
    )

    expect(mocks.editorOptions.content).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: {
                id: 'knowledge:kb-1',
                kind: 'knowledge',
                label: 'Notes',
                promptText
              }
            },
            { type: 'text', text: ' ' }
          ]
        }
      ]
    })
  })

  it('preserves serialized file token payload when initializing draft content', async () => {
    render(
      <ComposerSurface
        {...baseProps}
        text="Open default-topic.png now"
        draftTokens={[
          {
            id: 'file:image',
            kind: 'file',
            label: 'default-topic.png',
            promptText: 'default-topic.png',
            payload: {
              type: 'image',
              ext: '.png',
              name: 'default-topic.png',
              origin_name: 'default-topic.png',
              size: 2048
            },
            index: 0,
            textOffset: 5
          }
        ]}
      />
    )

    expect(mocks.editorOptions.content).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Open ' },
            {
              type: 'composerToken',
              attrs: {
                id: 'file:image',
                kind: 'file',
                label: 'default-topic.png',
                promptText: 'default-topic.png',
                payload: {
                  type: 'image',
                  ext: '.png',
                  name: 'default-topic.png',
                  origin_name: 'default-topic.png',
                  size: 2048
                }
              }
            },
            { type: 'text', text: ' now' }
          ]
        }
      ]
    })
  })

  it('delegates text longer than the threshold to the long-text file handler when enabled', async () => {
    mocks.preferences['chat.input.paste_long_text_as_file'] = true
    mocks.preferences['chat.input.paste_long_text_threshold'] = 1500
    render(<ComposerSurface {...baseProps} supportedExts={['.txt']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'a'.repeat(2001) : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.pasteHandler).toHaveBeenCalledWith(event)
  })

  it('uses the configured long-text paste threshold', async () => {
    mocks.preferences['chat.input.paste_long_text_as_file'] = true
    mocks.preferences['chat.input.paste_long_text_threshold'] = 2500
    render(<ComposerSurface {...baseProps} supportedExts={['.txt']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const atThresholdEvent = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'a'.repeat(2500) : ''))
      }
    }

    expect(mocks.editorOptions.handlePaste(mocks.currentView, atThresholdEvent)).toBe(true)
    expect(mocks.pasteHandler).not.toHaveBeenCalled()
    expect(mocks.insertContent).toHaveBeenCalledWith([{ type: 'text', text: 'a'.repeat(2500) }])

    const aboveThresholdEvent = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'a'.repeat(2501) : ''))
      }
    }

    expect(mocks.editorOptions.handlePaste(mocks.currentView, aboveThresholdEvent)).toBe(true)
    expect(mocks.pasteHandler).toHaveBeenCalledWith(aboveThresholdEvent)
  })

  it('inlines long pasted text when the paste-as-file feature is disabled', async () => {
    render(<ComposerSurface {...baseProps} supportedExts={['.txt']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const pastedText = 'a'.repeat(2001)
    const insertContent = vi.fn(() => ({ run: mocks.chainRun }))
    const viewEditor = {
      isDestroyed: false,
      state: {
        selection: mocks.selection,
        doc: { descendants: mocks.docDescendants }
      },
      chain: () => ({
        focus: () => ({
          setMeta: () => ({ insertComposerLines: insertContent })
        })
      })
    }
    const view = { dom: { editor: viewEditor } }
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? pastedText : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(view, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(insertContent).toHaveBeenCalledWith([{ type: 'text', text: pastedText }])
    expect(mocks.insertContent).not.toHaveBeenCalled()
    expect(mocks.pasteHandler).not.toHaveBeenCalled()
  })

  it('prefers a supported clipboard image over long text in a large draft', async () => {
    render(<ComposerSurface {...baseProps} text={'a'.repeat(40000)} supportedExts={['.png', '.txt']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? 'a'.repeat(2001) : '')),
        files: [{ name: 'screenshot.png', type: 'image/png' }]
      }
    }

    expect(mocks.editorOptions.handlePaste(mocks.currentView, event)).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.pasteHandler).toHaveBeenCalledWith(event)
    expect(mocks.insertContent).not.toHaveBeenCalled()
  })

  it('keeps long pasted text in the active editor when its ref is stale', async () => {
    render(<ComposerSurface {...baseProps} supportedExts={['.png']} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const pastedText = 'a'.repeat(2001)
    const insertContent = vi.fn(() => ({ run: mocks.chainRun }))
    const viewEditor = {
      isDestroyed: false,
      state: {
        selection: mocks.selection,
        doc: { descendants: mocks.docDescendants }
      },
      chain: () => ({
        focus: () => ({
          setMeta: () => ({ insertComposerLines: insertContent })
        })
      })
    }
    const view = { dom: { editor: viewEditor } }
    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn((type: string) => (type === 'text/plain' ? pastedText : ''))
      }
    }

    const handled = mocks.editorOptions.handlePaste(view, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(insertContent).toHaveBeenCalledWith([{ type: 'text', text: pastedText }])
    expect(mocks.insertContent).not.toHaveBeenCalled()
    expect(mocks.pasteHandler).not.toHaveBeenCalled()
  })

  it('intercepts file-only clipboard paste synchronously', async () => {
    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = {
      preventDefault: vi.fn(),
      clipboardData: {
        getData: vi.fn(() => ''),
        files: [{ name: 'test.png', type: 'image/png' }],
        items: [{ kind: 'file', type: 'image/png' }]
      }
    }

    const handled = mocks.editorOptions.handlePaste(mocks.currentView, event)

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(mocks.pasteHandler).toHaveBeenCalledWith(event)
  })

  it('preserves large pasted text and selection replacement in the real editor', async () => {
    const draft = 'a'.repeat(40000)
    const pastedText = '正文'.repeat(125000) + '\ntail'
    render(<ComposerSurface {...baseProps} text={draft} supportedExts={['.txt']} />)
    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    fireEvent.keyDown(screen.getByRole('separator', { name: 'chat.input.resize_height' }), { key: 'Home' })
    expect(screen.getByRole('button', { name: 'chat.input.restore' })).toBeInTheDocument()
    const editor = new Editor({
      extensions: createComposerEditorPreset(mocks.editorPresetOptions),
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: draft }] }] },
      editorProps: { handlePaste: mocks.editorOptions.handlePaste }
    })

    try {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1)
      fireEvent.paste(editor.view.dom, {
        clipboardData: { getData: (type: string) => (type === 'text/plain' ? pastedText : ''), files: [] }
      })
      expect(editor.getText({ blockSeparator: '\n' })).toBe(draft + pastedText)
      expect(screen.getByRole('button', { name: 'chat.input.restore' })).toBeInTheDocument()

      editor.commands.selectAll()
      fireEvent.paste(editor.view.dom, {
        clipboardData: { getData: (type: string) => (type === 'text/plain' ? 'replacement' : ''), files: [] }
      })
      expect(editor.getText()).toBe('replacement')
    } finally {
      editor.destroy()
    }
  })

  it('does not reapply serialized skill prompt text as visible editor content', async () => {
    const onTextChange = vi.fn()
    const skillToken = {
      id: 'skill:find-skills',
      kind: 'skill' as const,
      label: 'find-skills',
      promptText: 'Use the find-skills skill.'
    }
    const serializedText = 'Use the find-skills skill. '
    const tokenDocument = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'composerToken',
              attrs: skillToken
            },
            { type: 'text', text: ' ' }
          ]
        }
      ]
    }
    const { rerender } = render(
      <ComposerSurface {...baseProps} onTextChange={onTextChange} managedTokenKinds={['skill']} tokens={[]} />
    )

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    act(() => {
      mocks.editorOptions.onUpdate({
        transaction: mocks.transaction,
        editor: {
          getJSON: () => tokenDocument,
          state: {
            doc: {
              descendants: vi.fn()
            },
            tr: mocks.transaction
          },
          view: {
            composing: false
          }
        }
      })
    })

    expect(onTextChange).toHaveBeenCalledWith(serializedText, [
      expect.objectContaining({ id: skillToken.id, textOffset: 0 })
    ])
    mocks.setContent.mockClear()

    rerender(
      <ComposerSurface
        {...baseProps}
        text={serializedText}
        onTextChange={onTextChange}
        managedTokenKinds={['skill']}
        tokens={[skillToken]}
      />
    )

    expect(mocks.setContent).not.toHaveBeenCalled()

    rerender(
      <ComposerSurface
        {...baseProps}
        text={serializedText}
        onTextChange={onTextChange}
        managedTokenKinds={['skill']}
        tokens={[skillToken]}
      />
    )

    expect(mocks.setContent).toHaveBeenCalledWith(expect.any(Object), { emitUpdate: false })
  })

  it('does not open the QuickPanel root when slash is attached to previous text', async () => {
    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => 'hello')
          }
        }
      },
      range: { from: 6, to: 7 },
      query: '',
      text: '/',
      items: []
    })

    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('does not open the QuickPanel root when ideographic comma is attached to previous text', async () => {
    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const commaSource = mocks.editorPresetOptions.suggestionSources[1]
    commaSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '你好')
          }
        }
      },
      range: { from: 3, to: 4 },
      query: '',
      text: '、',
      items: []
    })

    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('does not open the QuickPanel root when cursor is not at the end of the ideographic comma query', async () => {
    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const commaSource = mocks.editorPresetOptions.suggestionSources[1]
    commaSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn((_from: number, to: number) => (to === 7 ? 'hello ' : 'hello 、i'))
          },
          selection: {
            from: 9
          }
        }
      },
      range: { from: 7, to: 13 },
      query: 'image',
      text: '、image',
      items: []
    })

    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('does not open the QuickPanel root when cursor is not at the end of the slash query', async () => {
    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn((_from: number, to: number) => (to === 7 ? 'hello ' : 'hello /i'))
          },
          selection: {
            from: 9
          }
        }
      },
      range: { from: 7, to: 13 },
      query: 'image',
      text: '/image',
      items: []
    })

    expect(mocks.quickPanelOpen).not.toHaveBeenCalled()
  })

  it('closes the QuickPanel root when the slash suggestion exits', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'

    render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onExit({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 2 },
      query: '',
      text: '/',
      items: []
    })

    await waitFor(() => expect(mocks.quickPanelClose).toHaveBeenCalledWith())
  })

  it('does not close a root panel opened by another root trigger source after slash exits', async () => {
    const { rerender } = render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const slashSource = mocks.editorPresetOptions.suggestionSources[0]
    const commaSource = mocks.editorPresetOptions.suggestionSources[1]
    const slashOptions = {
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 2 },
      query: '',
      text: '/',
      items: []
    }
    const commaOptions = {
      ...slashOptions,
      text: '、'
    }

    slashSource.onActiveChange(slashOptions)
    slashSource.onExit(slashOptions)
    commaSource.onActiveChange(commaOptions)

    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'
    rerender(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.quickPanelClose).not.toHaveBeenCalled()
  })

  it('does not close a child panel when the slash suggestion exits', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelSymbol = '/'

    const { rerender } = render(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onExit({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 2 },
      query: '',
      text: '/',
      items: []
    })

    mocks.quickPanelSymbol = 'child-panel'
    rerender(<ComposerSurface {...baseProps} quickPanelEnabled getToolLaunchers={() => []} />)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.quickPanelClose).not.toHaveBeenCalled()
  })

  it('lets the visible QuickPanel handle Enter before send-message shortcuts', async () => {
    const onSendDraft = vi.fn()
    mocks.quickPanelIsVisible = true
    mocks.quickPanelDispatchKeyDown.mockReturnValue(true)

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter' })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it.each([
    ['Enter', 'Enter', new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })],
    ['NumpadEnter', 'Enter', new KeyboardEvent('keydown', { key: 'NumpadEnter', cancelable: true })],
    ['Ctrl+Enter', 'Ctrl+Enter', new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true })]
  ])('suppresses %s sends while the visible QuickPanel has no active key handler', async (_, shortcut, event) => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = shortcut
    mocks.quickPanelIsVisible = true
    mocks.quickPanelDispatchKeyDown.mockReturnValue(false)

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(event.defaultPrevented).toBe(true)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it.each(['a', ' ', 'Backspace', 'ArrowLeft'])('never reads %s as the send shortcut', async (key) => {
    const onSendDraft = vi.fn()
    render(<ComposerSurface {...baseProps} text="draft" onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key, cancelable: true })
    mocks.editorOptions.editorProps.handleKeyDown(null, event)

    expect(event.defaultPrevented).toBe(false)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it.each(['Enter', 'NumpadEnter'])('does not swallow composing %s while the QuickPanel is visible', async (key) => {
    const onSendDraft = vi.fn()
    mocks.quickPanelIsVisible = true
    mocks.quickPanelDispatchKeyDown.mockReturnValue(false)

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key, isComposing: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(false)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(event.defaultPrevented).toBe(false)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it('preserves the newline shortcut while the visible QuickPanel has no active key handler', async () => {
    const onSendDraft = vi.fn()
    mocks.quickPanelIsVisible = true
    mocks.quickPanelDispatchKeyDown.mockReturnValue(false)

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(mocks.splitComposerLine).toHaveBeenCalledTimes(1)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it('inserts a line break with the configured newline shortcut', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = 'Enter'
    mocks.preferences['chat.input.newline_shortcut'] = 'Ctrl+Enter'

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const newline = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, newline)).toBe(true)
    expect(mocks.splitComposerLine).toHaveBeenCalledTimes(1)
    expect(onSendDraft).not.toHaveBeenCalled()

    // Shift+Enter is no longer the line break once the preference points elsewhere.
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, shiftEnter)).toBe(true)
    expect(shiftEnter.defaultPrevented).toBe(true)
    expect(mocks.splitComposerLine).toHaveBeenCalledTimes(1)
  })

  it('falls back to Enter for line breaks when the send shortcut takes Shift+Enter', async () => {
    mocks.preferences['chat.input.send_message_shortcut'] = 'Shift+Enter'

    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.splitComposerLine).toHaveBeenCalledTimes(1)
  })

  it('uses Shift+Enter to send while editing when it is configured as the send shortcut', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = 'Shift+Enter'

    render(
      <ComposerSurface
        {...baseProps}
        onSendDraft={onSendDraft}
        editingState={{ messageId: 'message-1', onCancel: vi.fn() }}
      />
    )

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    expect(onSendDraft).toHaveBeenCalledTimes(1)
  })

  it('suppresses repeated keydown events for the configured send shortcut', async () => {
    const onSendDraft = vi.fn()
    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    expect(onSendDraft).not.toHaveBeenCalled()
  })

  it('routes the steer shortcut to onSendDraft with { steer: true }', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = 'Enter'

    render(<ComposerSurface {...baseProps} steerShortcut={['CommandOrControl', 'Enter']} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    expect(onSendDraft).toHaveBeenCalledTimes(1)
    expect(onSendDraft).toHaveBeenCalledWith(expect.anything(), { steer: true })
  })

  it('sends through the normal shortcut without the steer flag when a steer shortcut is set', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = 'Enter'

    render(<ComposerSurface {...baseProps} steerShortcut={['CommandOrControl', 'Enter']} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(onSendDraft).toHaveBeenCalledTimes(1)
    expect(onSendDraft).toHaveBeenCalledWith(expect.anything())
  })

  it('steers rather than sends when the steer shortcut equals the send shortcut', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = ['CommandOrControl', 'Enter']

    render(<ComposerSurface {...baseProps} steerShortcut={['CommandOrControl', 'Enter']} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(onSendDraft).toHaveBeenCalledTimes(1)
    expect(onSendDraft).toHaveBeenCalledWith(expect.anything(), { steer: true })
  })

  it('does nothing for an unbound Enter combination when no steer shortcut is set', async () => {
    const onSendDraft = vi.fn()
    mocks.preferences['chat.input.send_message_shortcut'] = 'Enter'

    render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Enter', altKey: true, cancelable: true })
    // Swallowed rather than forwarded: the base keymap would otherwise split the single block.
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(onSendDraft).not.toHaveBeenCalled()
    expect(mocks.splitComposerLine).not.toHaveBeenCalled()
  })

  it('does not restore editor focus after an async send when focus moved elsewhere', async () => {
    let resolveSend: (() => void) | undefined
    const onSendDraft = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    render(
      <>
        <button type="button" data-testid="first-focus-target" />
        <ComposerSurface {...baseProps} onSendDraft={onSendDraft} />
        <button type="button" data-testid="next-focus-target" />
      </>
    )
    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const firstTarget = screen.getByTestId('first-focus-target')
    const nextTarget = screen.getByTestId('next-focus-target')
    firstTarget.focus()
    mocks.focus.mockClear()

    expect(
      mocks.editorOptions.editorProps.handleKeyDown(
        null,
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
      )
    ).toBe(true)
    nextTarget.focus()

    await act(async () => {
      resolveSend?.()
      await Promise.resolve()
    })

    expect(mocks.focus).not.toHaveBeenCalled()
  })

  it('uses the latest send-message shortcut from preference updates', async () => {
    const onSendDraft = vi.fn()
    const { rerender } = render(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const initialEditorProps = mocks.editorOptions.editorProps
    const initialHandleKeyDown = initialEditorProps.handleKeyDown

    let ctrlEnterHandled = false
    act(() => {
      mocks.preferences['chat.input.send_message_shortcut'] = 'Ctrl+Enter'
      // oxlint-disable-next-line @eslint-react/dom-no-flush-sync -- Simulates the post-commit window before passive effects flush.
      flushSync(() => {
        rerender(<ComposerSurface {...baseProps} onSendDraft={onSendDraft} />)
      })
      initialHandleKeyDown(null, new KeyboardEvent('keydown', { key: 'Enter' }))
      ctrlEnterHandled = initialHandleKeyDown(null, new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }))
    })

    expect(ctrlEnterHandled).toBe(true)
    expect(onSendDraft).toHaveBeenCalledTimes(1)
    expect(onSendDraft).toHaveBeenCalledWith({ text: '', tokens: [] })
  })

  it('uses the latest send draft callback immediately after rerender', async () => {
    const initialSendDraft = vi.fn()
    const nextSendDraft = vi.fn()
    const { rerender } = render(<ComposerSurface {...baseProps} onSendDraft={initialSendDraft} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())
    const initialEditorProps = mocks.editorOptions.editorProps
    const initialHandleKeyDown = initialEditorProps.handleKeyDown

    let handled = false
    act(() => {
      // oxlint-disable-next-line @eslint-react/dom-no-flush-sync -- Simulates the post-commit window before passive effects flush.
      flushSync(() => {
        rerender(<ComposerSurface {...baseProps} onSendDraft={nextSendDraft} />)
      })
      handled = initialHandleKeyDown(null, new KeyboardEvent('keydown', { key: 'Enter' }))
    })

    expect(handled).toBe(true)
    expect(initialSendDraft).not.toHaveBeenCalled()
    expect(nextSendDraft).toHaveBeenCalledWith({ text: '', tokens: [] })
  })

  it('lets the visible QuickPanel handle Tab before prompt-variable navigation', async () => {
    mocks.quickPanelIsVisible = true
    mocks.quickPanelDispatchKeyDown.mockReturnValue(true)

    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Tab' })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
    expect(mocks.setNodeSelection).not.toHaveBeenCalled()
  })

  it('routes QuickPanel keys through the dispatcher even when the editor captured a hidden panel state', async () => {
    mocks.quickPanelIsVisible = false
    mocks.quickPanelDispatchKeyDown.mockReturnValue(true)

    render(<ComposerSurface {...baseProps} />)

    await waitFor(() => expect(mocks.editorOptions).toBeDefined())

    const event = new KeyboardEvent('keydown', { key: 'Escape' })
    expect(mocks.editorOptions.editorProps.handleKeyDown(null, event)).toBe(true)
    expect(mocks.quickPanelDispatchKeyDown).toHaveBeenCalledWith(event)
  })

  describe('input history navigation', () => {
    // buildView returns a minimal view mock with a state that satisfies
    // getComposerSelectionState. In ProseMirror, `doc.content.size` is one past
    // the trailing block-close token, so a caret visually at the end of the
    // text sits at `content.size - 1` (with empty text normalized to position 1).
    function buildView(
      cursorAtEnd: boolean,
      allSelected: boolean,
      options: { atVisualBoundary?: boolean; childCount?: number; topLevelBlockIndex?: number } = {}
    ) {
      const contentSize = 10
      const endPosition = Math.max(1, contentSize - 1)
      return {
        endOfTextblock: vi.fn(() => options.atVisualBoundary ?? true),
        state: {
          doc: { childCount: options.childCount ?? 1, content: { size: contentSize } },
          selection: cursorAtEnd
            ? {
                empty: true,
                from: endPosition,
                to: endPosition,
                $head: { index: () => options.topLevelBlockIndex ?? 0 }
              }
            : allSelected
              ? { empty: false, from: 0, to: contentSize }
              : { empty: true, from: 3, to: 3 }
        }
      } as any
    }

    it('calls onInputHistoryNavigate with "up" when ArrowUp is pressed at the cursor end', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(true, false), event)

      expect(handled).toBe(true)
      expect(onInputHistoryNavigate).toHaveBeenCalledWith('up')
      expect(event.defaultPrevented).toBe(true)
    })

    it('keeps ArrowUp in the editor when a soft-wrapped line remains above the cursor', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(
        <ComposerSurface
          {...baseProps}
          text="a visually wrapped draft"
          onInputHistoryNavigate={onInputHistoryNavigate}
        />
      )

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(
        buildView(true, false, { atVisualBoundary: false }),
        event
      )

      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    })

    it('continues ArrowUp history navigation when the recalled item wraps visually', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      const { rerender } = render(
        <ComposerSurface
          {...baseProps}
          text=""
          isInputHistoryActive={false}
          onInputHistoryNavigate={onInputHistoryNavigate}
        />
      )

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const firstEvent = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      expect(mocks.editorOptions.editorProps.handleKeyDown(buildView(false, false), firstEvent)).toBe(true)

      rerender(
        <ComposerSurface
          {...baseProps}
          text="a recalled history item that wraps across multiple visual lines"
          isInputHistoryActive
          onInputHistoryNavigate={onInputHistoryNavigate}
        />
      )

      const secondEvent = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      expect(
        mocks.editorOptions.editorProps.handleKeyDown(buildView(true, false, { atVisualBoundary: false }), secondEvent)
      ).toBe(true)
      expect(onInputHistoryNavigate).toHaveBeenNthCalledWith(1, 'up')
      expect(onInputHistoryNavigate).toHaveBeenNthCalledWith(2, 'up')
      expect(secondEvent.defaultPrevented).toBe(true)
    })

    it('keeps ArrowUp in the editor when the cursor is in a later top-level text block', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text={'first\nsecond'} onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(
        buildView(true, false, { childCount: 2, topLevelBlockIndex: 1 }),
        event
      )

      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    })

    it('does not treat the cursor one position before the document end as history-eligible', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(
        {
          state: {
            doc: { content: { size: 10 } },
            selection: { empty: true, from: 8, to: 8 }
          }
        } as any,
        event
      )

      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    })
    it('calls onInputHistoryNavigate with "down" when ArrowDown is pressed with all text selected', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(false, true), event)

      expect(handled).toBe(true)
      expect(onInputHistoryNavigate).toHaveBeenCalledWith('down')
      expect(event.defaultPrevented).toBe(true)
    })

    it.each([
      ['Control', { ctrlKey: true }],
      ['Meta', { metaKey: true }],
      ['Alt', { altKey: true }],
      ['Shift', { shiftKey: true }]
    ])('does not handle history direction keys with the %s modifier', async (_modifier, eventInit) => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      for (const key of ['ArrowUp', 'ArrowDown']) {
        const event = new KeyboardEvent('keydown', { key, cancelable: true, ...eventInit })
        const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(true, false), event)

        expect(handled).toBe(false)
        expect(event.defaultPrevented).toBe(false)
      }
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
    })

    it('does NOT preventDefault or call onInputHistoryNavigate when the guard rejects (non-empty, cursor in the middle)', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(false, false), event)

      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    })

    it('does not prevent default when input history navigation returns false', async () => {
      const onInputHistoryNavigate = vi.fn().mockReturnValue(false)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(true, false), event)

      // The parent signal was "not handled" — Surface must not preventDefault and must
      // let the event bubble to the editor (so the caret can still move on empty history).
      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).toHaveBeenCalledWith('up')
      expect(event.defaultPrevented).toBe(false)
    })

    it('skips input history navigation while the QuickPanel is visible', async () => {
      mocks.quickPanelIsVisible = true
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(buildView(true, false), event)

      expect(handled).toBe(false)
      expect(onInputHistoryNavigate).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    })

    it('treats a caret sitting at doc.content.size - 1 (the visual end of non-empty text) as history-eligible', async () => {
      // Regression: ProseMirror positions include the trailing block-close token,
      // so a caret visually at the end of "hello" sits at `content.size - 1` (9),
      // not at `content.size` (10). The history-navigation guard must accept
      // position 9 even though `content.size` is 10.
      const onInputHistoryNavigate = vi.fn().mockReturnValue(true)
      render(<ComposerSurface {...baseProps} text="hello" onInputHistoryNavigate={onInputHistoryNavigate} />)

      await waitFor(() => expect(mocks.editorOptions).toBeDefined())

      const event = new KeyboardEvent('keydown', { key: 'ArrowUp', cancelable: true })
      const handled = mocks.editorOptions.editorProps.handleKeyDown(
        {
          state: {
            doc: { childCount: 1, content: { size: 10 } },
            selection: { empty: true, from: 9, to: 9, $head: { index: () => 0 } }
          },
          endOfTextblock: vi.fn(() => true)
        } as any,
        event
      )

      expect(handled).toBe(true)
      expect(onInputHistoryNavigate).toHaveBeenCalledWith('up')
      expect(event.defaultPrevented).toBe(true)
    })
  })

  it('keeps the QuickPanel root as the parent when opening child panels from slash', async () => {
    const onToolLauncherSelect = vi.fn()
    render(
      <ComposerSurface
        {...baseProps}
        quickPanelEnabled
        onToolLauncherSelect={onToolLauncherSelect}
        getToolLaunchers={() => [
          {
            id: 'thinking',
            kind: 'group',
            label: 'Thinking',
            description: 'Reasoning controls',
            icon: 'brain',
            sources: ['popover'],
            submenu: [
              {
                id: 'thinking-low',
                kind: 'command',
                label: 'Low',
                description: 'Use low reasoning',
                icon: 'low',
                sources: ['root-panel'],
                action: vi.fn()
              }
            ]
          },
          {
            id: 'knowledge-base',
            kind: 'command',
            label: 'Knowledge Base',
            description: 'Use configured knowledge',
            icon: 'kb',
            sources: ['root-panel']
          }
        ]}
      />
    )

    await waitFor(() => expect(mocks.editorPresetOptions).toBeDefined())

    const rootSource = mocks.editorPresetOptions.suggestionSources[0]
    rootSource.onActiveChange({
      editor: {
        state: {
          doc: {
            textBetween: vi.fn(() => '')
          }
        }
      },
      range: { from: 1, to: 4 },
      query: 'low',
      text: '/low',
      items: []
    })

    const rootPanelOptions = mocks.quickPanelOpen.mock.calls[0][0]
    expect(rootPanelOptions).toMatchObject({
      title: 'settings.quickPanel.title',
      symbol: '/',
      queryAnchor: 0,
      triggerInfo: {
        type: 'input',
        position: 0,
        originalText: '/low'
      }
    })
    expect(rootPanelOptions.list).toEqual([
      expect.objectContaining({
        label: 'Thinking',
        isMenu: true,
        filterText: expect.not.stringContaining('Low')
      }),
      expect.objectContaining({
        label: 'Low',
        isMenu: false
      }),
      expect.objectContaining({
        label: 'Knowledge Base'
      })
    ])

    rootPanelOptions.list[0].action({
      action: 'enter',
      context: rootPanelOptions,
      item: rootPanelOptions.list[0],
      parentPanel: rootPanelOptions,
      queryAnchor: 0,
      searchText: 'low'
    })

    expect(onToolLauncherSelect).not.toHaveBeenCalled()
    expect(mocks.quickPanelOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Thinking',
        symbol: 'thinking',
        queryAnchor: undefined,
        triggerInfo: { type: 'button' },
        trackInputQuery: true,
        consumeQueryOnDismiss: true,
        parentPanel: expect.objectContaining({
          title: 'settings.quickPanel.title',
          symbol: '/',
          queryAnchor: 0,
          triggerInfo: {
            type: 'input',
            position: 0,
            originalText: '/low'
          },
          list: expect.arrayContaining([
            expect.objectContaining({ label: 'Thinking' }),
            expect.objectContaining({ label: 'Knowledge Base' })
          ])
        }),
        list: [expect.objectContaining({ label: 'Low', filterText: expect.stringContaining('Low') })]
      })
    )
  })

  it('clears ProseMirror undo history and closes QuickPanel when replaceDraft runs with resetHistory', async () => {
    const { createComposerEditorPreset } = await vi.importActual<typeof ComposerPreset>('../composerPreset')
    const editor = new Editor({ extensions: createComposerEditorPreset({}) })
    mocks.stabilizeEditor = true
    mocks.editorInstance = editor
    mocks.quickPanelIsVisible = true

    render(
      <ComposerSurface
        {...baseProps}
        onActionsChange={(actions) => {
          mocks.actions = actions
        }}
      />
    )
    await waitFor(() => expect(mocks.actions).toBeDefined())

    try {
      // Case 1: user types and deletes text in Topic A (both current and incoming drafts are empty,
      // yet ProseMirror undo history still holds Topic A's deleted text).
      editor.commands.insertContent('secret topic A')
      editor.commands.deleteRange({ from: 1, to: editor.state.doc.content.size })
      expect(serializeComposerDocument(editor).text).toBe('')

      act(() => {
        mocks.actions?.replaceDraft({ text: '', tokens: [] }, { emitUpdate: false, resetHistory: true })
      })

      expect(mocks.quickPanelClose).toHaveBeenCalledWith('external')
      expect(editor.commands.undo()).toBe(false)
      expect(serializeComposerDocument(editor).text).toBe('')

      // Case 2: non-empty Topic A switched to non-empty Topic B cannot undo back to Topic A.
      editor.commands.insertContent('topic A text')
      act(() => {
        mocks.actions?.replaceDraft({ text: 'topic B text', tokens: [] }, { emitUpdate: false, resetHistory: true })
      })
      expect(serializeComposerDocument(editor).text).toBe('topic B text')
      expect(editor.commands.undo()).toBe(false)
      expect(serializeComposerDocument(editor).text).toBe('topic B text')
    } finally {
      editor.destroy()
    }
  })

  it('keeps sendAccessory mounted across compact transitions and keeps sendAction shrink-0 beside a shrinkable accessory wrapper', () => {
    const events: string[] = []
    function StatefulAccessory() {
      const [open, setOpen] = useState(false)
      useState(() => {
        events.push('mount')
        return true
      })
      return (
        <button
          type="button"
          data-testid="stateful-accessory"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}>
          {open ? 'open' : 'closed'}
        </button>
      )
    }

    const { rerender } = render(
      <ComposerSurface {...baseProps} compactWhenSingleLine sendAccessory={() => <StatefulAccessory />} />
    )

    const accessoryButton = screen.getByTestId('stateful-accessory')
    fireEvent.click(accessoryButton)
    expect(accessoryButton).toHaveAttribute('aria-expanded', 'true')
    expect(events).toEqual(['mount'])

    rerender(
      <ComposerSurface {...baseProps} compactWhenSingleLine={false} sendAccessory={() => <StatefulAccessory />} />
    )

    const sameButton = screen.getByTestId('stateful-accessory')
    expect(sameButton).toBe(accessoryButton)
    expect(sameButton).toHaveAttribute('aria-expanded', 'true')
    expect(events).toEqual(['mount'])

    const accessoryWrapper = sameButton.parentElement!
    expect(accessoryWrapper).toHaveClass('min-w-0', 'shrink', 'overflow-hidden')
    const sendWrapper = accessoryWrapper.nextElementSibling!
    expect(sendWrapper).toHaveClass('shrink-0')

    rerender(<ComposerSurface {...baseProps} compactWhenSingleLine sendAccessory={() => <StatefulAccessory />} />)
    expect(screen.getByTestId('stateful-accessory')).toHaveAttribute('aria-expanded', 'true')
    expect(events).toEqual(['mount'])
  })
})
