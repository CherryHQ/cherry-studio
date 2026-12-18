import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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
vi.mock('@renderer/data/hooks/useDataApi', () => ({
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

vi.mock('@renderer/components/PromptEditorField', () => ({ default: () => null }))
vi.mock('@renderer/components/resourceCatalog/dialogs/components/PromptPolishActions', () => ({
  PromptPolishActions: () => null
}))

import { TaskFormDialog } from '@renderer/components/ScheduledTask/TaskFormDialog'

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

it('distinguishes same-named conversations by directory before selection and saves the chosen session', async () => {
  const original = data.byEndpoint['/agent-sessions'].items
  const north = {
    ...conversation,
    name: 'Daily summary',
    workspace: { ...conversation.workspace, path: '/projects/North' }
  }
  const south = {
    ...north,
    id: 'conversation-south',
    workspaceId: 'workspace-2',
    workspace: { ...north.workspace, path: '/logical/South' },
    environment: { path: '/projects/South' }
  }
  data.byEndpoint['/agent-sessions'].items = [north, south]
  try {
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => true)
    const view = render(
      <TaskFormDialog
        open
        task={boundTask}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={onUpdate}
      />
    )
    await user.click(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' }))
    expect(screen.getByRole('option', { name: 'Daily summary /projects/North' })).toBeVisible()
    await user.click(screen.getByRole('option', { name: 'Daily summary /projects/South' }))
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
    expect(onUpdate).toHaveBeenCalledWith({
      reuseSessionId: south.id,
      workspace: { type: 'user', workspaceId: 'workspace-2' }
    })
    view.unmount()
    render(
      <TaskFormDialog
        open
        task={{ ...boundTask, reuseSessionId: south.id }}
        agents={[{ id: 'agent-1', name: 'Agent' }]}
        onOpenChange={vi.fn()}
        onUpdate={onUpdate}
      />
    )
    expect(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })).toHaveTextContent(
      'Daily summary/projects/South'
    )
  } finally {
    data.byEndpoint['/agent-sessions'].items = original
  }
})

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
    expect(picker).toHaveTextContent('Conversation C')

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
