import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { AgentSessionPluginProvider } from '@renderer/hooks/plugins/agentScope'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import type * as ipc from '@renderer/ipc'
import {
  attachPluginI18nBridge,
  translatePluginNamespaceKey,
  UiPluginRegistry
} from '@renderer/services/plugins/uiPluginRegistry'
import {
  agentWorkspaceSourceSlot,
  agentSessionSidebarBadgeSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot
} from '@renderer/utils/agentPluginSlots'
import { appLaunchpadPageSlot } from '@renderer/utils/pluginUi'

import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'

vi.unmock('@cherrystudio/ui')

const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof ipc>()),
  ipcApi: { request, on }
}))
const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const active = {
  id: 'cherry.sample',
  generation: 4,
  revision: 1,
  runtimeState: 'active',
  installState: 'installed-enabled'
}
const declaration = {
  i18n: { 'en-us': { title: 'Review' } },
  settings: {
    titleKey: 'title',
    schema: [{ key: 'pr.draft', type: 'boolean', labelKey: 'draft', defaultValue: false }]
  },
  badge: { id: 'checks', labelKey: 'Checks' },
  summary: { id: 'summary', labelKey: 'Reviews' },
  header: { id: 'new', labelKey: 'New', route: 'new' },
  panel: { id: 'page', titleKey: 'Review details' },
  launchpad: [{ id: 'list', route: 'list', titleKey: 'Inbox' }]
}
const publication = { kind: 'surfaces', pluginId: active.id, generation: 4, declaration }
const loadSurfaces = () => import('../surfaceModule')
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('publishes the entire group atomically and retracts retired contributions', async () => {
  const host = new UiPluginRegistry()
  const off = vi.fn()
  on.mockReturnValue(off)
  const readGroup = () => [
    host.getExtensions(agentSessionSidebarBadgeSlot)[0]?.contribution.labelKey,
    host.getExtensions(agentSessionHeaderSlot)[0]?.contribution.labelKey,
    host.getExtensions(agentSessionDetailsSlot)[0]?.contribution.labelKey,
    host.getExtensions(agentRightPanelSlot)[0]?.contribution.titleKey,
    host.getExtensions(appLaunchpadPageSlot)[0]?.contribution.titleKey,
    host.getSettingsPage(active.id)?.contribution.titleKey
  ]
  const snapshots: ReturnType<typeof readGroup>[] = []
  const unsubscribe = host.subscribe(() => snapshots.push(readGroup()))
  request.mockResolvedValueOnce(publication)
  await host.sync(active, false, loadSurfaces)
  expect(host.getExtensions(agentSessionSidebarBadgeSlot)).toHaveLength(1)
  expect(host.getExtensions(agentSessionHeaderSlot)).toHaveLength(1)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(1)
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(1)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(1)
  expect(host.getApi(active.id)).toBeUndefined()
  expect(host.getSettingsPage(active.id)?.contribution.schema).toEqual(declaration.settings.schema)
  const previous = host.getSnapshot()
  await host.sync({ ...active, revision: 2 }, false, loadSurfaces)
  expect(host.getSnapshot()).toBe(previous)
  request.mockResolvedValueOnce({
    ...publication,
    generation: 5,
    declaration: {
      ...declaration,
      badge: { ...declaration.badge, labelKey: 'After' },
      header: { ...declaration.header, labelKey: 'Create' },
      summary: { ...declaration.summary, labelKey: 'Pulls' },
      panel: { ...declaration.panel, titleKey: 'Details' },
      launchpad: [{ ...declaration.launchpad[0], titleKey: 'Queue' }],
      settings: { ...declaration.settings, titleKey: 'options' }
    }
  })
  await host.sync({ ...active, revision: 3, generation: 5 }, false, loadSurfaces)
  unsubscribe()
  // Withdrawing the retired generation may publish an empty group while the next manifest loads.
  expect(snapshots.filter((group) => group.some(Boolean))).toEqual([
    ['Checks', 'New', 'Reviews', 'Review details', 'Inbox', 'title'],
    ['After', 'Create', 'Pulls', 'Details', 'Queue', 'options']
  ])
  request.mockResolvedValueOnce(publication)
  await host.sync({ ...active, revision: 4, generation: 6 }, false, loadSurfaces)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(0)
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(0)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(0)
  expect(host.getSettingsPage(active.id)).toBeUndefined()
  expect(off).toHaveBeenCalledTimes(on.mock.calls.length)
})

it('publishes a clone-only version control source without granting a renderer API', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  request.mockResolvedValueOnce({
    ...publication,
    declaration: { versionControl: { version: 1, clone: { id: 'clone', labelKey: 'Clone' } } }
  })
  await host.sync(active, false, loadSurfaces)
  expect(host.getExtensions(agentWorkspaceSourceSlot)).toHaveLength(1)
  expect(host.getApi(active.id)).toBeUndefined()
  host.releaseInstallations()
})

it('opens only from a valid selection, closes on unmount, and reopens after a crash without replaying the action', async () => {
  const host = new UiPluginRegistry()
  const close = vi.fn()
  const selection = Promise.withResolvers<string>()
  const events = new Map<string, (event: unknown) => void>()
  on.mockImplementation((name, listener) => {
    events.set(name, listener)
    return () => events.delete(name)
  })
  let page = 0
  request.mockImplementation(async (name, body) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        bindings: [{ kind: 'page', ref: 'review', slot: 'summary' }],
        summary: { elements: [{ id: 'a', type: 'Button', props: { label: 'Inspect', actionRef: 'review' } }] }
      }
    if (name === 'plugin.surface.invoke') return { kind: 'page', token: await selection.promise }
    if (name === 'plugin.page.open')
      return { id: String(++page), src: 'https://plugin.invalid/', partition: 'plugin-page:' + page }
    if (name === 'plugin.page.close') close(body.id)
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panel.component!
  const openRightPanel = vi.fn()
  const section = render(
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Summary scope={scope} />
    </AgentSessionPluginProvider>
  )
  fireEvent.click(await section.findByText('Inspect'))
  expect(openRightPanel).not.toHaveBeenCalled()
  await act(async () => selection.resolve('token'))
  expect(openRightPanel).toHaveBeenCalledWith(panel.id)
  const view = render(<Panel active panelId={panel.id} scope={scope} />)
  await waitFor(() => expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe('plugin-page:1'))
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'selection', token: 'token' }) })
  )
  const guest = view.container.querySelector('webview')
  await act(async () => host.notifyStorageCleared(active.id, 'cache', 2))
  expect(view.container.querySelector('webview')).toBe(guest)
  expect(close).not.toHaveBeenCalled()
  expect(request.mock.calls.filter(([method]) => method === 'plugin.surface.read')).toHaveLength(2)
  act(() => events.get('plugin.page.closed')!({ id: '1' }))
  expect(view.container.querySelector('webview')).toBeNull()
  expect(page).toBe(1)
  fireEvent.click(within(view.getByRole('alert')).getByRole('button'))
  await waitFor(() => expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe('plugin-page:2'))
  expect(request.mock.calls.filter(([name]) => name === 'plugin.surface.invoke')).toHaveLength(1)
  view.unmount()
  expect(close).toHaveBeenCalledWith('2')
  section.unmount()
  host.releaseInstallations()
  expect(events.size).toBe(0)
})

it('does not publish a partial group or revive a disabled generation when the renderer module loads late', async () => {
  const host = new UiPluginRegistry()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof loadSurfaces>>>()
  request.mockResolvedValueOnce(publication)
  const start = vi.fn(() => pending.promise)
  const registering = host.sync(active, false, start)
  await waitFor(() => expect(start).toHaveBeenCalled())
  await host.sync({ ...active, revision: 2, installState: 'installed-disabled' }, false, loadSurfaces)
  pending.resolve(await loadSurfaces())
  await registering
  expect(host.isRegistered(active.id)).toBe(false)
  expect(on).not.toHaveBeenCalled()
  request.mockResolvedValueOnce({
    ...publication,
    declaration: { ...declaration, launchpad: [...declaration.launchpad, declaration.launchpad[0]] }
  })
  await host.sync({ ...active, revision: 3 }, false, loadSurfaces)
  expect(host.getExtensions(agentSessionSidebarBadgeSlot)).toHaveLength(0)
  expect(host.getExtensions(agentSessionHeaderSlot)).toHaveLength(0)
  expect(on).not.toHaveBeenCalled()
})

async function mountOverview() {
  const host = new UiPluginRegistry()
  const selected = Promise.withResolvers<string>()
  on.mockReturnValue(() => {})
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        bindings: [{ kind: 'page', ref: 'inspect', slot: 'summary' }],
        badge: { label: '1 open', tone: 'neutral' },
        summary: { elements: [{ id: 'show', type: 'Button', props: { label: 'Inspect', actionRef: 'inspect' } }] }
      }
    if (name === 'plugin.surface.invoke') return { kind: 'page', token: await selected.promise }
    if (name === 'plugin.page.open')
      return { id: 'page', src: 'https://example.plugin.invalid/', partition: 'plugin-page:0' }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const Badge = host.getExtensions(agentSessionSidebarBadgeSlot)[0].contribution.component
  const Header = host.getExtensions(agentSessionHeaderSlot)[0].contribution.component
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panel.component!
  const openRightPanel = vi.fn()
  const current = {
    ...scope,
    environment: { id: 'tree', pluginId: 'builtin.vcs', provisionerId: 'worktree', path: '/repo', name: 'Review' }
  }
  const overview = (sessionId: string) => {
    const next = { ...current, sessionId }
    return (
      <AgentSessionPluginProvider scope={next} actions={{ openRightPanel }}>
        <Badge scope={current} />
        <Summary scope={next} />
        <Header scope={next} />
      </AgentSessionPluginProvider>
    )
  }
  const view = render(overview(current.sessionId))
  await view.findByText('1 open')
  fireEvent.click(await view.findByText('Inspect'))
  return { host, selected, view, overview, openRightPanel, panel: <Panel active panelId={panel.id} scope={current} /> }
}

it('opens a bound page from a header without a summary and never falls back to an undeclared shortcut', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest')
      return {
        ...publication,
        declaration: {
          panel: declaration.panel,
          header: { id: 'tasks', labelKey: 'Tasks' }
        }
      }
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        bindings: [{ kind: 'page', ref: 'task', slot: 'header' }],
        header: { elements: [{ id: 'open', type: 'Button', props: { label: 'Open task', actionRef: 'task' } }] }
      }
    if (name === 'plugin.surface.invoke') return { kind: 'page', token: 'selection' }
    if (name === 'plugin.page.open') return { id: 'page', src: 'https://plugin.invalid/', partition: 'plugin-page:1' }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Header = host.getExtensions(agentSessionHeaderSlot)[0].contribution.component
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panel.component!
  const openRightPanel = vi.fn()
  const frame = render(
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Header scope={scope} />
      <Panel active panelId={panel.id} scope={scope} />
    </AgentSessionPluginProvider>
  )
  const open = await frame.findByRole('button', { name: 'Open task' })
  expect(request.mock.calls.filter(([key]) => key === 'plugin.page.open')).toHaveLength(0)
  fireEvent.click(open)
  await waitFor(() => expect(frame.container.querySelector('webview')).not.toBeNull())
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'selection', token: 'selection' }) })
  )
  host.releaseInstallations()
})

it('renders plugin-composed header and summary actions from the same reading, including the section count', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest')
      return { ...publication, declaration: { ...declaration, header: { id: 'tasks', labelKey: 'Tasks' } } }
    if (name === 'plugin.surface.read')
      return {
        revision: 7,
        bindings: [{ kind: 'page', ref: 'build', slot: 'header' }],
        header: { elements: [{ id: 'open', type: 'Button', props: { label: 'Open build', actionRef: 'build' } }] },
        summary: { elements: [{ id: 'status', type: 'Text', props: { text: 'Running' } }] },
        summaryCount: 3
      }
    if (name === 'plugin.surface.invoke') return { kind: 'page', token: 'selected' }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Header = host.getExtensions(agentSessionHeaderSlot)[0].contribution.component
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const openRightPanel = vi.fn()
  const view = render(
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Header scope={scope} />
      <Summary
        scope={scope}
        renderSection={(body, count) => (
          <section>
            <strong>{count}</strong>
            {body}
          </section>
        )}
      />
    </AgentSessionPluginProvider>
  )
  await view.findByText('Running')
  expect(view.getByText('3')).toBeInTheDocument()
  expect(request.mock.calls.filter(([name]) => name === 'plugin.surface.read')).toHaveLength(1)
  fireEvent.click(view.getByRole('button', { name: 'Open build' }))
  await waitFor(() => expect(openRightPanel).toHaveBeenCalledOnce())
  expect(request).toHaveBeenCalledWith('plugin.surface.invoke', expect.objectContaining({ revision: 7, ref: 'build' }))
  host.releaseInstallations()
})

it('opens the badge page in its own session and ignores a late selection after leaving the row', async () => {
  const host = new UiPluginRegistry()
  const user = userEvent.setup()
  const pending = Promise.withResolvers<string>()
  const label = '#42 · 2 checks failed'
  on.mockReturnValue(() => {})
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: 7,
        badge: { label, tone: 'error', actionRef: 'review' },
        bindings: [{ kind: 'page', slot: 'badge', ref: 'review' }]
      }
    if (name === 'plugin.surface.invoke') return { kind: 'page', token: await pending.promise }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Badge = host.getExtensions(agentSessionSidebarBadgeSlot)[0].contribution.component
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  const openRightPanel = vi.fn()
  const selectSession = vi.fn()
  const sidebar = (sessionId: string) => (
    <AgentSessionPluginProvider scope={{ ...scope, sessionId }} actions={{ openRightPanel }}>
      <Badge scope={scope} onSelectSession={selectSession} />
    </AgentSessionPluginProvider>
  )
  const view = render(sidebar(scope.sessionId))
  const button = await view.findByRole('button', { name: label })
  expect(button).toHaveAttribute('title', label)
  await user.click(button)
  expect(selectSession).toHaveBeenCalledOnce()
  expect(request).toHaveBeenCalledWith(
    'plugin.surface.invoke',
    expect.objectContaining({ slot: 'badge', revision: 7, ref: 'review' })
  )
  view.rerender(sidebar('other'))
  await act(async () => pending.resolve('token'))
  expect(openRightPanel).not.toHaveBeenCalled()
  view.rerender(sidebar(scope.sessionId))
  button.focus()
  await user.keyboard('{Enter}')
  expect(selectSession).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(openRightPanel).toHaveBeenCalledExactlyOnceWith(panel.id))
  host.releaseInstallations()
})

it('reuses the open guest on same-target re-activation, refreshes inactive tab metadata from server reads, and clears it on full reset', async () => {
  const host = new UiPluginRegistry()
  const user = userEvent.setup()
  const listeners = new Map<string, (event: unknown) => void>()
  on.mockImplementation((channel, listener) => {
    listeners.set(channel, listener)
    return () => listeners.delete(channel)
  })
  let pageSeq = 0
  let readRevision = 7
  let selectedTab: { token: string; tab: { label: string } | null } | undefined
  request.mockImplementation(async (name, input) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: readRevision,
        badge: { label: '#42 · Open', tone: 'neutral', actionRef: 'review' },
        summary: { elements: [{ type: 'Button', id: 'other', props: { label: 'Open #43', actionRef: 'other' } }] },
        bindings: [
          { kind: 'page', slot: 'badge', ref: 'review' },
          { kind: 'page', slot: 'summary', ref: 'other' }
        ],
        ...(selectedTab && { selectedTab })
      }
    if (name === 'plugin.surface.invoke')
      return input.ref === 'review'
        ? { kind: 'page', token: 'tok-42', tab: { label: '#42 · Open' } }
        : { kind: 'page', token: 'tok-43', tab: { label: '#43 · Draft' } }
    if (name === 'plugin.page.open')
      return { id: String(++pageSeq), src: 'https://plugin.invalid/', partition: 'plugin-page:0' }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Badge = host.getExtensions(agentSessionSidebarBadgeSlot)[0].contribution.component
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const panelEntry = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panelEntry.component!
  const resolved = panelEntry.resolve(scope)
  expect(resolved?.tab).toBeDefined()
  const onTabChange = vi.fn()
  const offTab = resolved!.tab!.subscribe(onTabChange)
  const openRightPanel = vi.fn()
  const renderScene = (panelActive: boolean) => (
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Badge scope={scope} />
      <Summary scope={scope} />
      <Panel active={panelActive} panelId={panelEntry.id} scope={scope} />
    </AgentSessionPluginProvider>
  )
  const view = render(renderScene(true))
  const badgeBtn = await view.findByRole('button', { name: '#42 · Open' })
  await user.click(badgeBtn)
  await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull())
  expect(request.mock.calls.filter(([name]) => name === 'plugin.page.open')).toHaveLength(1)
  expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#42 · Open' })

  // Re-activating the same target focuses the panel without closing or reopening the guest.
  await user.click(badgeBtn)
  expect(request.mock.calls.filter(([name]) => name === 'plugin.page.open')).toHaveLength(1)
  expect(request.mock.calls.filter(([name]) => name === 'plugin.page.close')).toHaveLength(0)
  expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#42 · Open' })

  // While the panel is inactive, server-projected selectedTab refreshes update the tab live.
  view.rerender(renderScene(false))
  readRevision = 8
  selectedTab = { token: 'tok-42', tab: { label: '#42 · Queued' } }
  await act(async () => {
    listeners.get('plugin.surface.invalidate')?.({
      pluginId: publication.pluginId,
      generation: publication.generation
    })
  })
  await waitFor(() => expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#42 · Queued' }))

  // A full reset clears inactive tab metadata immediately.
  selectedTab = undefined
  readRevision = 9
  act(() =>
    listeners.get('plugin.surface.reset')?.({ pluginId: publication.pluginId, generation: publication.generation })
  )
  expect(resolved!.tab!.getSnapshot()).toBeNull()
  expect(onTabChange).toHaveBeenCalled()

  // Navigating to a different target opens a new guest and updates tab metadata.
  view.rerender(renderScene(true))
  await user.click(await view.findByRole('button', { name: '#42 · Open' }))
  await waitFor(() => expect(request.mock.calls.filter(([name]) => name === 'plugin.page.open')).toHaveLength(2))
  expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#42 · Open' })
  await user.click(await view.findByRole('button', { name: 'Open #43' }))
  await waitFor(() => expect(request.mock.calls.filter(([name]) => name === 'plugin.page.open')).toHaveLength(3))
  expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#43 · Draft' })

  offTab()
  host.releaseInstallations()
})

it('opens the panel summary list from a multi-item badge and returns to it from a selected detail', async () => {
  const host = new UiPluginRegistry()
  const user = userEvent.setup()
  on.mockReturnValue(() => {})
  let pageSeq = 0
  request.mockImplementation(async (name, input) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: 4,
        badge: { label: '#42 · Open · +1', tone: 'neutral', opensSummary: true },
        summary: {
          elements: [
            { type: 'Button', id: 'pr-42', props: { label: 'Open #42', actionRef: 'pr-42' } },
            { type: 'Button', id: 'pr-43', props: { label: 'Open #43', actionRef: 'pr-43' } }
          ]
        },
        bindings: [
          { kind: 'summary', slot: 'badge', ref: 'summary' },
          { kind: 'page', slot: 'summary', ref: 'pr-42' },
          { kind: 'page', slot: 'summary', ref: 'pr-43' }
        ]
      }
    if (name === 'plugin.surface.invoke') {
      if (input.slot === 'badge' && input.ref === 'summary') return { kind: 'summary' }
      return {
        kind: 'page',
        token: 'tok-' + input.ref,
        tab: { label: input.ref === 'pr-42' ? '#42 · Open' : '#43 · Open' }
      }
    }
    if (name === 'plugin.page.open')
      return { id: String(++pageSeq), src: 'https://plugin.invalid/', partition: 'plugin-page:0' }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Badge = host.getExtensions(agentSessionSidebarBadgeSlot)[0].contribution.component
  const panelEntry = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panelEntry.component!
  const resolved = panelEntry.resolve(scope)
  const openRightPanel = vi.fn()
  const selectSession = vi.fn()
  const view = render(
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Badge scope={scope} onSelectSession={selectSession} />
      <Panel active panelId={panelEntry.id} scope={scope} />
    </AgentSessionPluginProvider>
  )

  // Clicking the multi-item badge opens the panel in summary list mode without mounting a WebView.
  const badgeBtn = await view.findByRole('button', { name: '#42 · Open · +1' })
  await user.click(badgeBtn)
  expect(selectSession).toHaveBeenCalledOnce()
  await waitFor(() => expect(openRightPanel).toHaveBeenCalledExactlyOnceWith(panelEntry.id))
  expect(view.container.querySelector('webview')).toBeNull()
  expect(resolved!.tab!.getSnapshot()).toBeNull()

  // Selecting an item from the list opens its detail WebView and updates the tab title.
  await user.click(await view.findByRole('button', { name: 'Open #42' }))
  await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull())
  expect(resolved!.tab!.getSnapshot()).toEqual({ label: '#42 · Open' })

  // Clicking the multi-item badge again returns from detail to the summary list and clears the tab override.
  await user.click(badgeBtn)
  await waitFor(() => expect(view.container.querySelector('webview')).toBeNull())
  expect(await view.findByRole('button', { name: 'Open #43' })).toBeInTheDocument()
  expect(resolved!.tab!.getSnapshot()).toBeNull()
  expect(openRightPanel).toHaveBeenCalledTimes(2)

  host.releaseInstallations()
})

it('uses one worktree reading and cannot open the next session from the previous summary', async () => {
  const { host, selected, view, overview, openRightPanel } = await mountOverview()
  const reads = request.mock.calls.filter(([name]) => name === 'plugin.surface.read')
  expect(reads).toHaveLength(1)
  expect(reads[0][1].scope.environmentId).toBe('tree')
  view.rerender(overview('other'))
  await act(async () => selected.resolve('earlier'))
  expect(view.getByText('1 open')).toBeInTheDocument()
  expect(openRightPanel).not.toHaveBeenCalled()
  host.releaseInstallations()
})

it('keeps a newer header destination when the earlier selection completes', async () => {
  const { host, selected, view, panel, openRightPanel } = await mountOverview()
  fireEvent.click(view.getByRole('button', { name: 'New' }))
  await waitFor(() => expect(openRightPanel).toHaveBeenCalledOnce())
  await act(async () => selected.resolve('earlier'))
  const page = render(panel)
  await waitFor(() => expect(page.container.querySelector('webview')).not.toBeNull())
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'header' }) })
  )
  expect(openRightPanel).toHaveBeenCalledOnce()
  host.releaseInstallations()
})

it('preserves literal labels in host slots when the declaration has no language bundle', async () => {
  const host = new UiPluginRegistry()
  const bridge = attachPluginI18nBridge(host)
  on.mockReturnValue(() => {})
  request.mockResolvedValueOnce({
    ...publication,
    declaration: {
      ...declaration,
      i18n: undefined,
      header: { ...declaration.header, labelKey: 'Review:Status' },
      workspace: { id: 'clone', labelKey: 'Repo:Clone', search: 'Repo:Find', empty: 'Repo:None', more: 'Repo:More' },
      launchpad: [{ ...declaration.launchpad[0], titleKey: 'Review:Inbox' }]
    }
  })
  try {
    await host.sync(active, false, loadSurfaces)
    const Header = host.getExtensions(agentSessionHeaderSlot)[0].contribution.component
    const view = render(
      <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel: vi.fn() }}>
        <Header scope={scope} />
      </AgentSessionPluginProvider>
    )
    expect(await view.findByRole('button')).toHaveTextContent('Review:Status')
    const { pluginId, contribution } = host.getExtensions(appLaunchpadPageSlot)[0]
    expect(translatePluginNamespaceKey(pluginId, contribution.titleKey)).toBe('Review:Inbox')
    const { component: Source, labelKey } = host.getExtensions(agentWorkspaceSourceSlot)[0].contribution
    request.mockResolvedValueOnce({ items: [], next: 'cursor' })
    const source = render(<Source disabled={false} onDraftChange={vi.fn()} />)
    expect(translatePluginNamespaceKey(pluginId, labelKey)).toBe('Repo:Clone')
    expect(source.getByPlaceholderText('Repo:Find')).toBeInTheDocument()
    expect(await source.findByText('Repo:None')).toBeInTheDocument()
    expect(source.getByRole('button', { name: 'Repo:More' })).toBeInTheDocument()
  } finally {
    host.releaseInstallations()
    bridge.dispose()
  }
})

it('closes a pending launchpad page if the entry is unmounted before creation finishes', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  const pending = Promise.withResolvers<{ id: string; src: string; partition: string }>()
  request.mockResolvedValueOnce(publication).mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
  await host.sync(active, false, loadSurfaces)
  const List = host.getExtensions(appLaunchpadPageSlot)[0].contribution.component!
  const page = render(<List />)
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'launchpad', route: 'list' }) })
  )
  page.unmount()
  await act(async () => pending.resolve({ id: 'late', src: 'https://plugin.invalid/', partition: 'plugin-page:late' }))
  expect(request).toHaveBeenCalledWith('plugin.page.close', { id: 'late' })
  host.releaseInstallations()
})

it.each(['same login', 'different host', 'manual selection', 'account reset'])(
  'restores a failed task only when its own workspace choice reappears (%s)',
  async (scenario) => {
    const user = userEvent.setup()
    const host = new UiPluginRegistry()
    on.mockReturnValue(() => {})
    const workspace = { id: 'clone', labelKey: 'Clone', empty: 'None', search: 'Search', more: 'More' }
    const original = { token: 'original', label: 'org/studio', name: 'studio', path: '/enterprise/org/studio' }
    const other = { token: 'other', label: 'org/demo', name: 'demo', path: '/enterprise/org/demo' }
    request
      .mockResolvedValueOnce({ ...publication, declaration: { ...declaration, workspace } })
      .mockResolvedValueOnce({ items: [original] })
    await host.sync(active, false, loadSurfaces)
    const Source = host.getExtensions(agentWorkspaceSourceSlot)[0].contribution.component
    const change = vi.fn()
    const start = render(<Source disabled={false} onDraftChange={change} />)
    await user.click(await start.findByRole('button', { name: original.label }))
    await waitFor(() => expect(change.mock.lastCall![0].canSubmit).toBe(true))
    const saved = change.mock.lastCall![0].formState
    start.unmount()
    on.mockClear()
    const switched = scenario === 'different host'
    request.mockResolvedValueOnce(
      switched
        ? { items: [{ ...original, token: 'replacement', path: '/another/org/studio' }] }
        : { items: [other], next: 'p2' }
    )
    const edit = render(<Source disabled={false} initialState={saved} onDraftChange={change} />)
    const first = await edit.findByRole('button', { name: switched ? original.label : other.label })
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(change.mock.lastCall![0].canSubmit).toBe(false)
    if (!switched) {
      if (scenario === 'manual selection') await user.click(first)
      request.mockResolvedValueOnce({ items: [original] })
      if (scenario === 'account reset') {
        const reset = on.mock.calls.find(([name]) => name === 'plugin.surface.reset')![1]
        await act(() => reset({ pluginId: active.id, generation: active.generation }))
      } else await user.click(edit.getByRole('button', { name: 'More' }))
      const selected = scenario === 'account reset' ? undefined : scenario === 'manual selection' ? other : original
      expect(await edit.findByRole('button', { name: original.label })).toHaveAttribute(
        'aria-pressed',
        String(selected === original)
      )
      await waitFor(() =>
        expect(change.mock.lastCall![0]).toMatchObject({
          canSubmit: Boolean(selected),
          targetPathPreview: selected?.path
        })
      )
    }
    host.releaseInstallations()
  }
)

it('materializes only the selected workspace and relays progress and cancellation by operation ID', async () => {
  const host = new UiPluginRegistry()
  const off = vi.fn()
  on.mockReturnValue(off)
  const workspace = { id: 'clone', labelKey: 'Clone', empty: 'None', search: 'Search', more: 'More' }
  request
    .mockResolvedValueOnce({ ...publication, declaration: { ...declaration, workspace } })
    .mockResolvedValueOnce({ items: [{ token: 'only', label: 'user/project', name: 'project', path: '/repo' }] })
  await host.sync(active, false, loadSurfaces)
  const Source = host.getExtensions(agentWorkspaceSourceSlot)[0].contribution.component
  const change = vi.fn()
  const view = render(<Source disabled={false} onDraftChange={change} />)
  fireEvent.click(await view.findByText('user/project'))
  const draft = change.mock.lastCall![0]
  expect(draft).toMatchObject({ suggestedName: 'project', canSubmit: true, targetPathPreview: '/repo' })
  const controller = new AbortController()
  const reportProgress = vi.fn()
  const result = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(result.promise).mockResolvedValue(undefined)
  const operation = draft.prepare(controller.signal, {
    operationId: 'active',
    reportProgress,
    signal: controller.signal
  })
  expect(request).toHaveBeenLastCalledWith(
    'plugin.workspace.resolve',
    expect.objectContaining({ token: 'only', operationId: 'active', phase: 'prepare' })
  )
  const progress = on.mock.calls.find(([name]) => name === 'plugin.workspace.progress')![1]
  progress({ pluginId: active.id, generation: 3, operationId: 'active', progress: { percent: 45 } })
  progress({ pluginId: active.id, generation: 4, operationId: 'other', progress: { percent: 60 } })
  progress({ pluginId: active.id, generation: 4, operationId: 'active', progress: { percent: 15 } })
  expect(reportProgress.mock.calls).toEqual([[{ percent: 15 }]])
  controller.abort()
  expect(request).toHaveBeenLastCalledWith('plugin.workspace.cancel', {
    pluginId: active.id,
    generation: 4,
    operationId: 'active'
  })
  result.resolve({ status: 'ready', path: '/repo' })
  await expect(operation).rejects.toThrow()
  expect(off).toHaveBeenCalled()
})

it('keeps the panel, overview and badge independent of a read-only summary and registered destinations', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  const base = {
    i18n: declaration.i18n,
    summary: { id: 'summary', labelKey: 'List' },
    badge: { id: 'state', labelKey: 'State', order: 20, defaultVisible: false }
  }
  request.mockResolvedValueOnce({ ...publication, declaration: base })
  await host.sync(active, false, loadSurfaces)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(1)
  expect(host.getExtensions(agentSessionSidebarBadgeSlot)[0]?.contribution).toMatchObject({
    defaultVisible: false,
    order: 20
  })
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(0)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(0)
  request.mockResolvedValueOnce({
    ...publication,
    generation: 5,
    declaration: {
      ...base,
      launchpad: [{ id: 'queue', route: 'detail', titleKey: 'Inbox', order: 11 }],
      panel: { id: 'inspect', titleKey: 'Details', requiresWorkspace: true, order: 40, overview: { order: 10 } }
    }
  })
  await host.sync({ ...active, generation: 5, revision: 2 }, false, loadSurfaces)
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  expect(panel).toMatchObject({ titleKey: 'Details', order: 40, overview: { order: 10 } })
  expect(panel.resolve({ ...scope, workspacePath: null })).toBeNull()
  expect(panel.resolve(scope)?.readiness).toBe('ready')
  expect(host.getExtensions(appLaunchpadPageSlot)[0].contribution).toMatchObject({
    id: 'plugin.cherry.sample.queue',
    order: 11
  })
  host.releaseInstallations()
})

it('keeps valid entry artwork and uses the plugin logo only for an absent override', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  const image = (color: string) =>
    'data:image/svg+xml;base64,' +
    btoa('<svg xmlns="http://www.w3.org/2000/svg"><circle fill="' + color + '" r="1"/></svg>')
  const name = 'review-'.repeat(16) + 'art.svg'
  request.mockResolvedValueOnce({
    ...publication,
    artwork: { 'icon.svg': image('red'), [name]: image('blue') },
    declaration: {
      launchpad: [
        { id: 'review', route: 'queue', titleKey: 'Queue', order: 1, artwork: name },
        { id: 'issues', route: 'issues', titleKey: 'Issues', order: 2, artwork: 'missing.svg' }
      ]
    }
  })
  await host.sync(active, false, loadSurfaces)
  const pages = host.getExtensions(appLaunchpadPageSlot)
  expect(pages.map(({ contribution }) => contribution.svgIcon)).toEqual([image('blue'), image('red')])
  for (const {
    contribution: { icon: Icon, svgIcon }
  } of pages) {
    const view = render(Icon && <Icon size={16} />)
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(svgIcon)
  }
  host.releaseInstallations()
})

it('rechecks account setup before listing choices and clears the selected icon on account reset', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(vi.fn())
  const workspace = { id: 'clone', labelKey: 'Clone', empty: 'None', search: 'Search', more: 'More' }
  const setup = { titleKey: 'Status', recheckKey: 'Recheck' }
  const avatarUrl = 'https://example.com/avatar'
  let ready = false
  request.mockImplementation(async (name) => {
    if (name === 'plugin.surface.status') return { ready, label: ready ? 'Ready' : 'Sign in first' }
    if (name === 'plugin.workspace.list')
      return {
        items: [
          {
            token: 'choice',
            name: 'studio',
            path: '/studio',
            label: 'CherryHQ/studio',
            avatarUrl,
            badgeKey: 'Private',
            suggestAvatarAsIcon: true
          }
        ]
      }
    return { ...publication, declaration: { i18n: declaration.i18n, settings: declaration.settings, workspace, setup } }
  })
  await host.sync(active, false, loadSurfaces)
  const Source = host.getExtensions(agentWorkspaceSourceSlot)[0].contribution.component
  const change = vi.fn()
  const view = render(<Source disabled={false} onDraftChange={change} />)
  await view.findByText('Sign in first')
  expect(request.mock.calls.some(([name]) => name === 'plugin.workspace.list')).toBe(false)
  ready = true
  fireEvent.click(view.getByRole('button', { name: 'Recheck' }))
  const row = await view.findByRole('button', { name: /CherryHQ\/studio.*Private/ })
  expect(row.querySelector('img')?.getAttribute('src')).toBe(avatarUrl)
  fireEvent.click(row)
  expect(change.mock.lastCall?.[0]).toMatchObject({ canSubmit: true, suggestedIcon: 'url:' + avatarUrl })
  ready = false
  act(() => {
    for (const [event, cb] of on.mock.calls)
      if (event === 'plugin.surface.reset') cb({ pluginId: active.id, generation: active.generation })
  })
  await view.findByText('Sign in first')
  expect(change.mock.lastCall?.[0]).toMatchObject({ canSubmit: false })
  expect(change.mock.lastCall?.[0].suggestedIcon).toBeUndefined()
  host.releaseInstallations()
})

it('opens a native file from a summary with no page and discards a late diff from another session', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => () => {})
  const pending = Promise.withResolvers<void>()
  const diff = { type: 'openDiffReview', sourceId: 'source', scopeId: 'workspace', filePath: 'src/view.ts' }
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest')
      return {
        ...publication,
        declaration: {
          summary: { id: 'list', labelKey: 'Changes' },
          versionControl: { version: 1, diff: { id: 'source' } }
        }
      }
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        bindings: [{ kind: 'host', slot: 'summary', ref: 'item' }],
        summary: { elements: [{ type: 'Button', id: 'file', props: { label: 'Inspect', actionRef: 'item' } }] }
      }
    if (name === 'plugin.surface.invoke') {
      await pending.promise
      return { kind: 'host', request: diff }
    }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const actions = { openDiffReview: vi.fn(), openRightPanel: vi.fn() }
  const renderSummary = (sessionId: string) => {
    const current = { ...scope, sessionId }
    return (
      <CherryPluginUiHostProvider registry={host}>
        <AgentSessionPluginProvider scope={current} actions={actions}>
          <PluginScopeProvider pluginId={active.id}>
            <Summary scope={current} />
          </PluginScopeProvider>
        </AgentSessionPluginProvider>
      </CherryPluginUiHostProvider>
    )
  }
  const view = render(renderSummary('first'))
  fireEvent.click(await view.findByRole('button', { name: 'Inspect' }))
  expect(request).toHaveBeenCalledWith(
    'plugin.surface.invoke',
    expect.objectContaining({ slot: 'summary', ref: 'item' })
  )
  view.rerender(renderSummary('second'))
  await act(async () => pending.resolve())
  expect(actions.openDiffReview).not.toHaveBeenCalled()
  fireEvent.click(await view.findByRole('button', { name: 'Inspect' }))
  await waitFor(() =>
    expect(actions.openDiffReview).toHaveBeenCalledExactlyOnceWith({
      kind: 'scope',
      scopeId: 'workspace',
      filePath: 'src/view.ts'
    })
  )
  expect(actions.openRightPanel).not.toHaveBeenCalled()
  expect(request.mock.calls.some(([method]) => method === 'plugin.page.open')).toBe(false)
  host.releaseInstallations()
})

it('marks version-control summary as replacing host changes, falls back when empty, and preserves explicit plugin scope on click', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => () => {})
  let summaryPayload: unknown = { revision: 1, bindings: [] }
  request.mockImplementation(async (name) => {
    if (name === 'plugin.ui_manifest')
      return {
        ...publication,
        declaration: {
          summary: { id: 'git-changes', labelKey: 'Changes' },
          versionControl: { version: 1, diff: { id: 'vcs.changes' } }
        }
      }
    if (name === 'plugin.surface.read') return summaryPayload
    if (name === 'plugin.surface.invoke')
      return { kind: 'host', request: { type: 'openDiffReview', sourceId: 'vcs.changes', scopeId: 'vcs:target:main' } }
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const extension = host.getExtensions(agentSessionDetailsSlot)[0]
  expect(extension.contribution.replacesSection).toBe('changes')
  const Summary = extension.contribution.component
  const actions = { openDiffReview: vi.fn(), openRightPanel: vi.fn() }
  const renderSummary = (sessionId: string) => {
    const current = { ...scope, sessionId }
    return (
      <CherryPluginUiHostProvider registry={host}>
        <AgentSessionPluginProvider scope={current} actions={actions}>
          <PluginScopeProvider pluginId={active.id}>
            <Summary scope={current} fallback={<div data-testid="host-fallback">Host session edits</div>} />
          </PluginScopeProvider>
        </AgentSessionPluginProvider>
      </CherryPluginUiHostProvider>
    )
  }

  // Empty plugin summary falls back to host session edits.
  const view = render(renderSummary('empty-git'))
  expect(await view.findByTestId('host-fallback')).toBeVisible()

  // Once the plugin publishes a summary, it replaces the host fallback and clicks preserve its explicit comparison scope.
  summaryPayload = {
    revision: 2,
    bindings: [{ kind: 'host', slot: 'summary', ref: 'review' }],
    summaryInline: {},
    summary: { elements: [{ type: 'Button', id: 'open', props: { label: 'Changes vs main', actionRef: 'review' } }] }
  }
  view.rerender(renderSummary('active-git'))
  const button = await view.findByRole('button', { name: 'Changes vs main' })
  expect(view.queryByTestId('host-fallback')).toBeNull()
  fireEvent.click(button)
  await waitFor(() =>
    expect(actions.openDiffReview).toHaveBeenCalledExactlyOnceWith({
      kind: 'scope',
      scopeId: 'vcs:target:main',
      filePath: undefined
    })
  )
  host.releaseInstallations()
})
