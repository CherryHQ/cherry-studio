import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { Profiler, useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { QuickPanelProvider, useQuickPanelSession } from '@renderer/components/QuickPanel'
import enUs from '@renderer/i18n/locales/en-us.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'

import { ComposerLayerActiveProvider } from '../ComposerContext'
import ComposerSurface from '../ComposerSurfaceRuntime'
import { ComposerToolMenu, ComposerToolRuntimeProvider, useComposerToolDispatch } from '../ComposerToolRuntime'
import { ComposerPanelSymbol } from '../quickPanel'
import { createComposerSkillCommandToken } from '../tokens'
import type { ComposerToolLauncher } from '../toolLauncher'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

const COMMANDS = [{ command: '/goal' }]

function ScreenshotShortcut() {
  const { getSnapshot } = useQuickPanelSession()
  return (
    <button type="button" onClick={() => getSnapshot().close('screenshot')}>
      Screenshot
    </button>
  )
}

interface FixtureOptions {
  showScreenshot?: boolean
  promptSuggestion?: string
  hasAgentCommands?: boolean
  skillCommand?: { command: string; description: string; skill: true }
  tools?: ({ label: string } & Pick<
    ComposerToolLauncher,
    'disabled' | 'submenu' | 'rootSearchLoading' | 'rootSearchItems'
  >)[]
  version?: number
}

function Composer({
  select,
  showScreenshot,
  promptSuggestion,
  tools = [{ label: 'Alpha' }, { label: 'Beta' }, { label: 'Gamma' }],
  version = 1,
  skillCommand,
  hasAgentCommands = true
}: FixtureOptions & { select: (label: string) => void }) {
  const [text, setText] = useState(skillCommand?.command ?? '')
  const [draftTokens] = useState(
    () =>
      skillCommand && [
        { ...createComposerSkillCommandToken(skillCommand.command, skillCommand.description), index: 0, textOffset: 0 }
      ]
  )
  return (
    <ComposerSurface
      text={text}
      draftTokens={draftTokens}
      onTextChange={setText}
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
      agentSlashCommands={skillCommand ? [skillCommand] : hasAgentCommands ? COMMANDS : undefined}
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

it('refreshes a restored native skill chip title when the command catalog changes language', async () => {
  const key = 'agent.skills.builtin.cherry-agent-management.description'
  const command = '/skill:cherry-agent-management'
  const select = vi.fn()
  const fixture = (description: string) =>
    createFixture(select, { skillCommand: { command, description, skill: true } })
  const view = render(fixture(enUs[key]))
  expect(await screen.findByTitle(enUs[key])).toHaveTextContent('cherry-agent-management')
  view.rerender(fixture(zhCn[key]))
  expect(await screen.findByTitle(zhCn[key])).toHaveTextContent('cherry-agent-management')
  expect(screen.queryByTitle(enUs[key])).not.toBeInTheDocument()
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
  await user.keyboard('{ArrowDown}'.repeat(targetIndex))
  expect(panel.getByRole('button', { current: true })).toHaveTextContent(`Tool ${targetIndex + 1}`)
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
