import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import React from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { WebviewHost } from '@renderer/components/WebviewHost'
import WebviewSearch from '@renderer/components/WebviewSearch'
import { useCommandHandler } from '@renderer/hooks/command'
import type * as ExternalOpenTargetServiceModule from '@renderer/services/externalOpenTargetService'
import type { ExternalOpenTarget } from '@shared/types/externalApp'
import type { AbsoluteFilePath } from '@shared/types/file'
import { WEBVIEW_KEYDOWN_CHANNEL } from '@shared/utils/webviewKey'

import { ArtifactPaneView } from '../ArtifactPane'
import type { ArtifactPaneFileSelection } from '../artifactPanePath'
import type { ArtifactFileTreeModel } from '../useArtifactFileTreeModel'

const mocks = vi.hoisted(() => ({
  preferenceValues: {
    'menu.presentation_mode': 'cherry'
  } as Record<string, unknown>,
  showNativePopupMenu: vi.fn(),
  listOpenTargets: vi.fn(),
  openTarget: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  clipboardWrite: vi.fn(),
  ipcRequest: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  readText: vi.fn(),
  readExternal: vi.fn()
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError, closeToast: vi.fn() }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      warn: mocks.loggerWarn,
      error: mocks.loggerError
    })
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [mocks.preferenceValues[key] ?? false, vi.fn()],
  useMultiplePreferences: () => [mocks.preferenceValues, vi.fn()]
}))

vi.mock('@renderer/services/externalOpenTargetService', async (importOriginal) => {
  const actual = await (importOriginal as () => Promise<typeof ExternalOpenTargetServiceModule>)()
  return {
    ...actual,
    externalOpenTargetService: {
      ...actual.externalOpenTargetService,
      list: (...args: unknown[]) => mocks.listOpenTargets(...args),
      open: (...args: unknown[]) => mocks.openTarget(...args)
    }
  }
})

vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCmTheme: null }),
  useCmTheme: () => null
}))

vi.mock('@renderer/components/FilePreview', () => ({
  FilePreview: ({ filePath }: { filePath: string }) =>
    filePath.endsWith('.html') ? (
      <WorkspaceHtmlGuest />
    ) : (
      <div data-testid="file-preview" tabIndex={-1}>
        {filePath}
      </div>
    ),
  hasRenderedFilePreview: (filePath: string) => /\.(md|html?|svg)$/.test(filePath),
  FilePreviewModeToolbarPortalHost: () => null,
  FilePreviewModeToolbarPortalProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

function WorkspaceHtmlGuest() {
  const webviewRef = React.useRef<WebviewTag | null>(null)
  return (
    <>
      <WebviewHost
        id="workspace-preview"
        src="file:///tmp/workspace/demo.html"
        partition="agent-html-artifact"
        testId="workspace-html-guest"
        onWebviewChange={(guest) => {
          webviewRef.current = guest
        }}
      />
      <WebviewSearch webviewRef={webviewRef} isWebviewReady targetId="workspace-preview" hostShortcutEnabled={false} />
    </>
  )
}

vi.mock('@renderer/components/FileEditor', () => ({
  default: () => (
    <div
      data-testid="live-editor"
      ref={(host) => {
        if (!host || host.shadowRoot) return
        const editor = document.createElement('div')
        editor.tabIndex = 0
        editor.setAttribute('contenteditable', 'true')
        host.attachShadow({ mode: 'open' }).append(editor)
      }}
    />
  )
}))

vi.mock('@renderer/components/FileTree', () => ({
  FileTree: ({
    nodes = [],
    getMenuItems
  }: {
    nodes?: Array<{ id: string; name: string }>
    getMenuItems?: (
      node: unknown
    ) => Promise<
      Array<{ type: string; children?: Array<{ id: string; label: string; onSelect: () => void; enabled?: boolean }> }>
    >
  }) => {
    const [items, setItems] = React.useState<
      Array<{ id: string; label: string; onSelect: () => void; enabled?: boolean }>
    >([])
    return (
      <div data-testid="file-tree">
        {nodes.map((node) => (
          <button
            type="button"
            key={node.id}
            onContextMenu={() =>
              void getMenuItems?.(node).then((menu) => setItems(menu.flatMap((item) => item.children ?? [])))
            }>
            {node.name}
          </button>
        ))}
        {items.map((item) => (
          <button type="button" key={item.id} role="menuitem" disabled={item.enabled === false} onClick={item.onSelect}>
            {item.label}
          </button>
        ))}
      </div>
    )
  }
}))

vi.mock('@renderer/hooks/useIsTextFile', () => ({
  useIsTextFile: () => 'text'
}))

vi.mock('@renderer/hooks/useFileSize', () => ({
  useFileSize: () => ({ status: 'ok', size: 100 })
}))

vi.mock('@renderer/utils/platform', () => ({
  isMac: true,
  isWin: false,
  platform: 'darwin'
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: { count?: number; name?: string }) => {
      if (key === 'common.open_in') return `Open in ${options?.name ?? ''}`
      if (key === 'agent.session.file_manager.finder') return 'Finder'
      return key
    }
  })
}))

// Minimal mock for Radix UI context menu used in cherry presentation mode
vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await (importOriginal as () => Promise<typeof CherryStudioUi>)()
  const React = await import('react')
  const MenuOpenContext = React.createContext<((open: boolean) => void) | null>(null)

  return {
    ...actual,
    ContextMenu: ({
      children,
      onOpenChange
    }: {
      children: React.ReactNode
      onOpenChange?: (open: boolean) => void
    }) => (
      <MenuOpenContext value={onOpenChange ?? null}>
        <div data-testid="radix-context-menu">{children}</div>
      </MenuOpenContext>
    ),
    ContextMenuTrigger: ({
      children,
      onContextMenu
    }: {
      children: React.ReactNode
      onContextMenu?: React.MouseEventHandler
    }) => {
      const onOpenChange = React.use(MenuOpenContext)
      return (
        <span
          onContextMenu={(e) => {
            onOpenChange?.(true)
            onContextMenu?.(e)
          }}>
          {children}
        </span>
      )
    },
    ContextMenuContent: ({ children, ...props }: React.ComponentProps<'div'>) => (
      <div role="menu" data-testid="context-menu-content" {...props}>
        {children}
      </div>
    ),
    ContextMenuSeparator: () => <hr />,
    // Submenus render inline so their items are reachable without hover.
    ContextMenuSub: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => (
      <button type="button" role="menuitem">
        {children}
      </button>
    ),
    ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => <div role="menu">{children}</div>,
    ContextMenuItem: ({
      children,
      disabled,
      onSelect
    }: {
      children: React.ReactNode
      disabled?: boolean
      onSelect?: () => void
    }) => (
      <button type="button" role="menuitem" disabled={disabled} onClick={onSelect}>
        {children}
      </button>
    ),
    ContextMenuItemContent: ({ children, icon }: { children: React.ReactNode; icon?: React.ReactNode }) => (
      <span>
        {icon}
        <span>{children}</span>
      </span>
    )
  }
})

const defaultExternalTargets: ExternalOpenTarget[] = [
  { id: 'system_default', kind: 'system_default', name: undefined },
  { id: 'file_manager', kind: 'file_manager', name: 'Finder' },
  { id: 'vscode', kind: 'application', name: 'VS Code' }
]

/** The tab strip repeats the name, and only the breadcrumb right-click is under test. */
const breadcrumbTitle = (name: string) => within(screen.getByTestId('artifact-file-preview-overlay')).getByText(name)

function createMockModel(): ArtifactFileTreeModel {
  return {
    nodes: [],
    nodeById: {},
    expandedIds: new Set(),
    errorKind: undefined,
    onExpandedChange: vi.fn(),
    expandDirectory: vi.fn(),
    collapseDirectory: vi.fn()
  } as unknown as ArtifactFileTreeModel
}

function renderHarness(props: {
  workspacePath?: string
  selectedFile?: string | null
  previewFileSelection?: ArtifactPaneFileSelection | null
  fileTabs?: ArtifactPaneFileSelection[]
  onPreviewClose?: () => void
  onSelectedFileChange?: (file: string | null) => void
  onEditModeChange?: (mode: 'preview' | 'edit') => void
  fileSession?: React.ComponentProps<typeof ArtifactPaneView>['fileSession']
  model?: ArtifactFileTreeModel
  editMode?: 'preview' | 'edit'
}) {
  const model = props.model ?? createMockModel()
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <CommandContextKeyProvider>
        <CommandProvider>
          <ArtifactPaneView
            paneTitle="Files"
            paneActions={null}
            workspacePath={props.workspacePath ?? '/tmp/workspace'}
            selectedFile={props.selectedFile ?? null}
            onSelectedFileChange={props.onSelectedFileChange ?? vi.fn()}
            previewFileSelection={props.previewFileSelection}
            fileTabs={props.fileTabs ?? (props.previewFileSelection ? [props.previewFileSelection] : [])}
            onPreviewClose={props.onPreviewClose ?? vi.fn()}
            model={model}
            searchKeyword=""
            onSearchKeywordChange={vi.fn()}
            fileSession={props.fileSession}
            editMode={props.editMode ?? 'preview'}
            onEditModeChange={props.onEditModeChange}
          />
        </CommandProvider>
      </CommandContextKeyProvider>
    </SWRConfig>
  )
}

describe('ArtifactPane Context Menu Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const key of Object.keys(mocks.preferenceValues)) delete mocks.preferenceValues[key]
    mocks.preferenceValues['menu.presentation_mode'] = 'cherry'
    mocks.listOpenTargets.mockResolvedValue({
      targetPath: '/tmp/workspace/README.md',
      pathKind: 'file',
      targets: defaultExternalTargets
    })
    mocks.openTarget.mockResolvedValue(undefined)
    mocks.ipcRequest.mockImplementation(async (route: string) => ({
      ok: true,
      data: route === 'file.get_clipboard_status' ? { ok: true } : undefined
    }))
    mocks.clipboardWrite.mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.clipboardWrite }
    })
    window.api = {
      ipcApi: { request: mocks.ipcRequest },
      fs: { readText: mocks.readText },
      file: { readExternal: mocks.readExternal },
      command: {
        showNativePopupMenu: mocks.showNativePopupMenu
      }
    } as never
  })

  afterEach(() => {
    cleanup()
  })

  describe('Files pane shortcuts', () => {
    const workspacePath = '/tmp/workspace'
    const a = { workspacePath, filePath: 'a.md' }
    const b = { workspacePath, filePath: 'b.md' }
    const c = { workspacePath, filePath: 'c.md' }
    const closeTab = { key: 'w', code: 'KeyW', metaKey: true }
    const reboundClose = { key: 'w', code: 'KeyW', ctrlKey: true, shiftKey: true }
    const closeFile = { key: 'j', code: 'KeyJ', ctrlKey: true, shiftKey: true }
    const closeOthers = { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }
    const closeAll = { key: 'l', code: 'KeyL', ctrlKey: true, shiftKey: true }

    async function pressShortcut(chord: KeyboardEventInit) {
      const event = new KeyboardEvent('keydown', { ...chord, bubbles: true, composed: true, cancelable: true })
      let target = document.activeElement
      while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement
      expect(target).toBeInstanceOf(HTMLElement)
      await act(async () => {
        target?.dispatchEvent(event)
      })
      return event.defaultPrevented
    }

    function assignFileShortcuts() {
      mocks.preferenceValues['preview.tab.close'] = { binding: ['Ctrl', 'Shift', 'J'], enabled: true }
      mocks.preferenceValues['preview.tab.close_others'] = { binding: ['Ctrl', 'Shift', 'K'], enabled: true }
      mocks.preferenceValues['preview.tab.close_all'] = { binding: ['Ctrl', 'Shift', 'L'], enabled: true }
    }

    function renderShortcutHarness(
      initialTabs: ArtifactPaneFileSelection[] = [a, b],
      initialActive: ArtifactPaneFileSelection | null = initialTabs.at(-1) ?? null,
      fileSession?: React.ComponentProps<typeof ArtifactPaneView>['fileSession']
    ) {
      const onOuterClose = vi.fn()
      const model = createMockModel()
      model.filteredTree = [{ id: 'tree.md', name: 'tree.md', kind: 'file', path: 'tree.md' }]

      function FilesAndConversation() {
        useCommandHandler('tab.close', onOuterClose, { allowInKeyboardLayer: true })
        const [fileTabs, setFileTabs] = React.useState(initialTabs)
        const [active, setActive] = React.useState(initialActive)
        const close = (tab: ArtifactPaneFileSelection) => {
          const index = fileTabs.indexOf(tab)
          const remaining = fileTabs.filter((item) => item !== tab)
          setFileTabs(remaining)
          if (tab === active) setActive(remaining[index] ?? remaining[index - 1] ?? null)
        }
        return (
          <>
            <textarea aria-label="Conversation composer" />
            <ArtifactPaneView
              paneTitle="Files"
              paneActions={null}
              workspacePath={workspacePath}
              selectedFile={null}
              onSelectedFileChange={vi.fn()}
              previewFileSelection={active}
              fileTabs={fileTabs}
              onActivateFileTab={setActive}
              onPreviewClose={() => {
                if (active) close(active)
              }}
              onCloseFileTab={close}
              onRetainFileTab={(tab) => {
                setFileTabs(tab ? [tab] : [])
                setActive(tab)
              }}
              model={model}
              searchKeyword=""
              onSearchKeywordChange={vi.fn()}
              editMode={fileSession ? 'edit' : 'preview'}
              fileSession={fileSession}
            />
          </>
        )
      }

      const view = () => (
        <CommandContextKeyProvider>
          <CommandProvider>
            <FilesAndConversation />
          </CommandProvider>
        </CommandContextKeyProvider>
      )
      const { rerender } = render(view())
      return { onOuterClose, refreshBindings: () => rerender(view()) }
    }

    it('closes consecutive previews before closing the outer tab without refocusing', async () => {
      const { onOuterClose } = renderShortcutHarness()
      screen.getByTestId('file-preview').focus()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(screen.queryByRole('tab', { name: 'b.md' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)
      expect(onOuterClose).not.toHaveBeenCalled()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(onOuterClose).toHaveBeenCalledTimes(1)
    })

    it('closes the active file when its document tab has focus', async () => {
      const { onOuterClose } = renderShortcutHarness()
      screen.getByRole('tab', { name: 'b.md' }).focus()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(screen.queryByRole('tab', { name: 'b.md' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('falls back to the outer tab from the empty Files tree', async () => {
      const { onOuterClose } = renderShortcutHarness([])
      screen.getByRole('button', { name: 'tree.md' }).focus()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(onOuterClose).toHaveBeenCalledTimes(1)
    })

    it('routes the shared shortcut to the outer tab and leaves file shortcuts inactive in the composer', async () => {
      assignFileShortcuts()
      const { onOuterClose } = renderShortcutHarness()
      screen.getByRole('textbox', { name: 'Conversation composer' }).focus()

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(onOuterClose).toHaveBeenCalledTimes(1)
      for (const chord of [closeFile, closeOthers, closeAll]) expect(await pressShortcut(chord)).toBe(false)
      expect(screen.getByRole('tab', { name: 'a.md' })).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'b.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).toHaveBeenCalledTimes(1)
    })

    it('honors rebinding and disabling the shared shortcut in both focus scopes', async () => {
      const { onOuterClose, refreshBindings } = renderShortcutHarness()
      const binding = ['Ctrl', 'Shift', 'W']
      mocks.preferenceValues['tab.close'] = { binding, enabled: true }
      refreshBindings()

      screen.getByTestId('file-preview').focus()
      expect(await pressShortcut(closeTab)).toBe(false)
      expect(screen.getByRole('tab', { name: 'b.md', selected: true })).toBeInTheDocument()
      expect(await pressShortcut(reboundClose)).toBe(true)
      expect(screen.queryByRole('tab', { name: 'b.md' })).not.toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()

      const composer = screen.getByRole('textbox', { name: 'Conversation composer' })
      composer.focus()
      expect(await pressShortcut(closeTab)).toBe(false)
      expect(await pressShortcut(reboundClose)).toBe(true)
      expect(onOuterClose).toHaveBeenCalledTimes(1)

      mocks.preferenceValues['tab.close'] = { binding, enabled: false }
      refreshBindings()
      expect(await pressShortcut(reboundClose)).toBe(false)
      screen.getByTestId('file-preview').focus()
      expect(await pressShortcut(reboundClose)).toBe(false)
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).toHaveBeenCalledTimes(1)
    })

    it('retains only the active file and consumes file shortcuts only when applicable', async () => {
      assignFileShortcuts()
      const { onOuterClose } = renderShortcutHarness([a, b, c], b)
      screen.getByTestId('file-preview').focus()

      expect(await pressShortcut(closeOthers)).toBe(true)
      expect(screen.queryByRole('tab', { name: 'a.md' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'c.md' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'b.md', selected: true })).toBeInTheDocument()
      expect(await pressShortcut(closeOthers)).toBe(false)
      expect(await pressShortcut(closeFile)).toBe(true)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)

      screen.getByRole('button', { name: 'tree.md' }).focus()
      for (const chord of [closeFile, closeOthers, closeAll]) expect(await pressShortcut(chord)).toBe(false)
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('closes all open files with the assigned shortcut', async () => {
      assignFileShortcuts()
      const { onOuterClose } = renderShortcutHarness()
      screen.getByTestId('file-preview').focus()

      expect(await pressShortcut(closeAll)).toBe(true)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it.each([
      { chord: closeFile, remaining: ['a.md', 'c.md'] },
      { chord: closeOthers, remaining: ['b.md'] },
      { chord: closeAll, remaining: [] }
    ])('runs the assigned $chord.code shortcut from the file tab strip', async ({ chord, remaining }) => {
      assignFileShortcuts()
      const { onOuterClose } = renderShortcutHarness([a, b, c], b)
      screen.getByRole('tab', { name: 'b.md', selected: true }).focus()

      expect(await pressShortcut(chord)).toBe(true)
      expect(screen.queryAllByRole('tab').map((tab) => tab.textContent)).toEqual(remaining)
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('protects the focused live editor from explicit file commands while keeping shared close', async () => {
      assignFileShortcuts()
      const { onOuterClose } = renderShortcutHarness([a, b], b, {
        status: 'ready',
        sessionId: 'edit-b',
        documentEpoch: 0,
        saveCount: 0,
        readOnly: false,
        savedContent: '',
        draft: 'Unsaved text',
        isDirty: true,
        isSaving: false,
        conflict: false,
        metadataRecoveryPending: false,
        setDraft: vi.fn(),
        discard: vi.fn(),
        reload: vi.fn(),
        refresh: vi.fn(),
        keepDraft: vi.fn(),
        flush: vi.fn(),
        prepareMutation: vi.fn()
      })
      const shadowRoot = (await screen.findByTestId('live-editor')).shadowRoot!
      const editor = shadowRoot.querySelector<HTMLElement>('[contenteditable]')!
      editor.focus()
      expect(shadowRoot.activeElement).toBe(editor)
      for (const chord of [closeFile, closeOthers, closeAll]) {
        expect(await pressShortcut(chord)).toBe(false)
        expect(screen.getByRole('tab', { name: 'a.md' })).toBeInTheDocument()
        expect(screen.getByRole('tab', { name: 'b.md', selected: true })).toBeInTheDocument()
      }

      expect(await pressShortcut(closeTab)).toBe(true)
      expect(screen.queryByRole('tab', { name: 'b.md' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('routes actual WebviewHost replays to Files and preserves the guest identity for Find', async () => {
      const demo = { workspacePath, filePath: 'demo.html' }
      const { onOuterClose } = renderShortcutHarness([a, demo])
      const guest = screen.getByTestId('workspace-html-guest')
      guest.tabIndex = 0
      Object.assign(guest, { getWebContentsId: () => 42, stopFindInPage: () => {} })
      const pressGuestShortcut = (key: string, code: string) => {
        guest.focus()
        fireEvent(
          guest,
          Object.assign(new Event('ipc-message'), {
            channel: WEBVIEW_KEYDOWN_CHANNEL,
            args: [
              {
                key,
                code,
                ctrlKey: false,
                metaKey: true,
                altKey: false,
                shiftKey: false,
                repeat: false,
                isTrusted: true
              }
            ]
          })
        )
      }

      pressGuestShortcut('f', 'KeyF')
      expect(await screen.findByPlaceholderText('common.search')).toBeInTheDocument()
      pressGuestShortcut('w', 'KeyW')
      await waitFor(() => expect(screen.queryByRole('tab', { name: 'demo.html' })).not.toBeInTheDocument())
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('closes only the focused webview file when the host keydown bubbles from the body', async () => {
      const demo = { workspacePath, filePath: 'demo.html' }
      const { onOuterClose } = renderShortcutHarness([a, demo])
      const guest = screen.getByTestId('workspace-html-guest')
      guest.tabIndex = 0
      guest.focus()
      expect(guest).toHaveFocus()
      expect(screen.getByRole('tab', { name: 'demo.html', selected: true })).toBeInTheDocument()

      const event = new KeyboardEvent('keydown', { ...closeTab, bubbles: true, composed: true, cancelable: true })
      await act(async () => {
        document.body.dispatchEvent(event)
      })

      expect(event.defaultPrevented).toBe(true)
      expect(screen.queryByRole('tab', { name: 'demo.html' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'a.md', selected: true })).toBeInTheDocument()
      expect(onOuterClose).not.toHaveBeenCalled()
    })

    it('closes the targeted tab from its context menu or with Delete', async () => {
      const { onOuterClose } = renderShortcutHarness()
      fireEvent.contextMenu(screen.getByRole('tab', { name: 'a.md' }))
      const closeItem = await screen.findByRole('menuitem', { name: 'agent.preview_pane.tabs.close' })
      fireEvent.click(closeItem)
      await waitFor(() => expect(screen.queryByRole('tab', { name: 'a.md' })).not.toBeInTheDocument())

      const active = screen.getByRole('tab', { name: 'b.md', selected: true })
      active.focus()
      expect(await pressShortcut({ key: 'Delete', code: 'Delete' })).toBe(true)
      expect(screen.queryAllByRole('tab')).toHaveLength(0)
      expect(onOuterClose).not.toHaveBeenCalled()
    })
  })

  it('renders tab actions and resolved open targets in cherry mode and executes actions', async () => {
    const onPreviewClose = vi.fn()
    const onEditModeChange = vi.fn()
    const model = createMockModel()

    renderHarness({
      previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'README.md' },
      onPreviewClose,
      onEditModeChange,
      model
    })

    await waitFor(() => expect(mocks.listOpenTargets).toHaveBeenCalled())
    await act(async () => {})
    const titleElement = breadcrumbTitle('README.md')
    fireEvent.contextMenu(titleElement)

    // Default app and reveal sit at the top level; other apps and copy actions are grouped.
    expect(
      await screen.findByRole('menuitem', { name: /Open in agent\.preview_pane\.default_app/ })
    ).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /chat\.input\.tools\.reveal_in_finder/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /chat\.input\.tools\.open_with/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /VS Code/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /common\.copy/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /agent\.preview_pane\.copy_menu\.absolute_path/ })).toBeInTheDocument()
    // Tabs and the Escape key close the file; the menu does not repeat it.
    expect(screen.queryByRole('menuitem', { name: /agent\.preview_pane\.close/ })).toBeNull()

    // Test external open
    fireEvent.click(screen.getByRole('menuitem', { name: /chat\.input\.tools\.reveal_in_finder/ }))
    await waitFor(() => {
      expect(mocks.openTarget).toHaveBeenCalledWith('/tmp/workspace/README.md', 'file', 'file_manager')
    })
  })

  it.each(['md', 'docx'])('copies the selected %s contents using its absolute storage path', async (extension) => {
    const user = userEvent.setup()
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText')
    const path = `/managed/message-files/entry-1.${extension}`
    mocks.readText.mockImplementation(async (target) => (target === path ? 'Selected file contents' : 'Wrong file'))
    mocks.readExternal.mockImplementation(async (target) => (target === path ? 'Selected file contents' : 'Wrong file'))
    renderHarness({
      previewFileSelection: {
        workspacePath: '/managed/message-files',
        filePath: `entry-1.${extension}`,
        displayPath: `/original/report.${extension}` as AbsoluteFilePath,
        previewType: 'file',
        readOnly: true
      }
    })
    fireEvent.contextMenu(breadcrumbTitle(`entry-1.${extension}`))
    await user.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.content' }))
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith('Selected file contents'))
  })

  it('withholds all edit actions for a read-only attachment even when an idle edit session exists', async () => {
    renderHarness({
      previewFileSelection: {
        workspacePath: '/managed',
        filePath: 'report.md',
        previewType: 'file',
        readOnly: true
      },
      fileSession: { status: 'idle', isDirty: false } as React.ComponentProps<typeof ArtifactPaneView>['fileSession']
    })
    fireEvent.contextMenu(breadcrumbTitle('report.md'))
    expect(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.content' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'common.edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'common.edit' })).toBeNull()
  })

  it('copies an input preview display path instead of its managed file path', async () => {
    renderHarness({
      previewFileSelection: {
        workspacePath: '/managed/message-files',
        filePath: 'entry-1.md',
        displayPath: '/Users/alice/Documents/report.md' as AbsoluteFilePath,
        previewType: 'file',
        readOnly: true
      }
    })

    fireEvent.contextMenu(breadcrumbTitle('entry-1.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.absolute_path' }))

    await waitFor(() => {
      expect(mocks.clipboardWrite).toHaveBeenCalledWith('/Users/alice/Documents/report.md')
    })
  })

  it('shows native context menu and executes selected native item in native mode', async () => {
    mocks.preferenceValues['menu.presentation_mode'] = 'native'
    mocks.showNativePopupMenu.mockResolvedValueOnce({
      type: 'custom',
      id: 'external-open-target.vscode'
    })

    renderHarness({
      previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'README.md' }
    })

    // Targets resolve while the file opens, before anyone right-clicks it.
    await waitFor(() => expect(mocks.listOpenTargets).toHaveBeenCalled())
    await act(async () => {})
    const titleElement = breadcrumbTitle('README.md')
    fireEvent.contextMenu(titleElement)

    await waitFor(() => expect(mocks.showNativePopupMenu).toHaveBeenCalled())

    await waitFor(() => {
      expect(mocks.openTarget).toHaveBeenCalledWith('/tmp/workspace/README.md', 'file', 'vscode')
    })
  })

  it('remounts context menu when preview selection switches, avoiding stale target actions (Issue 1)', async () => {
    mocks.listOpenTargets.mockImplementation((path: string) =>
      Promise.resolve({
        targetPath: path,
        pathKind: 'file',
        targets: [{ id: 'file_manager', kind: 'file_manager', name: 'Finder' }]
      })
    )

    const { rerender } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CommandContextKeyProvider>
          <CommandProvider>
            <ArtifactPaneView
              paneTitle="Files"
              paneActions={null}
              workspacePath="/tmp/workspace"
              selectedFile={null}
              onSelectedFileChange={vi.fn()}
              previewFileSelection={{ workspacePath: '/tmp/workspace', filePath: 'a.md' }}
              fileTabs={[{ workspacePath: '/tmp/workspace', filePath: 'a.md' }]}
              onPreviewClose={vi.fn()}
              model={createMockModel()}
              searchKeyword=""
              onSearchKeywordChange={vi.fn()}
            />
          </CommandProvider>
        </CommandContextKeyProvider>
      </SWRConfig>
    )

    await waitFor(() => expect(mocks.listOpenTargets).toHaveBeenCalled())
    await act(async () => {})
    // Open context menu for file A
    fireEvent.contextMenu(breadcrumbTitle('a.md'))
    expect(await screen.findByRole('menuitem', { name: /reveal_in_finder/ })).toBeInTheDocument()

    // Switch selection to file B
    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CommandContextKeyProvider>
          <CommandProvider>
            <ArtifactPaneView
              paneTitle="Files"
              paneActions={null}
              workspacePath="/tmp/workspace"
              selectedFile={null}
              onSelectedFileChange={vi.fn()}
              previewFileSelection={{ workspacePath: '/tmp/workspace', filePath: 'b.md' }}
              fileTabs={[{ workspacePath: '/tmp/workspace', filePath: 'b.md' }]}
              onPreviewClose={vi.fn()}
              model={createMockModel()}
              searchKeyword=""
              onSearchKeywordChange={vi.fn()}
            />
          </CommandProvider>
        </CommandContextKeyProvider>
      </SWRConfig>
    )

    await waitFor(() => expect(mocks.listOpenTargets).toHaveBeenCalledWith('/tmp/workspace/b.md', 'file'))
    await act(async () => {})
    // Open context menu for file B
    fireEvent.contextMenu(breadcrumbTitle('b.md'))
    const finderItem = await screen.findByRole('menuitem', { name: /reveal_in_finder/ })
    fireEvent.click(finderItem)

    // Must open file B, not file A
    await waitFor(() => {
      expect(mocks.openTarget).toHaveBeenCalledWith('/tmp/workspace/b.md', 'file', 'file_manager')
    })
    expect(mocks.openTarget).not.toHaveBeenCalledWith('/tmp/workspace/a.md', expect.anything(), expect.anything())
  })

  it('copies the breadcrumb storage path and reports unavailable targets', async () => {
    renderHarness({
      previewFileSelection: {
        workspacePath: '/managed',
        filePath: 'stored.md',
        displayPath: '/original/file.md' as AbsoluteFilePath,
        previewType: 'file',
        readOnly: true
      }
    })
    fireEvent.contextMenu(breadcrumbTitle('stored.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('file.copy_to_clipboard', {
        kind: 'path',
        path: '/managed/stored.md'
      })
    )
  })

  it('copies the selected tree file', async () => {
    const model = createMockModel()
    model.filteredTree = [{ id: 'tree.md', name: 'tree.md', kind: 'file', path: 'tree.md' }]
    renderHarness({ model })
    fireEvent.contextMenu(screen.getByText('tree.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('file.copy_to_clipboard', {
        kind: 'path',
        path: '/tmp/workspace/tree.md'
      })
    )
  })

  it('copies the inactive tab path', async () => {
    const active = { workspacePath: '/tmp/workspace', filePath: 'active.md' }
    const inactive = { workspacePath: '/tmp/workspace', filePath: 'other.md' }
    renderHarness({ previewFileSelection: active, fileTabs: [active, inactive] })
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'other.md' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('file.copy_to_clipboard', {
        kind: 'path',
        path: '/tmp/workspace/other.md'
      })
    )
  })

  it('waits for clipboard completion before showing success and reports failures', async () => {
    let resolveCopy!: (value: unknown) => void
    mocks.ipcRequest.mockImplementation((route: string) =>
      route === 'file.get_clipboard_status'
        ? Promise.resolve({ ok: true, data: { ok: true } })
        : new Promise((resolve) => {
            resolveCopy = resolve
          })
    )
    renderHarness({ previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'README.md' } })
    fireEvent.contextMenu(breadcrumbTitle('README.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file' }))
    await waitFor(() => expect(resolveCopy).toBeTypeOf('function'))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    await act(async () => resolveCopy({ ok: true, data: undefined }))
    expect(mocks.toastSuccess).toHaveBeenCalledWith('message.copy.success')
    mocks.ipcRequest.mockImplementation((route: string) =>
      route === 'file.get_clipboard_status'
        ? Promise.resolve({ ok: true, data: { ok: true } })
        : Promise.reject(new Error('copy failed'))
    )
    fireEvent.contextMenu(breadcrumbTitle('README.md'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('message.copy.failed'))
  })

  it('disables copying when the status reports an unavailable file', async () => {
    mocks.ipcRequest.mockResolvedValue({ ok: true, data: { ok: false, reason: 'missing' } })
    renderHarness({ previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'README.md' } })
    fireEvent.contextMenu(breadcrumbTitle('README.md'))
    const item = await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file_unavailable' })
    expect(item).toBeDisabled()
    fireEvent.click(item)
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('file.copy_to_clipboard', expect.anything())
  })

  it('keeps other copy actions when the status query fails', async () => {
    mocks.ipcRequest.mockRejectedValue(new Error('unavailable'))
    renderHarness({ previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'README.md' } })
    fireEvent.contextMenu(breadcrumbTitle('README.md'))
    expect(
      await screen.findByRole('menuitem', { name: 'agent.preview_pane.copy_menu.file_unavailable' })
    ).toBeDisabled()
    expect(screen.getByRole('menuitem', { name: 'agent.preview_pane.copy_menu.absolute_path' })).toBeInTheDocument()
  })

  it('opens with the copy actions right away while the open-target lookup hangs', async () => {
    mocks.preferenceValues['menu.presentation_mode'] = 'native'
    mocks.listOpenTargets.mockReturnValue(new Promise(() => {}))
    mocks.showNativePopupMenu.mockResolvedValue(null)

    renderHarness({
      previewFileSelection: { workspacePath: '/tmp/workspace', filePath: 'slow.md' }
    })
    fireEvent.contextMenu(breadcrumbTitle('slow.md'))

    await waitFor(() =>
      expect(mocks.showNativePopupMenu).toHaveBeenCalledWith(
        expect.objectContaining({
          location: 'webcontents.context',
          items: expect.arrayContaining([expect.objectContaining({ type: 'submenu', label: 'common.copy' })])
        }),
        expect.any(Object)
      )
    )
  })
})
