import { act, render, screen, waitFor } from '@testing-library/react'
import type * as LucideReact from 'lucide-react'
import { Globe2 } from 'lucide-react'
import { isValidElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import type { QuickPanelCallBackOptions, QuickPanelInputAdapter } from '@renderer/components/QuickPanel'

import { QuickPhrasesToolRuntime } from '../QuickPhrasesButton'

const mocks = vi.hoisted(() => ({
  createPrompt: vi.fn(),
  openSettingsTab: vi.fn(),
  quickPanelClose: vi.fn(),
  quickPanelOpen: vi.fn(),
  quickPanelUpdateList: vi.fn(),
  setTimeoutTimer: vi.fn(),
  useMutation: vi.fn(),
  useQuery: vi.fn()
}))

vi.mock('@data/hooks/useDataApi', () => ({
  useDataChange: vi.fn(),
  useMutation: (...args: unknown[]) => mocks.useMutation(...args),
  useQuery: (...args: unknown[]) => mocks.useQuery(...args)
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  PromptEditDialog: ({
    open,
    onCancel,
    onSave
  }: {
    open: boolean
    onCancel: () => void
    onSave: (data: { title: string; content: string }) => Promise<void>
  }) =>
    open ? (
      <div data-testid="prompt-edit-dialog">
        <button type="button" onClick={() => void onSave({ title: 'New prompt', content: 'New content' })}>
          save prompt
        </button>
        <button type="button" onClick={onCancel}>
          close prompt edit
        </button>
      </div>
    ) : null
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: (...args: unknown[]) => mocks.openSettingsTab(...args)
}))

vi.mock('@renderer/components/QuickPanel', () => ({
  useQuickPanelSession: () => ({
    close: mocks.quickPanelClose,
    isVisible: false,
    open: mocks.quickPanelOpen,
    symbol: '',
    updateList: mocks.quickPanelUpdateList
  })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: mocks.setTimeoutTimer
  })
}))

vi.mock('@renderer/utils/error', () => ({
  formatErrorMessageWithPrefix: (_error: unknown, prefix: string) => prefix
}))

vi.mock('lucide-react', async (importOriginal) => ({
  ...(await importOriginal<typeof LucideReact>()),
  Pencil: () => <span data-testid="pencil-icon" />,
  Plus: () => <span data-testid="plus-icon" />,
  Zap: () => <span data-testid="zap-icon" />
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

const createLauncherApi = (): ToolLauncherApi => ({
  registerLaunchers: vi.fn(() => vi.fn())
})

const actionOptions: QuickPanelCallBackOptions = {
  context: {
    open: vi.fn(),
    close: vi.fn(),
    updateItemSelection: vi.fn(),
    updateList: vi.fn(),
    updateFooterActions: vi.fn(),
    isVisible: true,
    isLoading: false,
    symbol: '/',
    list: [],
    defaultIndex: 0,
    pageSize: 7,
    multiple: false,
    fillToAvailableHeight: false,
    setFillToAvailableHeight: vi.fn(),
    dispatchKeyDown: vi.fn(() => false),
    getPanelGeneration: vi.fn(() => 0),
    registerKeyDownHandler: vi.fn(() => vi.fn())
  },
  action: 'click',
  item: { label: 'test', icon: null }
}

function getRegisteredFooterActions(launcher: ToolLauncherApi) {
  const actions = vi.mocked(launcher.registerLaunchers).mock.calls[0][1]
  if (!actions) throw new Error('Expected footer actions to be registered')
  return actions
}
import { installSyncRafMock } from '../../../../../../../tests/__mocks__/requestAnimationFrame'

let restoreRequestAnimationFrame: (() => void) | undefined
describe('QuickPhrasesToolRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    mocks.useQuery.mockReturnValue({
      data: [{ id: 'prompt-1', title: 'Prompt 1', content: 'Prompt content' }],
      error: undefined,
      isLoading: false
    })
    mocks.createPrompt.mockResolvedValue(undefined)
    mocks.useMutation.mockReturnValue({ trigger: mocks.createPrompt, isLoading: false })
    mocks.setTimeoutTimer.mockImplementation((_key: string, callback: () => void) => callback())
    restoreRequestAnimationFrame = installSyncRafMock()
  })

  afterEach(() => {
    restoreRequestAnimationFrame?.()
    restoreRequestAnimationFrame = undefined
  })

  // AC9: prompts are managed globally; the composer no longer opens a per-target binding view.
  it('offers only global prompt management next to adding a prompt', async () => {
    const launcher = createLauncherApi()

    render(<QuickPhrasesToolRuntime launcher={launcher} setInputValue={vi.fn()} />)

    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())

    const [quickPhrasesLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    expect(quickPhrasesLauncher.rootSearchItems).toEqual([
      expect.objectContaining({ label: 'Prompt 1', description: 'Prompt content' })
    ])
    act(() => {
      quickPhrasesLauncher.action?.({
        parentPanel: { list: [], symbol: '/' },
        queryAnchor: 0,
        quickPanel: {} as never,
        source: 'root-panel',
        triggerInfo: { type: 'button' }
      })
    })

    const panelOptions = mocks.quickPanelOpen.mock.calls[0][0]
    expect(panelOptions.list.map((item: { label: string }) => item.label)).toEqual(['Prompt 1'])
    expect(panelOptions.footerActions).toBeUndefined()
    const footerActions = getRegisteredFooterActions(launcher)
    expect(footerActions.map((item) => item.label)).toEqual(['common.add', 'settings.quickPanel.scope.global'])
    expect(footerActions[0]).toEqual(
      expect.objectContaining({
        ariaLabel: 'settings.prompts.add',
        tooltip: 'settings.prompts.add'
      })
    )

    const manageGlobalItem = footerActions.find(
      (item: { ariaLabel: string }) => item.ariaLabel === 'settings.prompts.manageGlobal'
    )!
    expect(isValidElement(manageGlobalItem.icon) && manageGlobalItem.icon.type === Globe2).toBe(true)
    act(() => {
      manageGlobalItem.action(actionOptions)
    })

    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/prompts')
    expect(screen.queryByTestId('prompt-edit-dialog')).not.toBeInTheDocument()
  })

  it('creates a prompt from the quick panel add modal', async () => {
    const launcher = createLauncherApi()

    render(<QuickPhrasesToolRuntime launcher={launcher} setInputValue={vi.fn()} />)

    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())

    const [quickPhrasesLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    act(() => {
      quickPhrasesLauncher.action?.({
        parentPanel: { list: [], symbol: '/' },
        queryAnchor: 0,
        quickPanel: {} as never,
        source: 'root-panel',
        triggerInfo: { type: 'button' }
      })
    })

    const footerActions = getRegisteredFooterActions(launcher)
    const addItem = footerActions.find((item: { ariaLabel: string }) => item.ariaLabel === 'settings.prompts.add')!
    act(() => {
      addItem.action(actionOptions)
    })
    screen.getByRole('button', { name: 'save prompt' }).click()

    await waitFor(() =>
      expect(mocks.createPrompt).toHaveBeenCalledWith({
        body: {
          title: 'New prompt',
          content: 'New content'
        }
      })
    )
  })

  it('restores composer focus after closing the add prompt dialog opened from quick panel', async () => {
    const launcher = createLauncherApi()
    const inputAdapter: QuickPanelInputAdapter = {
      getText: () => '',
      insertText: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }

    render(<QuickPhrasesToolRuntime launcher={launcher} setInputValue={vi.fn()} />)

    await waitFor(() => expect(launcher.registerLaunchers).toHaveBeenCalled())

    const [quickPhrasesLauncher] = vi.mocked(launcher.registerLaunchers).mock.calls[0][0]
    act(() => {
      quickPhrasesLauncher.action?.({
        parentPanel: { list: [], symbol: '/' },
        queryAnchor: 0,
        quickPanel: {} as never,
        source: 'root-panel',
        triggerInfo: { type: 'button' }
      })
    })

    const footerActions = getRegisteredFooterActions(launcher)
    const addItem = footerActions.find((item: { ariaLabel: string }) => item.ariaLabel === 'settings.prompts.add')!

    act(() => {
      addItem.action({ ...actionOptions, inputAdapter })
    })
    act(() => {
      screen.getByText('close prompt edit').click()
    })

    expect(inputAdapter.focus).toHaveBeenCalledTimes(1)
  })
})
