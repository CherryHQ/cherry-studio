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
import { MODEL_CAPABILITY, type Model, type UniqueModelId } from '@shared/data/types/model'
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
      keepMountedIndexes = []
    }: {
      ref?: Ref<{ scrollToIndex: typeof mocks.scrollToIndex }>
      list: FlatListItem[]
      children: (item: FlatListItem, index: number) => ReactNode
      keepMountedIndexes?: readonly number[]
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
        <>
          {list.map((item, index) =>
            renderedIndexes.has(index) ? <React.Fragment key={item.key}>{children(item, index)}</React.Fragment> : null
          )}
        </>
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
    filterContent,
    multiSelect,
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

    return (
      <>
        {trigger}
        {open ? (
          <div data-testid={dataTestId}>
            {search ? (
              <input
                ref={search.inputRef}
                aria-label={search.placeholder}
                aria-activedescendant={search.activeDescendant}
                aria-controls={search.ariaControls}
                value={search.value}
                onChange={(event) => search.onChange(event.target.value)}
                onKeyDown={search.onKeyDown}
              />
            ) : null}
            {searchEnd}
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
    canReorderPinned: false,
    reorderPinnedModel: vi.fn(),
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

  it('shows models from different providers together and selects across headers with the keyboard', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const other = { ...provider, id: 'anthropic', name: 'Anthropic' }
    const first = makeModelItem('openai::gpt-4')
    const second = makeModelItem('anthropic::claude', {
      provider: other,
      model: { ...makeModel('anthropic::claude'), providerId: other.id }
    })
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [
          { key: 'openai', type: 'group', groupKind: 'provider', provider },
          first,
          { key: 'anthropic', type: 'group', groupKind: 'provider', provider: other },
          second
        ],
        modelItems: [first, second],
        selectableModelsById: new Map([
          [first.modelId, first.model],
          [second.modelId, second.model]
        ])
      })
    )
    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={onSelect} />)
    expect(screen.getByRole('option', { name: /gpt-4/ })).toBeVisible()
    expect(screen.getByRole('option', { name: /claude/ })).toBeVisible()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(second.model)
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

  it('keeps external web-search rows limited to the pin action without a misleading settings button', () => {
    const externalSearchItem = makeModelItem('openai::gpt-4o-mini')
    externalSearchItem.model = {
      ...externalSearchItem.model,
      name: 'GPT-4o Mini',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    mocks.useModelSelectorData.mockReturnValue(
      makeData({
        listItems: [externalSearchItem],
        modelItems: [externalSearchItem],
        selectableModelsById: new Map([[externalSearchItem.modelId, externalSearchItem.model]])
      })
    )

    render(<ModelSelector open multiple={false} trigger={<button type="button">open</button>} onSelect={vi.fn()} />)

    const row = screen.getByRole('option', { name: /GPT-4o Mini/ }).closest<HTMLElement>('[data-model-selector-row]')!
    expect(within(row).getByRole('button', { name: 'models.action.pin' })).toBeInTheDocument()
    expect(
      within(row).queryByRole('button', { name: 'models.detail.web_search_open_settings' })
    ).not.toBeInTheDocument()
  })
})
