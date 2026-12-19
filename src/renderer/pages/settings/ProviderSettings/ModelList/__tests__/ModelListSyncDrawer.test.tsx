import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type * as ModelModule from '@renderer/utils/model'
import type { Model } from '@shared/data/types/model'

import ModelListSyncDrawer from '../ModelListSyncDrawer'

const { confirmActionShowMock, tMock } = vi.hoisted(() => ({
  confirmActionShowMock: vi.fn(),
  tMock: vi.fn((key: string, options?: { count?: number }) =>
    options?.count === undefined ? key : `${key}:${options.count}`
  )
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    useTranslation: () => ({
      t: tMock
    })
  }
})

vi.mock('@renderer/components/popups/ConfirmActionPopup', () => ({
  default: {
    show: confirmActionShowMock
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Button: ({ children, loading, ...props }: any) => {
      Reflect.deleteProperty(props, 'asChild')
      return (
        <button type="button" data-loading={loading ? 'true' : 'false'} {...props}>
          {children}
        </button>
      )
    },
    Tooltip: ({ children, content }: any) => <span data-tooltip-content={content}>{children}</span>,
    Spinner: () => <div data-testid="spinner" />,
    EmptyState: ({ title }: any) => <div>{title}</div>
  }
})

vi.mock('@cherrystudio/ui/icons', () => ({
  useIcon: () => ({
    Avatar: () => null
  })
}))

vi.mock('@renderer/utils/model', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelModule>()),
  getModelLogoRef: () => undefined
}))

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: ({ list, children, className, getItemKey }: any) => (
    <div className={className}>
      {list.map((item: unknown, index: number) => (
        <div key={getItemKey?.(index) ?? index}>{children(item, index)}</div>
      ))}
    </div>
  )
}))

vi.mock('../../components/ModelTagsWithLabel', () => ({
  default: () => null
}))

vi.mock('../../primitives/ProviderSettingsDrawer', () => ({
  default: ({ open, title, titleActions, children, footer, bodyClassName, contentClassName }: any) =>
    open ? (
      <div data-testid="drawer-content" className={contentClassName}>
        <header>
          <h1>{title}</h1>
          {titleActions}
        </header>
        <div data-testid="drawer-body" className={bodyClassName}>
          {children}
        </div>
        <footer>{footer}</footer>
      </div>
    ) : null
}))

const allModels: Model[] = [
  {
    id: 'openai::gpt-5',
    providerId: 'openai',
    apiModelId: 'gpt-5',
    name: 'GPT 5',
    description: 'GPT 5 model description',
    group: 'OpenAI',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  },
  {
    id: 'openai::claude-sonnet',
    providerId: 'openai',
    apiModelId: 'claude-sonnet',
    name: 'Claude Sonnet',
    group: 'Anthropic',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  },
  {
    id: 'openai::legacy-model',
    providerId: 'openai',
    apiModelId: 'legacy-model',
    presetModelId: 'legacy-model',
    name: 'Legacy Model',
    group: 'OpenAI',
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  },
  {
    id: 'openai::custom-model',
    providerId: 'openai',
    apiModelId: 'custom-model',
    presetModelId: null,
    name: 'Custom Model',
    group: undefined,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
] as Model[]

const localModels = [allModels[2]]

function renderDrawer(props: Partial<React.ComponentProps<typeof ModelListSyncDrawer>> = {}) {
  return render(
    <ModelListSyncDrawer
      open
      provider={{ id: 'openai', name: 'OpenAI' } as any}
      allModels={[...allModels]}
      localModels={[...localModels]}
      removableModelIds={['openai::legacy-model']}
      defaultModelIds={[]}
      isLoading={false}
      isApplying={false}
      loadErrorMessage={null}
      staleModelCount={0}
      staleModelIds={[]}
      onRetryLoadModels={vi.fn()}
      onAddModels={vi.fn()}
      onRemoveModels={vi.fn()}
      onCleanStaleModels={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />
  )
}

describe('ModelListSyncDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Default: the user confirms and the deletion succeeds, so the dialog runs the action and closes.
    confirmActionShowMock.mockImplementation(async ({ action }: { action?: () => Promise<void> | void }) => {
      await action?.()
      return true
    })
  })

  it('hides model controls while loading', () => {
    renderDrawer({ isLoading: true })

    expect(screen.getByTestId('spinner')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder')).not.toBeVisible()
    expect(screen.getByRole('tablist', { hidden: true })).not.toBeVisible()
  })

  // The raw api id moved out of a visible subtitle line into the title's tooltip, so it must stay
  // reachable without a mouse: a focusable title (which opens the tooltip on focus) described by an
  // off-screen copy of the id. Names can collide — the id is what disambiguates them.
  it('keeps each raw api model id reachable by keyboard and screen reader', () => {
    renderDrawer()

    for (const [name, apiModelId] of [
      ['GPT 5', 'gpt-5'],
      ['Claude Sonnet', 'claude-sonnet'],
      ['Legacy Model', 'legacy-model']
    ]) {
      const title = screen.getByText(name)
      expect(title).toHaveAttribute('tabindex', '0')
      expect(document.getElementById(title.getAttribute('aria-describedby')!)).toHaveTextContent(apiModelId)
    }
  })

  it('renders a fallback group for models without explicit groups', () => {
    renderDrawer()

    expect(screen.getByText('custom')).toBeInTheDocument()
    expect(screen.queryByText('models.group.ungrouped')).not.toBeInTheDocument()
    expect(screen.queryByText('__ungrouped__')).not.toBeInTheDocument()
  })

  it('filters model rows by search text', () => {
    renderDrawer()

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'claude' }
    })

    expect(screen.queryByText('GPT 5')).not.toBeInTheDocument()
    expect(screen.getByText('Claude Sonnet')).toBeInTheDocument()
    expect(screen.queryByText('Legacy Model')).not.toBeInTheDocument()
  })

  it('shows search matches inside collapsed groups and restores the collapsed state after search', () => {
    renderDrawer()

    fireEvent.click(screen.getByText('legacy').closest('button')!)
    expect(screen.queryByText('Legacy Model')).not.toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'legacy' }
    })
    expect(screen.getByText('Legacy Model')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))
    expect(screen.queryByText('Legacy Model')).not.toBeInTheDocument()
  })

  it('clears model search', () => {
    renderDrawer()

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'legacy' }
    })
    expect(screen.queryByText('GPT 5')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))

    expect(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder')).toHaveValue('')
    expect(screen.getByText('GPT 5')).toBeInTheDocument()
  })

  it('adds all filtered models only after the count confirmation is accepted', async () => {
    let answer!: (value: boolean) => void
    vi.mocked(popup.confirm).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve
        })
    )
    const onAddModels = vi.fn()
    renderDrawer({ onAddModels })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' }))

    expect(popup.confirm).toHaveBeenCalledTimes(1)
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'settings.models.manage.add_listed.confirm_content:3' })
    )
    expect(onAddModels).not.toHaveBeenCalled()

    await act(async () => answer(true))

    expect(onAddModels).toHaveBeenCalledTimes(1)
    expect(onAddModels).toHaveBeenCalledWith([allModels[0], allModels[1], allModels[3]])
  })

  it('adds nothing and keeps the add action when the confirmation is cancelled', async () => {
    vi.mocked(popup.confirm).mockResolvedValueOnce(false)
    const onAddModels = vi.fn()
    renderDrawer({ onAddModels })

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'claude' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' }))

    await waitFor(() => expect(popup.confirm).toHaveBeenCalledTimes(1))
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'settings.models.manage.add_listed.confirm_content:1' })
    )
    await act(async () => {})
    expect(onAddModels).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' })).not.toBeDisabled()
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
    })
    expect(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' })).toHaveFocus()
  })

  it('removes a searched subset directly without the destructive confirmation', async () => {
    // Regression for the issue's acceptance criteria: filtered removal keeps the one-click flow;
    // only the unfiltered "remove all" action asks for confirmation.
    const onRemoveModels = vi.fn()
    renderDrawer({ localModels: [allModels[2]], onRemoveModels })

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'legacy' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => {
      expect(onRemoveModels).toHaveBeenCalledWith(['openai::legacy-model'])
    })
    expect(confirmActionShowMock).not.toHaveBeenCalled()
  })

  it('shows the failure toast when direct filtered bulk removal rejects', async () => {
    const onRemoveModels = vi.fn().mockRejectedValue(new Error('Delete failed'))
    renderDrawer({ localModels: [allModels[2]], onRemoveModels })

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'legacy' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.models.manage.operation_failed'))
    expect(onRemoveModels).toHaveBeenCalledExactlyOnceWith(['openai::legacy-model'])
    expect(confirmActionShowMock).not.toHaveBeenCalled()
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('asks for confirmation with the removal count before bulk-removing all models', async () => {
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[0], allModels[2]],
      localModels: [allModels[0], allModels[2]],
      removableModelIds: ['openai::gpt-5', 'openai::legacy-model'],
      onRemoveModels
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => {
      expect(onRemoveModels).toHaveBeenCalledWith(['openai::gpt-5', 'openai::legacy-model'])
    })
    expect(confirmActionShowMock).toHaveBeenCalledTimes(1)
    const showParams = confirmActionShowMock.mock.calls[0][0]
    expect(showParams).toMatchObject({
      title: 'settings.models.manage.remove_listed_confirm_title',
      okText: 'settings.models.manage.remove_listed',
      danger: true
    })
    expect(showParams.content).toBeDefined()
    expect(showParams.action).toBeTypeOf('function')
    // The confirmation content names how many models are about to be removed.
    expect(tMock).toHaveBeenCalledWith('settings.models.manage.remove_listed_confirm_content', { count: 2 })
  })

  it('does not remove any models when the bulk-removal confirmation is cancelled', async () => {
    // The dialog resolves false without running its action when the user cancels.
    confirmActionShowMock.mockResolvedValue(false)
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[2]],
      localModels: [allModels[2]],
      onRemoveModels
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => {
      expect(confirmActionShowMock).toHaveBeenCalled()
    })
    expect(onRemoveModels).not.toHaveBeenCalled()
  })

  it('removes locally added remote models even when the remote row has no preset model id', async () => {
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[0]],
      localModels: [allModels[0]],
      removableModelIds: ['openai::gpt-5'],
      onRemoveModels
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => {
      expect(onRemoveModels).toHaveBeenCalledWith(['openai::gpt-5'])
    })
  })

  it('does not bulk-remove custom local models', async () => {
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[2], allModels[3]],
      localModels: [allModels[2], allModels[3]],
      onRemoveModels
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.remove_listed' }))

    await waitFor(() => {
      expect(onRemoveModels).toHaveBeenCalledWith(['openai::legacy-model'])
    })
  })

  it('disables bulk remove when only custom local models are listed', () => {
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[3]],
      localModels: [allModels[3]],
      onRemoveModels
    })

    const bulkRemoveButton = screen.getByRole('button', { name: 'settings.models.manage.remove_listed' })
    expect(bulkRemoveButton).toBeDisabled()

    fireEvent.click(bulkRemoveButton)

    expect(onRemoveModels).not.toHaveBeenCalled()
  })

  it('disables individual removal for a local model that is not removable', () => {
    const onRemoveModels = vi.fn()
    renderDrawer({
      allModels: [allModels[2]],
      localModels: [allModels[2]],
      removableModelIds: [],
      onRemoveModels
    })

    const removeButton = screen.getByRole('button', { name: 'settings.models.manage.remove_model' })
    expect(removeButton).toBeDisabled()

    fireEvent.click(removeButton)

    expect(onRemoveModels).not.toHaveBeenCalled()
  })

  it('explains why a default model cannot be removed', () => {
    renderDrawer({
      allModels: [allModels[2]],
      localModels: [allModels[2]],
      removableModelIds: [],
      defaultModelIds: [allModels[2].id]
    })

    const removeButton = screen.getByRole('button', { name: 'settings.models.manage.remove_model' })
    expect(removeButton).toBeDisabled()
    expect(removeButton.parentElement).toHaveAttribute(
      'data-tooltip-content',
      'settings.models.manage.default_model_cannot_remove'
    )
  })

  it('cleans stale models from the title action', () => {
    const onCleanStaleModels = vi.fn()
    renderDrawer({ staleModelCount: 1, onCleanStaleModels })

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.clean_stale_models' }))

    expect(onCleanStaleModels).toHaveBeenCalled()
  })

  it('hides stale cleanup action when there are no stale models', () => {
    renderDrawer({ staleModelCount: 0 })

    expect(screen.queryByRole('button', { name: 'settings.models.manage.clean_stale_models' })).not.toBeInTheDocument()
  })

  it('marks stale models in the list', () => {
    renderDrawer({ staleModelIds: ['openai::legacy-model'] })

    expect(screen.getByText('settings.models.manage.stale_badge')).toBeInTheDocument()
  })

  it('shows load errors in the drawer with a refresh action', () => {
    const onRetryLoadModels = vi.fn()
    renderDrawer({
      loadErrorMessage: 'settings.models.manage.sync_pull_failed',
      onRetryLoadModels
    })

    expect(screen.queryByText('settings.models.manage.sync_pull_failed')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder')).toBeInTheDocument()
    expect(screen.getByText('GPT 5')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'settings.models.manage.sync_pull_failed' }))

    expect(onRetryLoadModels).toHaveBeenCalled()
  })

  it('keeps bulk actions available when a reload fails but local content is visible', () => {
    renderDrawer({
      loadErrorMessage: 'settings.models.manage.sync_pull_failed'
    })

    expect(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' })).not.toBeDisabled()
  })

  it('keeps the destructive stale filter clickable immediately after All when horizontally scrolled', async () => {
    const user = userEvent.setup()
    renderDrawer({ staleModelCount: 1, staleModelIds: ['openai::legacy-model'] })

    const tabList = screen.getByRole('tablist')
    const staleTab = screen.getByRole('tab', { name: 'settings.models.manage.stale_filter' })

    fireEvent.scroll(tabList, { target: { scrollLeft: 120 } })
    await user.click(staleTab)

    await waitFor(() => {
      expect(screen.queryByText('GPT 5')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Legacy Model')).toBeInTheDocument()
    expect(screen.queryByText('Claude Sonnet')).not.toBeInTheDocument()
  })

  it('keeps search available and disables bulk action while applying', () => {
    renderDrawer({ isApplying: true })

    expect(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder')).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'settings.models.manage.add_listed.label' })).toBeDisabled()
  })

  it('shows no-results copy for unmatched search', () => {
    renderDrawer()

    fireEvent.change(screen.getByPlaceholderText('settings.models.manage.search_models_placeholder'), {
      target: { value: 'no-match' }
    })

    expect(screen.getByText('common.no_results')).toBeInTheDocument()
  })
})
