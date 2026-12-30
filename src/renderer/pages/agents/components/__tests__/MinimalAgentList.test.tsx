import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { cancelRowDrag, dropRow, hoverRow, startRowDrag, withManagerProbe } from '@test-mocks/dndDriver'
import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as MotionReact from 'motion/react'
import { type PropsWithChildren, useState } from 'react'
import { getI18n } from 'react-i18next'
import { beforeAll, expect, it, vi } from 'vitest'

import type * as DragDropRootModule from '@cherrystudio/ui/components/composites/sortable/drag-drop-root'
import { PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import { RightPanel, type RightPanelCapability, RightPanelProvider } from '@renderer/components/chat/panes/Shell'
import { PopupHost } from '@renderer/components/PopupHost'
import { createSWRTestWrapper } from '@renderer/data/hooks/__tests__/testUtils'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { ipcApi } from '@renderer/ipc'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { useMinimalAgentSessionNavigation } from '../../useMinimalAgentSessionNavigation'
import { MinimalAgentList } from '../MinimalAgentList'
import { MinimalAgentSessionDrawer } from '../MinimalAgentSessionDrawer'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useDataApi')
vi.unmock('@renderer/services/popup')
// jsdom can leave an exiting panel mounted when selection immediately changes the active session.
vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof MotionReact>()),
  AnimatePresence: ({ children }: PropsWithChildren) => <>{children}</>
}))
vi.mock('@cherrystudio/ui/components/composites/sortable/drag-drop-root', async (importOriginal) => {
  const module = await importOriginal<typeof DragDropRootModule>()
  return { ...module, DragDropRoot: withManagerProbe(module.DragDropRoot) }
})
vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgents: () => ({
    agents: [
      {
        id: 'b',
        name: 'Researcher',
        type: 'local',
        orderKey: 'a1',
        localRuntime: { providerId: 'pi-provider', presetId: 'pi-acp', enabled: true, args: [], env: {} }
      },
      { id: 'a', name: 'Writer', type: 'pi-durable', orderKey: 'a0' },
      { id: 'c', name: 'Planner', type: 'pi-durable', orderKey: 'a2' },
      { id: 'd', name: 'Reviewer', type: 'claude-code', orderKey: 'a3', configuration: { builtin_role: 'support' } },
      { id: 'legacy', name: 'Unavailable', type: 'legacy', orderKey: 'a4' }
    ],
    refetch: async () => undefined
  })
}))

beforeAll(installDndDomStubs)

const session = (id: string, agentId: string, date: string) =>
  ({ id, agentId, name: id, lastActivityAt: date }) as AgentSessionEntity
const sessions = [
  session('old', 'a', '2020-01-01'),
  session('latest', 'a', new Date().toISOString()),
  session('other', 'b', '2026-01-15')
]

function Harness({
  loadLatestSession,
  createSession = async (agentId) => session(`new:${agentId}`, agentId, '2026-03-01'),
  initialSessionId = 'none',
  externalDestination
}: {
  loadLatestSession: (agentId?: string | null) => Promise<AgentSessionEntity | null>
  createSession?: (agentId: string) => Promise<AgentSessionEntity>
  initialSessionId?: string
  externalDestination?: string
}) {
  const [selection, setSelection] = useState(initialSessionId)
  const activeSessionId = selection === 'none' ? null : selection
  const source = {
    sessions,
    isFullyLoaded: true,
    error: undefined,
    refreshError: undefined,
    reload: async () => undefined
  }
  const { agents } = useAgents()
  const navigation = useMinimalAgentSessionNavigation({
    enabled: true,
    activeSessionId,
    loadLatestSession,
    onCreate: createSession,
    onSelect: (selected) => setSelection(selected.id)
  })
  return (
    <>
      <MinimalAgentList
        source={source}
        activeSessionId={activeSessionId}
        opening={navigation.opening}
        onOpenLatestSession={navigation.openLatestSession}
        onOpenSessionList={navigation.openSessionList}
        onActiveAgentDeleted={() => setSelection('other')}
      />
      <MinimalAgentSessionDrawer
        agent={agents.find((agent) => agent.id === navigation.drawerAgentId)}
        source={source}
        activeSessionId={activeSessionId}
        onClose={navigation.closeSessionList}
        onOpen={navigation.selectFromSessionList}
      />
      {externalDestination && (
        <button type="button" onClick={() => setSelection(externalDestination)}>
          Navigate outside the sidebar
        </button>
      )}
      <output aria-label="Current conversation">{selection}</output>
    </>
  )
}

function getAgentButton(name: string) {
  // The keyboard reorder stop can share the activation button’s accessible name.
  return screen.getByLabelText(name, { selector: 'button' })
}

async function openSessionList(user: ReturnType<typeof userEvent.setup>, name: string) {
  const { t } = getI18n()
  await user.pointer({ keys: '[MouseRight]', target: getAgentButton(name) })
  await user.click(screen.getByRole('menuitem', { name: t('minimal.session_list') }))
  return screen.findByRole('dialog', { name: `${t('minimal.session_list')} ${name}` })
}

it('lists only this agent’s conversations newest first and opens the selected older conversation', async () => {
  const user = userEvent.setup()
  render(<Harness initialSessionId="latest" loadLatestSession={async () => sessions[1]} />)
  const drawer = await openSessionList(user, 'Writer')
  const rows = within(drawer).getAllByRole('listitem')
  expect(rows).toHaveLength(2)
  expect(within(rows[0]).getByRole('button', { name: /latest/, pressed: true })).toBeVisible()
  await user.click(within(rows[1]).getByRole('button', { name: /old/ }))
  await waitFor(() => expect(screen.getByLabelText('Current conversation')).toHaveTextContent('old'))
  await waitFor(() => expect(drawer).not.toBeInTheDocument())
})

it('filters the session list by title, hides empty time groups and clears the search', async () => {
  const user = userEvent.setup()
  const { t } = getI18n()
  render(<Harness initialSessionId="latest" loadLatestSession={async () => sessions[1]} />)
  const drawer = await openSessionList(user, 'Writer')
  const search = within(drawer).getByRole('searchbox')
  expect(within(drawer).getByText(t('agent.session.group.today'))).toBeVisible()
  await user.type(search, 'OLD')
  expect(within(drawer).queryByText(t('agent.session.group.today'))).not.toBeInTheDocument()
  expect(within(drawer).getByText(t('agent.session.group.earlier'))).toBeVisible()
  expect(within(drawer).getByRole('button', { name: 'old' })).toBeVisible()
  await user.type(search, 'x')
  expect(within(drawer).getByRole('status')).toHaveTextContent(t('common.no_results'))
  await user.click(within(drawer).getByRole('button', { name: t('globalSearch.clear') }))
  expect(within(drawer).getAllByRole('listitem')).toHaveLength(2)
})

it('keeps a later sidebar selection after an earlier drawer creation finishes', async () => {
  const user = userEvent.setup()
  const creation = Promise.withResolvers<AgentSessionEntity>()
  const started = Promise.withResolvers<void>()
  render(
    <Harness
      initialSessionId="latest"
      loadLatestSession={async (id) => (id === 'b' ? sessions[2] : null)}
      createSession={() => {
        started.resolve()
        return creation.promise
      }}
    />
  )
  const drawer = await openSessionList(user, 'Writer')
  await user.click(within(drawer).getByRole('button', { name: getI18n().t('chat.add.topic.title') }))
  await started.promise
  await waitFor(() => expect(drawer).not.toBeInTheDocument())
  await user.click(getAgentButton('Researcher'))
  await waitFor(() => expect(screen.getByLabelText('Current conversation')).toHaveTextContent('other'))

  await act(async () => creation.resolve(session('new:a', 'a', '2026-03-01')))
  expect(screen.getByLabelText('Current conversation')).toHaveTextContent('other')
})

it('resumes the latest conversation without opening the profile when the selected agent is clicked', async () => {
  const user = userEvent.setup()
  const profile = {
    component: () => <div>Agent profile content</div>,
    resolve: () => ({
      id: PROFILE_PANE_ID,
      instanceKey: 'writer-profile',
      title: 'Agent profile',
      readiness: 'ready',
      headerMode: 'content'
    })
  } satisfies RightPanelCapability<null>
  render(
    <RightPanelProvider capabilities={[profile]} scope={null}>
      <Harness initialSessionId="old" loadLatestSession={async () => sessions[1]} />
      <RightPanel />
    </RightPanelProvider>
  )
  const writer = screen.getByRole('button', { name: 'Writer', pressed: true })
  await user.click(writer)
  await waitFor(() => expect(screen.getByLabelText('Current conversation')).toHaveTextContent('latest'))
  expect(screen.queryByText('Agent profile content')).not.toBeInTheDocument()
})

it.each([null, sessions[1]])('ignores an old latest-session lookup after external navigation (%o)', async (result) => {
  const user = userEvent.setup()
  const latest = Promise.withResolvers<AgentSessionEntity | null>()
  render(<Harness initialSessionId="latest" externalDestination="other" loadLatestSession={() => latest.promise} />)
  await user.click(getAgentButton('Writer'))
  await user.click(screen.getByRole('button', { name: 'Navigate outside the sidebar' }))

  await act(async () => latest.resolve(result))
  expect(screen.getByLabelText('Current conversation')).toHaveTextContent('other')
})

it('saves keyboard reordering without adding an interactive drag overlay', async () => {
  render(<Harness loadLatestSession={async () => null} />)
  await startRowDrag('a')
  let dropped = false
  try {
    const overlay = document.querySelector<HTMLElement>('[data-dnd-overlay]')!
    expect(within(overlay).getByText('Writer')).toBeInTheDocument()
    expect(within(overlay).queryByRole('button', { hidden: true })).not.toBeInTheDocument()
    await hoverRow('b', 'after')
    await dropRow()
    dropped = true
    await waitFor(() =>
      expect(mockDataApiService.patch).toHaveBeenCalledWith(
        '/agents/a/order',
        expect.objectContaining({ body: { after: 'b' } })
      )
    )
  } finally {
    if (!dropped) await cancelRowDrag()
  }
})

it('shows available agents in their saved order and resumes their latest conversation', async () => {
  const user = userEvent.setup()
  render(<Harness loadLatestSession={async (id) => (id === 'a' ? sessions[1] : null)} />)
  expect(
    screen
      .getAllByRole('button')
      .filter((button) => button instanceof HTMLButtonElement && button.hasAttribute('aria-pressed'))
      .map((button) => button.getAttribute('aria-label'))
  ).toEqual(['Writer', 'Researcher', 'Planner', 'Reviewer'])
  await user.click(getAgentButton('Writer'))
  await waitFor(() => expect(screen.getByLabelText('Current conversation')).toHaveTextContent('latest'))
  await user.click(getAgentButton('Planner'))
  expect(screen.getByLabelText('Current conversation')).toHaveTextContent('new:c')
})

it('distinguishes local agents by an accessible label without changing the row name', () => {
  const { t } = getI18n()
  render(<Harness loadLatestSession={async () => null} />)
  const badge = { name: t('local_agents.badge') }
  const researcher = getAgentButton('Researcher')
  expect(researcher).toHaveAccessibleName('Researcher')
  expect(within(researcher).getByRole('img', badge)).toBeVisible()
  expect(within(getAgentButton('Writer')).queryByRole('img', badge)).not.toBeInTheDocument()
})

it('does not request conversation messages just to display the agent list', async () => {
  const { Wrapper } = createSWRTestWrapper()
  const readMessages = vi.fn()
  await mockDataApiService.get.withImplementation(
    async (path) => {
      if (/^\/agent-sessions\/[^/]+\/messages$/.test(path)) readMessages(path)
      return { items: [] }
    },
    async () => {
      await act(async () => {
        render(<Harness loadLatestSession={async () => null} />, { wrapper: Wrapper })
      })
      expect(getAgentButton('Writer')).toBeVisible()
      expect(readMessages).not.toHaveBeenCalled()
    }
  )
})

it('opens actions for the right-clicked agent without changing the current conversation', async () => {
  const user = userEvent.setup()
  const editing = Promise.withResolvers<unknown>()
  const unsubscribe = EventEmitter.on(EVENT_NAMES.OPEN_RESOURCE_EDIT_DIALOG, editing.resolve)
  try {
    render(<Harness initialSessionId="latest" loadLatestSession={async () => null} />)
    const researcher = getAgentButton('Researcher')
    const { t } = getI18n()

    await user.pointer({ keys: '[MouseRight]', target: researcher })
    expect(screen.queryByRole('menuitem', { name: t('agent.session.new') })).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: t('agent.edit.title') }))
    await expect(editing.promise).resolves.toEqual({ kind: 'agent', id: 'b' })
    expect(screen.getByRole('button', { name: 'Writer', pressed: true })).toBeVisible()

    const drawer = await openSessionList(user, 'Researcher')
    expect(within(drawer).getByRole('button', { name: /other/ })).toBeVisible()
    expect(screen.getByLabelText('Current conversation')).toHaveTextContent('latest')
    await user.click(within(drawer).getByRole('button', { name: t('chat.add.topic.title') }))
    await waitFor(() => expect(screen.getByLabelText('Current conversation')).toHaveTextContent('new:b'))
    await waitFor(() => expect(drawer).not.toBeInTheDocument())
  } finally {
    unsubscribe()
  }
})

it.each(['cancel', 'archive'] as const)(
  'requires related sessions when archiving an agent in minimal mode (%s)',
  async (action) => {
    const user = userEvent.setup()
    const { t } = getI18n()
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const request = vi
      .spyOn(ipcApi, 'request')
      .mockResolvedValue({ deleted: true, deletedSessionIds: ['old', 'latest'] })
    try {
      render(
        <>
          <Harness initialSessionId="latest" loadLatestSession={async () => null} />
          <PopupHost />
        </>
      )
      await user.pointer({
        keys: '[MouseRight]',
        target: screen.getByRole('button', { name: 'Writer', pressed: true })
      })
      expect(screen.queryByRole('menuitem', { name: t('agent.session.archive.trigger') })).not.toBeInTheDocument()
      await user.click(screen.getByRole('menuitem', { name: t('common.archive') }))
      const dialog = await screen.findByRole('dialog')
      expect(request).not.toHaveBeenCalled()
      const checkbox = within(dialog).getByRole('checkbox', { name: t('conversation_owner.archive.related_sessions') })
      expect(checkbox).toBeChecked()
      expect(checkbox).toBeDisabled()
      await user.click(
        within(dialog).getByRole('button', { name: t(action === 'cancel' ? 'common.cancel' : 'common.archive') })
      )
      await waitFor(() => expect(dialog).not.toBeInTheDocument())
      if (action === 'cancel') {
        expect(request).not.toHaveBeenCalled()
        expect(screen.getByLabelText('Current conversation')).toHaveTextContent('latest')
        return
      }
      expect(request).toHaveBeenCalledExactlyOnceWith('ai.agent.delete', { agentId: 'a', deleteSessions: true })
      expect(screen.getByLabelText('Current conversation')).toHaveTextContent('other')
    } finally {
      MockUsePreferenceUtils.resetMocks()
      request.mockRestore()
    }
  }
)

it('protects a built-in Agent from being archived', async () => {
  const user = userEvent.setup()
  const { t } = getI18n()
  render(<Harness loadLatestSession={async () => null} />)
  await user.pointer({ keys: '[MouseRight]', target: getAgentButton('Reviewer') })
  expect(screen.queryByRole('menuitem', { name: t('common.archive') })).not.toBeInTheDocument()
})

it('does not create another conversation while a switch is waiting for the target history', async () => {
  const user = userEvent.setup()
  const { Wrapper } = createSWRTestWrapper()
  const history = Promise.withResolvers<{ items: [] }>()
  const historyRequested = Promise.withResolvers<void>()
  await mockDataApiService.get.withImplementation(
    async (path, options) => {
      if (path === '/agent-sessions/latest/messages' && options?.query?.limit === 50) {
        historyRequested.resolve()
        return history.promise
      }
      return { items: [] }
    },
    async () => {
      render(<Harness initialSessionId="other" loadLatestSession={async (id) => (id === 'a' ? sessions[1] : null)} />, {
        wrapper: Wrapper
      })
      await user.click(getAgentButton('Writer'))
      expect(screen.getByRole('button', { name: 'Researcher', pressed: true })).toBeVisible()
      await historyRequested.promise
      const planner = getAgentButton('Planner')
      expect(planner).toHaveAttribute('aria-disabled', 'true')
      await user.click(planner)
      expect(screen.getByLabelText('Current conversation')).toHaveTextContent('other')

      await act(async () => history.resolve({ items: [] }))
      expect(screen.getByRole('button', { name: 'Writer', pressed: true })).toBeVisible()
    }
  )
})
