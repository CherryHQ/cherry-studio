import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React, { useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createUnifiedQuickPanelOpenOptions } from '@renderer/components/composer/quickPanel'
import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import type { QuickPanelInputAdapter } from '@renderer/components/QuickPanel'
import {
  type QuickPanelContextType,
  QuickPanelProvider,
  QuickPanelView,
  useQuickPanel
} from '@renderer/components/QuickPanel'
import type { KnowledgeBase } from '@shared/data/types/knowledge'

import { KnowledgeBaseToolRuntime } from '../KnowledgeBaseButton'

const mocks = vi.hoisted(() => ({
  language: 'en',
  knowledgeBases: [] as KnowledgeBase[],
  groups: [] as { id: string; name: string }[],
  isGroupsLoading: false
}))

vi.mock('i18next', () => ({
  t: (key: string, fallback?: string) => fallback ?? key
}))

vi.mock('@renderer/utils/style', () => ({
  classNames: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(' ')
}))

vi.mock('@renderer/components/VirtualList', async () => {
  const React = await import('react')

  return {
    DynamicVirtualList: ({
      children,
      list,
      ref
    }: {
      children: (item: unknown, index: number) => React.ReactNode
      list: unknown[]
      ref?: React.Ref<{ scrollToIndex: (index: number) => void; scrollToOffset: (offset: number) => void }>
    }) => {
      React.useImperativeHandle(ref, () => ({
        scrollToIndex: vi.fn(),
        scrollToOffset: vi.fn()
      }))

      return (
        <div data-testid="quick-panel-virtual-list">
          {list.map((item, index) => (
            <React.Fragment key={(item as { id?: string }).id ?? index}>{children(item, index)}</React.Fragment>
          ))}
        </div>
      )
    }
  }
})

vi.mock('@renderer/hooks/useKnowledgeBase', () => ({
  useKnowledgeBases: () => ({ bases: mocks.knowledgeBases })
}))

vi.mock('@renderer/hooks/useGroups', () => ({
  useGroups: () => ({ groups: mocks.groups, isLoading: mocks.isGroupsLoading })
}))

vi.mock('react-i18next', () => ({
  initReactI18next: {
    init: vi.fn(),
    type: '3rdParty'
  },
  useTranslation: () => ({
    i18n: {
      language: mocks.language,
      resolvedLanguage: mocks.language
    },
    t: (key: string, options?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'chat.input.knowledge_base': 'Knowledge Base',
        'chat.input.knowledge_base_retrieval_label': 'Retrieval',
        'chat.input.knowledge_base_retrieve': 'Retrieve from Knowledge Base',
        'chat.save.knowledge.empty.no_knowledge_base': 'No knowledge base',
        'chat.topics.manage.deselect_all': 'Deselect All',
        'common.select_all': 'Select All',
        'common.selectedItems': `${options?.count ?? 0} selected`,
        'library.config.knowledge.doc_count': `${options?.count ?? 0} docs`,
        'models.group.ungrouped': 'Ungrouped',
        'settings.quickPanel.multiple': 'Select multiple'
      }

      return translations[key] ?? key
    }
  })
}))

const createKnowledgeBase = (
  overrides: Partial<KnowledgeBase> & Pick<KnowledgeBase, 'id' | 'name'> & { itemCount?: number }
): KnowledgeBase =>
  ({
    itemCount: 0,
    emoji: undefined,
    ...overrides
  }) as KnowledgeBase

function createInputAdapter(initialText = '', initialCursor = initialText.length) {
  let text = initialText
  let cursor = initialCursor
  const listeners = new Set<Parameters<NonNullable<QuickPanelInputAdapter['subscribeInput']>>[0]>()

  const adapter: QuickPanelInputAdapter = {
    getText: () => text,
    getCursorOffset: () => cursor,
    insertText: vi.fn((insertedText: string) => {
      text = `${text.slice(0, cursor)}${insertedText}${text.slice(cursor)}`
      cursor += insertedText.length
      listeners.forEach((listener) => listener())
    }),
    deleteTriggerRange: vi.fn(({ from, to }) => {
      text = `${text.slice(0, from)}${text.slice(to)}`
      cursor = cursor <= from ? cursor : Math.max(from, cursor - (to - from))
      listeners.forEach((listener) => listener())
    }),
    focus: vi.fn(),
    subscribeInput: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }

  const syncManagedTokenText = (nextText: string, nextCursor = nextText.length) => {
    text = nextText
    cursor = nextCursor
    listeners.forEach((listener) => listener({ cause: 'state-sync' }))
  }

  return { adapter, syncManagedTokenText }
}

function QuickPanelBridge({
  inputAdapter,
  onContext
}: {
  inputAdapter: QuickPanelInputAdapter
  onContext: (context: QuickPanelContextType) => void
}) {
  const quickPanel = useQuickPanel()

  useEffect(() => {
    onContext(quickPanel)
  }, [onContext, quickPanel])

  return <QuickPanelView inputAdapter={inputAdapter} />
}

function ControlledKnowledgeBaseRuntime({
  launcher,
  onSelect,
  configuredIds = ['kb-1', 'kb-2'],
  initialSelection = []
}: {
  launcher: ToolLauncherApi
  onSelect: (bases: KnowledgeBase[]) => void
  configuredIds?: string[]
  initialSelection?: KnowledgeBase[]
}) {
  const [selectedBases, setSelectedBases] = useState(initialSelection)

  return (
    <KnowledgeBaseToolRuntime
      launcher={launcher}
      configuredKnowledgeBaseIds={configuredIds}
      selectedBases={selectedBases}
      onSelect={(bases) => {
        onSelect(bases)
        setSelectedBases(bases)
      }}
    />
  )
}

function renderKnowledgePanel(configuredIds: string[], initialSelection: KnowledgeBase[] = []) {
  const input = createInputAdapter()
  const onSelect = vi.fn()
  let quickPanel: QuickPanelContextType | undefined
  let registeredLauncher: Parameters<ToolLauncherApi['registerLaunchers']>[0][number] | undefined
  const launcher: ToolLauncherApi = {
    registerLaunchers: vi.fn((entries) => {
      registeredLauncher = entries[0]
      return vi.fn()
    })
  }
  const view = () => (
    <QuickPanelProvider>
      <ControlledKnowledgeBaseRuntime
        launcher={launcher}
        onSelect={onSelect}
        configuredIds={configuredIds}
        initialSelection={initialSelection}
      />
      <QuickPanelBridge inputAdapter={input.adapter} onContext={(context) => (quickPanel = context)} />
    </QuickPanelProvider>
  )
  const { rerender } = render(view())
  act(() => {
    registeredLauncher!.action!({
      inputAdapter: input.adapter,
      quickPanel: quickPanel!,
      queryAnchor: 0,
      source: 'popover'
    })
  })
  return { input, onSelect, refresh: () => rerender(view()) }
}

describe('KnowledgeBaseToolRuntime QuickPanel integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.language = 'en'
    mocks.groups = []
    mocks.isGroupsLoading = false
    mocks.knowledgeBases = [
      createKnowledgeBase({ id: 'kb-1', name: 'Knowledge One', itemCount: 2 }),
      createKnowledgeBase({ id: 'kb-2', name: 'Knowledge Two', itemCount: 5 })
    ]
  })

  it('shows Ungrouped while groups are unavailable and refreshes the open panel when they arrive', async () => {
    mocks.knowledgeBases = [
      createKnowledgeBase({ id: 'a1', name: 'Architecture', groupId: 'engineering' }),
      createKnowledgeBase({ id: 'a2', name: 'API', groupId: 'engineering' }),
      createKnowledgeBase({ id: 'b1', name: 'Runbook', groupId: 'support' }),
      createKnowledgeBase({ id: 'scratch', name: 'Scratchpad', groupId: null })
    ]
    const { input, refresh } = renderKnowledgePanel(['a1', 'a2', 'b1', 'scratch'])
    expect(await screen.findByRole('button', { name: 'Ungrouped Select All' })).toBeInTheDocument()
    expect(screen.getByText('Scratchpad')).toBeInTheDocument()

    mocks.groups = [
      { id: 'support', name: 'Support' },
      { id: 'engineering', name: 'Engineering' }
    ]
    refresh()
    expect(await screen.findByRole('button', { name: 'Engineering Select All' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /Select All$/ })).toEqual([
      screen.getByRole('button', { name: 'Support Select All' }),
      screen.getByRole('button', { name: 'Engineering Select All' }),
      screen.getByRole('button', { name: 'Ungrouped Select All' })
    ])

    act(() => input.adapter.insertText('Engineering'))
    expect(screen.queryByText('Runbook')).not.toBeInTheDocument()
    expect(screen.queryByText('Scratchpad')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^(Architecture|API)\b/ })).toEqual([
      screen.getByRole('button', { name: /^Architecture\b/ }),
      screen.getByRole('button', { name: /^API\b/ })
    ])

    act(() => input.adapter.insertText(' no such knowledge base'))
    expect(screen.getByText('No results')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Select All$/ })).not.toBeInTheDocument()
  })

  it('hides bulk selection until named groups arrive, then selects only the ungrouped base', async () => {
    const user = userEvent.setup()
    const scratch = createKnowledgeBase({ id: 'scratch', name: 'Scratchpad', groupId: null })
    mocks.isGroupsLoading = true
    mocks.knowledgeBases = [
      createKnowledgeBase({ id: 'a1', name: 'Architecture', groupId: 'engineering' }),
      createKnowledgeBase({ id: 'a2', name: 'API', groupId: 'engineering' }),
      createKnowledgeBase({ id: 'b1', name: 'Runbook', groupId: 'support' }),
      scratch
    ]
    const { onSelect, refresh } = renderKnowledgePanel(['a1', 'a2', 'b1', 'scratch'])

    expect(screen.getByText('Ungrouped')).toBeVisible()
    expect(screen.getByText('Scratchpad')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Select All$/ })).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()

    mocks.groups = [
      { id: 'support', name: 'Support' },
      { id: 'engineering', name: 'Engineering' }
    ]
    mocks.isGroupsLoading = false
    refresh()

    expect(screen.getByRole('button', { name: 'Support Select All' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Engineering Select All' })).toBeVisible()
    const selectUngrouped = screen.getByRole('button', { name: 'Ungrouped Select All' })
    expect(selectUngrouped).toBeVisible()
    await user.click(selectUngrouped)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith([scratch])
  })

  it('restores bulk selection in the open panel when loading completes with no named groups', () => {
    mocks.isGroupsLoading = true
    const { refresh } = renderKnowledgePanel(['kb-1', 'kb-2'])
    expect(screen.queryByRole('button', { name: 'Ungrouped Select All' })).not.toBeInTheDocument()

    mocks.isGroupsLoading = false
    refresh()

    expect(screen.getByRole('button', { name: 'Ungrouped Select All' })).toBeVisible()
  })

  it('skips group headers with the arrows and selects only the matched member with Enter', async () => {
    mocks.groups = [
      { id: 'api-docs', name: 'API Documentation' },
      { id: 'onboarding', name: 'Runtime Onboarding Book' },
      { id: 'support', name: 'Support' }
    ]
    const authentication = createKnowledgeBase({ id: 'a1', name: 'Authentication', groupId: 'api-docs' })
    const api = createKnowledgeBase({ id: 'a2', name: 'API', groupId: 'api-docs' })
    const architecture = createKnowledgeBase({ id: 'a3', name: 'Architecture', groupId: 'onboarding' })
    const runbook = createKnowledgeBase({ id: 'b1', name: 'Runbook', groupId: 'support' })
    mocks.knowledgeBases = [authentication, api, architecture, runbook]

    const input = createInputAdapter()
    const onSelect = vi.fn()
    let quickPanel: QuickPanelContextType | undefined
    let registeredLauncher: Parameters<ToolLauncherApi['registerLaunchers']>[0][number] | undefined
    const launcher: ToolLauncherApi = {
      registerLaunchers: vi.fn((entries) => {
        registeredLauncher = entries[0]
        return vi.fn()
      })
    }
    render(
      <QuickPanelProvider>
        <ControlledKnowledgeBaseRuntime
          launcher={launcher}
          onSelect={onSelect}
          configuredIds={['a1', 'a2', 'a3', 'b1']}
        />
        <QuickPanelBridge inputAdapter={input.adapter} onContext={(context) => (quickPanel = context)} />
      </QuickPanelProvider>
    )
    const openPanel = () =>
      act(() => {
        registeredLauncher!.action!({
          inputAdapter: input.adapter,
          quickPanel: quickPanel!,
          queryAnchor: 0,
          source: 'popover'
        })
      })

    openPanel()
    const body = screen.getByTestId('quick-panel-body')
    const authenticationRow = await screen.findByRole('button', { name: /^Authentication\b/ })
    const apiRow = screen.getByRole('button', { name: /^API\s+0 docs/ })
    const architectureRow = screen.getByRole('button', { name: /^Architecture\b/ })
    const runbookRow = screen.getByRole('button', { name: /^Runbook\b/ })
    expect(authenticationRow).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    expect(apiRow).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    expect(architectureRow).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    expect(runbookRow).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(body, { key: 'ArrowUp' })
    expect(architectureRow).toHaveAttribute('aria-current', 'true')

    act(() => input.adapter.insertText('API'))
    expect(apiRow).toBeVisible()
    expect(authenticationRow).toBeVisible()
    expect.soft(apiRow).toAppearBefore(authenticationRow)
    expect.soft(apiRow).toHaveAttribute('aria-current', 'true')
    expect.soft(authenticationRow).not.toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(body, { key: 'Enter' })
    expect.soft(onSelect).toHaveBeenCalledExactlyOnceWith([api])

    // Editing the query after a selection closes the picker, so reopen it for the next search.
    act(() => input.adapter.deleteTriggerRange({ from: 0, to: 3 }))
    openPanel()

    act(() => input.adapter.insertText('Runbook'))
    expect(screen.queryByRole('button', { name: /^Architecture\b/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Runbook\b/ })).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(screen.getByTestId('quick-panel-body'), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onSelect).toHaveBeenLastCalledWith([api, runbook])
  })

  it('toggles the whole eligible group while filtered, including through Enter and Space', async () => {
    const user = userEvent.setup()
    mocks.groups = [
      { id: 'engineering', name: 'Engineering' },
      { id: 'support', name: 'Support' }
    ]
    const architecture = createKnowledgeBase({ id: 'a1', name: 'Architecture', groupId: 'engineering' })
    const api = createKnowledgeBase({ id: 'a2', name: 'API', groupId: 'engineering' })
    const excluded = createKnowledgeBase({ id: 'a3', name: 'Internal', groupId: 'engineering' })
    const runbook = createKnowledgeBase({ id: 'b1', name: 'Runbook', groupId: 'support' })
    mocks.knowledgeBases = [architecture, api, excluded, runbook]
    const { input, onSelect } = renderKnowledgePanel(['a1', 'a2', 'b1'], [runbook])

    act(() => input.adapter.insertText('Architecture'))
    expect(await screen.findByText('Architecture')).toBeInTheDocument()
    expect(screen.queryByText('API')).not.toBeInTheDocument()
    expect(screen.queryByText('Internal')).not.toBeInTheDocument()
    const selectAll = screen.getByRole('button', { name: 'Engineering Select All' })
    await user.click(selectAll)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith([architecture, api, runbook])

    const deselectAll = screen.getByRole('button', { name: 'Engineering Deselect All' })
    expect(deselectAll).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('quick-panel')).toHaveClass('visible')
    deselectAll.focus()
    await user.keyboard('{Enter}')
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onSelect).toHaveBeenLastCalledWith([runbook])

    screen.getByRole('button', { name: 'Engineering Select All' }).focus()
    await user.keyboard(' ')
    expect(onSelect).toHaveBeenCalledTimes(3)
    expect(onSelect).toHaveBeenLastCalledWith([architecture, api, runbook])
    expect(screen.getByTestId('quick-panel')).toHaveClass('visible')
    act(() => input.adapter.insertText(' '))
    await waitFor(() => expect(screen.getByTestId('quick-panel')).not.toHaveClass('visible'))
  })

  it('keeps the multi-select panel open while selecting, then closes it when typing resumes', async () => {
    let quickPanel: QuickPanelContextType | undefined
    const input = createInputAdapter('/knowledge')
    const onSelect = vi.fn()
    let registeredLauncher: Parameters<ToolLauncherApi['registerLaunchers']>[0][number] | undefined
    const launcher: ToolLauncherApi = {
      registerLaunchers: vi.fn((entries) => {
        registeredLauncher = entries[0]
        return vi.fn()
      })
    }

    render(
      <QuickPanelProvider>
        <ControlledKnowledgeBaseRuntime launcher={launcher} onSelect={onSelect} />
        <QuickPanelBridge inputAdapter={input.adapter} onContext={(context) => (quickPanel = context)} />
      </QuickPanelProvider>
    )

    await waitFor(() => expect(registeredLauncher).toBeDefined())
    await waitFor(() => expect(quickPanel).toBeDefined())

    registeredLauncher?.action?.({
      inputAdapter: input.adapter,
      quickPanel: quickPanel!,
      queryAnchor: 0,
      source: 'root-panel',
      triggerInfo: { type: 'input', position: 0, originalText: '/knowledge' }
    })

    await screen.findByText('Knowledge One')
    expect(input.adapter.deleteTriggerRange).toHaveBeenCalledTimes(1)
    expect(input.adapter.deleteTriggerRange).toHaveBeenCalledWith({ from: 0, to: 10 })
    expect(input.adapter.getText()).toBe('')

    fireEvent.click(screen.getByText('Knowledge One'))

    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith([mocks.knowledgeBases[0]]))
    input.syncManagedTokenText(' ')
    expect(screen.getByTestId('quick-panel')).toHaveClass('visible')
    expect(input.adapter.deleteTriggerRange).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('Knowledge Two'))

    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith([mocks.knowledgeBases[0], mocks.knowledgeBases[1]]))
    input.syncManagedTokenText('  ')
    expect(screen.getByTestId('quick-panel')).toHaveClass('visible')
    expect(input.adapter.deleteTriggerRange).toHaveBeenCalledTimes(1)

    input.adapter.insertText(' ')

    await waitFor(() => {
      expect(screen.getByTestId('quick-panel')).not.toHaveClass('visible')
    })
  })

  it('selects a knowledge base through the unified root panel', async () => {
    let quickPanel: QuickPanelContextType | undefined
    const input = createInputAdapter()
    const onSelect = vi.fn()
    let registeredLauncher: Parameters<ToolLauncherApi['registerLaunchers']>[0][number] | undefined
    const launcher: ToolLauncherApi = {
      registerLaunchers: vi.fn((entries) => {
        registeredLauncher = entries[0]
        return vi.fn()
      })
    }

    render(
      <QuickPanelProvider>
        <ControlledKnowledgeBaseRuntime launcher={launcher} onSelect={onSelect} />
        <QuickPanelBridge inputAdapter={input.adapter} onContext={(context) => (quickPanel = context)} />
      </QuickPanelProvider>
    )

    await waitFor(() => expect(registeredLauncher).toBeDefined())
    await waitFor(() => expect(quickPanel).toBeDefined())

    act(() => {
      quickPanel!.open(
        createUnifiedQuickPanelOpenOptions([registeredLauncher!], {
          inputAdapter: input.adapter,
          quickPanel: quickPanel!,
          initialSearchText: 'Knowledge One'
        })
      )
    })

    fireEvent.click(await screen.findByText('Knowledge One'))

    await waitFor(() => expect(onSelect).toHaveBeenCalledWith([mocks.knowledgeBases[0]]))
  })
})
