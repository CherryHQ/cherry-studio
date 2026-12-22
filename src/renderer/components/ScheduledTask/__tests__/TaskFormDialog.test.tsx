import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'

vi.mock('@renderer/services/toast', () => ({ toast: { warning: vi.fn() } }))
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

vi.mock('@renderer/components/PromptEditorField', () => ({
  default: ({ onChange }: { onChange: (value: string) => void }) => (
    <textarea aria-label="Prompt" onChange={(event) => onChange(event.target.value)} />
  )
}))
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
  vi.clearAllMocks()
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

describe('scheduled task model warnings', () => {
  it('warns before and after saving a task with an unconfigured agent', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn(async () => true)
    render(
      <TaskFormDialog
        open
        agentSelector={AgentSelector}
        agents={[{ id: 'agent-1', name: 'Cherry Assistant', model: null }]}
        onOpenChange={vi.fn()}
        onCreate={onCreate}
      />
    )
    await user.click(screen.getByRole('button', { name: 'choose agent one' }))
    expect.soft(screen.queryByText('agent.tasks.agent.noModelWarning')).toBeVisible()
    await user.type(screen.getByPlaceholderText('agent.tasks.name.placeholder'), 'QA Run Test')
    await user.type(screen.getByLabelText('Prompt'), '只回复 OK')
    await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
    expect(onCreate).toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'create-task',
        title: 'agent.tasks.agent.noModelSavedTitle',
        description: 'agent.tasks.agent.noModelWarning'
      })
    )
  })

  it.each([
    { type: 'claude-code', model: null, modelName: null, warn: true },
    { type: 'claude-code', model: 'provider::custom', modelName: null, warn: false },
    { type: 'claude-code', model: 'provider::active', modelName: 'Active', warn: false },
    { type: 'local', model: null, modelName: null, warn: false }
  ] as const)(
    'warns on update only for unavailable models ($type, $model)',
    async ({ type, model, modelName, warn }) => {
      const user = userEvent.setup()
      const onUpdate = vi.fn(async () => true)
      render(
        <TaskFormDialog
          open
          task={boundTask}
          agents={[{ id: boundTask.agentId, name: 'Agent', type, model, modelName }]}
          onOpenChange={vi.fn()}
          onUpdate={onUpdate}
        />
      )
      expect.soft(!!screen.queryByText('agent.tasks.agent.noModelWarning')).toBe(warn)
      await user.type(screen.getByPlaceholderText('agent.tasks.name.placeholder'), ' updated')
      await user.click(screen.getByRole('button', { name: 'agent.tasks.save' }))
      expect(onUpdate).toHaveBeenCalled()
      if (warn) expect(toast.warning).toHaveBeenCalledWith(expect.objectContaining({ key: 'update-task' }))
      else expect(toast.warning).not.toHaveBeenCalled()
    }
  )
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
