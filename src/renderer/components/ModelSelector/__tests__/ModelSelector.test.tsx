import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode, Ref } from 'react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ModelTags from '@renderer/components/tags/Model'
import { CommandRuntimeContext, type CommandHandler } from '@renderer/hooks/command'
import { toast } from '@renderer/services/toast'
import type * as ModelUtils from '@renderer/utils/model'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { SelectorShellBottomAction, SelectorShellProps } from '../../SelectorShell'
import { MODEL_SELECTOR_TAGS } from '../filters'
import { ModelSelector } from '../ModelSelector'
import type { FlatListItem, ModelSelectorModelItem, UseModelSelectorDataResult } from '../types'
import type * as ModelSelectorData from '../useModelSelectorData'

const mocks = vi.hoisted(() => ({
  bottomActions: [] as SelectorShellBottomAction[],
  loggerError: vi.fn(),
  openSettingsTab: vi.fn(),
  shellEvents: [] as string[],
  scrollToIndex: vi.fn(),
  virtualize: false,
  useModelSelectorData: vi.fn(),
  displayTags: [] as string[]
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: mocks.loggerError,
      warn: vi.fn()
    })
  }
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: mocks.openSettingsTab
}))

vi.mock('@renderer/utils/platform', () => ({
  platform: undefined,
  isMac: false,
  isWin: false,
  isLinux: false,
  isDev: false,
  isProd: false
}))

vi.mock('@cherrystudio/ui/icons', () => ({
  getProviderIconAssetMetrics: () => ({ canvasScale: 1, kind: 'glyph' }),
  resolveProviderIconRef: () => undefined,
  useIcon: () => undefined
}))

vi.mock('@renderer/utils/model', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelUtils>()),
  getModelLogoRef: () => undefined
}))

vi.mock('@renderer/components/tags/Model', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelTags>()),
  getModelDisplayTags: () => mocks.displayTags,
  ModelTag: ({ tag }: { tag: string }) => <span data-testid={`model-tag-${tag}`} />
}))

vi.mock('@renderer/components/VirtualList', async () => {
  const React = await import('react')

  return {
    DynamicVirtualList: ({
      ref,
      list,
      children,
      keepMountedIndexes = [],
      onScroll
    }: {
      ref?: Ref<{ scrollToIndex: typeof mocks.scrollToIndex }>
      list: FlatListItem[]
      children: (item: FlatListItem, index: number) => ReactNode
      keepMountedIndexes?: readonly number[]
      onScroll?: () => void
    }) => {
      React.useImperativeHandle(
        ref,
        () => ({
          scrollToIndex: mocks.scrollToIndex
        }),
        []
      )

      const renderedIndexes = mocks.virtualize
        ? new Set([...Array.from({ length: Math.min(6, list.length) }, (_, index) => index), ...keepMountedIndexes])
        : new Set(list.map((_, index) => index))

      return (
        <div data-testid="model-selector-virtual-list" onScroll={onScroll}>
          {list.map((item, index) =>
            renderedIndexes.has(index) ? <React.Fragment key={item.key}>{children(item, index)}</React.Fragment> : null
          )}
        </div>
      )
    }
  }
})

vi.mock('@renderer/components/SelectorShell', () => ({
  SelectorShell: ({
    trigger,
    open,
    onOpenChange,
    search,
    searchEnd,
    headerEnd,
    filterContent,
    multiSelect,
    sideContent,
    bottomAction,
    children,
    'data-testid': dataTestId
  }: SelectorShellProps) => {
    useEffect(() => {
      mocks.shellEvents.push('mount')
      return () => {
        mocks.shellEvents.push('unmount')
      }
    }, [])

    const actions = Array.isArray(bottomAction) ? bottomAction : bottomAction ? [bottomAction] : []
    mocks.bottomActions = actions
    const content = typeof children === 'function' ? children({ availableListHeight: undefined }) : children
    const resolvedSideContent = typeof sideContent === 'function' ? sideContent({ contentElement: null }) : sideContent

    return (
      <>
        {trigger}
        {open ? (
          <div data-testid={dataTestId}>
            {search ? (
              <div>
                <input
                  ref={search.inputRef}
                  aria-label={search.placeholder}
                  aria-activedescendant={search.activeDescendant}
                  aria-controls={search.ariaControls}
                  value={search.value}
                  data-testid={search.dataTestId}
                  onChange={(event) => search.onChange(event.target.value)}
                  onKeyDown={search.onKeyDown}
                />
                {searchEnd}
                {headerEnd}
              </div>
            ) : null}
            {filterContent}
            {multiSelect ? (
              <button
                type="button"
                role="switch"
                aria-label={multiSelect.ariaLabel ?? String(multiSelect.label)}
                aria-checked={multiSelect.checked}
                onClick={() => multiSelect.onCheckedChange(!multiSelect.checked)}
              />
            ) : null}
            {content}
            {resolvedSideContent}
            {actions.map((action) => (
              <button type="button" key={String(action.label)} disabled={action.disabled} onClick={action.onClick}>
                {action.label}
              </button>
            ))}
            <button type="button" aria-label="close selector" onClick={() => onOpenChange(false)} />
          </div>
        ) : null}
      </>
    )
  }
}))

vi.mock('../useModelSelectorData', () => ({
  useModelSelectorData: (...args: unknown[]) => mocks.useModelSelectorData(...args)
}))

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  apiKeys: [],
  authType: 'api-key',
  reportsActualCost: false,
  settings: {},
  isEnabled: true
}

function makeModel(modelId: UniqueModelId): Model {
  return {
    id: modelId,
    providerId: provider.id,
    name: modelId.split('::')[1],
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
}

function makeModelItem(modelId: UniqueModelId, overrides: Partial<ModelSelectorModelItem> = {}) {
  const model = makeModel(modelId)

  return {
    key: modelId,
    type: 'model' as const,
    groupKind: 'provider' as const,
    model,
    provider,
    modelId,
    modelIdentifier: model.name,
    isPinned: false,
    showIdentifier: false,
    ...overrides
  }
}

function makeData(overrides: Partial<UseModelSelectorDataResult> = {}): UseModelSelectorDataResult {
  const firstItem = makeModelItem('openai::gpt-4')
  const secondItem = makeModelItem('openai::gpt-3.5')
  const listItems: FlatListItem[] = [
    {
      key: 'provider-openai',
      type: 'group',

      groupKind: 'provider',
      provider,
      canNavigateToSettings: true
    },
    firstItem,
    secondItem
  ]

  const data = {
    availableTags: [],
    getModelPresentation: () => ({ tags: [] }),
    isLoading: false,
    isPinActionDisabled: false,
    listItems,
    modelItems: [firstItem, secondItem],
    pinnedIds: [],
    refetchModels: vi.fn(),
    refetchPinnedModels: vi.fn(),
    refetchProviders: vi.fn(),
    resetTags: vi.fn(),
    resolvedSelectedModelIds: [],
    selectableModelsById: new Map([
      [firstItem.modelId, firstItem.model],
      [secondItem.modelId, secondItem.model]
    ]),
    selectedTags: [],
    sortedProviders: [provider],
    tagSelection: {} as UseModelSelectorDataResult['tagSelection'],
    togglePin: vi.fn(async () => undefined),
    toggleTag: vi.fn(),
    visibleSelectedModelIdSet: new Set<UniqueModelId>(),
    ...overrides
  }
  return { ...data, navigableItems: overrides.navigableItems ?? data.listItems.filter((item) => item.type !== 'group') }
}

describe('ModelSelector', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.bottomActions = []
    mocks.shellEvents = []
    mocks.virtualize = false
    mocks.useModelSelectorData.mockReturnValue(makeData())
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 1
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('activates action rows without changing selection or showing pin/checkbox controls', async () => {
    const onAction = vi.fn()
    const onSelect = vi.fn()
    const action = {
      key: 'upgrade',
      type: 'action' as const,
      providerId: 'openai',
      label: 'Upgrade',
      identifier: 'upgrade',
      searchId: 'upgrade',
      tags: [],
      onAction
    }
    mocks.useModelSelectorData.mockReturnValue(makeData({ listItems: [action], modelItems: [] }))
    const user = userEvent.setup()
    render(
      <ModelSelector
        multiple
        open
        multiSelectMode
        value={[]}
        onSelect={onSelect}
        trigger={<button type="button">Open</button>}
      />
    )
    await user.click(screen.getByRole('option', { name: 'Upgrade' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'models.action.pin' })).not.toBeInTheDocument()
    await user.keyboard('{Enter}')
    expect(onAction).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('selects a model and closes the selector in single-select mode', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()
    render(
      <ModelSelector
        open
        multiple={false}
        trigger={<button type="button">open</button>}
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />
    )

    await user.click(screen.getAllByRole('option')[0])

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::gpt-4' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('describes and disables models the availability data marks unavailable', async () => {
    const user = userEvent.setup()
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        getModelPresentation: (model) => ({
          tags: [],
          description: model.name === 'gpt-4' ? 'Available description' : 'Disabled description',
          disabled: model.name === 'gpt-3.5'
        })
      })
    )

    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    const searchInput = screen.getByRole('textbox', { name: 'models.search.placeholder' })
    const listbox = screen.getByRole('listbox')
    const [firstOption, secondOption] = screen.getAllByRole('option')

    await waitFor(() => expect(searchInput).toHaveAttribute('aria-activedescendant', firstOption.id))
    expect(searchInput).toHaveAttribute('aria-controls', listbox.id)
    expect(firstOption).toHaveAccessibleDescription('Available description')

    await user.keyboard('{ArrowDown}')

    await waitFor(() => expect(searchInput).toHaveAttribute('aria-activedescendant', secondOption.id))
    expect(secondOption).toHaveAttribute('aria-disabled', 'true')
    expect(secondOption).toHaveAccessibleDescription('Disabled description')
  })

  it('keeps the active descendant mounted after page navigation', async () => {
    const items = Array.from({ length: 20 }, (_, index) => makeModelItem(`openai::model-${index}`))
    mocks.virtualize = true
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: items,
        modelItems: items,
        selectableModelsById: new Map(items.map((item) => [item.modelId, item.model]))
      })
    )
    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    const searchInput = screen.getByRole('textbox', { name: 'models.search.placeholder' })
    fireEvent.keyDown(searchInput, { key: 'PageDown' })

    await waitFor(() =>
      expect(searchInput.getAttribute('aria-activedescendant')).toContain(encodeURIComponent('openai::model-12'))
    )
    expect(document.getElementById(searchInput.getAttribute('aria-activedescendant')!)).not.toBeNull()
  })

  it('honors the explicitly supplied disabled state', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <ModelSelector
        open
        multiple={false}
        isModelDisabled={(model) => model.id === 'openai::gpt-4'}
        trigger={<button type="button">open</button>}
        onSelect={onSelect}
      />
    )

    const disabledModel = screen.getAllByRole('option')[0]
    expect(disabledModel).toHaveAttribute('aria-disabled', 'true')
    await user.click(disabledModel)

    expect(onSelect).not.toHaveBeenCalled()
  })

  it('clears a single selection from the bottom option and closes the selector', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()

    render(
      <ModelSelector
        open
        multiple={false}
        value={makeModel('openai::gpt-4')}
        noneOptionLabel="No model"
        trigger={<button type="button">open</button>}
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />
    )

    await user.click(screen.getByRole('button', { name: 'No model' }))

    expect(onSelect).toHaveBeenCalledWith(undefined)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('suppresses only the immediate close caused by a multi-select item click', async () => {
    const firstId = 'openai::gpt-4' as UniqueModelId
    const secondId = 'openai::gpt-3.5' as UniqueModelId
    const onOpenChange = vi.fn()
    const onSelect = vi.fn()
    render(
      <ModelSelector
        open
        multiple
        selectionType="id"
        multiSelectMode
        value={[firstId]}
        trigger={<button type="button">open</button>}
        onOpenChange={onOpenChange}
        onSelect={onSelect}
      />
    )

    // The close event from the popover primitive occurs in the same event turn.
    fireEvent.click(screen.getAllByRole('option')[1])
    fireEvent.click(screen.getByRole('button', { name: 'close selector' }))

    expect(onSelect).toHaveBeenCalledWith([firstId, secondId])
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    fireEvent.click(screen.getAllByRole('option')[1])
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    fireEvent.click(screen.getByRole('button', { name: 'close selector' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('collapses multiple ids when multi-select mode is disabled', async () => {
    const user = userEvent.setup()
    const firstId = 'openai::gpt-4' as UniqueModelId
    const secondId = 'openai::gpt-3.5' as UniqueModelId
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        resolvedSelectedModelIds: [firstId, secondId],
        visibleSelectedModelIdSet: new Set([firstId, secondId])
      })
    )
    const onMultiSelectModeChange = vi.fn()
    const onSelect = vi.fn()
    render(
      <ModelSelector
        open
        multiple
        selectionType="id"
        multiSelectMode
        value={[firstId, secondId]}
        trigger={<button type="button">open</button>}
        onMultiSelectModeChange={onMultiSelectModeChange}
        onSelect={onSelect}
      />
    )

    await user.click(screen.getByRole('switch', { name: 'models.multi_select.label' }))

    expect(onMultiSelectModeChange).toHaveBeenCalledWith(false)
    expect(onSelect).toHaveBeenCalledWith([firstId])
  })

  it('preserves selected models from other providers after a recovery selection', async () => {
    const user = userEvent.setup()
    const firstModel = makeModel('openai::gpt-4')
    const replacement = makeModel('openai::gpt-3.5')
    const otherModel = { ...makeModel('anthropic::claude'), providerId: 'anthropic' }
    const models = [firstModel, replacement, otherModel]
    const providers = [provider, { ...provider, id: 'anthropic', name: 'Anthropic' }]
    mockUseQuery.mockImplementation((path) => ({
      data: path === '/models' ? models : path === '/providers' ? providers : [],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined),
      mutate: vi.fn().mockResolvedValue(undefined)
    }))
    const { useModelSelectorData } = await vi.importActual<typeof ModelSelectorData>('../useModelSelectorData')
    mocks.useModelSelectorData.mockImplementation(useModelSelectorData)
    let openRecovery!: CommandHandler
    const onSelect = vi.fn()
    render(
      <CommandRuntimeContext
        value={{
          execute: vi.fn(),
          hasHandler: () => true,
          registerHandler: (_command, handler) => {
            openRecovery = typeof handler === 'function' ? handler : handler.current
            return () => undefined
          }
        }}>
        <ModelSelector
          multiple
          multiSelectMode
          shortcut="chat.model.select"
          value={[firstModel, otherModel]}
          trigger={<button type="button">open</button>}
          onSelect={onSelect}
        />
      </CommandRuntimeContext>
    )

    act(() => void openRecovery({ providerId: provider.id }))
    expect(screen.queryByRole('option', { name: /claude$/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: /gpt-3\.5$/ }))
    expect(onSelect).toHaveBeenLastCalledWith([firstModel, otherModel, replacement])
  })

  it('tabs to the highlighted model pin and skips the other model pins', async () => {
    const user = userEvent.setup()
    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)
    const search = screen.getByRole('textbox', { name: 'models.search.placeholder' })
    const [, secondOption] = screen.getAllByRole('option')
    const pins = screen.getAllByRole('button', { name: 'models.action.pin' })
    search.focus()
    await user.keyboard('{ArrowDown}')
    expect(search).toHaveAttribute('aria-activedescendant', secondOption.id)

    const buttonCount = screen.getAllByRole('button').length
    for (let step = 0; step < buttonCount && document.activeElement !== pins[1]; step++) {
      await user.tab()
      expect(pins[0]).not.toHaveFocus()
    }
    expect(pins[1]).toHaveFocus()
    for (let step = 0; step < buttonCount && document.activeElement !== search; step++) {
      await user.tab({ shift: true })
      expect(pins[0]).not.toHaveFocus()
    }
    expect(search).toHaveFocus()
  })

  it('returns focus to model navigation when using an arrow key from a pin button', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={onSelect} />)
    const search = screen.getByRole('textbox', { name: 'models.search.placeholder' })
    await waitFor(() => expect(search).toHaveFocus())
    const pin = screen.getAllByRole('button', { name: 'models.action.pin' })[0]
    pin.focus()
    expect(pin).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(search).toHaveFocus()
    expect(search).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id)
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai::gpt-3.5' }))
  })

  it('shows an error toast when pinning fails', async () => {
    const user = userEvent.setup()
    const togglePin = vi.fn(async () => {
      throw new Error('backend down')
    })
    mocks.useModelSelectorData.mockReturnValue(makeData({ togglePin }))
    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    await user.click(screen.getAllByRole('button', { name: 'models.action.pin' })[0])

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('common.error'))
    expect(mocks.loggerError).toHaveBeenCalledWith('Failed to toggle model pin', expect.any(Error), {
      modelId: 'openai::gpt-4'
    })
  })

  it.each([
    {
      actionName: 'navigate.provider_settings',
      expectedPath: '/settings/provider?id=openai',
      name: 'provider'
    },
    {
      actionName: 'models.action.configure_custom',
      expectedPath: '/settings/provider',
      name: 'custom model'
    }
  ])('lets the host close before navigating to $name settings', async ({ actionName, expectedPath }) => {
    const user = userEvent.setup()

    function HostDialog() {
      const [dialogOpen, setDialogOpen] = useState(true)
      const [selectorOpen, setSelectorOpen] = useState(true)

      return dialogOpen ? (
        <div role="dialog">
          <ModelSelector
            open={selectorOpen}
            multiple={false}
            trigger={<button type="button">open</button>}
            onOpenChange={setSelectorOpen}
            onSettingsNavigate={(navigate) => {
              setDialogOpen(false)
              navigate()
            }}
            onSelect={vi.fn()}
          />
        </div>
      ) : (
        <div>dialog closed</div>
      )
    }

    render(<HostDialog />)
    await user.click(screen.getByRole('button', { name: actionName }))

    await waitFor(() => expect(screen.getByText('dialog closed')).toBeInTheDocument())
    expect(mocks.openSettingsTab).toHaveBeenCalledWith(expectedPath)
  })

  it('exposes the whole model name through a tooltip instead of a native title', () => {
    const longName = 'Deepseek: DeepSeek: DeepSeek V4.1 Flash (1017)'
    const item = makeModelItem(`openai::${longName}`)
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [item],
        modelItems: [item],
        selectableModelsById: new Map([[item.modelId, item.model]])
      })
    )

    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    expect(within(screen.getByRole('option')).getByTestId('tooltip')).toHaveAttribute('data-title', longName)
  })

  it('shows an empty result when no models match', () => {
    mocks.useModelSelectorData.mockReturnValue(makeData({ listItems: [], modelItems: [] }))

    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    expect(screen.getByText('models.no_matches')).toBeInTheDocument()
  })

  it('filters by provider group in the two-column sidebar and resets to All on search', async () => {
    const user = userEvent.setup()
    const anthropicProvider: Provider = { ...provider, id: 'anthropic', name: 'Anthropic' }
    const pinnedGpt = makeModelItem('openai::gpt-4', {
      groupKind: 'pinned',
      isPinned: true,
      key: 'openai::gpt-4_pinned'
    })
    const openAiItem = makeModelItem('openai::gpt-3.5')
    const claudeModel = { ...makeModel('anthropic::claude-4'), providerId: 'anthropic' }
    const claudeItem = {
      ...makeModelItem('anthropic::claude-4'),
      model: claudeModel,
      provider: anthropicProvider
    }
    const listItems: FlatListItem[] = [
      { key: 'pinned-group', type: 'group', groupKind: 'pinned' },
      pinnedGpt,
      { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
      openAiItem,
      { key: 'provider-anthropic', type: 'group', groupKind: 'provider', provider: anthropicProvider },
      claudeItem
    ]
    mocks.useModelSelectorData.mockImplementation(({ searchText }) => {
      const normalized = searchText.trim().toLowerCase()
      const filteredItems = normalized
        ? listItems.filter((item) => item.type !== 'model' || item.model.name.toLowerCase().includes(normalized))
        : listItems
      return makeData({
        listItems: filteredItems,
        modelItems: filteredItems.filter((item): item is ModelSelectorModelItem => item.type === 'model'),
        sortedProviders: [provider, anthropicProvider],
        visibleSelectedModelIdSet: new Set(['anthropic::claude-4'])
      })
    })

    render(
      <ModelSelector
        open
        multiple={false}
        value={claudeModel}
        trigger={<button type="button">open</button>}
        onSelect={vi.fn()}
      />
    )

    const sidebar = screen.getByTestId('model-selector-group-sidebar')
    expect(sidebar.querySelector('[data-slot="scroll-area"]')).toBeInTheDocument()
    expect(within(sidebar).queryByTestId('model-selector-group-all')).not.toBeInTheDocument()
    const indicator = within(sidebar).getByTestId('model-selector-group-indicator')
    const backdrop = within(sidebar).getByTestId('model-selector-group-active-backdrop')
    const initialIndicatorTransform = indicator.style.transform
    const initialBackdropTransform = backdrop.style.transform
    expect(initialIndicatorTransform).toMatch(/^translateY\(/)
    expect(initialBackdropTransform).toMatch(/^translateY\(/)

    const pinnedButton = within(sidebar).getByTestId('model-selector-group-pinned-group')
    const openAiButton = within(sidebar).getByTestId('model-selector-group-provider-openai')
    const anthropicButton = within(sidebar).getByTestId('model-selector-group-provider-anthropic')
    expect(anthropicButton).toHaveAttribute('aria-pressed', 'true')
    expect(pinnedButton).toHaveAttribute('aria-label', 'models.pinned')
    expect(openAiButton).toHaveAttribute('aria-label', 'OpenAI')
    expect(anthropicButton).toHaveAttribute('aria-label', 'Anthropic')
    expect(
      within(sidebar)
        .getAllByTestId('tooltip-content')
        .map((el) => el.textContent)
    ).toEqual(['models.pinned1', 'OpenAI1', 'Anthropic1', 'models.action.configure_custom'])
    expect(screen.getByRole('option', { name: /claude-4$/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /gpt-3\.5$/ })).not.toBeInTheDocument()

    await user.click(openAiButton)
    expect(within(sidebar).getByTestId('model-selector-group-indicator')).toBe(indicator)
    expect(within(sidebar).getByTestId('model-selector-group-active-backdrop')).toBe(backdrop)
    expect(indicator).toHaveClass('transition-transform')
    expect(backdrop).toHaveClass('transition-transform')
    expect(indicator.style.transform).not.toBe(initialIndicatorTransform)
    expect(backdrop.style.transform).not.toBe(initialBackdropTransform)
    expect(screen.getByRole('option', { name: /gpt-3\.5$/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /claude-4$/ })).not.toBeInTheDocument()

    await user.type(screen.getByRole('textbox', { name: 'models.search.placeholder' }), 'claude')
    expect(within(sidebar).queryByTestId('model-selector-group-indicator')).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /claude-4$/ })).toBeInTheDocument()
  })

  it('opens the merged detail hover card on row hover and selects model + reasoning effort without inline row triggers', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onReasoningSelect = vi.fn()
    const reasoningModel: Model = {
      ...makeModel('openai::o3'),
      capabilities: ['reasoning'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'medium', 'high'] }],
        selectableEfforts: ['low', 'medium', 'high']
      }
    }
    const plainModel = makeModel('openai::gpt-4o')
    const reasoningItem = makeModelItem('openai::o3', { model: reasoningModel })
    const plainItem = makeModelItem('openai::gpt-4o', { model: plainModel })
    const listItems: FlatListItem[] = [
      { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
      reasoningItem,
      plainItem
    ]
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems,
        modelItems: [reasoningItem, plainItem],
        visibleSelectedModelIdSet: new Set([reasoningModel.id])
      })
    )

    const { rerender } = render(
      <ModelSelector
        multiple
        multiSelectMode={false}
        defaultMultiSelectMode={false}
        open
        value={[reasoningModel]}
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        reasoning={{ value: 'medium', onSelect: onReasoningSelect }}
        trigger={<button type="button">open</button>}
      />
    )

    expect(screen.queryByTestId(`model-selector-reasoning-trigger-${reasoningModel.id}`)).not.toBeInTheDocument()
    expect(screen.queryByTestId('model-selector-reasoning-spacer')).not.toBeInTheDocument()
    expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()

    await user.hover(screen.getByRole('option', { name: /o3$/ }))
    const detailPanel = await screen.findByTestId('model-selector-detail-panel')
    const reasoningSection = within(detailPanel).getByTestId('model-selector-detail-reasoning')
    expect(
      within(reasoningSection).getByRole('radio', { name: 'assistants.settings.reasoning_effort.medium' })
    ).toHaveAttribute('aria-checked', 'true')

    rerender(
      <ModelSelector
        multiple
        multiSelectMode
        open
        value={[reasoningModel]}
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        reasoning={{ value: 'medium', onSelect: onReasoningSelect }}
        trigger={<button type="button">open</button>}
      />
    )
    expect(within(detailPanel).queryByTestId('model-selector-detail-reasoning')).not.toBeInTheDocument()

    rerender(
      <ModelSelector
        multiple
        multiSelectMode={false}
        defaultMultiSelectMode={false}
        open
        value={[reasoningModel]}
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        reasoning={{ value: 'medium', onSelect: onReasoningSelect }}
        trigger={<button type="button">open</button>}
      />
    )
    const restoredReasoningSection = within(detailPanel).getByTestId('model-selector-detail-reasoning')
    await user.click(
      within(restoredReasoningSection).getByRole('radio', { name: 'assistants.settings.reasoning_effort.high' })
    )

    expect(onReasoningSelect).toHaveBeenCalledExactlyOnceWith(reasoningModel, 'high')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('keeps the hover detail panel node stable across rows and closes when pointer leaves', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const reasoningModel: Model = {
      ...makeModel('openai::o3'),
      capabilities: ['reasoning'],
      reasoning: {
        controls: [{ kind: 'effort', values: ['low', 'high'] }],
        selectableEfforts: ['low', 'high']
      }
    }
    const plainModel = makeModel('openai::gpt-4o')
    const reasoningItem = makeModelItem('openai::o3', { model: reasoningModel })
    const plainItem = makeModelItem('openai::gpt-4o', { model: plainModel })
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [
          { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
          reasoningItem,
          plainItem
        ],
        modelItems: [reasoningItem, plainItem],
        visibleSelectedModelIdSet: new Set([reasoningModel.id])
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        value={reasoningModel}
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        reasoning={{ value: 'high', onSelect: vi.fn() }}
        trigger={<button type="button">open</button>}
      />
    )

    expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()

    await user.hover(screen.getByRole('option', { name: /o3$/ }))
    const panel = await screen.findByTestId('model-selector-detail-panel')
    expect(within(panel).getAllByText(reasoningModel.name).length).toBeGreaterThan(0)
    expect(within(panel).getByRole('radio', { name: 'assistants.settings.reasoning_effort.high' })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    await user.hover(screen.getByRole('option', { name: /gpt-4o$/ }))
    expect(screen.getByTestId('model-selector-detail-panel')).toBe(panel)
    expect(within(panel).getAllByText(plainModel.name).length).toBeGreaterThan(0)
    expect(within(panel).queryByTestId('model-selector-detail-reasoning')).not.toBeInTheDocument()

    fireEvent(window, new Event('blur'))
    expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('collapses capability filter tags by default in popover mode and shows the active count badge', async () => {
    const user = userEvent.setup()
    const tagSelection = Object.fromEntries(
      MODEL_SELECTOR_TAGS.map((tag) => [tag, tag === 'reasoning'])
    ) as UseModelSelectorDataResult['tagSelection']
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        availableTags: ['reasoning', 'image-recognition'],
        selectedTags: ['reasoning'],
        tagSelection
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    const toggleButton = screen.getByTestId('model-selector-filter-toggle')
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false')
    expect(toggleButton).toHaveAttribute('aria-pressed', 'true')
    expect(within(toggleButton).getByText('1')).toBeInTheDocument()

    await user.click(toggleButton)
    expect(screen.getByTestId('model-selector-filter-tags')).toBeInTheDocument()
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true')

    await user.click(toggleButton)
    expect(screen.queryByTestId('model-selector-filter-tags')).not.toBeInTheDocument()
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false')
    expect(within(toggleButton).getByText('1')).toBeInTheDocument()
  })

  it('pins custom model configuration in the group rail when groups exist and falls back to bottom action when empty', () => {
    const groupedView = render(
      <ModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    const sidebar = screen.getByTestId('model-selector-group-sidebar')
    expect(within(sidebar).getByTestId('model-selector-configure-custom')).toHaveAttribute(
      'aria-label',
      'models.action.configure_custom'
    )
    expect(mocks.bottomActions).toEqual([])
    groupedView.unmount()

    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [],
        modelItems: [],
        navigableItems: [],
        selectableModelsById: new Map()
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    expect(screen.queryByTestId('model-selector-group-sidebar')).not.toBeInTheDocument()
    expect(mocks.bottomActions.map((action) => action.label)).toEqual(['models.action.configure_custom'])
  })

  it('omits redundant provider or matching id suffixes inside provider groups while keeping provider labels in favorites', () => {
    const identicalIdItem = makeModelItem('openai::gpt-4o', {
      model: makeModel('openai::gpt-4o'),
      modelIdentifier: 'gpt-4o',
      showIdentifier: true
    })
    const distinctIdItem = makeModelItem('openai::gpt-4o-variant', {
      model: { ...makeModel('openai::gpt-4o-variant'), name: 'gpt-4o', apiModelId: 'gpt-4o-2025' },
      modelIdentifier: 'gpt-4o-2025',
      showIdentifier: true
    })
    const pinnedItem = makeModelItem('openai::pinned-model', {
      groupKind: 'pinned',
      isPinned: true,
      modelIdentifier: 'pinned-model',
      showIdentifier: false
    })

    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [
          { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
          identicalIdItem,
          distinctIdItem,
          pinnedItem
        ],
        modelItems: [identicalIdItem, distinctIdItem, pinnedItem]
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        onSelect={vi.fn()}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    expect(within(screen.getByTestId('model-selector-item-openai::gpt-4o')).queryByText(/\|/)).not.toBeInTheDocument()
    expect(
      within(screen.getByTestId('model-selector-item-openai::gpt-4o-variant')).getByText('| gpt-4o-2025')
    ).toBeInTheDocument()
    expect(within(screen.getByTestId('model-selector-item-openai::gpt-4o-variant')).queryByText(/OpenAI/)).toBeNull()
    expect(
      within(screen.getByTestId('model-selector-item-openai::pinned-model')).getByText('| OpenAI')
    ).toBeInTheDocument()
  })

  describe('provider rail and keyboard selection', () => {
    function renderSelector(selectedId: 'aimock::alpha' | 'aimock::beta' = 'aimock::alpha') {
      const user = userEvent.setup()
      const onSelect = vi.fn()
      const aimock = { ...provider, id: 'aimock', name: 'Aimock' }
      const local = { ...provider, id: 'local', name: 'Local' }
      const ids: UniqueModelId[] =
        selectedId === 'aimock::beta'
          ? ['aimock::alpha', 'aimock::beta', 'local::mcv-list-34']
          : ['aimock::alpha', 'local::mcv-list-34', 'local::mcv-list-340']
      const items = ids.map((id) => {
        const owner = id.startsWith('aimock::') ? aimock : local
        return makeModelItem(id, { provider: owner, model: { ...makeModel(id), providerId: owner.id } })
      })
      const selectableModelsById = new Map(items.map(({ modelId, model }) => [modelId, model]))
      const sortedProviders = [aimock, local]
      mocks.useModelSelectorData.mockImplementation(({ searchText }) => {
        const modelItems = items.filter((item) => item.model.name.includes(searchText))
        const listItems = sortedProviders.flatMap<FlatListItem>((provider) => {
          const rows = modelItems.filter((item) => item.provider.id === provider.id)
          return rows.length
            ? [{ key: `provider-${provider.id}`, type: 'group', groupKind: 'provider', provider }, ...rows]
            : []
        })
        return makeData({
          listItems,
          modelItems,
          selectableModelsById,
          sortedProviders,
          resolvedSelectedModelIds: [selectedId],
          visibleSelectedModelIdSet: new Set([selectedId])
        })
      })
      render(
        <ModelSelector
          open
          multiple={false}
          value={selectableModelsById.get(selectedId)}
          onSelect={onSelect}
          trigger={<button type="button">open</button>}
        />
      )
      return { user, onSelect, search: screen.getByRole('textbox', { name: 'models.search.placeholder' }) }
    }

    it.each([
      { path: 'after re-clicking the active provider', reselect: true },
      { path: 'when searching directly', reselect: false }
    ])('selects the first search result with one Enter $path', async ({ reselect }) => {
      const { user, search, onSelect } = renderSelector()
      if (reselect) {
        const active = screen.getByTestId('model-selector-group-provider-aimock')
        expect(active).toHaveAttribute('aria-pressed', 'true')
        await user.click(active)
      } else {
        await user.click(search)
      }
      expect(search).toHaveFocus()
      await user.paste('mcv-list-34')
      const first = await screen.findByRole('option', { name: /mcv-list-34$/ })
      expect(screen.getByRole('option', { name: /mcv-list-340$/ })).toBeInTheDocument()
      expect.soft(search).toHaveAttribute('aria-activedescendant', first.id)
      await user.keyboard('{Enter}')
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'local::mcv-list-34' }))
    })

    it('focuses and selects the first row when returning to a provider with its second row selected', async () => {
      const { user, search, onSelect } = renderSelector('aimock::beta')
      await user.click(screen.getByTestId('model-selector-group-provider-local'))
      expect(search).toHaveFocus()
      mocks.scrollToIndex.mockClear()
      await user.click(screen.getByTestId('model-selector-group-provider-aimock'))
      expect(search).toHaveFocus()
      expect(mocks.scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' })
      expect(search).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: /alpha$/ }).id)
      await user.keyboard('{Enter}')
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'aimock::alpha' }))
    })

    it('selects the refined result after clicking the sole matching provider', async () => {
      const { user, search, onSelect } = renderSelector()
      await user.click(search)
      await user.paste('mcv-list-34')
      const first = await screen.findByRole('option', { name: /mcv-list-34$/ })
      expect(screen.getByRole('option', { name: /mcv-list-340$/ })).toBeInTheDocument()
      await user.click(screen.getByTestId('model-selector-group-provider-local'))
      expect(search).toHaveFocus()
      expect(search).toHaveAttribute('aria-activedescendant', first.id)
      await user.paste('0')
      expect(search).toHaveValue('mcv-list-340')
      expect(first).not.toBeInTheDocument()
      expect
        .soft(search)
        .toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: /mcv-list-340$/ }).id)
      await user.keyboard('{Enter}')
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'local::mcv-list-340' }))
    })
  })

  it('returns focus to search input when clicking a group rail button so ArrowDown and Enter commit immediately', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const anthropicProvider: Provider = { ...provider, id: 'anthropic', name: 'Anthropic' }
    const openaiModel = makeModelItem('openai::gpt-4')
    const claudeModelA = makeModelItem('anthropic::claude-sonnet', {
      provider: anthropicProvider,
      model: { ...makeModel('anthropic::claude-sonnet'), providerId: 'anthropic', name: 'Claude Sonnet' }
    })
    const claudeModelB = makeModelItem('anthropic::claude-opus', {
      provider: anthropicProvider,
      model: { ...makeModel('anthropic::claude-opus'), providerId: 'anthropic', name: 'Claude Opus' }
    })

    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [
          { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
          openaiModel,
          { key: 'provider-anthropic', type: 'group', groupKind: 'provider', provider: anthropicProvider },
          claudeModelA,
          claudeModelB
        ],
        modelItems: [openaiModel, claudeModelA, claudeModelB],
        navigableItems: [openaiModel, claudeModelA, claudeModelB],
        selectableModelsById: new Map(
          [openaiModel, claudeModelA, claudeModelB].map((item) => [item.modelId, item.model])
        )
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    await user.click(screen.getByTestId('model-selector-group-provider-anthropic'))
    expect(screen.getByTestId('model-selector-search')).toHaveFocus()

    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(claudeModelB.model)
  })

  it('opens and navigates per-model detail reasoning effort via keyboard and returns focus to search on Escape', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onReasoningSelect = vi.fn()
    const reasoningModel: Model = {
      ...makeModel('openai::o3'),
      capabilities: ['reasoning'],
      reasoning: { selectableEfforts: ['low', 'high'] }
    }
    const baseItem = makeModelItem('openai::gpt-4')
    const reasoningItem = makeModelItem('openai::o3', { model: reasoningModel })

    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [
          { key: 'provider-openai', type: 'group', groupKind: 'provider', provider },
          baseItem,
          reasoningItem
        ],
        modelItems: [baseItem, reasoningItem]
      })
    )

    render(
      <ModelSelector
        multiple={false}
        open
        value={baseItem.model}
        reasoning={{ value: 'default', onSelect: onReasoningSelect }}
        onSelect={onSelect}
        onOpenChange={vi.fn()}
        trigger={<button type="button">open</button>}
      />
    )

    const search = screen.getByTestId('model-selector-search')
    search.focus()

    await user.keyboard('{ArrowDown}')
    expect(search).toHaveAttribute('aria-activedescendant', screen.getByTestId('model-selector-item-openai::o3').id)

    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(screen.getByTestId('model-selector-detail-panel')).toBeInTheDocument())

    const defaultRadio = screen.getByTestId('model-selector-detail-reasoning-option-default')
    const highRadio = screen.getByTestId('model-selector-detail-reasoning-option-high')
    await waitFor(() => expect(defaultRadio).toHaveFocus())

    // Moving roving focus inside the detail panel must not commit and close immediately.
    await user.keyboard('{ArrowLeft}')
    expect(highRadio).toHaveFocus()
    expect(onReasoningSelect).not.toHaveBeenCalled()

    // Escape closes only the side panel and returns focus to search.
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument())
    expect(search).toHaveFocus()

    // Re-enter side panel and commit the high effort option with Enter.
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(screen.getByTestId('model-selector-detail-reasoning-option-default')).toHaveFocus())
    await user.keyboard('{ArrowLeft}{Enter}')
    expect(onReasoningSelect).toHaveBeenCalledWith(reasoningModel, 'high')
  })

  it('does not let the 150ms scroll-idle restore overwrite newer keyboard focus or open stale hover previews', () => {
    vi.useFakeTimers()
    const originalMatches = HTMLElement.prototype.matches
    try {
      HTMLElement.prototype.matches = function (this: HTMLElement, selector: string) {
        if (selector === ':hover') return this.dataset.testid === 'model-selector-item-openai::gpt-4'
        return originalMatches.call(this, selector)
      } as typeof originalMatches

      render(
        <ModelSelector
          multiple={false}
          open
          onSelect={vi.fn()}
          onOpenChange={vi.fn()}
          trigger={<button type="button">open</button>}
        />
      )

      const firstRow = screen.getByTestId('model-selector-item-openai::gpt-4')
      const secondRow = screen.getByTestId('model-selector-item-openai::gpt-3.5')
      const search = screen.getByTestId('model-selector-search')

      // Part 1: hovering firstRow and leaving before 180ms cancels the pending detail preview timer.
      fireEvent.pointerEnter(firstRow, { clientX: 20, clientY: 20 })
      act(() => {
        vi.advanceTimersByTime(100)
      })
      fireEvent.pointerLeave(firstRow)
      act(() => {
        vi.advanceTimersByTime(150)
      })
      expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()

      // Part 2: scroll while hovering firstRow, move keyboard focus to secondRow before 150ms idle fires.
      fireEvent.pointerEnter(firstRow, { clientX: 20, clientY: 20 })
      fireEvent.scroll(screen.getByTestId('model-selector-virtual-list'))
      fireEvent.keyDown(window, { key: 'ArrowDown' })
      expect(search).toHaveAttribute('aria-activedescendant', secondRow.id)

      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(search).toHaveAttribute('aria-activedescendant', secondRow.id)
      expect(screen.queryByTestId('model-selector-detail-panel')).not.toBeInTheDocument()
    } finally {
      HTMLElement.prototype.matches = originalMatches
      vi.useRealTimers()
    }
  })
})
