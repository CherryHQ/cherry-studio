import { act, fireEvent, render as renderView, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { loggerService } from '@logger'
import { ComputerUseAppIcons } from '@renderer/components/chat/messages/tools/automation/ComputerUseAppIcons'
import enUsCatalog from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { externalOpenTargetService } from '@renderer/services/externalOpenTargetService'
import { toast } from '@renderer/services/toast'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import type { AgentRightPaneStatus, AgentRunTask } from '../agentRightPaneProjection'
import { AgentRunTaskStopsProvider, AgentSessionDetailsSections } from '../AgentSessionDetailsSections'

vi.mock('@cherrystudio/ui', async (original) => original())

function render(ui: ReactElement) {
  return renderView(ui, { wrapper: AgentRunTaskStopsProvider })
}

const requestedI18nKeys = new Set<string>()
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      requestedI18nKeys.add(key)
      if (!params) return key
      return `${key}:${Object.entries(params)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',')}`
    }
  })
}))
afterEach(() => {
  requestedI18nKeys.clear()
  vi.restoreAllMocks()
})

function status(runTasks: AgentRunTask[]): AgentRightPaneStatus {
  return { runTasks, tasks: [], completedTaskCount: 0, totalTaskCount: 0, isTaskPlanActive: false, artifacts: [] }
}

// Catches SDK task types disappearing or being counted twice in different sections.
it('keeps unknown tasks visible and separates workflows and shell tasks from subagents', () => {
  render(
    <AgentSessionDetailsSections
      status={status([
        { id: 'a', title: 'Inspect source', status: 'pending', taskType: 'subagent' },
        { id: 'w', title: 'Workflow task', status: 'pending', taskType: 'local_workflow', subagentType: 'review' },
        { id: 's', title: 'Shell task', status: 'pending', taskType: 'background_shell' },
        { id: 'u', title: 'Unknown task', status: 'pending', taskType: 'future_sdk_task' }
      ])}
    />
  )
  for (const title of ['Inspect source', 'Workflow task', 'Shell task', 'Unknown task']) {
    expect(screen.getAllByText(title)).toHaveLength(1)
  }
  expect(screen.queryByRole('region', { name: 'agent.right_pane.info.plan' })).toBeNull()
  expect(screen.queryByRole('region', { name: 'agent.right_pane.info.artifacts' })).toBeNull()
})

// Catches completed work burying live or failing tasks while keeping finished tasks behind a disclosure.
it('orders running, failed and pending tasks first and keeps finished tasks behind disclosure', () => {
  render(
    <AgentSessionDetailsSections
      onOpenFlow={() => {}}
      status={status([
        { id: 'c', title: 'Completed review', status: 'completed', taskType: 'subagent', toolUseId: 'c' },
        { id: 's', title: 'Stopped review', status: 'stopped', taskType: 'subagent', toolUseId: 's' },
        { id: 'p', title: 'Pending review', status: 'pending', taskType: 'subagent', toolUseId: 'p' },
        { id: 'e', title: 'Failed review', status: 'error', taskType: 'subagent', toolUseId: 'e' },
        { id: 'r', title: 'Running review', status: 'in_progress', taskType: 'subagent', toolUseId: 'r' }
      ])}
    />
  )
  expect(screen.getAllByRole('button', { name: /review/ }).map((task) => task.textContent)).toEqual([
    'Running review',
    'Failed review',
    'Pending review'
  ])
  fireEvent.click(screen.getByRole('button', { name: /agent.right_pane.info.finished_tasks/ }))
  expect(screen.getAllByRole('button', { name: /review/ }).map((task) => task.textContent)).toEqual([
    'Running review',
    'Failed review',
    'Pending review',
    'Completed review',
    'Stopped review'
  ])
  const catalog = enUsCatalog as Record<string, string>
  const missingKeys = [...requestedI18nKeys].filter(
    (key) => !catalog[key]?.trim() && !catalog[`${key}_one`]?.trim() && !catalog[`${key}_other`]?.trim()
  )
  expect(missingKeys).toEqual([])
})

it('shows the project name and worktree environment name on separate rows', () => {
  render(
    <AgentSessionDetailsSections
      workspaceName="Project"
      environmentName="cherry/worktree-f9a4e4"
      workspacePath="/worktrees/cherry-worktree-f9a4e4"
      status={status([])}
    />
  )
  expect(screen.getByText('Project')).toBeVisible()
  expect(screen.getByText('cherry/worktree-f9a4e4')).toBeVisible()
})

it('keeps subagent details off the row and exposes the summary on keyboard focus', async () => {
  render(
    <AgentSessionDetailsSections
      status={status([
        {
          id: 's1',
          title: 'Researcher',
          summary: 'Found 3 protocol gaps',
          status: 'completed',
          taskType: 'subagent'
        },
        {
          id: 's2',
          title: 'Same text',
          summary: 'Same text',
          status: 'in_progress',
          taskType: 'subagent'
        }
      ])}
    />
  )
  fireEvent.click(screen.getByRole('button', { name: /agent.right_pane.info.finished_tasks/ }))
  expect(screen.getAllByText('Same text')).toHaveLength(1)
  expect(screen.queryByText('Found 3 protocol gaps')).toBeNull()
  const user = userEvent.setup()
  screen.getByRole('button', { name: /agent.right_pane.info.finished_tasks/ }).focus()
  await user.tab()
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Found 3 protocol gaps')
})

describe('runtime-owned task settlement', () => {
  // Catches a Stop click claiming completion before the runtime settles, or allowing duplicate clicks.
  it('keeps the running state and disables Stop until a terminal event replaces it', async () => {
    vi.spyOn(ipcApi, 'request').mockResolvedValue(true)
    const task: AgentRunTask = { id: 'r', title: 'Review', status: 'in_progress', taskType: 'subagent' }
    const view = render(<AgentSessionDetailsSections sessionId="session" status={status([task])} />)
    const stop = screen.getByRole('button', { name: 'agent.right_pane.status.stop_run_task' })
    fireEvent.click(stop)
    expect(stop).toBeDisabled()
    expect(screen.getByRole('img', { name: 'message.tools.status.running' })).toBeInTheDocument()
    view.rerender(<AgentSessionDetailsSections sessionId="session" status={status([{ ...task, status: 'stopped' }])} />)
    expect(screen.queryByRole('button', { name: 'agent.right_pane.status.stop_run_task' })).toBeNull()
    fireEvent.click(screen.getByText('agent.right_pane.info.subagents'))
    expect(screen.getByText('Review')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'message.tools.cancelled' })).toBeInTheDocument()
  })

  it('hides Stop for running subagents that declare canStop: false', () => {
    const unstoppable: AgentRunTask = {
      id: 'u',
      title: 'Read-only child',
      status: 'in_progress',
      taskType: 'subagent',
      canStop: false
    }
    const stoppable: AgentRunTask = {
      id: 's',
      title: 'Cancellable child',
      status: 'in_progress',
      taskType: 'subagent',
      canStop: true
    }
    render(<AgentSessionDetailsSections sessionId="session" status={status([unstoppable, stoppable])} />)
    expect(screen.getByText('Read-only child')).toBeInTheDocument()
    expect(screen.getByText('Cancellable child')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'agent.right_pane.status.stop_run_task' })).toHaveLength(1)
  })
})

// Catches presentation unmounts permitting a duplicate outstanding Stop request.
it('keeps Stop pending across content remounts, and allows retry after failure', async () => {
  let settle!: (accepted: boolean) => void
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        settle = resolve
      })
  )
  const task: AgentRunTask = { id: 'r', title: 'Review', status: 'in_progress', taskType: 'subagent' }
  const content = (sessionId = 'a') => <AgentSessionDetailsSections sessionId={sessionId} status={status([task])} />
  const view = render(content())
  const stop = () => screen.getByRole('button', { name: 'agent.right_pane.status.stop_run_task' })
  fireEvent.click(stop())
  expect(stop()).toBeDisabled()
  view.rerender(<></>)
  view.rerender(content('b'))
  expect(stop()).toBeEnabled()
  view.rerender(<></>)
  view.rerender(content())
  expect(stop()).toBeDisabled()
  fireEvent.click(stop())
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => settle(false))
  await waitFor(() => expect(stop()).toBeEnabled())
  fireEvent.click(stop())
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => settle(true))
  expect(stop()).toBeDisabled()
  expect(screen.getByRole('img', { name: 'message.tools.status.running' })).toBeInTheDocument()
})

it('shows controlled applications and their stop action', () => {
  const row = {
    ownerId: 'agent:session:agent',
    label: 'Agent',
    appId: 'browser',
    appName: 'Browser',
    status: 'active' as const
  }
  render(
    <AgentSessionDetailsSections status={status([])} desktopControls={[row]} stopDesktopControl={async () => {}} />
  )
  expect(screen.getByText('Browser')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'agent.right_pane.info.desktop_control.stop' })).toBeInTheDocument()
})

it('shows statuses and only allows stopping opening or active applications', async () => {
  const user = userEvent.setup()
  const stop = vi.fn().mockResolvedValue(undefined)
  const rows = (['opening', 'active', 'stopping', 'stopped', 'unconfirmed'] as const).map((state) => ({
    ownerId: 'agent:s:a',
    label: 'Agent',
    appId: state,
    appName: state,
    status: state
  }))
  render(<AgentSessionDetailsSections status={status([])} desktopControls={rows} stopDesktopControl={stop} />)
  for (const row of rows) expect(screen.getByText(`agent.right_pane.info.desktop_control.${row.status}`)).toBeVisible()
  const buttons = screen.getAllByRole('button', { name: 'agent.right_pane.info.desktop_control.stop' })
  expect(buttons).toHaveLength(2)
  await user.click(buttons[1])
  expect(stop).toHaveBeenCalledWith(rows[1])
  expect(screen.queryByRole('button', { name: /allow/i })).toBeNull()
})

it('does not render a group for empty or owner-only snapshots', () => {
  const view = render(<AgentSessionDetailsSections status={status([])} desktopControls={[]} />)
  expect(screen.queryByRole('button', { name: /agent.right_pane.info.desktop_control.title/ })).toBeNull()
  view.rerender(
    <AgentSessionDetailsSections
      status={status([])}
      desktopControls={[{ ownerId: 'agent:s:a', label: 'Agent', status: 'active' }]}
    />
  )
  expect(screen.queryByRole('button', { name: /agent.right_pane.info.desktop_control.title/ })).toBeNull()
})

it('shares native app icons between session details and the tool card', async () => {
  class LoadedImage {
    complete = true
    naturalWidth = 64
    src = ''
    addEventListener() {}
    removeEventListener() {}
  }
  const originalImage = globalThis.Image
  globalThis.Image = LoadedImage as unknown as typeof Image
  let queries = 0
  const app = { id: 'finder', name: 'Finder', identity: 'com.apple.finder' }
  vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
    if (route === 'computer_use.get_call_apps') return [app]
    queries++
    return { status: 'available', icon: { mimeType: 'image/png', dataBase64: 'aWNvbg==' } }
  })
  try {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentSessionDetailsSections
          status={status([])}
          desktopControls={[
            {
              ownerId: 'agent:s:a',
              label: 'Agent',
              appId: app.id,
              appName: app.name,
              appIdentity: app.identity,
              status: 'active'
            }
          ]}
        />
        <ComputerUseAppIcons cell="12345678-1234-4234-8234-123456789abc" />
      </SWRConfig>
    )
    await waitFor(() => {
      const icons = screen.getAllByRole('img', { name: 'Finder' })
      expect(icons).toHaveLength(2)
      for (const icon of icons) expect(icon).toHaveAttribute('src', 'data:image/png;base64,aWNvbg==')
    })
    expect(queries).toBe(1)
  } finally {
    globalThis.Image = originalImage
  }
})

it('shows plan completion ratio in the section header and keeps the active step visible in preview', () => {
  const tasks = [1, 2, 3, 4, 5, 6].map((n) => ({
    id: String(n),
    title: `Step ${n}`,
    status: n <= 4 ? ('completed' as const) : n === 5 ? ('in_progress' as const) : ('pending' as const)
  }))
  render(
    <AgentSessionDetailsSections
      status={{
        tasks,
        completedTaskCount: 4,
        totalTaskCount: 6,
        isTaskPlanActive: true,
        runTasks: [],
        artifacts: []
      }}
    />
  )
  const trigger = screen.getByRole('button', { name: /agent\.right_pane\.info\.plan/ })
  expect(trigger).toHaveTextContent('agent.right_pane.status.task_count:completed=4,total=6')
  expect(screen.getByText('Step 5')).toBeInTheDocument()
  expect(screen.queryByText('Step 1')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.overview.show_all (6)' }))
  expect(screen.getByText('Step 1')).toBeInTheDocument()
  expect(screen.getByText('Step 6')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.overview.show_less' }))
  expect(screen.queryByText('Step 1')).toBeNull()
})

it('shows finished shell commands newest-first without raw taskType noise and exposes full command on focus', async () => {
  const finishedTasks: AgentRunTask[] = [1, 2, 3, 4, 5].map((n) => ({
    id: `shell-${n}`,
    title: n === 5 ? "node -e '\nconsole.log(5)\n'" : `Command ${n}`,
    summary: n === 5 ? 'Exited cleanly' : undefined,
    status: 'completed',
    taskType: 'local_bash'
  }))
  render(<AgentSessionDetailsSections status={status(finishedTasks)} />)
  expect(screen.queryByText('Command 2')).toBeNull()
  fireEvent.click(screen.getByText('agent.right_pane.info.shell_tasks'))
  expect(screen.getByText("node -e ' console.log(5) '")).toBeInTheDocument()
  expect(screen.getByText('Command 2')).toBeInTheDocument()
  expect(screen.queryByText('Command 1')).toBeNull()
  expect(screen.queryByText('local_bash')).toBeNull()

  const user = userEvent.setup()
  screen.getByRole('button', { name: /agent\.right_pane\.info\.shell_tasks/ }).focus()
  await user.tab()
  const tooltip = await screen.findByRole('tooltip')
  expect(tooltip).toHaveTextContent("node -e ' console.log(5) '")
  expect(tooltip).toHaveTextContent('Exited cleanly')

  fireEvent.click(screen.getByRole('button', { name: 'agent.right_pane.overview.show_all (5)' }))
  expect(screen.getByText('Command 1')).toBeInTheDocument()
})

describe('workspace open button', () => {
  const fileManagerTarget = { id: 'file_manager', kind: 'file_manager' as const }

  it.each(['system', 'user'] as const)(
    'opens a %s workspace via a single ai.agent.session.workspace.open IPC without passing paths',
    async (workspaceType) => {
      const user = userEvent.setup()
      const calls: Array<{ route: string; payload: unknown }> = []
      const workspacePath =
        workspaceType === 'system' ? '/data/Agents/system/2026-12-29/session-1' : '/home/alice/project'
      const rememberPreference = vi.spyOn(externalOpenTargetService, 'rememberPreference')
      vi.spyOn(ipcApi, 'request').mockImplementation(async (route, payload) => {
        if (route === 'external_app.target.list') {
          return { pathKind: 'directory', recommendedTargetId: 'file_manager', targets: [fileManagerTarget] }
        }
        calls.push({ route, payload })
        return undefined
      })
      const toastError = vi.spyOn(toast, 'error').mockClear()

      render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <AgentSessionDetailsSections
            sessionId="session-1"
            workspaceType={workspaceType}
            workspaceName={workspaceType === 'user' ? 'My Project' : undefined}
            workspacePath={workspacePath}
            status={status([])}
          />
        </SWRConfig>
      )

      const button = await screen.findByRole('button', { name: /common\.open_in/ })
      await waitFor(() => expect(button).toBeEnabled())
      await user.click(button)

      await waitFor(() =>
        expect(calls).toEqual([
          { route: 'ai.agent.session.workspace.open', payload: { sessionId: 'session-1', targetId: 'file_manager' } }
        ])
      )
      expect(rememberPreference).toHaveBeenCalledWith(workspacePath, 'directory', 'file_manager')
      expect(toastError).not.toHaveBeenCalled()
    }
  )

  it.each([
    {
      name: 'workspace unavailable',
      error: new IpcError(aiErrorCodes.AI_AGENT_SESSION_WORKSPACE_UNAVAILABLE, 'EACCES: /secret/path'),
      expectedToast: 'agent.session.workspace_open.prepare_failed'
    },
    {
      name: 'session not found',
      error: new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, 'Session missing'),
      expectedToast: 'agent.session.workspace_open.session_not_found'
    },
    {
      name: 'open target unavailable',
      error: new IpcError('FILE_OPEN_TARGET_UNAVAILABLE', 'Refusing to open an unavailable path'),
      expectedToast:
        'files.error.open_path:path=/data/Agents/system/2026-12-29/session-2: Refusing to open an unavailable path'
    }
  ])('maps $name error and logs a warning', async ({ error, expectedToast }) => {
    const user = userEvent.setup()
    const workspacePath = '/data/Agents/system/2026-12-29/session-2'
    const warn = vi.spyOn(loggerService.withContext('AgentSessionWorkspaceOpen'), 'warn').mockImplementation(() => {})
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'external_app.target.list') {
        return { pathKind: 'directory', recommendedTargetId: 'file_manager', targets: [fileManagerTarget] }
      }
      throw error
    })
    const toastError = vi.spyOn(toast, 'error').mockClear()

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentSessionDetailsSections
          sessionId="session-2"
          workspaceType="system"
          workspacePath={workspacePath}
          status={status([])}
        />
      </SWRConfig>
    )

    const button = await screen.findByRole('button', { name: /common\.open_in/ })
    await waitFor(() => expect(button).toBeEnabled())
    await user.click(button)

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expectedToast))
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
