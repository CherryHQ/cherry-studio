import '@testing-library/jest-dom/vitest'
import { mockDataApiService, MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { act, cleanup, render as testingRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach } from 'vitest'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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
    agentId: 'agent-1',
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
vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DataApiHooks>()
  return {
    ...actual,
    useQuery: (
      endpoint: keyof typeof data.byEndpoint | '/agent-sessions/:sessionId',
      options?: { query?: { agentId?: string }; swrOptions?: { keepPreviousData?: boolean } }
    ) => {
      if (endpoint === '/agent-sessions' || endpoint === '/agent-sessions/:sessionId')
        return actual.useQuery(endpoint, options)
      return { data: data.byEndpoint[endpoint], refetch: data.refetch }
    }
  }
})

vi.mock('@renderer/hooks/agent/useChannels', () => ({ useChannels: () => data.channels }))

vi.mock('@renderer/components/resourceCatalog/WorkspaceSelector', () => ({
  WorkspaceSelector: ({ onChange, disabled }: { onChange: (id: string) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onChange('workspace-2')}>
      choose workspace two
    </button>
  )
}))

vi.mock('@renderer/components/PromptEditorField', () => ({ default: () => null }))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/PromptPolishActions', () => ({
  PromptPolishActions: () => null
}))

import { TaskFormDialog } from '@renderer/components/ScheduledTask/TaskFormDialog'
import type * as DataApiHooks from '@renderer/data/hooks/useDataApi'

let archived = false
let readFailed = false
const render = (node: ReactNode) =>
  testingRender(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>)
beforeEach(() => {
  archived = false
  readFailed = false
  mockDataApiService.get.mockImplementation(async (path, options) => {
    if (path === '/agent-sessions/conversation-c') {
      if (archived || readFailed) throw new Error('not found uuid')
      return conversation
    }
    return { items: archived || options?.query?.agentId !== 'agent-1' ? [] : [conversation] }
  })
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
  cleanup()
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
})

// Catches stale selectable conversations and invalid bindings after an archive event.
it('removes an archived conversation and requires an explicit replacement before saving', async () => {
  const user = userEvent.setup()
  const onUpdate = vi.fn(async () => true)
  render(
    <TaskFormDialog
      open
      task={boundTask}
      agents={[{ id: 'agent-1', name: 'One' }]}
      onOpenChange={vi.fn()}
      onUpdate={onUpdate}
    />
  )
  await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
  await screen.findByRole('option', { name: 'Conversation C' })
  await user.keyboard('{Escape}')
  archived = true
  await act(async () => {
    MockDataApiUtils.emitDataChange([{ endpoint: '/agent-sessions', kind: 'membership', entityIds: [conversation.id] }])
  })
  await screen.findByText('agent.tasks.runMode.conversation.unavailable')
  await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
  await waitFor(() => expect(screen.queryByRole('option', { name: 'Conversation C' })).not.toBeInTheDocument())
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
  expect(onUpdate).not.toHaveBeenCalled()
  expect(screen.queryByText(/not found uuid/)).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
  await user.click(screen.getByRole('option', { name: 'agent.tasks.runMode.conversation.new' }))
  await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
  expect(onUpdate).toHaveBeenCalledWith({ reuseSessionId: null })
})

// Catches selecting a stale unbound option after the session list changes.
it('refreshes unselected conversations after archive notifications', async () => {
  const user = userEvent.setup()
  render(
    <TaskFormDialog
      open
      task={{ ...boundTask, reuseSessionId: null }}
      agents={[{ id: 'agent-1', name: 'One' }]}
      onOpenChange={vi.fn()}
      onUpdate={vi.fn()}
    />
  )
  await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
  await screen.findByRole('option', { name: 'Conversation C' })
  archived = true
  await act(async () => {
    MockDataApiUtils.emitDataChange([{ endpoint: '/agent-sessions', kind: 'membership', entityIds: [conversation.id] }])
  })
  await waitFor(() => expect(screen.queryByRole('option', { name: 'Conversation C' })).not.toBeInTheDocument())
  expect(screen.getByRole('option', { name: 'agent.tasks.runMode.conversation.new' })).toBeInTheDocument()
})

// Catches a temporary read failure permanently preventing correction of the task.
it('recovers a selected conversation after a temporary read failure', async () => {
  const user = userEvent.setup()
  const onUpdate = vi.fn(async () => true)
  render(
    <TaskFormDialog
      open
      task={boundTask}
      agents={[{ id: 'agent-1', name: 'One' }]}
      onOpenChange={vi.fn()}
      onUpdate={onUpdate}
    />
  )
  await user.type(screen.getByPlaceholderText('agent.tasks.name.placeholder'), '!')
  readFailed = true
  await act(async () => {
    MockDataApiUtils.emitDataChange([{ endpoint: '/agent-sessions', kind: 'projection', entityIds: [conversation.id] }])
  })
  await screen.findByText('agent.tasks.runMode.conversation.unavailable')
  await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
  expect(onUpdate).not.toHaveBeenCalled()
  readFailed = false
  await user.click(screen.getByRole('button', { name: 'common.retry' }))
  await waitFor(() =>
    expect(screen.queryByText('agent.tasks.runMode.conversation.unavailable')).not.toBeInTheDocument()
  )
  await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
  expect(onUpdate).toHaveBeenCalledWith({ name: boundTask.name + '!' })
})

// Catches Save racing a pending validation of the chosen conversation.
it('waits for the selected conversation to finish loading before enabling save', async () => {
  let finish!: (value: typeof conversation) => void
  mockDataApiService.get.mockImplementation(async (path) =>
    path === '/agent-sessions/conversation-c'
      ? new Promise((resolve) => {
          finish = resolve
        })
      : { items: [conversation] }
  )
  render(
    <TaskFormDialog
      open
      task={boundTask}
      agents={[{ id: 'agent-1', name: 'One' }]}
      onOpenChange={vi.fn()}
      onUpdate={vi.fn()}
    />
  )
  const save = screen.getByRole('button', { name: 'agent.tasks.save' })
  await waitFor(() => expect(save).toBeDisabled())
  await act(async () => {
    finish(conversation)
  })
  await waitFor(() => expect(save).toBeEnabled())
})
