import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import fr from '@renderer/i18n/locales/fr-fr.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import { toast } from '@renderer/services/toast'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'

vi.unmock('@cherrystudio/ui')

const translation = vi.hoisted(() => ({ catalog: {} as Record<string, string> }))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => translation.catalog[key] ?? key })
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
  default: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Prompt" value={value} onChange={(event) => onChange(event.target.value)} />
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
  cleanup()
  translation.catalog = {}
  vi.clearAllMocks()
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
    expect(picker).toHaveTextContent('Conversation C')

    await user.click(screen.getByRole('radio', { name: /agent\.tasks\.runMode\.new\.label/ }))
    await user.click(screen.getByRole('button', { name: 'choose workspace two' }))
    await user.click(screen.getByRole('radio', { name: /agent\.tasks\.runMode\.existing\.label/ }))

    expect(screen.getByRole('combobox', { name: 'agent.tasks.runMode.conversation.label' })).toHaveTextContent(
      'agent.tasks.runMode.conversation.new'
    )
    await user.click(
      screen.getByRole('button', { name: translation.catalog['agent.tasks.save'] ?? 'agent.tasks.save' })
    )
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

describe('reserved scheduled task prompt', () => {
  it.each([
    ['create', zh],
    ['update', zh],
    ['create', fr],
    ['update', fr]
  ] as const)('rejects reserved prompts on %s with a localized toast and allows correction', async (mode, catalog) => {
    translation.catalog = catalog
    const user = userEvent.setup()
    const onUpdate = vi.fn(async () => true)
    const agents = [{ id: 'agent-1', name: 'Agent' }]
    render(
      mode === 'update' ? (
        <TaskFormDialog open task={boundTask} agents={agents} onOpenChange={vi.fn()} onUpdate={onUpdate} />
      ) : (
        <TaskFormDialog open agentLocked agents={agents} onOpenChange={vi.fn()} onCreate={onUpdate} />
      )
    )
    if (mode === 'create')
      await user.type(screen.getByPlaceholderText(catalog['agent.tasks.name.placeholder']), 'Summary')
    const input = screen.getByRole('textbox', { name: 'Prompt' })
    await user.clear(input)
    await user.type(input, mode === 'update' ? '  __heartbeat__\n' : '__heartbeat__')
    await user.click(
      screen.getByRole('button', { name: translation.catalog['agent.tasks.save'] ?? 'agent.tasks.save' })
    )
    expect(toast.error).toHaveBeenCalledWith(
      `${catalog[mode === 'create' ? 'agent.tasks.error.createFailed' : 'agent.tasks.error.updateFailed']}: ${catalog['agent.tasks.prompt.reserved']}`
    )
    expect(onUpdate).not.toHaveBeenCalled()
    await user.clear(input)
    await user.type(input, 'Check the heartbeat status')
    await user.click(
      screen.getByRole('button', { name: translation.catalog['agent.tasks.save'] ?? 'agent.tasks.save' })
    )
    if (mode === 'update') expect(onUpdate).toHaveBeenCalledWith({ prompt: 'Check the heartbeat status' })
    else
      expect(onUpdate).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({ prompt: 'Check the heartbeat status' })
      )
  })
})
