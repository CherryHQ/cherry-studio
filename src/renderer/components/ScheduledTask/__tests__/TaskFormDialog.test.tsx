import '@testing-library/jest-dom/vitest'
import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, cleanup, render as testingRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ScheduledTaskEntity } from '@shared/data/types/agent'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key })
}))

// Stable references: the dialog derives state from these in effects.
const data = vi.hoisted(() => {
  const conversation = {
    id: 'conversation-c',
    name: 'Conversation C',
    workspaceId: 'workspace-1',
    workspace: { type: 'user', workspaceId: 'workspace-1' }
  }
  return {
    conversation,
    byEndpoint: {
      '/agent-workspaces': [
        { id: 'workspace-1', name: 'One' },
        { id: 'workspace-2', name: 'Two' }
      ],
      '/agent-sessions': { items: [conversation] },
      '/agents/:agentId/tasks': { items: [] }
    },
    channels: { channels: [], error: undefined, isLoading: false },
    refetch: () => {}
  }
})
const { conversation } = data

// Only agent-1's conversations have loaded; SWR keeps showing them for another Agent unless told not to.
vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => ({
  ...(await importOriginal<typeof DataApiHooks>()),
  useDataChange: () => {},
  useQuery: (
    endpoint: keyof typeof data.byEndpoint,
    options?: { query?: { agentId?: string }; swrOptions?: { keepPreviousData?: boolean } }
  ) => {
    const loading =
      endpoint === '/agent-sessions' &&
      options?.query?.agentId !== 'agent-1' &&
      options?.swrOptions?.keepPreviousData === false
    return { data: loading ? undefined : data.byEndpoint[endpoint], refetch: data.refetch }
  }
}))

vi.mock('@renderer/hooks/agent/useChannels', () => ({ useChannels: () => data.channels }))

vi.mock('@renderer/components/resourceCatalog/WorkspaceSelector', () => ({
  WorkspaceSelector: ({ onChange, disabled }: { onChange: (id: string) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onChange('workspace-2')}>
      choose workspace two
    </button>
  )
}))

vi.mock('@renderer/components/PromptEditorField', () => ({
  default: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Prompt" value={value} onChange={(event) => onChange(event.target.value)} />
  )
}))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/PromptPolishActions', () => ({
  PromptPolishActions: () => null
}))

import { TaskFormDialog } from '@renderer/components/ScheduledTask/TaskFormDialog'
import type * as DataApiHooks from '@renderer/data/hooks/useDataApi'

const intersections: IntersectionObserverCallback[] = []
const render = (node: ReactNode) =>
  testingRender(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>)

beforeEach(() => {
  intersections.length = 0
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersections.push(callback)
      }
      observe() {}
      disconnect() {}
    }
  )
  mockDataApiService.get.mockImplementation(async (_path, options) => ({
    items: options?.query?.agentId === 'agent-1' ? [conversation] : [],
    nextCursor: null
  }))
})

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
})

afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
  vi.useRealTimers()
})

const AgentSelector = ({ onChange }: { onChange: (id: string) => void }) => (
  <>
    <button type="button" onClick={() => onChange('agent-1')}>
      choose agent one
    </button>
    <button type="button" onClick={() => onChange('agent-2')}>
      choose agent two
    </button>
  </>
)

const boundTask: ScheduledTaskEntity = {
  id: 'task-1',
  agentId: 'agent-1',
  name: 'Daily summary',
  prompt: 'Summarize the day',
  trigger: { kind: 'interval', ms: 3_600_000 },
  timeoutMinutes: 10,
  workspace: { type: 'user', workspaceId: 'workspace-1' },
  reuseSession: true,
  reuseSessionId: conversation.id,
  channelIds: [],
  enabled: true,
  status: 'active',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
}

describe('TaskFormDialog run mode', () => {
  // Catches the picker still showing the old conversation while the save unbinds it for the new workspace.
  it('leaves the chosen conversation when another workspace is chosen', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => true)
    render(
      <TaskFormDialog
        open
        task={boundTask}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={onUpdate}
      />
    )
    const picker = screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })
    await waitFor(() => expect(picker).toHaveTextContent('Conversation C'))

    await user.click(screen.getByRole('radio', { name: /agent\.tasks\.runMode\.new\.label/ }))
    await user.click(screen.getByRole('button', { name: 'choose workspace two' }))
    await user.click(screen.getByRole('radio', { name: /agent\.tasks\.runMode\.existing\.label/ }))

    expect(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })).toHaveTextContent(
      'agent.tasks.runMode.conversation.new'
    )
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
    expect(onUpdate).toHaveBeenCalledWith({
      workspace: { type: 'user', workspaceId: 'workspace-2' },
      reuseSessionId: null
    })
  })

  // Catches the previous Agent's conversations staying choosable while the new Agent's load.
  it("offers only the chosen Agent's conversations after the Agent changes", async () => {
    const user = userEvent.setup()
    render(
      <TaskFormDialog
        open
        agentSelector={AgentSelector}
        agents={[
          { id: 'agent-1', name: 'One' },
          { id: 'agent-2', name: 'Two' }
        ]}
        onOpenChange={vi.fn()}
        onCreate={vi.fn(async () => true)}
      />
    )
    await user.click(screen.getByRole('button', { name: 'choose agent one' }))
    await user.click(screen.getByRole('radio', { name: /agent\.tasks\.runMode\.existing\.label/ }))
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    expect(await screen.findByRole('option', { name: 'Conversation C' })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    await user.click(screen.getByRole('button', { name: 'choose agent two' }))
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    await screen.findByRole('listbox')
    expect(screen.queryByRole('option', { name: 'Conversation C' })).not.toBeInTheDocument()
  })
  // Catches the fixed first-page cutoff dropping valid selectable targets.
  it('loads a conversation beyond 200 when the list end is reached and saves its binding', async () => {
    const user = userEvent.setup()
    const firstPage = Array.from({ length: 200 }, (_, index) => ({
      ...conversation,
      id: `session-${index}`,
      name: `Session ${index + 1}`
    }))
    firstPage[0] = conversation
    const last = { ...conversation, id: 'session-201', name: 'Session 201' }
    mockDataApiService.get.mockImplementation(async (_path, options) => ({
      items: options?.query?.cursor ? [last] : firstPage,
      nextCursor: options?.query?.cursor ? null : 'next-page'
    }))
    const onUpdate = vi.fn(async () => true)
    render(
      <TaskFormDialog
        open
        task={boundTask}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={onUpdate}
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    await screen.findByRole('option', { name: 'Session 200' })
    expect(screen.queryByRole('option', { name: 'Session 201' })).not.toBeInTheDocument()
    await act(async () => {
      intersections.at(-1)?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await user.click(await screen.findByRole('option', { name: 'Session 201' }))
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
    expect(onUpdate).toHaveBeenCalledWith({ reuseSessionId: last.id })
  })

  // Catches repeated requests after a failed page and a retry accidentally changing the binding.
  it('lets the user retry a failed next page without changing the chosen conversation', async () => {
    const user = userEvent.setup()
    let attempts = 0
    mockDataApiService.get.mockImplementation(async (_path, options) => {
      if (!options?.query?.cursor) return { items: [conversation], nextCursor: 'next-page' }
      if (++attempts === 1) throw new Error('Page unavailable')
      return { items: [{ ...conversation, id: 'later', name: 'Recovered conversation' }], nextCursor: null }
    })
    render(
      <TaskFormDialog
        open
        task={boundTask}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={vi.fn()}
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    await screen.findByRole('option', { name: 'Conversation C' })
    await act(async () => {
      intersections.at(-1)?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    await user.click(await screen.findByRole('option', { name: 'common.retry' }))
    expect(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })).toHaveTextContent(
      'Conversation C'
    )
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    expect(await screen.findByRole('option', { name: 'Recovered conversation' })).toBeInTheDocument()
    expect(attempts).toBe(2)
  })
  // Catches a cold form showing no selected name for a saved target beyond page one.
  it('restores the saved conversation beyond page one without opening the list', async () => {
    const last = { ...conversation, id: 'session-201', name: 'Saved conversation 201' }
    mockDataApiService.get.mockImplementation(async (_path, options) => ({
      items: options?.query?.cursor ? [last] : [conversation],
      nextCursor: options?.query?.cursor ? null : 'next-page'
    }))
    render(
      <TaskFormDialog
        open
        task={{ ...boundTask, reuseSessionId: last.id }}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={vi.fn()}
      />
    )
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })).toHaveTextContent(
        'Saved conversation 201'
      )
    )
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })
})

describe('TaskFormDialog one-time schedule', () => {
  const agents = [{ id: 'agent-1', name: 'Agent' }]
  const task: ScheduledTaskEntity = {
    ...boundTask,
    trigger: { kind: 'once', at: new Date(2026, 11, 22, 12, 49, 45, 550).getTime() }
  }

  it.each(['hour first', 'minute first', 'calendar first'])(
    'creates a task at the start of the displayed minute with %s entry',
    async (order) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(2026, 11, 22, 12, 48, 45, 550))
      const user = userEvent.setup()
      const onCreate = vi.fn(async () => true)
      render(<TaskFormDialog open agents={agents} onOpenChange={vi.fn()} onCreate={onCreate} />)

      await user.type(screen.getByPlaceholderText('agent.tasks.name.placeholder'), 'Summary')
      await user.type(screen.getByLabelText('Prompt'), 'Summarize')
      await user.click(screen.getByRole('combobox', { name: 'agent.tasks.frequency.label' }))
      await user.click(screen.getByRole('option', { name: 'agent.tasks.schedule.once' }))
      await user.click(screen.getByRole('button', { name: 'agent.tasks.oncePlaceholder' }))
      if (order === 'calendar first') await user.click(screen.getByText('22'))
      const enterHour = () => user.type(screen.getByLabelText('agent.tasks.schedule.hour'), '{Control>}a{/Control}12')
      if (order !== 'minute first') await enterHour()
      await user.type(screen.getByLabelText('agent.tasks.schedule.minute'), '{Control>}a{/Control}49')
      if (order === 'minute first') await enterHour()
      await user.keyboard('{Escape}')
      await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))

      expect(onCreate).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({
          trigger: { kind: 'once', at: new Date(2026, 11, 22, 12, 49).getTime() }
        })
      )
    }
  )

  it('clears hidden seconds and milliseconds when the minute changes', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => true)
    render(<TaskFormDialog open task={task} agents={agents} onOpenChange={vi.fn()} onUpdate={onUpdate} />)

    await user.click(screen.getByRole('button', { name: '2026-12-22 12:49' }))
    await user.type(screen.getByLabelText('agent.tasks.schedule.minute'), '{Control>}a{/Control}50')
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))

    expect(onUpdate).toHaveBeenCalledWith({ trigger: { kind: 'once', at: new Date(2026, 11, 22, 12, 50).getTime() } })
  })

  it('leaves an exact trigger untouched when only the name changes', async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => true)
    render(<TaskFormDialog open task={task} agents={agents} onOpenChange={vi.fn()} onUpdate={onUpdate} />)

    await user.type(screen.getByPlaceholderText('agent.tasks.name.placeholder'), ' edited')
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))

    expect(onUpdate).toHaveBeenCalledWith({ name: 'Daily summary edited' })
  })
})
