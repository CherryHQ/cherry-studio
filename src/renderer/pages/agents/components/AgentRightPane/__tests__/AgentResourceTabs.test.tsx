import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { resetPopupMocks } from '@test-mocks/renderer/popup'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { useState } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { AgentExecutionTimeline } from '@renderer/components/chat/messages/tools/agent/AgentExecutionTimeline'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import type { ArtifactPaneFileSelection } from '@renderer/components/chat/panes/ArtifactPane'
import {
  RightPanelProvider,
  RightPanelShortcut,
  useRightPanelActions,
  type RightPanelCapability
} from '@renderer/components/chat/panes/Shell'
import { SessionBrowserView } from '@renderer/components/SessionBrowserView'
import { ShellExecutionActions } from '@renderer/components/terminal/ShellExecutionActions'
import { TerminalPane } from '@renderer/components/terminal/TerminalPane'
import {
  TerminalResourcesProvider,
  useTerminalResources
} from '@renderer/components/terminal/TerminalResourcesProvider'
import { agentBrowserRuntimeService as browser } from '@renderer/services/AgentBrowserRuntimeService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { InputFor } from '@shared/ipc/types'
import type { TerminalResourceView } from '@shared/types/terminal'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { AgentResourceHeaderProvider, AgentResourceTabs, useResourceTabPrefix } from '../AgentResourceTabs'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useCache')

const original: TerminalResourceView = {
  id: '11111111-1111-4111-8111-111111111111' as TerminalResourceView['id'],
  host: {
    conversationId: 'resource-tabs-test' as TerminalResourceView['host']['conversationId'],
    generation: '22222222-2222-4222-8222-222222222222' as TerminalResourceView['host']['generation']
  },
  kind: 'pty',
  shell: 'zsh',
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
let resources: TerminalResourceView[]
let requests: string[]
let pendingCleanup: boolean
let bashRunning: boolean
let creation: Promise<void> | undefined
let limited: boolean
let rejectCreation: boolean
let closeOutcome: 'confirmed' | 'unconfirmed' | 'rejected'
let stopWait: Promise<void> | undefined
let stopCalls: number
let stopCompleted: boolean
let fileCloseWait: Promise<boolean> | undefined
let fileCloseStarted: boolean
const record = {
  id: '33333333-3333-4333-8333-333333333333',
  sessionId: 'purged-conversation',
  cwd: '/retained/old-workspace',
  owner: { kind: 'terminal', resourceId: original.id, generation: '44444444-4444-4444-8444-444444444444' }
}
beforeEach(() => {
  resetPopupMocks()
  browser.declare('resource-tabs-test', 'resource-tab-owner')
  resources = [{ ...original }]
  requests = []
  bashRunning = false
  pendingCleanup = false
  creation = undefined
  limited = false
  rejectCreation = false
  closeOutcome = 'confirmed'
  stopWait = undefined
  stopCalls = 0
  stopCompleted = false
  fileCloseWait = undefined
  fileCloseStarted = false
  window.api.file.select = vi.fn().mockResolvedValue(null)
  window.api.ipcApi.request = vi.fn(async (route, payload) => {
    requests.push(route)
    if (route === 'file.get_clipboard_status') return { ok: true, data: { ok: true } }
    if (route === 'file.get_metadata')
      return {
        ok: true,
        data: { kind: 'file', type: 'text', size: 12, createdAt: 1, modifiedAt: 1, mime: 'text/plain' }
      }
    if (route === 'external_app.target.list')
      return {
        ok: true,
        data: {
          targetPath: '/workspace/README.md',
          pathKind: 'file',
          targets: [{ id: 'file_manager', kind: 'file_manager', name: 'Finder' }]
        }
      }

    if (route === 'terminal.create' && creation) {
      await creation
      return { ok: true, data: { kind: 'resource', resource: original } }
    }
    if (route === 'terminal.list') {
      const input = payload as InputFor<'terminal.list'>
      const items = limited
        ? resources.filter(
            (item) => item.id === input.selectedId || (input.call && item.toolTaskId === input.call.toolTaskId)
          )
        : resources
      return { ok: true, data: { resources: items, truncated: limited } }
    }
    if (route === 'terminal.cleanup.status') return { ok: true, data: { count: pendingCleanup ? 1 : 0 } }
    if (route === 'terminal.cleanup.list') return { ok: true, data: pendingCleanup ? [record] : [] }
    if (route === 'terminal.cleanup.retry') {
      expect(payload).toEqual({ id: record.id })
      return { ok: true, data: { status: 'unavailable' } }
    }
    if (route === 'terminal.create' && rejectCreation) {
      expect(payload).toEqual({
        sessionId: 'resource-tabs-test',
        shell: 'default',
        operationId: expect.any(String)
      })
      return { ok: true, data: { kind: 'rejected', reason: 'capacity_exceeded' } }
    }
    if (route === 'terminal.stop') {
      stopCalls++
      const target = resources.find(
        (item) => item.id === original.id && item.host.generation === original.host.generation
      )
      if (!target) throw new Error('Unknown terminal scope')
      expect(payload).toEqual({
        ref: { id: original.id, host: original.host },
        operationId: expect.any(String),
        controlRevision: target.controlRevision,
        cancelRevision: target.cancelRevision
      })
      await stopWait
      if (closeOutcome === 'rejected') return { ok: true, data: { kind: 'rejected', reason: 'stale_control' } }
      const closed: TerminalResourceView = {
        ...target,
        process: { kind: 'exited', exitCode: 0, signal: null },
        cleanup: closeOutcome,
        revision: target.revision + 1
      }
      resources = resources.map((item) =>
        item.id === target.id && item.host.generation === target.host.generation ? closed : item
      )
      stopCompleted = true
      return { ok: true, data: { kind: 'resource', resource: closed } }
    }
    if (route === 'terminal.promote') {
      const input = payload as InputFor<'terminal.promote'>
      const resource = resources.find((item) => item.id === input.ref.id)
      if (!resource) throw new Error('Unknown execution')
      const promoted = { ...resource, revision: resource.revision + 1, retention: { kind: 'session' as const } }
      resources = [promoted]
      return { ok: true, data: { kind: 'resource', resource: promoted } }
    }
    throw new Error(`Unexpected terminal effect: ${route}`)
  })
})
afterEach(() => {
  cleanup()
  browser.dispose()
  MockCacheUtils.resetMocks()
})

const capabilities: RightPanelCapability<null>[] = ['files', 'browser', 'terminal'].map((id) => ({
  component: () => null,
  resolve: () => ({ id, instanceKey: id, title: id, readiness: 'ready' })
}))
function Content({ attachment = false, emptyFiles = false }: { attachment?: boolean; emptyFiles?: boolean }) {
  const terminal = useTerminalResources()
  const panel = useRightPanelActions()
  const [files, setFiles] = useState<ArtifactPaneFileSelection[]>(
    emptyFiles
      ? []
      : [
          { workspacePath: '/workspace', filePath: 'README.md' },
          ...(attachment
            ? [
                {
                  workspacePath: '/workspace',
                  filePath: 'README.md',
                  previewType: 'file' as const,
                  readOnly: true as const,
                  displayName: 'Attachment.md'
                }
              ]
            : [])
        ]
  )
  const [selectedFile, setSelectedFile] = useState<ArtifactPaneFileSelection | null>(files[0] ?? null)
  return (
    <>
      <RightPanelShortcut tab="files" label={t('agent.right_pane.tabs.files')} icon={null} />
      <AgentResourceTabs
        files={files}
        selectedFile={selectedFile}
        dirty={false}
        workspacePath="/workspace"
        activateFile={(file) => {
          setSelectedFile(file)
          panel.requestOpen('files')
        }}
        closeFile={async (file) => {
          fileCloseStarted = true
          if (fileCloseWait && !(await fileCloseWait)) return false
          setFiles((current) => current.filter((item) => item !== file))
          setSelectedFile((current) => (current === file ? null : current))
          return true
        }}
      />
      <ShellExecutionActions toolCallId="pending-bash" toolTaskId="1" running={bashRunning} />
      <output aria-label="Cleanup warning">{Number(terminal.cleanupWarning)}</output>
      <output aria-label="Cleanup count">{terminal.cleanup.data?.count}</output>
      <ShellExecutionActions toolCallId="pending-bash" toolTaskId="2" />
      <output aria-label="Terminal error">{terminal.error}</output>
      <output aria-label="Terminal control revision">{terminal.resources[0]?.controlRevision}</output>
      <output aria-label="Selected terminal">{terminal.tabs.selectedTerminalId}</output>
      <output aria-label="Selected file mode">{selectedFile?.previewType ?? 'artifact'}</output>
      {terminal.selectedCleanupId && <TerminalPane sessionId="resource-tabs-test" active />}
    </>
  )
}
function BrowserPanel() {
  const prefix = useResourceTabPrefix()
  return (
    <SessionBrowserView
      sessionId="resource-tabs-test"
      securityProfile={WebviewSecurityProfile.AgentBrowser}
      target={{ id: 'browser', label: 'Browser' }}
      isHostActive
      header={null}
      externalTabPrefix={prefix}
    />
  )
}
function App({
  settled = [],
  withBrowser = false,
  attachment = false,
  emptyFiles = false,
  sessionId = 'resource-tabs-test',
  open = true,
  active = true
}: {
  settled?: string[]
  withBrowser?: boolean
  open?: boolean
  attachment?: boolean
  emptyFiles?: boolean
  sessionId?: string
  active?: boolean
}) {
  return (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
      <RightPanelProvider capabilities={capabilities} scope={null} defaultPanelId="files" defaultOpen={open}>
        <TerminalResourcesProvider sessionId={sessionId} active={active}>
          <AgentResourceHeaderProvider>
            {withBrowser && <BrowserPanel />}
            {settled.map((toolName, index) => (
              <AgentExecutionTimeline
                key={index}
                view={projectToolCall({
                  type: 'dynamic-tool',
                  toolName,
                  toolCallId: 'late-' + index,
                  state: 'output-available',
                  input: {},
                  output: 'ok',
                  callProviderMetadata: { pi: { nested: true, toolTaskId: String(index) } }
                })!}
              />
            ))}
            <Content attachment={attachment} emptyFiles={emptyFiles} />
          </AgentResourceHeaderProvider>
        </TerminalResourcesProvider>
      </RightPanelProvider>
    </SWRConfig>
  )
}

function mount(options: { attachment?: boolean; emptyFiles?: boolean } = {}) {
  return render(<App {...options} />)
}

it('distinguishes a read-only attachment from an editable file at the same physical path', async () => {
  const user = userEvent.setup()
  mount({ attachment: true })
  await user.click(screen.getByRole('tab', { name: 'Attachment.md' }))
  expect(screen.getByLabelText('Selected file mode')).toHaveTextContent('file')
  await user.click(screen.getByRole('tab', { name: 'README.md' }))
  expect(screen.getByLabelText('Selected file mode')).toHaveTextContent('artifact')
})

it('opens and reopens the file browser from both entries without invoking the system file picker', async () => {
  const user = userEvent.setup()
  mount({ emptyFiles: true })
  const files = await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })
  expect(files).toHaveAttribute('aria-selected', 'true')
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  expect(files).toHaveAttribute('aria-selected', 'false')
  await user.click(screen.getByRole('button', { name: `${t('common.close')} ${t('agent.right_pane.tabs.files')}` }))
  expect(screen.queryByRole('tab', { name: t('agent.right_pane.tabs.files') })).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  await user.click(screen.getByRole('menuitem', { name: t('agent.right_pane.tabs.files') }))
  expect(await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await user.click(screen.getByRole('button', { name: `${t('common.close')} ${t('agent.right_pane.tabs.files')}` }))
  await waitFor(() => expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true'))
  await user.click(screen.getByRole('button', { name: t('agent.right_pane.tabs.files') }))
  expect(await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(window.api.file.select).not.toHaveBeenCalled()
  expect(requests).not.toContain('terminal.create')
  expect(requests).not.toContain('terminal.stop')
})

it('keeps the last file-browser tab closed until explicitly reopened', async () => {
  resources = []
  const user = userEvent.setup()
  mount({ emptyFiles: true })
  await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })
  await user.click(screen.getByRole('button', { name: `${t('common.close')} ${t('agent.right_pane.tabs.files')}` }))
  expect(screen.queryByRole('tab', { name: t('agent.right_pane.tabs.files') })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-pressed',
    'false'
  )
  await user.click(screen.getByRole('button', { name: t('agent.right_pane.tabs.files') }))
  expect(await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-selected',
    'true'
  )
})

it('returns to the selected file through the Files menu without opening another browser', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  await user.click(screen.getByRole('menuitem', { name: t('agent.right_pane.tabs.files') }))
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('tab', { name: t('agent.right_pane.tabs.files') })).not.toBeInTheDocument()
  expect(window.api.file.select).not.toHaveBeenCalled()
})

it('stops the process before removing its tab and does not list terminal history in the plus menu', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
  expect(resources[0].process.kind).toBe('exited')
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  expect(screen.queryByRole('menuitem', { name: /zsh 1/ })).not.toBeInTheDocument()
  expect(screen.getByRole('menuitem', { name: t('terminal.new_terminal') })).toBeEnabled()
})

it('keeps the process and selected tab when closing is cancelled', async () => {
  vi.mocked(popup.confirm).mockResolvedValueOnce(false)
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  expect(stopCalls).toBe(0)
  expect(resources[0].process.kind).toBe('running')
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
})

it('waits for a single confirmation before stopping a repeatedly closed terminal', async () => {
  const confirmation = Promise.withResolvers<boolean>()
  vi.mocked(popup.confirm).mockReturnValueOnce(confirmation.promise)
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  const close = screen.getByRole('button', { name: `${t('common.close')} zsh 1` })
  await user.click(close)
  await user.click(close)
  expect(stopCalls).toBe(0)
  expect(resources[0].process.kind).toBe('running')
  confirmation.resolve(true)
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(stopCalls).toBe(1)
  expect(resources[0].cleanup).toBe('confirmed')
  expect(popup.confirm).toHaveBeenCalledTimes(1)
})

it('closes the right-clicked terminal through confirmation without activating it or closing the selected file', async () => {
  const confirmation = Promise.withResolvers<boolean>()
  vi.mocked(popup.confirm).mockReturnValueOnce(confirmation.promise)
  const user = userEvent.setup()
  mount()
  const terminal = await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: terminal, keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close') }))
  expect(stopCalls).toBe(0)
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  await act(async () => confirmation.resolve(false))
  expect(resources[0].process.kind).toBe('running')
  await user.pointer({ target: terminal, keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close') }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
  expect(stopCalls).toBe(1)
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
})

it('routes a file tab context-menu close to that file without stopping the selected terminal', async () => {
  const user = userEvent.setup()
  mount({ attachment: true })
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.pointer({ target: screen.getByRole('tab', { name: 'Attachment.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close') }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'Attachment.md' })).not.toBeInTheDocument())
  expect(screen.getByRole('tab', { name: 'README.md' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  expect(resources[0].process.kind).toBe('running')
  expect(stopCalls).toBe(0)
})

it('ignores confirmation completed after switching conversations', async () => {
  const confirmation = Promise.withResolvers<boolean>()
  vi.mocked(popup.confirm).mockReturnValueOnce(confirmation.promise)
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  resources = resources.map((item) => ({
    ...item,
    host: { ...item.host, conversationId: 'another-conversation' as typeof original.host.conversationId }
  }))
  mounted.rerender(<App sessionId="another-conversation" />)
  confirmation.resolve(true)
  await waitFor(() => expect(screen.getByRole('tab', { name: 'zsh 1' })).toBeInTheDocument())
  expect(stopCalls).toBe(0)
  expect(resources[0].process.kind).toBe('running')
})

it('uses current control revisions after the close confirmation', async () => {
  const confirmation = Promise.withResolvers<boolean>()
  vi.mocked(popup.confirm).mockReturnValueOnce(confirmation.promise)
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  resources = [{ ...resources[0], controlRevision: 1, cancelRevision: 1, revision: 2 }]
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('1'))
  confirmation.resolve(true)
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
})

it.each(['unconfirmed', 'rejected'] as const)('keeps failed %s closure visible and allows retry', async (outcome) => {
  closeOutcome = outcome
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.getByLabelText('Terminal error')).not.toBeEmptyDOMElement())
  expect(screen.getByRole('tab', { name: /^zsh 1/ })).toHaveAttribute('aria-selected', 'true')
  closeOutcome = 'confirmed'
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
})

it.each([
  { active: true, selectFile: false },
  { active: true, selectFile: true },
  { active: false, selectFile: true }
])('finishes delayed cleanup with active=$active and selectFile=$selectFile', async ({ active, selectFile }) => {
  closeOutcome = 'unconfirmed'
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.getByLabelText('Terminal error')).not.toBeEmptyDOMElement())
  if (selectFile) await user.click(screen.getByRole('tab', { name: 'README.md' }))
  mounted.rerender(<App active={active} />)
  resources = [{ ...resources[0], cleanup: 'confirmed', revision: resources[0].revision + 1 }]
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument(), {
    timeout: 2000
  })
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
  expect(stopCalls).toBe(1)
})

it('joins repeated close requests and preserves a file selected during cleanup', async () => {
  const stop = Promise.withResolvers<void>()
  stopWait = stop.promise
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  const close = screen.getByRole('button', { name: `${t('common.close')} zsh 1` })
  await user.click(close)
  await user.click(close)
  expect(stopCalls).toBe(1)
  expect(screen.getByRole('tab', { name: /^zsh 1/ })).toBeInTheDocument()
  expect(within(screen.getByRole('tab', { name: /^zsh 1/ })).getByRole('status')).toHaveTextContent(
    t('terminal.closing')
  )
  await user.click(screen.getByRole('tab', { name: 'README.md' }))
  stop.resolve()
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
})

it('closes an already exited terminal without requesting another stop', async () => {
  resources = [{ ...original, process: { kind: 'exited', exitCode: 0, signal: null }, cleanup: 'confirmed' }]
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(stopCalls).toBe(0)
  expect(popup.confirm).not.toHaveBeenCalled()
})

it('reports a rejected terminal creation while a file is selected', async () => {
  rejectCreation = true
  const user = userEvent.setup()
  mount()
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  await user.click(screen.getByRole('menuitem', { name: t('terminal.new_terminal') }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('capacity_exceeded')))
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByLabelText('Selected terminal')).toBeEmptyDOMElement()
})

it('promotes a pending Bash call without opening a tab or re-executing the command', async () => {
  resources = [
    {
      ...{ ...original },
      kind: 'pipe',
      shell: 'bash',
      toolCallId: 'pending-bash',
      toolTaskId: '2',
      retention: { kind: 'turn', turnId: 'pending-bash' },
      control: { kind: 'agent', context: original.context }
    }
  ]
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: t('terminal.run_background') }))
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
  )
  expect(screen.queryByRole('tab', { name: /bash/ })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: t('terminal.output') }))
  expect(await screen.findByRole('tab', { name: /bash/ })).toBeInTheDocument()
  expect(screen.getByLabelText('Selected terminal')).toHaveTextContent(original.id)
  expect(resources[0].retention).toEqual({ kind: 'session' })
  expect(requests.filter((route) => route === 'terminal.promote')).toEqual(['terminal.promote'])
  expect(requests).not.toContain('terminal.create')
})

it('keeps unconfirmed cleanup discoverable after its conversation was purged and retry is unavailable', async () => {
  resources = []
  pendingCleanup = true
  const user = userEvent.setup()
  mount()
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  await user.click(await screen.findByRole('menuitem', { name: record.cwd }))
  expect(await screen.findByText(t('terminal.cleanup.protected'))).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: t('terminal.retry_close') }))
  await waitFor(() => expect(screen.getByRole('button', { name: t('terminal.retry_close') })).toBeEnabled())
  expect(screen.getByText(t('terminal.cleanup.protected'))).toBeInTheDocument()
  expect(requests).toContain('terminal.cleanup.retry')
  expect(requests).not.toContain('terminal.stop')
})

it('does not apply an old close receipt to another conversation', async () => {
  const stop = Promise.withResolvers<void>()
  stopWait = stop.promise
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  resources = [
    {
      ...original,
      host: {
        ...original.host,
        generation: '55555555-5555-4555-8555-555555555555' as TerminalResourceView['host']['generation']
      }
    }
  ]
  resources = resources.map((item) => ({
    ...item,
    host: { ...item.host, conversationId: 'another-conversation' as typeof original.host.conversationId }
  }))
  mounted.rerender(<App sessionId="another-conversation" />)
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  stop.resolve()
  await waitFor(() => expect(stopCompleted).toBe(true))
  expect(resources[0].process.kind).toBe('running')
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
})

it('copies the right-clicked file path through its domain menu without activating it', async () => {
  const user = userEvent.setup()
  mount({ attachment: true })
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.pointer({ target: screen.getByRole('tab', { name: 'Attachment.md' }), keys: '[MouseRight]' })
  const copy = await screen.findByRole('menuitem', { name: t('common.copy') })
  await user.click(copy)
  await user.keyboard('{ArrowRight}')
  const pathItem = await screen.findByRole('menuitem', { name: t('agent.preview_pane.copy_menu.absolute_path') })
  pathItem.focus()
  await user.keyboard('{Enter}')
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('/workspace/README.md'))
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  expect(resources[0].process.kind).toBe('running')
})

it('copies a background Browser link without mounting its content panel or switching resources', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.pointer({ target: screen.getByRole('tab', { name: 'Docs' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('webview.tabs.copy_link') }))
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('https://example.com/docs'))
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  expect(browser.get('resource-tabs-test', docs)).toBeDefined()
  expect(resources[0].process.kind).toBe('running')
})

it('uses the shared Close Others action across file, Browser and terminal resources', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  browser.declare('other-conversation', 'other-owner')
  const other = browser.openPage('other-conversation', 'https://other.test/')!
  mount({ attachment: true })
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.pointer({ target: screen.getByRole('tab', { name: 'Docs' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close_others') }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'zsh 1' })).not.toBeInTheDocument())
  expect(screen.queryByRole('tab', { name: 'README.md' })).not.toBeInTheDocument()
  expect(screen.queryByRole('tab', { name: 'Attachment.md' })).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Docs' })).toHaveAttribute('aria-selected', 'true')
  expect(resources[0].cleanup).toBe('confirmed')
  expect(browser.get('other-conversation')?.pageId).toBe(other)
})

it('uses shared tab order for Close to the Right from a file tab', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  mount({ attachment: true })
  await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'Attachment.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close_to_right') }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'zsh 1' })).not.toBeInTheDocument())
  expect(browser.getPages('resource-tabs-test')).toHaveLength(0)
  expect(screen.getByRole('tab', { name: 'README.md' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'Attachment.md' })).toBeInTheDocument()
  expect(resources[0].cleanup).toBe('confirmed')
})

it('waits for file close protection and cancels the rest of Close All when the user keeps editing', async () => {
  const confirmation = Promise.withResolvers<boolean>()
  fileCloseWait = confirmation.promise
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'README.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('webview.tabs.close_all') }))
  await waitFor(() => expect(fileCloseStarted).toBe(true))
  expect(stopCalls).toBe(0)
  expect(browser.get('resource-tabs-test', docs)).toBeDefined()
  await act(async () => confirmation.resolve(false))
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('tab', { name: 'Docs' })).toBeInTheDocument()
  expect(resources[0].process.kind).toBe('running')
  expect(stopCalls).toBe(0)
})

it('links the selected unified browser tab and the mounted panel in both directions', async () => {
  const id = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, id)
  render(<App withBrowser />)
  const tab = screen.getByRole('tab', { name: 'Docs' })
  await userEvent.setup().click(tab)
  const panel = screen.getByRole('tabpanel', { name: 'Docs' })
  expect(tab).toHaveAttribute('aria-selected', 'true')
  expect(tab).toHaveAttribute('aria-controls', panel.id)
  expect(panel).toHaveAttribute('aria-labelledby', tab.id)
})

it('moves keyboard focus to the surviving resource after deleting a Browser tab', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  mount()
  await user.click(screen.getByRole('tab', { name: 'Docs' }))
  await user.keyboard('{Delete}')
  const terminal = await screen.findByRole('tab', { name: 'zsh 1' })
  await waitFor(() => expect(terminal).toHaveFocus())
  expect(terminal).toHaveAttribute('aria-selected', 'true')
  expect(resources[0].process.kind).toBe('running')
})

it('closes every resource without recreating the file browser after confirmed Close All', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'README.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('webview.tabs.close_all') }))
  await waitFor(() => expect(screen.queryAllByRole('tab')).toHaveLength(0))
  expect(browser.getPages('resource-tabs-test')).toHaveLength(0)
  expect(resources[0].cleanup).toBe('confirmed')
})

it('keeps a resource opened while Close All is awaiting terminal cleanup', async () => {
  const stopped = Promise.withResolvers<void>()
  stopWait = stopped.promise
  const user = userEvent.setup()
  mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'README.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('webview.tabs.close_all') }))
  await waitFor(() => expect(stopCalls).toBe(1))
  let newPage: string | undefined
  act(() => {
    newPage = browser.openPage('resource-tabs-test', 'https://example.com/new')
    browser.update('resource-tabs-test', { title: 'New page' }, newPage)
  })
  await screen.findByRole('tab', { name: 'New page' })
  await act(async () => stopped.resolve())
  await waitFor(() => expect(screen.getByRole('tab', { name: 'New page' })).toHaveAttribute('aria-selected', 'true'))
  expect(screen.queryByRole('tab', { name: 'zsh 1' })).not.toBeInTheDocument()
  expect(browser.get('resource-tabs-test', newPage)).toBeDefined()
})

it('keeps a delayed create receipt out of the next conversation', async () => {
  const gate = Promise.withResolvers<void>()
  creation = gate.promise
  resources = []
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  await user.click(screen.getByRole('menuitem', { name: t('terminal.new_terminal') }))
  expect(requests).toContain('terminal.create')
  mounted.rerender(<App sessionId="another-conversation" />)
  await act(async () => gate.resolve())
  expect(screen.queryByRole('tab', { name: /zsh/ })).not.toBeInTheDocument()
  expect(screen.getByLabelText('Selected terminal')).toBeEmptyDOMElement()
})

it('opens each retained Bash task independently when two rounds reuse a call ID', async () => {
  const first = {
    ...original,
    kind: 'pipe',
    shell: 'bash',
    toolCallId: 'pending-bash',
    toolTaskId: '1',
    cleanup: 'confirmed',
    process: { kind: 'exited', exitCode: 0, signal: null }
  } as const
  const second = {
    ...original,
    id: crypto.randomUUID() as typeof original.id,
    kind: 'pipe',
    shell: 'bash',
    toolCallId: 'pending-bash',
    toolTaskId: '2',
    retention: { kind: 'turn', turnId: '2' }
  } as const
  resources = [first, second]
  limited = true
  const user = userEvent.setup()
  mount()
  await waitFor(() => expect(screen.getAllByRole('button', { name: t('terminal.output') })).toHaveLength(2))
  expect(screen.getAllByRole('button', { name: t('terminal.run_background') })).toHaveLength(1)
  for (const [index, item] of resources.entries()) {
    await user.click(screen.getAllByRole('button', { name: t('terminal.output') })[index])
    expect(screen.getByLabelText('Selected terminal')).toHaveTextContent(item.id)
  }
  await user.click(screen.getByRole('button', { name: `${t('common.close')} bash 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'bash 1' })).not.toBeInTheDocument())
  expect(stopCalls).toBe(0)
})

it('finishes an accepted close after switching away even outside the bounded projection', async () => {
  closeOutcome = 'unconfirmed'
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(await screen.findByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.getByLabelText('Terminal error')).not.toBeEmptyDOMElement())
  mounted.rerender(<App sessionId="another-conversation" />)
  resources = [{ ...resources[0], cleanup: 'confirmed', revision: 3 }]
  limited = true
  mounted.rerender(<App />)
  await waitFor(() => expect(screen.queryByRole('tab', { name: /zsh/ })).not.toBeInTheDocument(), { timeout: 2500 })
  expect(stopCalls).toBe(1)
})

it('does not continuously poll an idle conversation while its pane is closed', async () => {
  resources = []
  vi.useFakeTimers()
  try {
    render(<App open={false} />)
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(requests.filter((route) => route === 'terminal.list')).toHaveLength(1)
    requests = []
    await act(async () => vi.advanceTimersByTimeAsync(4100))
    expect(requests).not.toContain('terminal.list')
    expect(requests).not.toContain('terminal.cleanup.status')
  } finally {
    vi.useRealTimers()
  }
})

it('observes lost Host cleanup with the terminal pane hidden', async () => {
  let notify = () => {}
  vi.mocked(window.api.ipcApi.on).mockImplementation((event, listener) => {
    if (event === 'agent.workspace.cleanup_changed') notify = () => listener(undefined)
    return () => {}
  })
  render(<App open={false} />)
  await waitFor(() => expect(screen.getByLabelText('Cleanup warning')).toHaveTextContent('0'))
  resources = [
    { ...original, cleanup: 'unconfirmed', process: { kind: 'lost', message: 'Host disconnected' }, revision: 2 }
  ]
  act(() => notify())
  await waitFor(() => expect(screen.getByLabelText('Cleanup warning')).toHaveTextContent('1'))
  resources = [{ ...resources[0], cleanup: 'confirmed', revision: 3 }]
  act(() => notify())
  await waitFor(() => expect(screen.getByLabelText('Cleanup warning')).toHaveTextContent('0'))
})

it.each([true, false])('refreshes hidden Bash results on settlement (initial miss %s)', async (miss) => {
  const running = {
    ...original,
    kind: 'pipe',
    shell: 'bash',
    toolCallId: 'pending-bash',
    toolTaskId: '1',
    retention: { kind: 'turn', turnId: '1' }
  } as const
  resources = miss ? [] : [running]
  bashRunning = true
  const view = render(<App open={false} />)
  await waitFor(() => expect(screen.getByLabelText('Cleanup count')).toHaveTextContent('0'))
  if (!miss) expect(await screen.findByRole('button', { name: t('terminal.run_background') })).toBeInTheDocument()
  resources = [
    { ...running, revision: 2, cleanup: 'confirmed', process: { kind: 'exited', exitCode: 0, signal: null } }
  ]
  bashRunning = false
  view.rerender(<App open={false} />)
  expect(await screen.findByRole('button', { name: t('terminal.output') })).toBeInTheDocument()
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
  )
})

it('refreshes once when completed shell cards first mount after the hidden pane loaded', async () => {
  const view = render(<App open={false} />)
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('0'))
  requests = []
  resources = ['bash', 'powershell'].map((shell, index) => ({
    ...original,
    kind: 'pipe',
    shell: shell as 'bash' | 'powershell',
    toolCallId: 'late-' + index,
    toolTaskId: String(index),
    cleanup: 'confirmed',
    process: { kind: 'exited', exitCode: 0, signal: null }
  }))
  view.rerender(<App open={false} settled={['bash', 'powershell']} />)
  await waitFor(() => expect(screen.getAllByRole('button', { name: t('terminal.output') })).toHaveLength(2))
  expect(requests.filter((route) => route === 'terminal.list')).toHaveLength(1)
})

it('does not look up nested file tools when the terminal list is truncated', async () => {
  limited = true
  resources = [{ ...original, toolCallId: 'pending-bash', toolTaskId: '1' }]
  const view = render(<App open={false} />)
  await screen.findByRole('button', { name: t('terminal.output') })
  requests = []
  await act(async () => view.rerender(<App open={false} settled={['read', 'write']} />))
  expect(requests).not.toContain('terminal.list')
})

it('refreshes a cached running command when its settled Bash card mounts with the pane hidden', async () => {
  const running = {
    ...original,
    kind: 'pipe',
    shell: 'bash',
    toolCallId: 'late-0',
    toolTaskId: '0',
    retention: { kind: 'turn', turnId: '1' }
  } as const
  resources = [running]
  const view = render(<App open={false} />)
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('0'))
  resources = [
    {
      ...running,
      revision: 2,
      controlRevision: 1,
      cleanup: 'confirmed',
      process: { kind: 'exited', exitCode: 0, signal: null }
    }
  ]
  view.rerender(<App open={false} settled={['bash']} />)
  expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('1'))
  expect(screen.getByRole('button', { name: t('terminal.output') })).toBeInTheDocument()
})

it('shows All tools in the + menu and hides New web page when browserEnabled is false', async () => {
  const user = userEvent.setup()
  const onOpenAllTools = vi.fn()

  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
      <RightPanelProvider capabilities={capabilities} scope={null} defaultPanelId="files" defaultOpen>
        <TerminalResourcesProvider sessionId="resource-tabs-workbench-test" active>
          <AgentResourceHeaderProvider>
            <AgentResourceTabs
              files={[{ workspacePath: '/workspace', filePath: 'README.md' }]}
              selectedFile={null}
              dirty={false}
              activateFile={vi.fn()}
              closeFile={vi.fn(() => true)}
              workspacePath="/workspace"
              browserEnabled={false}
              onOpenAllTools={onOpenAllTools}
            />
          </AgentResourceHeaderProvider>
        </TerminalResourcesProvider>
      </RightPanelProvider>
    </SWRConfig>
  )

  await user.click(screen.getByRole('button', { name: t('agent.resources.open_create') }))
  expect(screen.queryByText(t('agent.resources.new_web_page'))).not.toBeInTheDocument()
  const allToolsItem = screen.getByTestId('agent-resources-all-tools')
  await user.click(allToolsItem)
  expect(onOpenAllTools).toHaveBeenCalledTimes(1)
})
