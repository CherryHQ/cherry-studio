import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TiptapEditorHTMLElement } from '@tiptap/core'
import { t } from 'i18next'
import { Profiler, useEffect, useLayoutEffect, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { QuickPanelProvider, useQuickPanelSession } from '@renderer/components/QuickPanel'
import { useCommandHandler } from '@renderer/hooks/command'
import type * as TabHooks from '@renderer/hooks/tab'

import { ComposerLayerActiveProvider } from '../ComposerContext'
import ComposerSurface, { type ComposerSurfaceActions, type ComposerSurfaceProps } from '../ComposerSurfaceRuntime'
import { ComposerToolMenu, ComposerToolRuntimeProvider, useComposerToolDispatch } from '../ComposerToolRuntime'
import { ComposerPanelSymbol } from '../quickPanel'
import type { ComposerDraftToken } from '../tokens'
import type { ComposerToolLauncher } from '../toolLauncher'
import { useMcpSkillLauncherVersion } from './useMcpSkillLauncherVersion'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useIsActiveTab: () => true
}))

const COMMANDS = [{ command: '/goal' }]
const MANAGED_FILE_KINDS = ['file'] as const
const noop = () => undefined

function ScreenshotShortcut() {
  const { getSnapshot } = useQuickPanelSession()
  return (
    <button type="button" onClick={() => getSnapshot().close('screenshot')}>
      Screenshot
    </button>
  )
}

interface FixtureOptions {
  draftTokens?: ComposerSurfaceProps['draftTokens']
  editingFollowup?: boolean
  showScreenshot?: boolean
  promptSuggestion?: string
  hasAgentCommands?: boolean
  onRootPanelOpen?: () => void
  commands?: typeof COMMANDS
  tools?: ({ label: string } & Pick<
    ComposerToolLauncher,
    'disabled' | 'submenu' | 'rootSearchLoading' | 'rootSearchItems'
  >)[]
  version?: number
  onCompositionChange?: (composing: boolean) => void
}

function Composer({
  select,
  draftTokens,
  editingFollowup,
  showScreenshot,
  promptSuggestion,
  commands = COMMANDS,
  tools = [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }],
  version = 1,
  hasAgentCommands = true,
  onRootPanelOpen,
  onCompositionChange
}: FixtureOptions & { select: (label: string) => void }) {
  const [text, setText] = useState('')
  return (
    <ComposerSurface
      text={text}
      onTextChange={setText}
      onCompositionChange={onCompositionChange}
      draftTokens={draftTokens}
      editingFollowup={editingFollowup}
      tokens={[]}
      managedTokenKinds={[]}
      onTokensChange={() => undefined}
      placeholder="Message"
      promptSuggestion={promptSuggestion}
      sendDisabled
      isLoading={false}
      onSendDraft={() => undefined}
      onPause={() => undefined}
      supportedExts={[]}
      setFiles={() => undefined}
      filesCount={0}
      isExpanded={false}
      onExpandedChange={() => undefined}
      quickPanelEnabled
      enableDragDrop={false}
      enableSpellCheck={false}
      fontSize={14}
      narrowMode={false}
      agentSlashCommands={hasAgentCommands ? commands : undefined}
      onRootPanelOpen={onRootPanelOpen}
      toolLaunchersVersion={version}
      getToolLaunchers={() =>
        tools.map((tool) => ({
          ...tool,
          id: tool.label,
          kind: 'command' as const,
          icon: 'icon',
          sources: ['root-panel'] as const
        }))
      }
      onToolLauncherSelect={(launcher) => select(launcher.id)}
      renderLeftControls={(_, unifiedPanelControl) => (
        <>
          {showScreenshot && <ScreenshotShortcut />}
          <div role="toolbar" aria-label="Tools">
            <ComposerToolMenu unifiedPanelControl={unifiedPanelControl} />
          </div>
        </>
      )}
    />
  )
}

const getPlusButton = () => within(screen.getByRole('toolbar', { name: 'Tools' })).getByRole('button')

async function waitForEditorFocus() {
  // TipTap returns focus to the editor on the next animation frame.
  await waitFor(() => expect(document.activeElement).toHaveAttribute('contenteditable', 'true'))
}

function focusEditor(container: HTMLElement) {
  const input = container.querySelector<HTMLElement>('[contenteditable=true]')!
  act(() => input.focus())
  return input
}

function mockViewportScroll() {
  // jsdom has no layout or scrolling. Let the real virtualizer decide which rows to render.
  const viewport = within(screen.getByTestId('quick-panel')).getByRole('region')
  vi.spyOn(viewport, 'scrollHeight', 'get').mockReturnValue(960)
  Object.defineProperty(viewport, 'scrollTo', {
    configurable: true,
    value: ({ top }: ScrollToOptions) => {
      viewport.scrollTop = top ?? 0
      fireEvent.scroll(viewport)
    }
  })
  return viewport
}

function createFixture(select: (label: string) => void, options?: FixtureOptions) {
  return (
    <QuickPanelProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <Composer select={select} {...options} />
      </ComposerToolRuntimeProvider>
    </QuickPanelProvider>
  )
}

it('protects an empty queued edit and allows New Conversation once a restored quote is removed', async () => {
  const create = vi.fn()
  const user = userEvent.setup()
  const draftTokens = [{ id: 'quote-1', kind: 'quote' as const, label: 'Quote', index: 0, textOffset: 0 }]
  function Chat({ editing }: { editing: boolean }) {
    useCommandHandler('topic.create', create)
    return createFixture(vi.fn(), { draftTokens, editingFollowup: editing })
  }
  const page = (editing: boolean) => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <Chat editing={editing} />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
  const { container, rerender } = render(page(false))
  const editor = focusEditor(container)
  await user.keyboard('{Control>}n{/Control}')
  expect(create).not.toHaveBeenCalled()

  rerender(page(true))
  await user.keyboard('{Control>}a{/Control}{Backspace}')
  expect(editor).toHaveFocus()
  await user.keyboard('{Control>}n{/Control}')
  expect(create).not.toHaveBeenCalled()

  rerender(page(false))
  await user.keyboard('{Control>}n{/Control}')
  expect(create).toHaveBeenCalledOnce()
})

async function searchBeta(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('/bet')
  const panel = screen.getByTestId('quick-panel')
  expect(await within(panel).findByText('Beta')).toBeVisible()
  return panel
}

beforeEach(() => {
  MockUsePreferenceUtils.resetMocks()
  vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined)
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const rect = new DOMRect(0, 0, 600, 20)
    return Object.assign(createRange(), {
      getBoundingClientRect: () => rect,
      getClientRects: () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
    })
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('shows usable rows on + before the first viewport resize and uses the current action after reopening', async () => {
  const user = userEvent.setup()
  const original = vi.fn()
  const current = vi.fn()
  const { rerender, container } = render(createFixture(original))
  const plus = getPlusButton()
  const panel = screen.getByTestId('quick-panel')
  await user.click(plus)
  expect(within(panel).getByText('Alpha')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(panel).toHaveAttribute('inert')
  rerender(createFixture(current, { tools: [{ label: 'Alpha' }, { label: 'Delta' }] }))
  const input = focusEditor(container)
  const onBlur = vi.fn()
  input.addEventListener('blur', onBlur)
  await user.click(plus)
  expect(onBlur).not.toHaveBeenCalled()
  expect(input).toHaveFocus()
  expect(within(panel).queryByText('Beta')).not.toBeInTheDocument()
  expect(within(panel).getByText('Delta')).toBeVisible()
  await user.keyboard('{ArrowDown}{Enter}')
  expect(current).toHaveBeenCalledWith('Delta')
  expect(original).not.toHaveBeenCalled()
})

function ComposerLayer({ active, customize }: { active: boolean; customize: () => void }) {
  const { toolsRegistry } = useComposerToolDispatch()
  useEffect(
    () =>
      toolsRegistry.registerLaunchers(
        'composer-toolbar-settings',
        [],
        [
          {
            id: 'composer:customize-toolbar',
            panelSymbol: ComposerPanelSymbol.Root,
            order: 10,
            label: 'Customize',
            ariaLabel: 'Customize',
            icon: 'settings',
            action: customize
          }
        ]
      ),
    [toolsRegistry, customize]
  )
  return (
    <ComposerLayerActiveProvider value={active}>
      <div hidden={!active}>
        <Composer select={vi.fn()} />
      </div>
    </ComposerLayerActiveProvider>
  )
}

it('routes the footer action to the active composer when a hidden layer updates', async () => {
  const user = userEvent.setup()
  const edit = vi.fn()
  const hidden = vi.fn()
  const layers = (background: () => void) => (
    <QuickPanelProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <ComposerLayer active={false} customize={background} />
      </ComposerToolRuntimeProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <ComposerLayer active customize={edit} />
      </ComposerToolRuntimeProvider>
    </QuickPanelProvider>
  )
  const { rerender } = render(layers(vi.fn()))
  await user.click(getPlusButton())
  rerender(layers(hidden))
  await user.click(screen.getByRole('button', { name: 'Customize' }))
  expect(edit).toHaveBeenCalledOnce()
  expect(hidden).not.toHaveBeenCalled()
})

it('hides the Tab suggestion as soon as the menu takes over the key', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const suggestion = 'Describe the issue'
  let hasOverlappingHints = false
  const checkHints = () => {
    const panel = screen.queryByTestId('quick-panel')
    if (panel && !panel.hasAttribute('inert') && screen.queryByText(suggestion)) hasOverlappingHints = true
  }

  render(
    <Profiler id="composer" onRender={checkHints}>
      {createFixture(select, { promptSuggestion: suggestion })}
    </Profiler>
  )
  expect(screen.getByText(suggestion)).toBeVisible()
  await user.click(getPlusButton())
  expect(screen.getByText('Alpha')).toBeVisible()
  expect(hasOverlappingHints).toBe(false)
  await waitForEditorFocus()
  await user.keyboard('{Tab}')
  expect(select).toHaveBeenCalledExactlyOnceWith('Alpha')
})

it('keeps keyboard focus but replaces a changed action with the same label while open', async () => {
  const user = userEvent.setup()
  const previous = vi.fn()
  const next = vi.fn()
  const { rerender } = render(createFixture(previous))
  await user.click(getPlusButton())
  await waitForEditorFocus()
  await user.keyboard('{ArrowDown}')
  rerender(createFixture(next, { version: 2 }))
  await user.keyboard('{Enter}')
  expect(next).toHaveBeenCalledExactlyOnceWith('Beta')
  expect(previous).not.toHaveBeenCalled()
})

it.each(['Enter', 'Tab'])('accepts the first late slash match with %s', async (key) => {
  const user = userEvent.setup()
  const select = vi.fn()
  const { container, rerender } = render(createFixture(select))
  const panel = within(screen.getByTestId('quick-panel'))
  await user.click(getPlusButton())
  await user.hover(panel.getByTestId('quick-panel-body'))
  await user.click(document.body)
  expect(screen.getByTestId('quick-panel')).toHaveAttribute('inert')
  focusEditor(container)
  await user.keyboard('/del')
  expect(panel.queryByRole('button', { current: true })).not.toBeInTheDocument()

  rerender(createFixture(select, { tools: [{ label: 'Alpha' }, { label: 'Delta' }], version: 2 }))
  expect(await panel.findByText('Delta')).toBeVisible()
  await user.keyboard(`{${key}}`)
  expect(select).toHaveBeenCalledExactlyOnceWith('Delta')
})

it('renders a full page as soon as a one-row slash result expands', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const { container, rerender } = render(createFixture(select, { tools: [{ label: 'Beta' }] }))
  focusEditor(container)
  const panel = await searchBeta(user)
  const tools = Array.from({ length: 7 }, (_, index) => ({ label: `Beta ${index + 1}` }))

  // No resize notification yet. The last measured viewport still fits just one result.
  rerender(createFixture(select, { tools, version: 2 }))
  expect(within(panel).getAllByText(/^Beta \d$/)).toHaveLength(7)
})

it('keeps mouse navigation when the open search results refresh', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const { container, rerender } = render(createFixture(select))
  focusEditor(container)
  const panel = within(await searchBeta(user))
  await user.hover(panel.getByTestId('quick-panel-body'))
  expect(panel.queryByRole('button', { current: true })).not.toBeInTheDocument()

  rerender(createFixture(select, { tools: [{ label: 'Alpha' }, { label: 'Better' }], version: 2 }))
  expect(await panel.findByText('Better')).toBeVisible()
  expect(panel.queryByRole('button', { current: true })).not.toBeInTheDocument()
  await user.click(panel.getByText('Better'))
  expect(select).toHaveBeenCalledExactlyOnceWith('Better')
})

it('reveals an offscreen submenu selection at the same index as its parent', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const targetIndex = 11
  const submenu = Array.from(
    { length: targetIndex + 3 },
    (_, index): ComposerToolLauncher => ({
      id: `option-${index}`,
      label: `Option ${index + 1}`,
      kind: 'command',
      sources: ['root-panel'],
      active: index === targetIndex,
      icon: null
    })
  )
  const tools = Array.from({ length: targetIndex + 5 }, (_, index) => ({
    label: `Tool ${index + 1}`,
    submenu: index === targetIndex ? submenu : undefined
  }))
  render(createFixture(select, { tools, hasAgentCommands: false }))
  await user.click(getPlusButton())
  const panel = within(screen.getByTestId('quick-panel'))
  const viewport = mockViewportScroll()

  await waitForEditorFocus()
  // Let the opening render settle (row current, key handler registered) before navigating.
  // Sending every ArrowDown in one burst can outrun that settle under CI load and drop keys.
  expect(await panel.findByRole('button', { current: true })).toHaveTextContent('Tool 1')
  for (let step = 1; step <= targetIndex; step++) {
    await user.keyboard('{ArrowDown}')
    expect(await panel.findByRole('button', { current: true })).toHaveTextContent(`Tool ${step + 1}`)
  }
  await user.keyboard('{Enter}')
  expect(panel.getByRole('button', { current: true })).toHaveTextContent(`Option ${targetIndex + 1}`)
  expect(viewport.scrollTop).toBeGreaterThan(0)
  await user.keyboard('{Enter}')
  expect(select).toHaveBeenCalledExactlyOnceWith(`option-${targetIndex}`)
})

it('reveals the selected slash result after new rows displace it and uses its updated action', async () => {
  const user = userEvent.setup()
  const previous = vi.fn()
  const next = vi.fn()
  const tools = [{ label: 'Alpha' }, { label: 'Alpine' }, { label: 'Alto' }]
  const { container, rerender } = render(createFixture(previous, { tools }))
  focusEditor(container)
  await user.keyboard('/al')
  const panel = within(screen.getByTestId('quick-panel'))
  expect(await panel.findByText('Alpine')).toBeVisible()
  await user.keyboard('{ArrowDown}')
  expect(panel.getByRole('button', { current: true })).toHaveTextContent('Alpine')
  const viewport = mockViewportScroll()
  const extraTools = Array.from({ length: 16 }, (_, i) => ({ label: `Almond ${i}` }))
  rerender(createFixture(next, { tools: [...extraTools, ...tools], version: 2 }))
  expect(await panel.findByRole('button', { current: true })).toHaveTextContent('Alpine')
  expect(viewport.scrollTop).toBeGreaterThan(0)
  await user.keyboard('{Enter}')
  expect(next).toHaveBeenCalledExactlyOnceWith('Alpine')
  expect(previous).not.toHaveBeenCalled()
})

it.each(['Enter', 'Tab'])(
  'uses the first enabled slash result when the selected action becomes disabled before %s',
  async (key) => {
    const user = userEvent.setup()
    const select = vi.fn()
    const tools = [{ label: 'Alpha' }, { label: 'Alpine' }]
    const { container, rerender } = render(createFixture(select, { tools }))
    focusEditor(container)
    await user.keyboard('/al')
    const panel = within(screen.getByTestId('quick-panel'))
    await user.keyboard('{ArrowDown}')
    expect(panel.getByRole('button', { current: true })).toHaveTextContent('Alpine')

    rerender(createFixture(select, { tools: [tools[0], { label: 'Alpine', disabled: true }], version: 2 }))
    expect(await panel.findByRole('button', { current: true })).toHaveTextContent('Alpha')
    await user.keyboard(`{${key}}`)
    expect(select).toHaveBeenCalledExactlyOnceWith('Alpha')
  }
)

it.each([
  { draft: '/bet', hasAgentCommands: false },
  { draft: 'x /b', hasAgentCommands: true },
  { draft: '、bet', hasAgentCommands: true }
])('keeps "$draft" when + takes over filtering and an item is selected', async ({ draft, hasAgentCommands }) => {
  // Let the editor reconcile the space before the next trigger in jsdom.
  const user = userEvent.setup({ delay: 20 })
  const select = vi.fn()
  const { container } = render(createFixture(select, { hasAgentCommands }))
  const input = focusEditor(container)
  const panel = within(screen.getByTestId('quick-panel'))
  await user.keyboard(draft)
  expect(input.textContent).toBe(draft)
  expect(await panel.findByText('Beta')).toBeVisible()
  expect(panel.queryByText('Alpha')).not.toBeInTheDocument()

  await user.click(getPlusButton())
  await user.keyboard('alp')
  expect(panel.getByRole('button', { current: true })).toHaveTextContent('Alpha')
  await user.keyboard('{Enter}')
  expect(select).toHaveBeenCalledExactlyOnceWith('Alpha')
  expect(input.textContent).toBe(draft)
})

function QuickPanelVisibilityRecorder({ onVisible }: { onVisible: (symbol: string | undefined) => void }) {
  const { isVisible, symbol } = useQuickPanelSession()
  useLayoutEffect(() => {
    if (isVisible) onVisible(symbol)
  }, [isVisible, onVisible, symbol])
  return null
}

function ComposerWithMcpSkills({
  hasAgentCommands = true,
  onRootPanelOpen
}: {
  hasAgentCommands?: boolean
  onRootPanelOpen?: () => void
}) {
  const version = useMcpSkillLauncherVersion()
  return (
    <Composer
      select={vi.fn()}
      version={version}
      hasAgentCommands={hasAgentCommands}
      onRootPanelOpen={onRootPanelOpen}
    />
  )
}

function moveToDraftStart(input: TiptapEditorHTMLElement) {
  // ProseMirror can undo a DOM-only selection change immediately after focus.
  act(() => {
    input.editor!.commands.setTextSelection(1)
  })
}

async function flushAnimationFrame() {
  await act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())))
}

it.each([
  {
    label: 'leading "/" before draft in agent composer',
    hasAgentCommands: true,
    trigger: '/',
    setup: 'draft' as const,
    expectedBeforeSpace: '/draft',
    expectedAfterSpace: '/ draft'
  },
  {
    label: 'leading "/z" before draft in agent composer',
    hasAgentCommands: true,
    trigger: '/z',
    setup: 'draft' as const,
    expectedBeforeSpace: '/zdraft',
    expectedAfterSpace: '/z draft'
  },
  {
    label: 'ideographic comma before draft in agent composer',
    hasAgentCommands: true,
    trigger: '、',
    setup: 'draft' as const,
    expectedBeforeSpace: '、draft',
    expectedAfterSpace: '、 draft'
  },
  {
    label: 'inline slash before draft in agent composer',
    hasAgentCommands: true,
    trigger: '/',
    setup: 'inline' as const,
    expectedBeforeSpace: 'hello /draft',
    expectedAfterSpace: 'hello / draft'
  },
  {
    label: 'second-line slash before draft in agent composer',
    hasAgentCommands: true,
    trigger: '/',
    setup: 'second-line' as const,
    expectedBeforeSpace: 'line1\n/draft',
    expectedAfterSpace: 'line1\n/ draft'
  },
  {
    label: 'leading slash before draft in chat composer',
    hasAgentCommands: false,
    trigger: '/',
    setup: 'draft' as const,
    expectedBeforeSpace: '/draft',
    expectedAfterSpace: '/ draft'
  }
])(
  'keeps $label closed without skill refreshes or panel flashes',
  async ({ hasAgentCommands, trigger, setup, expectedBeforeSpace, expectedAfterSpace }) => {
    const user = userEvent.setup({ delay: 20 })
    const onRootPanelOpen = vi.fn()
    const onVisible = vi.fn()
    const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'mcp.server.list_skills') return { ok: true, data: [] }
      if (route === 'mcp.request.cancel') return { ok: true, data: undefined }
      throw new Error(`Unexpected route: ${route}`)
    })
    const { container } = render(
      <QuickPanelProvider>
        <QuickPanelVisibilityRecorder onVisible={onVisible} />
        <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
          <ComposerWithMcpSkills hasAgentCommands={hasAgentCommands} onRootPanelOpen={onRootPanelOpen} />
        </ComposerToolRuntimeProvider>
      </QuickPanelProvider>
    )
    const input: TiptapEditorHTMLElement = focusEditor(container)
    await user.click(getPlusButton())
    await waitFor(() => expect(request).toHaveBeenCalledWith('mcp.server.list_skills', expect.anything()))
    await user.keyboard('{Escape}')
    await waitForEditorFocus()
    request.mockClear()
    onRootPanelOpen.mockClear()
    onVisible.mockClear()

    if (setup === 'draft') {
      await user.keyboard('draft')
      moveToDraftStart(input)
    } else if (setup === 'inline') {
      await user.keyboard('hello draft')
      act(() => {
        input.editor!.commands.setTextSelection(7)
      })
      expect(input.editor!.state.doc.textBetween(0, input.editor!.state.selection.from, '\n')).toBe('hello ')
    } else {
      act(() => {
        input.editor!.commands.setContent([
          { type: 'paragraph', content: [{ type: 'text', text: 'line1' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'draft' }] }
        ])
        input.editor!.commands.setTextSelection(8)
      })
      expect(input.editor!.state.doc.textBetween(0, input.editor!.state.selection.from, '\n')).toBe('line1\n')
    }

    await user.keyboard(trigger)
    expect(input.editor!.state.doc.textBetween(0, input.editor!.state.doc.content.size, '\n')).toBe(expectedBeforeSpace)
    // Flush the panel's scheduled updates before the next keystroke can end the query.
    await flushAnimationFrame()
    expect(screen.getByTestId('quick-panel')).toHaveAttribute('inert')
    expect(onVisible).not.toHaveBeenCalled()
    await user.keyboard(' ')
    expect(input.editor!.state.doc.textBetween(0, input.editor!.state.doc.content.size, '\n')).toBe(expectedAfterSpace)
    expect(request).not.toHaveBeenCalledWith('mcp.server.list_skills', expect.anything())
    expect(request).not.toHaveBeenCalledWith('mcp.request.cancel', expect.anything())
    expect(onRootPanelOpen).not.toHaveBeenCalled()
  }
)

it('opens valid root triggers and invokes onRootPanelOpen without reopening on double slash', async () => {
  const user = userEvent.setup({ delay: 20 })
  const onRootPanelOpen = vi.fn()
  const { container, unmount } = render(createFixture(vi.fn(), { onRootPanelOpen }))
  focusEditor(container)
  const panel = screen.getByTestId('quick-panel')

  await user.keyboard('/')
  expect(await within(panel).findByText('Alpha')).toBeVisible()
  expect(onRootPanelOpen).toHaveBeenCalledTimes(1)

  await user.keyboard('/')
  await waitFor(() => expect(panel).toHaveAttribute('inert'))
  expect(onRootPanelOpen).toHaveBeenCalledTimes(1)
  unmount()

  onRootPanelOpen.mockClear()
  const spaced = render(createFixture(vi.fn(), { onRootPanelOpen }))
  const spacedInput: TiptapEditorHTMLElement = focusEditor(spaced.container)
  await user.keyboard(' draft')
  moveToDraftStart(spacedInput)
  await user.keyboard('/')
  expect(await within(screen.getByTestId('quick-panel')).findByText('Alpha')).toBeVisible()
  expect(onRootPanelOpen).toHaveBeenCalledTimes(1)
  spaced.unmount()

  onRootPanelOpen.mockClear()
  const multiline = render(createFixture(vi.fn(), { onRootPanelOpen }))
  const multilineInput: TiptapEditorHTMLElement = focusEditor(multiline.container)
  act(() => {
    multilineInput.editor!.commands.setContent([
      { type: 'paragraph', content: [{ type: 'text', text: 'line1' }] },
      { type: 'paragraph' }
    ])
    multilineInput.editor!.commands.setTextSelection(8)
  })
  expect(multilineInput.editor!.state.doc.textBetween(0, multilineInput.editor!.state.selection.from, '\n')).toBe(
    'line1\n'
  )
  await user.keyboard('/')
  expect(await within(screen.getByTestId('quick-panel')).findByText('Alpha')).toBeVisible()
  expect(onRootPanelOpen).toHaveBeenCalledTimes(1)
})

it.each(['/', '/gz'])('closes the /goal completion when editing /g to %s before existing text', async (prefix) => {
  const user = userEvent.setup({ delay: 20 })
  const { container } = render(createFixture(vi.fn()))
  const input: TiptapEditorHTMLElement = focusEditor(container)
  await user.keyboard('draft')
  moveToDraftStart(input)
  await user.keyboard('/g')
  const panel = screen.getByTestId('quick-panel')
  expect(await within(panel).findByText('goal')).toBeVisible()

  if (prefix === '/') {
    // jsdom does not apply a native Backspace inside a text node. Delete the g through Tiptap.
    await act(async () => {
      input.editor!.commands.deleteRange({ from: 2, to: 3 })
    })
  } else {
    await user.keyboard('z')
  }
  expect(input.textContent).toBe(`${prefix}draft`)
  await waitFor(() => expect(panel).toHaveAttribute('inert'))
  await user.keyboard(' ')
  expect(input.textContent).toBe(`${prefix} draft`)
})

it('completes a late slash command before existing text', async () => {
  const user = userEvent.setup({ delay: 20 })
  const select = vi.fn()
  const { container, rerender } = render(createFixture(select, { commands: [] }))
  const input = focusEditor(container)
  await user.keyboard('draft')
  moveToDraftStart(input)
  await user.keyboard('/g')
  expect(input.textContent).toBe('/gdraft')
  expect(screen.getByTestId('quick-panel')).toHaveAttribute('inert')

  rerender(createFixture(select))
  expect(await within(screen.getByTestId('quick-panel')).findByText('goal')).toBeVisible()
  await user.keyboard('{Tab}')
  expect(input.textContent).toBe('/goal')
})

it('does not revive the old slash query after replacing it with + and closing the panel', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const { container, rerender } = render(createFixture(select))
  const input = focusEditor(container)
  const panel = await searchBeta(user)
  await user.click(getPlusButton())
  expect(within(panel).getByText('Alpha')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(panel).toHaveAttribute('inert')
  rerender(createFixture(select, { tools: [{ label: 'Alpha' }, { label: 'Better' }], version: 2 }))
  expect(panel).toHaveAttribute('inert')
  expect(input).toHaveTextContent('/bet')
})

it.each(['Escape', 'Screenshot'])(
  'keeps slash search closed after %s when the launcher catalog refreshes',
  async (dismiss) => {
    const user = userEvent.setup()
    const select = vi.fn()
    const { container, rerender } = render(createFixture(select, { showScreenshot: true }))
    const input = focusEditor(container)
    const panel = await searchBeta(user)
    if (dismiss === 'Escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: 'Screenshot' }))
    expect(panel).toHaveAttribute('inert')
    rerender(
      createFixture(select, { showScreenshot: true, tools: [{ label: 'Alpha' }, { label: 'Better' }], version: 2 })
    )
    expect(panel).toHaveAttribute('inert')
    expect(input).toHaveTextContent('/bet')
    await user.click(getPlusButton())
    expect(within(panel).getByText('Alpha')).toBeVisible()
    expect(within(panel).getByText('Better')).toBeVisible()
    expect(select).not.toHaveBeenCalled()
  }
)

it('filters the current slash query, selects with Enter and clears the query on reopening', async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  const { container } = render(createFixture(select))
  focusEditor(container)
  const panel = await searchBeta(user)
  expect(within(panel).queryByText('Alpha')).not.toBeInTheDocument()
  await user.keyboard('{Enter}')
  expect(select).toHaveBeenCalledWith('Beta')
  expect(panel).toHaveAttribute('inert')
  await user.click(getPlusButton())
  expect(within(panel).getByText('Alpha')).toBeVisible()
})

it('keeps the + query and editor focus while a reopened MCP directory resolves', async () => {
  const user = userEvent.setup()
  const action = vi.fn()
  const fixture = (version: number, pending: boolean) =>
    createFixture(vi.fn(), {
      version,
      tools: [
        {
          label: 'MCP Prompts',
          rootSearchLoading: pending,
          rootSearchItems: pending ? [] : [{ id: 'prompt', label: 'ZephyrUniqueMCV', icon: 'icon', action }]
        }
      ]
    })
  const { container, rerender } = render(fixture(1, false))
  const input = focusEditor(container)
  const panel = within(screen.getByTestId('quick-panel'))
  await user.click(getPlusButton())
  await user.keyboard('Zephyr')
  expect(await panel.findByText('ZephyrUniqueMCV')).toBeVisible()
  await user.keyboard('{Escape}')
  for (const [index, query] of ['ZephyrNotExist', 'Zephyr'].entries()) {
    rerender(fixture(index * 2 + 2, true))
    await user.click(getPlusButton())
    expect(panel.getByText('MCP Prompts')).toBeVisible()
    await user.keyboard(query)
    expect(panel.getByRole('status')).toHaveTextContent(t('common.loading'))
    expect(panel.queryByText(t('settings.quickPanel.noResult'))).toBeNull()
    expect(input).toHaveFocus()
    rerender(fixture(index * 2 + 3, false))
    if (query === 'ZephyrNotExist') {
      expect(await panel.findByText(t('settings.quickPanel.noResult'))).toBeVisible()
      await user.keyboard('{Escape}')
    } else {
      expect(await panel.findByText('ZephyrUniqueMCV')).toBeVisible()
      expect(input).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(action).toHaveBeenCalledOnce()
    }
  }
})

it('releases active composition state when unmounting mid-composition', () => {
  const onCompositionChange = vi.fn()
  const { container, unmount } = render(createFixture(vi.fn(), { onCompositionChange }))
  const input = focusEditor(container)
  fireEvent.compositionStart(input)
  expect(onCompositionChange).toHaveBeenCalledWith(true)

  unmount()
  expect(onCompositionChange).toHaveBeenLastCalledWith(false)
})

it('removes trailing separator spaces when deleting managed file tokens via button or prop sync', async () => {
  const fileOne: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'a.txt' }
  const fileTwo: ComposerDraftToken = { id: 'file:2', kind: 'file', label: 'b.txt' }
  let actions: ComposerSurfaceActions | undefined
  let latestText = ''
  function Harness({ initialTokens }: { initialTokens: readonly ComposerDraftToken[] }) {
    const [text, setText] = useState('')
    const [tokens, setTokens] = useState<readonly ComposerDraftToken[]>(initialTokens)
    latestText = text
    return (
      <QuickPanelProvider>
        <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
          <ComposerSurface
            text={text}
            onTextChange={setText}
            tokens={tokens}
            managedTokenKinds={['file']}
            onTokensChange={(next) =>
              setTokens((prev) => prev.filter((token) => next.some((item) => item.id === token.id)))
            }
            onActionsChange={(next) => (actions = next)}
            placeholder="Message"
            sendDisabled
            isLoading={false}
            onSendDraft={() => undefined}
            onPause={() => undefined}
            supportedExts={[]}
            setFiles={() => undefined}
            filesCount={tokens.length}
            isExpanded={false}
            onExpandedChange={() => undefined}
            quickPanelEnabled={false}
            enableDragDrop={false}
            enableSpellCheck={false}
            fontSize={14}
            narrowMode={false}
          />
          <button type="button" onClick={() => setTokens([])}>
            clear-tokens
          </button>
        </ComposerToolRuntimeProvider>
      </QuickPanelProvider>
    )
  }

  const single = render(<Harness initialTokens={[fileOne]} />)
  await waitFor(() => expect(single.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
  fireEvent.click(single.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
  await waitFor(() => expect(actions?.getDraft()).toEqual({ text: '', tokens: [] }))
  expect(latestText).toBe('')
  single.unmount()

  const pair = render(<Harness initialTokens={[fileOne, fileTwo]} />)
  await waitFor(() => expect(pair.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2))
  fireEvent.click(pair.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
  await waitFor(() => expect(pair.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(1))
  fireEvent.click(pair.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
  await waitFor(() => expect(actions?.getDraft()).toEqual({ text: '', tokens: [] }))
  expect(latestText).toBe('')
  pair.unmount()

  const synced = render(<Harness initialTokens={[fileOne]} />)
  await waitFor(() => expect(synced.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: 'clear-tokens' }))
  await waitFor(() => expect(actions?.getDraft()).toEqual({ text: '', tokens: [] }))
  expect(latestText).toBe('')
})

it('keeps newer keystrokes and attachments in place when the parent re-renders with an earlier text', async () => {
  const user = userEvent.setup({ delay: 20 })
  const file: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'a.txt' }
  const reported: string[] = []
  let actions: ComposerSurfaceActions | undefined

  const composer = (text: string, tokens: readonly ComposerDraftToken[]) => (
    <QuickPanelProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <ComposerSurface
          text={text}
          onTextChange={(next) => reported.push(next)}
          tokens={tokens}
          managedTokenKinds={MANAGED_FILE_KINDS}
          onTokensChange={noop}
          onActionsChange={(next) => (actions = next)}
          placeholder="Message"
          sendDisabled
          isLoading={false}
          onSendDraft={noop}
          onPause={noop}
          supportedExts={[]}
          setFiles={noop}
          filesCount={tokens.length}
          isExpanded={false}
          onExpandedChange={noop}
          quickPanelEnabled={false}
          enableDragDrop={false}
          enableSpellCheck={false}
          fontSize={14}
          narrowMode={false}
        />
      </ComposerToolRuntimeProvider>
    </QuickPanelProvider>
  )

  const view = render(composer('', [file]))
  await waitFor(() => expect(view.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
  const attached = actions!.getDraft()
  view.rerender(composer(attached.text, [file]))
  reported.length = 0

  act(() => actions?.focus('end'))
  await waitForEditorFocus()
  await user.keyboard('we')
  await waitFor(() => expect(reported).toEqual([`${attached.text}w`, `${attached.text}we`]))
  const typed = actions!.getDraft()

  // A busy parent renders the first keystroke only after the second one was typed.
  view.rerender(composer(reported[0], [file]))
  expect(actions?.getDraft()).toEqual(typed)
  // An attachment update can arrive while the text is still behind.
  view.rerender(composer(reported[0], [{ ...file }]))
  expect(actions?.getDraft()).toEqual(typed)
  view.rerender(composer(reported[1], [file]))
  expect(actions?.getDraft()).toEqual(typed)

  // Text the editor never reported still replaces the content.
  view.rerender(composer('From outside', []))
  expect(actions?.getDraft()).toEqual({ text: 'From outside', tokens: [] })
})

it('preserves word boundaries on single and batch removal of managed file tokens beside a filled prompt variable', async () => {
  const user = userEvent.setup({ delay: 20 })
  const fileOne: ComposerDraftToken = { id: 'file:1', kind: 'file', label: 'a.txt' }
  const fileTwo: ComposerDraftToken = { id: 'file:2', kind: 'file', label: 'b.txt' }

  const renderHarness = (initialText: string, initialTokens: readonly ComposerDraftToken[] = []) => {
    let actions: ComposerSurfaceActions | undefined
    let latestText = ''
    let setManagedTokens: ((next: readonly ComposerDraftToken[]) => void) | undefined

    function Harness() {
      const [text, setText] = useState(initialText)
      const [tokens, setTokens] = useState<readonly ComposerDraftToken[]>(initialTokens)
      latestText = text
      setManagedTokens = setTokens
      return (
        <QuickPanelProvider>
          <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
            <ComposerSurface
              text={text}
              onTextChange={setText}
              tokens={tokens}
              managedTokenKinds={['file']}
              onTokensChange={(next) =>
                setTokens((prev) => prev.filter((token) => next.some((item) => item.id === token.id)))
              }
              onActionsChange={(next) => (actions = next)}
              placeholder="Message"
              sendDisabled
              isLoading={false}
              onSendDraft={() => undefined}
              onPause={() => undefined}
              supportedExts={[]}
              setFiles={() => undefined}
              filesCount={tokens.length}
              isExpanded={false}
              onExpandedChange={() => undefined}
              quickPanelEnabled={false}
              enableDragDrop={false}
              enableSpellCheck={false}
              fontSize={14}
              narrowMode={false}
            />
            <button type="button" onClick={() => setTokens([])}>
              clear-tokens
            </button>
          </ComposerToolRuntimeProvider>
        </QuickPanelProvider>
      )
    }

    const view = render(<Harness />)
    return {
      view,
      getActions: () => actions,
      getLatestText: () => latestText,
      setManagedTokens: (next: readonly ComposerDraftToken[]) => setManagedTokens?.(next)
    }
  }

  const fillCity = async () => {
    fireEvent.mouseDown(screen.getByText('city'))
    const input = await screen.findByLabelText<HTMLTextAreaElement>('${city}')
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.change(input, { target: { value: 'Paris' } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  const single = renderHarness('${city}')
  await waitFor(() => expect(screen.getByText('city')).toBeInTheDocument())
  await fillCity()
  await waitFor(() => expect(single.getActions()?.getDraft().text).toBe('Paris'))
  act(() => {
    single.setManagedTokens([fileOne])
  })
  await waitFor(() => expect(single.view.container.querySelector('[data-composer-token-remove]')).toBeInTheDocument())
  act(() => {
    single.getActions()?.focus('end')
  })
  await waitForEditorFocus()
  await user.keyboard('weather')
  await waitFor(() => expect(single.getActions()?.getDraft().text).toBe('Paris weather'))

  fireEvent.click(single.view.container.querySelector('[data-composer-token-remove]') as HTMLButtonElement)
  await waitFor(() =>
    expect(
      single
        .getActions()
        ?.getDraft()
        .tokens.some((token) => token.id === fileOne.id)
    ).toBe(false)
  )
  expect(single.getActions()?.getDraft().text).toBe('Paris weather')
  expect(single.getLatestText()).toBe('Paris weather')
  expect(
    single
      .getActions()
      ?.getDraft()
      .tokens.map((token) => token.kind)
  ).toEqual(['promptVariable'])
  single.view.unmount()

  const batchWithWord = renderHarness('${city}')
  await waitFor(() => expect(screen.getByText('city')).toBeInTheDocument())
  await fillCity()
  await waitFor(() => expect(batchWithWord.getActions()?.getDraft().text).toBe('Paris'))
  act(() => {
    batchWithWord.setManagedTokens([fileOne, fileTwo])
  })
  await waitFor(() =>
    expect(batchWithWord.view.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2)
  )
  act(() => {
    batchWithWord.getActions()?.focus('end')
  })
  await waitForEditorFocus()
  await user.keyboard('weather')
  await waitFor(() => expect(batchWithWord.getActions()?.getDraft().text).toBe('Paris  weather'))

  fireEvent.click(screen.getByRole('button', { name: 'clear-tokens' }))
  await waitFor(() =>
    expect(
      batchWithWord
        .getActions()
        ?.getDraft()
        .tokens.some((token) => token.kind === 'file')
    ).toBe(false)
  )
  expect(batchWithWord.getActions()?.getDraft().text).toBe('Paris weather')
  expect(batchWithWord.getLatestText()).toBe('Paris weather')
  expect(
    batchWithWord
      .getActions()
      ?.getDraft()
      .tokens.map((token) => token.kind)
  ).toEqual(['promptVariable'])
  batchWithWord.view.unmount()

  const batchFilesOnly = renderHarness('', [fileOne, fileTwo])
  await waitFor(() =>
    expect(batchFilesOnly.view.container.querySelectorAll('[data-composer-token-remove]')).toHaveLength(2)
  )
  fireEvent.click(screen.getByRole('button', { name: 'clear-tokens' }))
  await waitFor(() => expect(batchFilesOnly.getActions()?.getDraft()).toEqual({ text: '', tokens: [] }))
  expect(batchFilesOnly.getLatestText()).toBe('')
  batchFilesOnly.view.unmount()
})

it('constrains the composer editor grid tracks so long tokens wrap or truncate within the input width', async () => {
  const { container } = render(
    <QuickPanelProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        <ComposerSurface
          text=""
          onTextChange={vi.fn()}
          tokens={[]}
          managedTokenKinds={[]}
          onTokensChange={vi.fn()}
          placeholder="Ask"
          sendDisabled={false}
          isLoading={false}
          onSendDraft={vi.fn()}
          onPause={vi.fn()}
          supportedExts={[]}
          setFiles={vi.fn()}
          filesCount={0}
          isExpanded={false}
          onExpandedChange={vi.fn()}
          quickPanelEnabled={false}
          enableDragDrop={false}
          enableSpellCheck={false}
          fontSize={14}
          narrowMode={false}
        />
      </ComposerToolRuntimeProvider>
    </QuickPanelProvider>
  )

  const editor = await waitFor(() => {
    const el = container.querySelector('.composer-tiptap')
    expect(el).toBeInTheDocument()
    return el as HTMLElement
  })

  // Regression: grid wrappers without `grid-cols-[minmax(0,1fr)]` and `min-w-0` let wide inline
  // tokens expand `.composer-tiptap` past the ScrollArea viewport instead of wrapping/truncating.
  const editorWrapper = editor.parentElement as HTMLElement
  const scrollContent = editorWrapper.parentElement as HTMLElement
  expect(editor).toHaveClass('min-w-0')
  expect(editorWrapper).toHaveClass('min-w-0', 'grid-cols-[minmax(0,1fr)]')
  expect(scrollContent).toHaveClass('min-w-0', 'grid-cols-[minmax(0,1fr)]')
})
