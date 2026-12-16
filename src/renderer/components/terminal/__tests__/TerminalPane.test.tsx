import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, expect, it, vi } from 'vitest'

import { RightPanelProvider, type RightPanelCapability } from '@renderer/components/chat/panes/Shell'
import {
  AgentResourceHeaderProvider,
  AgentResourceTabs
} from '@renderer/pages/agents/components/AgentRightPane/AgentResourceTabs'
import type { TerminalResourceView } from '@shared/types/terminal'

import { ShellExecutionActions } from '../ShellExecutionActions'
import { TerminalPane } from '../TerminalPane'
import { TerminalResourcesProvider } from '../TerminalResourcesProvider'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useCache')
vi.mock('../TerminalCanvas', () => ({ TerminalCanvas: () => null }))

const sessionId = 'terminal-pane-test'
const running: TerminalResourceView = {
  id: crypto.randomUUID() as TerminalResourceView['id'],
  host: {
    conversationId: sessionId as TerminalResourceView['host']['conversationId'],
    generation: crypto.randomUUID() as TerminalResourceView['host']['generation']
  },
  kind: 'pty',
  shell: 'powershell',
  context: { contextId: 'runtime', bindingId: 'binding', revision: 0 },
  process: { kind: 'running' },
  cleanup: 'none',
  retention: { kind: 'session' },
  cancelRevision: 0,
  control: { kind: 'user' },
  controlRevision: 0,
  revision: 1,
  outputCursor: 0
}
const exited: TerminalResourceView = {
  ...running,
  process: { kind: 'exited', exitCode: 0, signal: null },
  cleanup: 'confirmed',
  stopReason: 'root_exited',
  revision: 2,
  screenAvailable: true
}
const capabilities: RightPanelCapability<null>[] = [
  {
    component: () => null,
    resolve: () => ({ id: 'terminal', instanceKey: 'terminal', title: 'Terminal', readiness: 'ready' })
  }
]

afterEach(() => {
  cleanup()
  MockCacheUtils.resetMocks()
})

function mount(resources: TerminalResourceView[], creation?: Promise<void>) {
  window.api.ipcApi.request = vi.fn(async (route) => {
    if (route === 'terminal.list') return { ok: true, data: { resources: [...resources], truncated: false } }
    if (route === 'terminal.cleanup.status') return { ok: true, data: { count: 0 } }
    if (route === 'terminal.read') return { ok: true, data: { output: 'final output', next: 12, truncated: false } }
    if (route === 'terminal.create') {
      await creation
      const resource = { ...running, id: crypto.randomUUID() as TerminalResourceView['id'] }
      resources.push(resource)
      return { ok: true, data: { kind: 'resource', resource } }
    }
    throw new Error(`Unexpected request: ${route}`)
  })
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <RightPanelProvider capabilities={capabilities} scope={null} defaultPanelId="terminal" defaultOpen>
        <TerminalResourcesProvider sessionId={sessionId} active>
          <AgentResourceHeaderProvider>
            <AgentResourceTabs
              files={[]}
              selectedFile={null}
              dirty={false}
              workspacePath="/workspace"
              activateFile={vi.fn()}
              closeFile={vi.fn()}
            />
            <ShellExecutionActions toolCallId="call" toolTaskId="1" />
            <TerminalPane sessionId={sessionId} active />
          </AgentResourceHeaderProvider>
        </TerminalResourcesProvider>
      </RightPanelProvider>
    </SWRConfig>
  )
}

it('offers a new terminal after PowerShell exits and keeps the exited tab available', async () => {
  const user = userEvent.setup()
  const creation = Promise.withResolvers<void>()
  const resources = [running]
  mount(resources, creation.promise)
  const first = { name: 'powershell 1', selected: true }
  await screen.findByRole('tab', first)
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('button', { name: t('terminal.new_terminal') })).toBeNull()

  resources[0] = exited
  const status = await screen.findByRole('status', {}, { timeout: 2000 })
  expect(status).toHaveTextContent(t('terminal.ended'))
  const create = within(status).getByRole('button', { name: t('terminal.new_terminal') })
  await user.click(create)
  expect(create).toBeDisabled()
  creation.resolve()
  const second = await screen.findByRole('tab', { name: 'powershell 2', selected: true })
  expect(screen.queryByRole('status')).toBeNull()
  await user.click(screen.getByRole('tab', { name: first.name }))
  expect(screen.getByRole('status')).toHaveTextContent(t('terminal.ended'))
  await user.click(second)
  expect(screen.queryByRole('status')).toBeNull()
})

it('shows a nonzero exit code until the user closes the last tab', async () => {
  const user = userEvent.setup()
  mount([{ ...exited, process: { kind: 'exited', exitCode: 1, signal: null } }])
  expect(await screen.findByRole('status')).toHaveTextContent(t('terminal.ended_with_code', { code: 1 }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} powershell 1` }))
  expect(await screen.findByText(t('terminal.empty'))).toBeVisible()
  expect(screen.queryByRole('status')).toBeNull()
})

it('replaces the output-only footer when only raw PTY output remains', async () => {
  mount([{ ...exited, screenAvailable: false }])
  expect(await screen.findByText('final output')).toBeVisible()
  const status = screen.getByRole('status')
  expect(status).toHaveTextContent(t('terminal.ended'))
  expect(within(status).getByRole('button', { name: t('terminal.new_terminal') })).toBeEnabled()
  expect(screen.queryByText(t('terminal.output_only'))).toBeNull()
})

it('keeps the output-only footer for an exited pipe command', async () => {
  const user = userEvent.setup()
  mount([{ ...exited, kind: 'pipe', shell: 'bash', screenAvailable: false, toolCallId: 'call', toolTaskId: '1' }])
  await user.click(await screen.findByRole('button', { name: t('terminal.output') }))
  expect(await screen.findByText(t('terminal.output_only'))).toBeVisible()
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('button', { name: t('terminal.new_terminal') })).toBeNull()
})
