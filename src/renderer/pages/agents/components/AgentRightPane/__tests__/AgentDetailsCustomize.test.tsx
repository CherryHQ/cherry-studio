import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { AgentSessionPluginProvider } from '@renderer/hooks/plugins/agentScope'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { agentSessionDetailsSlot } from '@renderer/utils/agentPluginSlots'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import { AgentSessionChangesSummary } from '../AgentSessionChangesSummary'
import { AgentRunTaskStopsProvider, AgentSessionDetailsSections } from '../AgentSessionDetailsSections'

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

beforeEach(() => MockUsePreferenceUtils.resetMocks())
afterEach(cleanup)

const preferenceKey = 'agent.details.sections'
const defaults = getDefaultValue(preferenceKey)
function mount(shortcuts: string[] = []) {
  return render(
    <AgentRunTaskStopsProvider>
      <AgentSessionDetailsSections
        navigation={shortcuts.map((label) => ({
          id: 'nav:' + label,
          visible: true,
          icon: null,
          label,
          content: <button type="button">{label}</button>
        }))}
        contextUsage={<div>Context reading</div>}
        status={{
          tasks: [],
          completedTaskCount: 0,
          totalTaskCount: 0,
          isTaskPlanActive: false,
          artifacts: [],
          runTasks: [
            { id: 'a', title: 'Review', taskType: 'subagent', status: 'pending' },
            { id: 's', title: 'Build', taskType: 'background_shell', status: 'pending' }
          ]
        }}
      />
    </AgentRunTaskStopsProvider>
  )
}

it('restores saved order and visibility while keeping empty sections configurable', () => {
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [
    { id: 'context', visible: true },
    { id: 'shells', visible: true },
    { id: 'subagents', visible: false },
    ...defaults.filter(({ id }) => !['context', 'shells', 'subagents'].includes(id))
  ])
  const view = mount()
  expect(screen.queryByRole('region', { name: 'agent.right_pane.info.subagents' })).toBeNull()
  const context = screen.getByText('Context reading')
  const shell = screen.getByRole('region', { name: 'agent.right_pane.info.shell_tasks' })
  expect(context.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  const toggles = screen.getAllByRole('switch')
  expect(toggles).toHaveLength(defaults.length)
  expect(toggles[0]).toHaveAccessibleName('agent.right_pane.info.context')
  expect(screen.getByRole('switch', { name: 'agent.right_pane.info.subagents' })).not.toBeChecked()
  fireEvent.click(screen.getByText('agent.right_pane.info.subagents'))
  view.unmount()
  mount()
  expect(screen.getByRole('region', { name: 'agent.right_pane.info.subagents' })).toBeVisible()
  expect(
    MockUsePreferenceUtils.getPreferenceValue(preferenceKey)
      .map(({ id }: { id: string }) => id)
      .slice(0, 3)
  ).toEqual(['context', 'shells', 'subagents'])
})

it('keeps customization reachable when all sections are hidden and restores the defaults', () => {
  MockUsePreferenceUtils.setPreferenceValue(
    preferenceKey,
    defaults.map((item) => ({ ...item, visible: false }))
  )
  const view = mount()
  expect(screen.queryByText('Context reading')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  const menu = screen.getByRole('dialog')
  expect(
    within(menu)
      .getAllByRole('switch')
      .every((toggle) => toggle.getAttribute('aria-checked') === 'false')
  ).toBe(true)
  fireEvent.click(within(menu).getByRole('button', { name: 'chat.input.toolbar.restore_default' }))
  view.unmount()
  mount()
  expect(screen.getByText('Context reading')).toBeVisible()
  expect(screen.getByRole('region', { name: 'agent.right_pane.info.subagents' })).toBeVisible()
  expect(MockUsePreferenceUtils.getPreferenceValue(preferenceKey)).toEqual(defaults)
})

it('keeps known saved choices and introduces missing sections without duplicate rows', () => {
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [
    { id: 'context', visible: false },
    { id: 'retired', visible: true },
    { id: 'context', visible: true }
  ])
  mount()
  expect(screen.queryByText('Context reading')).toBeNull()
  expect(screen.getByRole('region', { name: 'agent.right_pane.info.subagents' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  expect(screen.getAllByRole('switch')).toHaveLength(defaults.length)
  expect(screen.getByRole('switch', { name: 'agent.right_pane.info.context' })).not.toBeChecked()
})

it('appends desktop control to an old saved list and reset restores the default order', () => {
  const old = defaults.filter(({ id }) => id !== 'desktop_control').map((item) => ({ ...item }))
  old[0].visible = false
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, old)
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  const switches = screen.getAllByRole('switch')
  expect(switches).toHaveLength(defaults.length)
  expect(switches.at(-1)).toHaveAccessibleName('agent.right_pane.info.desktop_control.title')
  expect(switches[0]).not.toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: 'chat.input.toolbar.restore_default' }))
  expect(MockUsePreferenceUtils.getPreferenceValue(preferenceKey)).toEqual(defaults)
  expect(defaults.findIndex(({ id }) => id === 'desktop_control')).toBe(
    defaults.findIndex(({ id }) => id === 'workspace') + 1
  )
})

it('hides desktop control without stopping an application', () => {
  const stop = vi.fn()
  const row = { ownerId: 'agent:s:a', label: 'Agent', appId: 'app', status: 'active' as const }
  const content = (
    <AgentSessionDetailsSections
      status={{
        tasks: [],
        runTasks: [],
        completedTaskCount: 0,
        totalTaskCount: 0,
        isTaskPlanActive: false,
        artifacts: []
      }}
      desktopControls={[row]}
      stopDesktopControl={stop}
    />
  )
  const view = render(content)
  expect(screen.getByRole('region', { name: 'agent.right_pane.info.desktop_control.title' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  fireEvent.click(screen.getByRole('switch', { name: 'agent.right_pane.info.desktop_control.title' }))
  view.unmount()
  render(content)
  expect(screen.queryByRole('region', { name: 'agent.right_pane.info.desktop_control.title' })).toBeNull()
  expect(stop).not.toHaveBeenCalled()
})

it('keeps hidden plugin shortcuts in place while changing subscription visibility without the plugin', () => {
  const hidden = { id: 'nav:plugin:example:review', visible: false }
  const files = { id: 'nav:files', visible: true }
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [hidden, files, ...defaults])
  const content = (
    <AgentSessionDetailsSections
      navigation={[{ ...files, icon: null, label: 'Files', content: <button type="button">Files</button> }]}
      subscription={<div>Quota</div>}
      status={{
        tasks: [],
        runTasks: [],
        completedTaskCount: 0,
        totalTaskCount: 0,
        isTaskPlanActive: false,
        artifacts: []
      }}
    />
  )
  const view = render(content)
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  fireEvent.click(screen.getByRole('switch', { name: 'agent.right_pane.info.subscription_quota' }))
  view.unmount()
  render(content)
  expect(screen.queryByText('Quota')).toBeNull()
  expect(screen.getByRole('button', { name: 'Files' })).toBeVisible()
  expect(MockUsePreferenceUtils.getPreferenceValue(preferenceKey).slice(0, 2)).toEqual([hidden, files])
})

it('keeps an independently placed plugin section after context when workspace is hidden and honors its own switch', () => {
  const plugin = uiPluginRegistry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.review',
      setup(ctx) {
        ctx.slots.register(agentSessionDetailsSlot, {
          id: 'reviews',
          component: ({ renderSection }) => renderSection?.(<div>Review body</div>, 1)
        })
      }
    })
  )
  try {
    MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [
      { id: 'workspace', visible: false },
      { id: 'context', visible: true },
      { id: 'plugin:details:fixture.review:reviews', visible: true }
    ])
    const card = (
      <AgentSessionPluginProvider
        scope={{ sessionId: 'session', workspaceId: 'project', workspacePath: '/project', isStreaming: false }}>
        <AgentSessionDetailsSections
          workspaceName="Project"
          contextUsage={<div>Context reading</div>}
          status={{
            tasks: [],
            runTasks: [],
            completedTaskCount: 0,
            totalTaskCount: 0,
            isTaskPlanActive: false,
            artifacts: []
          }}
        />
      </AgentSessionPluginProvider>
    )
    const view = render(card)
    expect(screen.queryByText('Review body')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /reviews/ }))
    const body = screen.getByText('Review body')
    expect(
      screen.getByText('Context reading').compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
    fireEvent.click(screen.getByRole('switch', { name: 'reviews' }))
    view.unmount()
    const reopened = render(card)
    expect(screen.queryByRole('button', { name: /reviews/ })).toBeNull()
    expect(screen.queryByText('Review body')).toBeNull()
    expect(screen.getByText('Context reading')).toBeVisible()
    reopened.unmount()
  } finally {
    plugin.dispose()
  }
})

it('keeps an absent plugin immediately after Workspace when Browser becomes available', () => {
  const plugin = { id: 'plugin:details:fixture.review:reviews', visible: false }
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [
    { id: 'nav:files', visible: true },
    { id: 'nav:trace', visible: true },
    defaults[0],
    plugin,
    ...defaults.slice(1)
  ])
  mount(['files', 'browser', 'trace'])
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  fireEvent.click(screen.getByRole('switch', { name: 'agent.right_pane.info.context' }))
  const saved: typeof defaults = MockUsePreferenceUtils.getPreferenceValue(preferenceKey)
  expect(saved[saved.findIndex(({ id }) => id === 'workspace') + 1]).toEqual(plugin)
})

it('restores the fresh shortcut order even when Browser is unavailable during reset', () => {
  MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [{ id: 'nav:trace', visible: false }, ...defaults])
  const view = mount(['files', 'trace'])
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
  fireEvent.click(screen.getByRole('button', { name: 'chat.input.toolbar.restore_default' }))
  view.unmount()
  mount(['files', 'browser', 'trace'])
  expect(
    within(screen.getByRole('navigation'))
      .getAllByRole('button')
      .map((button) => button.textContent)
  ).toEqual(['files', 'browser', 'trace'])
})

it('renders host session changes summary, lets a plugin replace the slot with fallback, and migrates legacy saved git-changes preferences', () => {
  const openChanges = vi.fn()
  const model = {
    partial: false,
    sessionFiles: [
      {
        path: 'src/app.ts',
        previousPath: null,
        kind: 'modified' as const,
        additions: 7,
        deletions: 2,
        binary: false
      },
      {
        path: 'src/app.test.ts',
        previousPath: null,
        kind: 'modified' as const,
        additions: 3,
        deletions: 1,
        binary: false
      }
    ],
    totalAdditions: 10,
    totalDeletions: 3
  }
  const emptyStatus = {
    tasks: [],
    runTasks: [],
    completedTaskCount: 0,
    totalTaskCount: 0,
    isTaskPlanActive: false,
    artifacts: []
  }

  let pluginHasContent = false
  const plugin = uiPluginRegistry.registerPlugin(
    defineUiPlugin({
      id: 'cherry.git',
      setup(ctx) {
        ctx.slots.register(agentSessionDetailsSlot, {
          id: 'plugin.cherry.git.git-changes',
          replacesSection: 'changes',
          component: ({ fallback }) =>
            pluginHasContent ? <div data-testid="git-changes-override">Git summary</div> : <>{fallback}</>
        })
      }
    })
  )

  try {
    const renderDetails = () => (
      <AgentSessionPluginProvider
        scope={{ sessionId: 'session', workspaceId: 'project', workspacePath: '/project', isStreaming: false }}>
        <AgentSessionDetailsSections
          changesSummary={<AgentSessionChangesSummary model={model} onOpenChanges={openChanges} />}
          contextUsage={<div>Context reading</div>}
          status={emptyStatus}
        />
      </AgentSessionPluginProvider>
    )

    // Plugin empty -> falls back to host tool-call session changes summary; only one "changes" switch in Customize.
    const view = render(renderDetails())
    const hostButton = screen.getByTestId('agent-session-changes-summary')
    expect(hostButton).toHaveTextContent('+10')
    expect(hostButton).toHaveTextContent('−3')
    expect(hostButton).toHaveClass('min-h-7', 'gap-2')
    expect(hostButton.querySelector('[data-slot="item-media"]')).toHaveAttribute('data-variant', 'icon-compact')
    expect(hostButton.querySelector('svg')).toHaveClass('lucide-custom', 'text-muted-foreground')
    fireEvent.click(hostButton)
    expect(openChanges).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
    const changesSwitches = screen.getAllByRole('switch', { name: 'agent.right_pane.tabs.changes' })
    expect(changesSwitches).toHaveLength(1)
    expect(screen.queryByRole('switch', { name: 'plugin.cherry.git.git-changes' })).toBeNull()

    // Plugin publishes content -> replaces host fallback in place.
    pluginHasContent = true
    view.rerender(renderDetails())
    expect(screen.getByTestId('git-changes-override')).toBeVisible()
    expect(screen.queryByTestId('agent-session-changes-summary')).toBeNull()
    view.unmount()

    // Legacy saved preference hiding plugin:details:cherry.git:plugin.cherry.git.git-changes migrates to "changes".
    MockUsePreferenceUtils.setPreferenceValue(preferenceKey, [
      { id: 'workspace', visible: true },
      { id: 'plugin:details:cherry.git:plugin.cherry.git.git-changes', visible: false },
      { id: 'context', visible: true }
    ])
    const migrated = render(renderDetails())
    expect(screen.queryByTestId('git-changes-override')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.details.customize' }))
    expect(screen.getByRole('switch', { name: 'agent.right_pane.tabs.changes' })).not.toBeChecked()
    migrated.unmount()
  } finally {
    plugin.dispose()
  }
})

it('shows localized partial label instead of +0 -0 for unknown replace_all counts and marks paginated history partial', () => {
  const unknownCounts = render(
    <AgentSessionChangesSummary
      model={{
        partial: true,
        sessionFiles: [
          {
            path: 'src/replaceAll.ts',
            previousPath: null,
            kind: 'modified',
            additions: 0,
            deletions: 0,
            binary: false,
            partial: true
          }
        ],
        totalAdditions: 0,
        totalDeletions: 0
      }}
      onOpenChanges={vi.fn()}
    />
  )
  const unknownBtn = screen.getByTestId('agent-session-changes-summary')
  expect(unknownBtn).toHaveTextContent('agent.diff.partial')
  expect(unknownBtn).not.toHaveTextContent('+0')
  expect(unknownBtn).not.toHaveTextContent('−0')
  expect(unknownBtn).toHaveAttribute('aria-label', expect.stringContaining('agent.diff.partial'))
  unknownCounts.unmount()

  const paginated = render(
    <AgentSessionChangesSummary
      model={{
        partial: true,
        sessionFiles: [
          {
            path: 'src/loaded.ts',
            previousPath: null,
            kind: 'modified',
            additions: 5,
            deletions: 2,
            binary: false
          }
        ],
        totalAdditions: 5,
        totalDeletions: 2
      }}
      onOpenChanges={vi.fn()}
    />
  )
  const paginatedBtn = screen.getByTestId('agent-session-changes-summary')
  expect(paginatedBtn).toHaveTextContent('agent.diff.partial')
  expect(paginatedBtn).toHaveTextContent('+5')
  expect(paginatedBtn).toHaveTextContent('−2')
  expect(paginatedBtn).toHaveAttribute('aria-label', expect.stringContaining('agent.diff.partial'))
  paginated.unmount()
})
