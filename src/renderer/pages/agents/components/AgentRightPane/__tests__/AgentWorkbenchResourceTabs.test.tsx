// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { resetPopupMocks } from '@test-mocks/renderer/popup'
import { mockPreferenceService, mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { SessionBrowserView } from '@renderer/components/SessionBrowserView'
import { ShellExecutionActions } from '@renderer/components/terminal/ShellExecutionActions'
import { TerminalPane } from '@renderer/components/terminal/TerminalPane'
import {
  TerminalResourcesProvider,
  useTerminalResources
} from '@renderer/components/terminal/TerminalResourcesProvider'
import { TabIdContext, TabRouteActiveContext } from '@renderer/hooks/tab/useCurrentTab'
import { agentBrowserRuntimeService as browser } from '@renderer/services/AgentBrowserRuntimeService'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { InputFor } from '@shared/ipc/types'
import type { TerminalResourceView } from '@shared/types/terminal'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { useResourceTabPrefix } from '../AgentResourceHeaderSlot'
import { AgentSessionDetailsProvider } from '../AgentSessionDetails'
import {
  AgentWorkbenchProvider,
  useAgentWorkbench,
  type WorkbenchFlowTabMeta,
  type WorkbenchOpenTab
} from '../AgentWorkbenchContext'
import { AgentWorkbenchGroupPane } from '../AgentWorkbenchGroupPane'
import { getTabGroup } from '../agentWorkbenchTabLayout'
import { AgentWorkbenchToolbar } from '../AgentWorkbenchToolbar'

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

const initialApi = window.api

let resources: TerminalResourceView[]
let requests: string[]
let pendingCleanup: boolean
let bashRunning: boolean
let creation: Promise<void> | undefined
let limited: boolean
let rejectCreation: 'capacity_exceeded' | 'admission_unavailable' | undefined
let closeOutcome: 'confirmed' | 'unconfirmed' | 'rejected'
let closeOutcomeById: Partial<Record<string, 'confirmed' | 'unconfirmed' | 'rejected'>>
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
  vi.stubGlobal('api', initialApi)
  installDndDomStubs()
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { ready: Promise.resolve() }
  })
  resetPopupMocks()
  vi.mocked(popup.confirm).mockReset().mockResolvedValue(true)
  mockPreferenceService._resetMockState()
  mockPreferenceState.set('agent.workbench.config', {
    pinnedIds: ['files', 'changes', 'browser', 'terminal', 'trace'],
    hiddenIds: [],
    order: ['files', 'changes', 'browser', 'terminal', 'trace']
  })
  mockPreferenceState.set('agent.workbench.hints', {
    launcherHintDismissed: true,
    terminalDockHintDismissed: true,
    hasMovedDock: true,
    tipsDisabled: true,
    seenToolIds: ['files', 'changes', 'browser', 'terminal', 'trace']
  })
  browser.declare('resource-tabs-test', 'resource-tab-owner')
  resources = [{ ...original }]
  requests = []
  bashRunning = false
  pendingCleanup = false
  creation = undefined
  limited = false
  rejectCreation = undefined
  closeOutcome = 'confirmed'
  closeOutcomeById = {}
  stopWait = undefined
  stopCalls = 0
  stopCompleted = false
  fileCloseWait = undefined
  fileCloseStarted = false
  window.api.file.select = vi.fn().mockResolvedValue(null)
  window.api.ipcApi.on = vi.fn(() => () => {})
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
    if (route === 'terminal.create' && rejectCreation) {
      expect(payload).toEqual({
        sessionId: 'resource-tabs-test',
        shell: 'default',
        operationId: expect.any(String)
      })
      return { ok: true, data: { kind: 'rejected', reason: rejectCreation } }
    }
    if (route === 'terminal.stop') {
      stopCalls++
      const input = payload as InputFor<'terminal.stop'>
      const target = resources.find(
        (item) => item.id === input.ref.id && item.host.generation === input.ref.host.generation
      )
      if (!target) throw new Error('Unknown terminal scope')
      expect(payload).toEqual({
        ref: { id: target.id, host: target.host },
        operationId: expect.any(String),
        controlRevision: target.controlRevision,
        cancelRevision: target.cancelRevision,
        onlyIfIdle: expect.any(Boolean)
      })
      await stopWait
      if (input.onlyIfIdle && resources.find((item) => item.id === target.id)?.shellFacts?.kind === 'program')
        return { ok: true, data: { kind: 'rejected', reason: 'busy' } }
      const effectiveOutcome = closeOutcomeById[target.id] ?? closeOutcome
      if (effectiveOutcome === 'rejected') return { ok: true, data: { kind: 'rejected', reason: 'stale_control' } }
      const closed: TerminalResourceView = {
        ...target,
        process: { kind: 'exited', exitCode: 0, signal: null },
        cleanup: effectiveOutcome,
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
      resources = resources.map((item) => (item.id === promoted.id ? promoted : item))
      return { ok: true, data: { kind: 'resource', resource: promoted } }
    }
    throw new Error(`Unexpected terminal effect: ${route}`)
  })
})

afterEach(() => {
  cleanup()
  browser.dispose()
  MockCacheUtils.resetMocks()
  mockPreferenceService._resetMockState()
  vi.unstubAllGlobals()
})

const capabilities: RightPanelCapability<null>[] = ['files', 'browser', 'terminal'].map((id) => ({
  component: () => null,
  resolve: () => ({ id, instanceKey: id, title: id, readiness: 'ready' })
}))

interface TestFlowNode {
  toolCallId: string
  title: string
  previous?: TestFlowNode
}

function WorkbenchBrowserBody({
  sessionId,
  pageId,
  group,
  active
}: {
  sessionId: string
  pageId: string
  group: 'right' | 'bottom'
  active: boolean
}) {
  const workbench = useAgentWorkbench()
  const prefix = useResourceTabPrefix()
  return (
    <SessionBrowserView
      sessionId={sessionId}
      pageId={pageId}
      securityProfile={WebviewSecurityProfile.AgentBrowser}
      target={{ id: 'browser', label: 'Browser' }}
      isHostActive={active}
      header={null}
      externalTabPrefix={prefix}
      onActivatePage={(targetPageId) => {
        const targetKey = `browser:${targetPageId}`
        const ownerGroup = getTabGroup(workbench.dockStateRef.current, targetKey)
        workbench.activateTabInGroup(ownerGroup ?? group, targetKey)
      }}
      onEmpty={() => workbench.closeGroup(group)}
    />
  )
}

const EMPTY_DIRTY_FILE_KEYS = new Set<string>()
const EMPTY_PLUGIN_LAUNCHERS: never[] = []
const EMPTY_PLUGIN_CAPABILITIES: never[] = []

function WorkbenchTerminalBody({
  sessionId,
  tab,
  active,
  group
}: {
  sessionId: string
  tab: WorkbenchOpenTab
  active: boolean
  group: 'right' | 'bottom'
}) {
  const workbench = useAgentWorkbench()
  return (
    <TerminalPane
      sessionId={sessionId}
      active={active}
      resourceId={tab.kind === 'terminal' ? tab.id : null}
      onNewTerminal={() => workbench.openNewTerminalInGroup(group)}
    />
  )
}

function WorkbenchShell({
  sessionId,
  active,
  agentAvatar,
  attachment = false,
  emptyFiles = false,
  open = true,
  browserEnabled = true,
  showBottomGroup = false,
  withFlowControls = false,
  activeFlow,
  onOpenFlowNode,
  onGoBackFlow,
  onCloseFlowTab
}: {
  sessionId: string
  active: boolean
  agentAvatar?: string
  attachment?: boolean
  emptyFiles?: boolean
  open?: boolean
  browserEnabled?: boolean
  showBottomGroup?: boolean
  withFlowControls?: boolean
  activeFlow: TestFlowNode | undefined
  onOpenFlowNode: (node: { toolCallId: string; title: string }, nested?: boolean) => void
  onGoBackFlow: () => TestFlowNode | undefined
  onCloseFlowTab: (toolCallId?: string) => void
}) {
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
  const pendingFlowOpenRef = useRef<string | null>(null)

  const flowTab: WorkbenchFlowTabMeta | null = activeFlow
    ? { toolCallId: activeFlow.toolCallId, title: activeFlow.title, flowKind: 'subagent' }
    : null

  useLayoutEffect(() => {
    const targetId = pendingFlowOpenRef.current
    if (!targetId || activeFlow?.toolCallId !== targetId) return
    pendingFlowOpenRef.current = null
    panel.requestOpen(`flow:${targetId}`, { userInitiated: true })
  }, [activeFlow?.toolCallId, panel])

  const openFlowNode = useCallback(
    (node: { toolCallId: string; title: string }, nested = false) => {
      pendingFlowOpenRef.current = node.toolCallId
      onOpenFlowNode(node, nested)
    },
    [onOpenFlowNode]
  )

  const goBackFlow = useCallback(() => {
    const prevNode = onGoBackFlow()
    if (prevNode) pendingFlowOpenRef.current = prevNode.toolCallId
  }, [onGoBackFlow])

  const closeFile = useCallback(async (file: ArtifactPaneFileSelection) => {
    fileCloseStarted = true
    if (fileCloseWait && !(await fileCloseWait)) return false
    setFiles((current) => current.filter((item) => item !== file))
    setSelectedFile((current) => (current === file ? null : current))
    return true
  }, [])

  const renderTabBody = useCallback(
    (tab: WorkbenchOpenTab, ctx: { active: boolean; group: 'right' | 'bottom'; resizeSuspended: boolean }) => {
      if (tab.kind === 'browser') {
        return (
          <WorkbenchBrowserBody
            sessionId={sessionId}
            pageId={tab.pageId}
            group={ctx.group}
            active={active && ctx.active}
          />
        )
      }
      if (tab.kind === 'terminal') {
        return <WorkbenchTerminalBody sessionId={sessionId} tab={tab} active={active && ctx.active} group={ctx.group} />
      }
      if (tab.kind === 'flow') {
        return (
          <div data-testid={`flow-body-${tab.toolCallId}`}>
            <span>{activeFlow?.title ?? tab.label}</span>
            {activeFlow?.previous && (
              <button type="button" onClick={goBackFlow}>
                Flow Back
              </button>
            )}
          </div>
        )
      }
      return <div data-testid={`tab-body-${tab.key}`}>{tab.key}</div>
    },
    [active, activeFlow, goBackFlow, sessionId]
  )

  return (
    <AgentSessionDetailsProvider sessionId={sessionId} available>
      <AgentWorkbenchProvider
        sessionId={sessionId}
        agentAvatar={agentAvatar}
        workspaceKey="/workspace"
        filesReadiness="ready"
        browserEnabled={browserEnabled}
        pluginLaunchers={EMPTY_PLUGIN_LAUNCHERS}
        pluginCapabilities={EMPTY_PLUGIN_CAPABILITIES}
        fileTabs={files}
        activeFileSelection={selectedFile}
        dirtyFileKeys={EMPTY_DIRTY_FILE_KEYS}
        flowTab={flowTab}
        browserUrl={null}
        browserProfile={WebviewSecurityProfile.AgentBrowser}
        onActivateFileSelection={(file) => {
          setSelectedFile(file)
          panel.requestOpen('files')
        }}
        onCloseFileSelection={closeFile}
        onCloseFlowTab={onCloseFlowTab}>
        <RightPanelShortcut tab="files" label={t('agent.right_pane.tabs.files')} icon={null} />
        <AgentWorkbenchToolbar detailsContent={null} />
        {open && (
          <div data-testid="right-group-container">
            <AgentWorkbenchGroupPane group="right" workspacePath="/workspace" renderTabBody={renderTabBody} />
          </div>
        )}
        {open && showBottomGroup && (
          <div data-testid="bottom-group-container">
            <AgentWorkbenchGroupPane group="bottom" workspacePath="/workspace" renderTabBody={renderTabBody} />
          </div>
        )}
        {withFlowControls && (
          <>
            <button
              type="button"
              data-testid="open-flow-1"
              onClick={() => openFlowNode({ toolCallId: 'flow-1', title: 'Parent Flow' }, false)}>
              Open Flow 1
            </button>
            <button
              type="button"
              data-testid="open-flow-2"
              onClick={() => openFlowNode({ toolCallId: 'flow-2', title: 'Child Flow' }, true)}>
              Open Flow 2
            </button>
          </>
        )}
        <ShellExecutionActions toolCallId="pending-bash" toolTaskId="1" running={bashRunning} />
        <output aria-label="Resource cleanup">{terminal.resources[0]?.cleanup}</output>
        <ShellExecutionActions toolCallId="pending-bash" toolTaskId="2" />
        <output aria-label="Terminal error">{terminal.error}</output>
        <output aria-label="Terminal resource count">{terminal.resources.length}</output>
        <output aria-label="Terminal control revision">{terminal.resources[0]?.controlRevision}</output>
        <output aria-label="Selected terminal">{terminal.tabs.selectedTerminalId}</output>
        <output aria-label="Selected file mode">{selectedFile?.previewType ?? 'artifact'}</output>
        <WorkbenchStateProbe />
      </AgentWorkbenchProvider>
    </AgentSessionDetailsProvider>
  )
}

function WorkbenchStateProbe() {
  const workbench = useAgentWorkbench()
  return (
    <>
      <output aria-label="Maximized group">{workbench.dockState.maximizedGroup ?? 'none'}</output>
      <output aria-label="Focused group">{workbench.dockState.lastFocusedGroup}</output>
      <output aria-label="Bottom active tab">{workbench.dockState.activeKeyByGroup.bottom ?? 'none'}</output>
      <output aria-label="Right active tab">{workbench.dockState.activeKeyByGroup.right ?? 'none'}</output>
      <button
        type="button"
        data-testid="probe-move-second-browser-bottom"
        onClick={() => {
          const secondBrowser = workbench.dockState.orderByGroup.right.filter((k) => k.startsWith('browser:'))[1]
          if (secondBrowser) workbench.moveTabToGroup(secondBrowser, 'bottom')
        }}>
        Move browser bottom
      </button>
      <button type="button" data-testid="probe-maximize-right" onClick={() => workbench.toggleGroupMaximized('right')}>
        Max right
      </button>
    </>
  )
}

function App({
  settled = [],
  agentAvatar,
  attachment = false,
  emptyFiles = false,
  sessionId = 'resource-tabs-test',
  open = true,
  active = true,
  browserEnabled = true,
  showBottomGroup = false,
  withFlowControls = false
}: {
  settled?: string[]
  agentAvatar?: string
  attachment?: boolean
  emptyFiles?: boolean
  sessionId?: string
  open?: boolean
  active?: boolean
  browserEnabled?: boolean
  showBottomGroup?: boolean
  withFlowControls?: boolean
}) {
  const [flowBySession, setFlowBySession] = useState<Record<string, TestFlowNode | undefined>>({})
  const activeFlow = flowBySession[sessionId]

  const closeFlowTab = useCallback(
    (toolCallId?: string) => {
      setFlowBySession((current) => {
        const entry = current[sessionId]
        if (!entry) return current
        if (toolCallId && entry.toolCallId !== toolCallId) return current
        return { ...current, [sessionId]: undefined }
      })
    },
    [sessionId]
  )

  const openFlowNode = useCallback(
    (node: { toolCallId: string; title: string }, nested = false) => {
      setFlowBySession((current) => {
        const existing = current[sessionId]
        const next: TestFlowNode =
          nested && existing && existing.toolCallId !== node.toolCallId ? { ...node, previous: existing } : node
        return { ...current, [sessionId]: next }
      })
    },
    [sessionId]
  )

  const goBackFlow = useCallback((): TestFlowNode | undefined => {
    const prevNode = flowBySession[sessionId]?.previous
    if (!prevNode) return undefined
    setFlowBySession((current) => ({ ...current, [sessionId]: prevNode }))
    return prevNode
  }, [flowBySession, sessionId])

  const resolvedCapabilities = useMemo<RightPanelCapability<null>[]>(
    () => [
      ...capabilities,
      ...(activeFlow
        ? [
            {
              component: () => null,
              resolve: () => ({
                id: `flow:${activeFlow.toolCallId}`,
                instanceKey: `session:${sessionId}:flow:${activeFlow.toolCallId}`,
                title: activeFlow.title,
                readiness: 'ready' as const
              })
            }
          ]
        : [])
    ],
    [activeFlow, sessionId]
  )

  return (
    <CommandContextKeyProvider>
      <CommandProvider>
        <TabRouteActiveContext value={true}>
          <TabIdContext value="tab-agent">
            <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
              <RightPanelProvider
                capabilities={resolvedCapabilities}
                scope={null}
                defaultPanelId="files"
                defaultOpen={open}>
                <TerminalResourcesProvider sessionId={sessionId} active={active}>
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
                  <WorkbenchShell
                    sessionId={sessionId}
                    active={active}
                    agentAvatar={agentAvatar}
                    attachment={attachment}
                    emptyFiles={emptyFiles}
                    open={open}
                    browserEnabled={browserEnabled}
                    showBottomGroup={showBottomGroup}
                    withFlowControls={withFlowControls}
                    activeFlow={activeFlow}
                    onOpenFlowNode={openFlowNode}
                    onGoBackFlow={goBackFlow}
                    onCloseFlowTab={closeFlowTab}
                  />
                </TerminalResourcesProvider>
              </RightPanelProvider>
            </SWRConfig>
          </TabIdContext>
        </TabRouteActiveContext>
      </CommandProvider>
    </CommandContextKeyProvider>
  )
}

function mount(
  options: {
    agentAvatar?: string
    attachment?: boolean
    emptyFiles?: boolean
    open?: boolean
    browserEnabled?: boolean
    showBottomGroup?: boolean
    withFlowControls?: boolean
  } = {}
) {
  return render(<App {...options} />)
}

it('renders the prefixed material icon for a workbench file tab', async () => {
  mount()
  const fileTab = await screen.findByRole('tab', { name: 'README.md' })
  expect(fileTab.querySelector('[data-icon]')).toHaveAttribute('data-icon', 'material-icon-theme:readme')
})

it('clears the docking hint when terminal find takes focus and keeps it dismissed after closing find', async () => {
  resources = [{ ...original, cleanup: 'confirmed', process: { kind: 'exited', exitCode: 0, signal: null } }]
  mockPreferenceState.set('agent.workbench.hints', {
    launcherHintDismissed: true,
    terminalDockHintDismissed: false,
    hasMovedDock: false,
    tipsDisabled: false,
    seenToolIds: ['files', 'changes', 'browser', 'terminal', 'trace']
  })
  const request = window.api.ipcApi.request
  window.api.ipcApi.request = vi.fn(async (route, payload) =>
    route === 'terminal.read'
      ? { ok: true, data: { output: 'searchable terminal output', next: 25, truncated: false } }
      : request(route, payload)
  )
  const user = userEvent.setup()
  mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await user.click(screen.getByTestId('workbench-pin-terminal'))
  expect(await screen.findByTestId('workbench-terminal-dock-hint')).toBeVisible()
  const output = screen.getByLabelText(t('terminal.output'))
  output.tabIndex = 0
  await user.click(output)
  expect(screen.getByTestId('workbench-terminal-dock-hint')).toBeVisible()
  await user.keyboard('{Control>}f{/Control}')
  const input = within(await screen.findByRole('search')).getByRole('textbox')
  expect(input).toHaveFocus()
  await waitFor(() => expect(screen.queryByTestId('workbench-terminal-dock-hint')).not.toBeInTheDocument())
  await user.type(input, 'searchable')
  expect(input).toHaveValue('searchable')
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('search')).not.toBeInTheDocument()
  expect(screen.queryByTestId('workbench-terminal-dock-hint')).not.toBeInTheDocument()
})

it('distinguishes a read-only attachment from an editable file at the same physical path', async () => {
  const user = userEvent.setup()
  mount({ attachment: true })
  await user.click(screen.getByRole('tab', { name: 'Attachment.md' }))
  expect(screen.getByLabelText('Selected file mode')).toHaveTextContent('file')
  await user.click(screen.getByRole('tab', { name: 'README.md' }))
  expect(screen.getByLabelText('Selected file mode')).toHaveTextContent('artifact')
})

it('opens and reopens the file browser from both launcher and toolbar pin without invoking the system file picker', async () => {
  const user = userEvent.setup()
  mount({ emptyFiles: true })
  const files = await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })
  expect(files).toHaveAttribute('aria-selected', 'true')
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  expect(files).toHaveAttribute('aria-selected', 'false')
  await user.click(screen.getByRole('button', { name: `${t('common.close')} ${t('agent.right_pane.tabs.files')}` }))
  expect(screen.queryByRole('tab', { name: t('agent.right_pane.tabs.files') })).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByTestId('agent-resources-plus'))
  await user.click(screen.getByTestId('workbench-tool-tile-files'))
  expect(await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await user.click(screen.getByRole('button', { name: `${t('common.close')} ${t('agent.right_pane.tabs.files')}` }))
  await waitFor(() => expect(screen.getByRole('tab', { name: 'zsh 1' })).toHaveAttribute('aria-selected', 'true'))
  await user.click(screen.getByTestId('workbench-pin-files'))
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
  expect(screen.getByTestId('workbench-pin-files')).toHaveAttribute('aria-pressed', 'false')
  await user.click(screen.getByTestId('workbench-pin-files'))
  expect(await screen.findByRole('tab', { name: t('agent.right_pane.tabs.files') })).toHaveAttribute(
    'aria-selected',
    'true'
  )
})

it('returns to the selected file through the Files tool without opening another file browser tab', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByTestId('agent-resources-plus'))
  await user.click(screen.getByTestId('workbench-tool-tile-files'))
  expect(screen.getByRole('tab', { name: 'README.md' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('tab', { name: t('agent.right_pane.tabs.files') })).not.toBeInTheDocument()
  expect(window.api.file.select).not.toHaveBeenCalled()
})

it('stops the process before removing its tab and does not show closed terminal history in the launcher', async () => {
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('tab', { name: 'zsh 1' }))
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
  expect(resources[0].process.kind).toBe('exited')
  await user.click(screen.getByTestId('agent-resources-plus'))
  expect(screen.queryByRole('tab', { name: /zsh 1/ })).not.toBeInTheDocument()
  expect(screen.getByTestId('workbench-tool-tile-terminal')).toBeEnabled()
})

it('closes an idle user shell without interrupting the user for confirmation', async () => {
  resources = [
    {
      ...original,
      shellFacts: { kind: 'prompt', cwd: '/', revision: 1, noJobs: true },
      editor: { kind: 'empty', revision: 1 }
    }
  ]
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(popup.confirm).not.toHaveBeenCalled()
  expect(resources[0].cleanup).toBe('confirmed')
})

it('asks before stopping a command that started while closing an idle tab', async () => {
  resources = [
    {
      ...original,
      shellFacts: { kind: 'prompt', cwd: '/', revision: 1, noJobs: true },
      editor: { kind: 'empty', revision: 1 }
    }
  ]
  const pending = Promise.withResolvers<void>()
  stopWait = pending.promise
  vi.mocked(popup.confirm).mockResolvedValueOnce(false)
  const user = userEvent.setup()
  mount()
  await user.click(await screen.findByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(stopCalls).toBe(1))
  resources = [
    { ...original, shellFacts: { kind: 'program', commandId: 'new', programRevision: 2, command: 'sleep 10' } }
  ]
  await act(async () => pending.resolve())
  expect(popup.confirm).toHaveBeenCalledTimes(1)
  expect(resources[0].process.kind).toBe('running')
  expect(screen.getByRole('tab', { name: /zsh 1|sleep 10/ })).toBeInTheDocument()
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
  await user.click(screen.getByTestId('agent-workbench-toggle'))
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
  if (outcome === 'rejected') {
    await waitFor(() => expect(screen.getByLabelText('Terminal error')).not.toBeEmptyDOMElement())
  } else {
    await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('unconfirmed'))
    expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
    for (const alert of screen.queryAllByRole('alert')) {
      expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
    }
  }
  expect(screen.getByRole('tab', { name: /^zsh 1/ })).toHaveAttribute('aria-selected', 'true')
  closeOutcome = 'confirmed'
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(resources[0].cleanup).toBe('confirmed')
})

it('stops batch Close Others immediately on an unconfirmed terminal while preserving subsequent tabs and retry', async () => {
  const second = {
    ...original,
    id: '22222222-2222-4222-8222-222222222222' as typeof original.id
  }
  resources = [{ ...original }, second]
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  closeOutcomeById[original.id] = 'unconfirmed'
  const user = userEvent.setup()
  mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await screen.findByRole('tab', { name: 'zsh 2' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'Docs' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('tab.close_others') }))
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('unconfirmed'))
  expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
  // Close Others closed README.md first, then hit zsh 1 (unconfirmed) and halted before stopping zsh 2
  expect(screen.queryByRole('tab', { name: 'README.md' })).not.toBeInTheDocument()
  expect(screen.getByRole('tab', { name: /^zsh 1/ })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: 'zsh 2' })).toBeInTheDocument()
  expect(stopCalls).toBe(1)
  closeOutcomeById[original.id] = 'confirmed'
  await user.click(screen.getByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: /^zsh 1/ })).not.toBeInTheDocument())
  expect(screen.getByRole('tab', { name: 'zsh 2' })).toBeInTheDocument()
})

it('aborts a pending batch close immediately when switching conversations mid-close', async () => {
  const stop = Promise.withResolvers<void>()
  stopWait = stop.promise
  const second: TerminalResourceView = {
    ...original,
    id: '22222222-2222-4222-8222-222222222222' as typeof original.id
  }
  resources = [{ ...original }, second]
  const user = userEvent.setup()
  const mounted = mount()
  await screen.findByRole('tab', { name: 'zsh 1' })
  await screen.findByRole('tab', { name: 'zsh 2' })
  await user.pointer({ target: screen.getByRole('tab', { name: 'README.md' }), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: t('webview.tabs.close_all') }))
  await waitFor(() => expect(stopCalls).toBe(1))
  resources = [
    {
      ...original,
      host: {
        ...original.host,
        conversationId: 'another-conversation' as typeof original.host.conversationId,
        generation: '55555555-5555-4555-8555-555555555555' as typeof original.host.generation
      }
    }
  ]
  mounted.rerender(<App sessionId="another-conversation" />)
  await user.click(screen.getByTestId('agent-workbench-toggle'))
  await act(async () => stop.resolve())
  expect(await screen.findByRole('tab', { name: 'zsh 1' })).toBeInTheDocument()
  expect(stopCalls).toBe(1)
  expect(resources[0].process.kind).toBe('running')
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
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('unconfirmed'))
  expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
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

it.each(['right', 'bottom'] as const)(
  'starts a fresh shell in the exited terminal’s %s dock without closing its tab',
  async (group) => {
    resources = [
      { ...original, process: { kind: 'exited', exitCode: 0, signal: null }, cleanup: 'confirmed' },
      { ...original, id: '66666666-6666-4666-8666-666666666666' as TerminalResourceView['id'] }
    ]
    const request = vi.mocked(window.api.ipcApi.request).getMockImplementation()!
    const nextId = '55555555-5555-4555-8555-555555555555' as TerminalResourceView['id']
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route, payload) => {
      if (route === 'terminal.create') {
        const next = { ...original, id: nextId }
        resources = [...resources, next]
        return { ok: true, data: { kind: 'resource', resource: next } }
      }
      return request(route, payload)
    })
    const user = userEvent.setup()
    mount({ showBottomGroup: true })
    const ended = await screen.findByRole('tab', { name: 'zsh 1' })
    await user.click(ended)
    if (group === 'bottom') {
      await user.pointer({ target: ended, keys: '[MouseRight]' })
      await user.click(await screen.findByRole('menuitem', { name: t('agent.workbench.move_tab_bottom') }))
      await user.click(await within(screen.getByTestId('right-group-container')).findByRole('tab', { name: 'zsh 2' }))
    }
    await waitFor(() =>
      expect(screen.getByLabelText(group === 'right' ? 'Right active tab' : 'Bottom active tab')).toHaveTextContent(
        `terminal:${original.id}`
      )
    )
    await user.click(
      await within(
        screen.getByTestId(group === 'right' ? 'right-group-container' : 'bottom-group-container')
      ).findByRole('button', { name: t('terminal.new_terminal') })
    )
    await waitFor(() =>
      expect(screen.getByLabelText(group === 'right' ? 'Right active tab' : 'Bottom active tab')).toHaveTextContent(
        `terminal:${nextId}`
      )
    )
    expect(screen.getByRole('tab', { name: 'zsh 1' })).toBeInTheDocument()
    expect(stopCalls).toBe(0)
  }
)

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

it.each([undefined, 'capacity_exceeded'] as const)(
  'reports an unavailable terminal host once and allows retry after %s',
  async (previousRejection) => {
    const user = userEvent.setup()
    mount()
    const terminal = await screen.findByRole('tab', { name: 'zsh 1' })
    const newTerminal = { name: new RegExp(`^${t('terminal.new_terminal')}`) }
    if (previousRejection) {
      rejectCreation = previousRejection
      await user.pointer({ target: terminal, keys: '[MouseRight]' })
      await user.click(await screen.findByRole('menuitem', newTerminal))
      await waitFor(() => expect(screen.getByLabelText('Terminal error')).toHaveTextContent(previousRejection))
      vi.mocked(toast.error).mockClear()
    }
    rejectCreation = 'admission_unavailable'
    await user.pointer({ target: terminal, keys: '[MouseRight]' })
    await user.click(await screen.findByRole('menuitem', newTerminal))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('本地终端暂时不可用，请稍后重试。'))
    expect(toast.error).toHaveBeenCalledOnce()
    expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
    await user.pointer({ target: terminal, keys: '[MouseRight]' })
    const retry = await screen.findByRole('menuitem', newTerminal)
    expect(retry).not.toHaveAttribute('aria-disabled', 'true')
    await user.click(retry)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2))
    expect(toast.error).toHaveBeenLastCalledWith('本地终端暂时不可用，请稍后重试。')
    expect(requests.filter((route) => route === 'terminal.create')).toHaveLength(previousRejection ? 3 : 2)
    expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
  }
)

it('reports a rejected terminal creation while a file is selected', async () => {
  rejectCreation = 'capacity_exceeded'
  const user = userEvent.setup()
  mount()
  const terminal = await screen.findByRole('tab', { name: 'zsh 1' })
  await user.pointer({ target: terminal, keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: new RegExp(`^${t('terminal.new_terminal')}`) }))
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
  const promote = await screen.findByRole('button', { name: t('terminal.run_background') })
  expect(screen.queryByRole('button', { name: t('terminal.output') })).not.toBeInTheDocument()
  await user.click(promote)
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
  )
  expect(screen.queryByRole('tab', { name: /bash/ })).not.toBeInTheDocument()
  expect(resources[0].retention).toEqual({ kind: 'session' })
  expect(requests.filter((route) => route === 'terminal.promote')).toEqual(['terminal.promote'])
  expect(requests).not.toContain('terminal.create')
})

it('omits stale cleanup paths and retry actions after conversation purge', async () => {
  resources = []
  pendingCleanup = true
  limited = true
  const user = userEvent.setup()
  mount()
  await user.click(screen.getByTestId('workbench-more-button'))
  const menu = within(await screen.findByRole('menu'))
  expect(menu.getByTestId('workbench-restore-defaults')).toBeVisible()
  expect(await menu.findByText(t('terminal.history_limited'))).toBeVisible()
  expect(menu.queryByText(record.cwd)).not.toBeInTheDocument()
  expect(requests).not.toContain('terminal.cleanup.list')
  expect(requests).not.toContain('terminal.cleanup.status')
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
        conversationId: 'another-conversation' as typeof original.host.conversationId,
        generation: '55555555-5555-4555-8555-555555555555' as TerminalResourceView['host']['generation']
      }
    }
  ]
  mounted.rerender(<App sessionId="another-conversation" />)
  await user.click(screen.getByTestId('agent-workbench-toggle'))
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
  mount()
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
  await user.click(screen.getByTestId('agent-resources-plus'))
  await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
  expect(requests).toContain('terminal.create')
  mounted.rerender(<App sessionId="another-conversation" />)
  await act(async () => gate.resolve())
  expect(screen.queryByRole('tab', { name: /zsh/ })).not.toBeInTheDocument()
  expect(screen.getByLabelText('Selected terminal')).toBeEmptyDOMElement()
})

it('matches a retained Bash task by task ID when two rounds reuse a call ID', async () => {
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
  expect(await screen.findByRole('button', { name: t('terminal.run_background') })).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: t('terminal.run_background') })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: t('terminal.output') })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: t('terminal.run_background') }))
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
  )
  expect(resources.find((item) => item.id === second.id)?.retention).toEqual({ kind: 'session' })
})

it('finishes an accepted close after switching away even outside the bounded projection', async () => {
  closeOutcome = 'unconfirmed'
  const user = userEvent.setup()
  const mounted = mount()
  await user.click(await screen.findByRole('button', { name: `${t('common.close')} zsh 1` }))
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('unconfirmed'))
  expect(screen.getByLabelText('Terminal error')).toBeEmptyDOMElement()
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
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('none'))
  resources = [
    { ...original, cleanup: 'unconfirmed', process: { kind: 'lost', message: 'Host disconnected' }, revision: 2 }
  ]
  act(() => notify())
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('unconfirmed'))
  resources = [{ ...resources[0], cleanup: 'confirmed', revision: 3 }]
  act(() => notify())
  await waitFor(() => expect(screen.getByLabelText('Resource cleanup')).toHaveTextContent('confirmed'))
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
  await waitFor(() => expect(requests).toContain('terminal.list'))
  if (!miss) expect(await screen.findByRole('button', { name: t('terminal.run_background') })).toBeInTheDocument()
  resources = [
    {
      ...running,
      revision: 2,
      controlRevision: 1,
      cleanup: 'confirmed',
      process: { kind: 'exited', exitCode: 0, signal: null }
    }
  ]
  bashRunning = false
  view.rerender(<App open={false} />)
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('1'))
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
  await waitFor(() => expect(screen.getByLabelText('Terminal resource count')).toHaveTextContent('2'))
  expect(requests.filter((route) => route === 'terminal.list')).toHaveLength(1)
})

it('does not look up nested file tools when the terminal list is truncated', async () => {
  limited = true
  resources = [{ ...original, toolCallId: 'pending-bash', toolTaskId: '1' }]
  const view = render(<App open={false} />)
  await waitFor(() =>
    expect(vi.mocked(window.api.ipcApi.request)).toHaveBeenCalledWith(
      'terminal.list',
      expect.objectContaining({ call: { toolCallId: 'pending-bash', toolTaskId: '1' } })
    )
  )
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
  await waitFor(() => expect(screen.getByLabelText('Terminal control revision')).toHaveTextContent('1'))
  expect(screen.queryByRole('button', { name: t('terminal.run_background') })).not.toBeInTheDocument()
})

it('omits browser from workbench launcher and toolbar pins when browserEnabled is false', async () => {
  const user = userEvent.setup()
  mount({ browserEnabled: false })
  expect(screen.queryByTestId('workbench-pin-browser')).not.toBeInTheDocument()
  await user.click(screen.getByTestId('agent-resources-plus'))
  expect(screen.queryByTestId('workbench-tool-tile-browser')).not.toBeInTheDocument()
  expect(screen.getByTestId('workbench-tool-tile-terminal')).toBeInTheDocument()
  expect(screen.getByTestId('workbench-tool-tile-files')).toBeInTheDocument()
})

it('closes Flow tab cleanly via owning state without resurrection while preserving nested Back', async () => {
  const user = userEvent.setup()
  mount({ withFlowControls: true })
  await user.click(screen.getByTestId('open-flow-1'))
  expect(await screen.findByRole('tab', { name: 'Parent Flow' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByTestId('open-flow-2'))
  expect(await screen.findByRole('tab', { name: 'Child Flow' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('button', { name: 'Flow Back' }))
  expect(await screen.findByRole('tab', { name: 'Parent Flow' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('tab', { name: 'Child Flow' })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: `${t('common.close')} Parent Flow` }))
  await waitFor(() => expect(screen.queryByRole('tab', { name: 'Parent Flow' })).not.toBeInTheDocument())
  expect(screen.queryByTestId('flow-body-flow-1')).not.toBeInTheDocument()
})

it('shows the Agent avatar and control state on executing browser and Agent-controlled terminal tabs', async () => {
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs', executing: true }, docs)
  resources = [{ ...original, control: { kind: 'agent', context: original.context } }]
  mount({ agentAvatar: 'https://example.com/agent.png' })
  const browserTab = await screen.findByRole('tab', { name: /^Docs/ })
  expect(within(browserTab).getByText(t('terminal.agent_active'))).toBeInTheDocument()
  expect(browserTab.querySelector('img[src="https://example.com/agent.png"]')).not.toBeNull()
  const terminalTab = await screen.findByRole('tab', { name: /^zsh 1/ })
  expect(within(terminalTab).getByText(t('terminal.agent_active'))).toBeInTheDocument()
  expect(terminalTab.querySelector('img[src="https://example.com/agent.png"]')).not.toBeNull()
})

it('activates the executing fixed-pageId browser tab and clears opposite maximization on View', async () => {
  const user = userEvent.setup()
  const docs = browser.openPage('resource-tabs-test', 'https://example.com/docs')!
  browser.update('resource-tabs-test', { title: 'Docs' }, docs)
  const preview = browser.openPage('resource-tabs-test', 'https://example.com/app')!
  browser.update('resource-tabs-test', { title: 'Preview', executing: true }, preview)

  mount({ showBottomGroup: true })
  const docsTab = await screen.findByRole('tab', { name: 'Docs' })
  await user.click(docsTab)
  // Move Preview page to bottom group, then select Docs in right and maximize right
  await user.click(screen.getByRole('tab', { name: /^Preview/ }))
  await user.click(screen.getByTestId('probe-move-second-browser-bottom'))
  await waitFor(() => expect(screen.getByLabelText('Bottom active tab')).toHaveTextContent(`browser:${preview}`))
  await user.click(screen.getByRole('tab', { name: 'Docs' }))
  await user.click(screen.getByTestId('probe-maximize-right'))
  expect(screen.getByLabelText('Maximized group')).toHaveTextContent('right')

  await user.click(screen.getByRole('button', { name: t('webview.tabs.view') }))
  await waitFor(() => expect(screen.getByLabelText('Maximized group')).toHaveTextContent('none'))
  expect(screen.getByLabelText('Focused group')).toHaveTextContent('bottom')
  expect(browser.get('resource-tabs-test')?.pageId).toBe(preview)
  expect(within(screen.getByTestId('bottom-group-container')).getByRole('tab', { name: /^Preview/ })).toHaveAttribute(
    'aria-selected',
    'true'
  )
})

it('pins conversation only while maximized and can return to the same resource', async () => {
  const user = userEvent.setup()
  mount()
  const conversation = { name: t('agent.session.group.conversation') }
  const file = await screen.findByRole('tab', { name: 'README.md' })
  await user.click(file)
  expect(screen.queryByRole('button', conversation)).not.toBeInTheDocument()
  await user.click(screen.getByTestId('probe-maximize-right'))
  await user.click(screen.getByRole('button', conversation))
  expect(file).toHaveAttribute('aria-selected', 'false')
  await user.click(file)
  expect(file).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('button', conversation))
  await user.click(screen.getByTestId('probe-maximize-right'))
  expect(screen.queryByRole('button', conversation)).not.toBeInTheDocument()
  expect(file).toHaveAttribute('aria-selected', 'true')
})
