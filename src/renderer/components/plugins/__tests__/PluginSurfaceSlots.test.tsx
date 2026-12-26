import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { AgentSessionPluginProvider } from '@cherrystudio/plugin-sdk/host'
import { appLaunchpadPageSlot } from '@cherrystudio/plugin-sdk/ui'
import {
  agentSessionSidebarBadgeSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot
} from '@cherrystudio/plugin-sdk/ui/agent'
import type * as ipc from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import {
  attachPluginI18nBridge,
  translatePluginNamespaceKey,
  UiPluginRegistry
} from '@renderer/services/plugins/uiPluginRegistry'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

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
  badge: { id: 'checks', label: 'Checks' },
  summary: { id: 'summary', label: 'Reviews' },
  header: { id: 'new', label: 'New', route: 'new' },
  routes: [
    { id: 'detail', label: 'Detail' },
    { id: 'list', label: 'Inbox', launchpad: true },
    { id: 'new', label: 'New' }
  ]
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
      badge: { ...declaration.badge, label: 'After' },
      header: { ...declaration.header, label: 'Create' },
      summary: { ...declaration.summary, label: 'Pulls' },
      routes: declaration.routes.map((route) => (route.launchpad ? { ...route, label: 'Queue' } : route)),
      settings: { ...declaration.settings, titleKey: 'options' }
    }
  })
  await host.sync({ ...active, revision: 3, generation: 5 }, false, loadSurfaces)
  unsubscribe()
  // Withdrawing the retired generation may publish an empty group while the next manifest loads.
  expect(snapshots.filter((group) => group.some(Boolean))).toEqual([
    ['Checks', 'New', 'Reviews', 'Reviews', 'Inbox', 'title'],
    ['After', 'Create', 'Pulls', 'Pulls', 'Queue', 'options']
  ])
  request.mockResolvedValueOnce(publication)
  await host.sync({ ...active, revision: 4, generation: 6 }, false, loadSurfaces)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(0)
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(0)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(0)
  expect(host.getSettingsPage(active.id)).toBeUndefined()
  expect(off).toHaveBeenCalledTimes(2)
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
        refs: ['review'],
        summary: { elements: [{ id: 'a', type: 'Button', props: { label: 'Inspect', actionRef: 'review' } }] }
      }
    if (name === 'plugin.surface.select') return selection.promise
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
  act(() => events.get('plugin.page.closed')!({ id: '1' }))
  expect(view.container.querySelector('webview')).toBeNull()
  expect(page).toBe(1)
  fireEvent.click(within(view.getByRole('alert')).getByRole('button'))
  await waitFor(() => expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe('plugin-page:2'))
  expect(request.mock.calls.filter(([name]) => name === 'plugin.surface.select')).toHaveLength(1)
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
    declaration: { ...declaration, routes: [declaration.routes[0], declaration.routes[0]] }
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
        refs: ['inspect'],
        badge: { label: '1 open', tone: 'neutral' },
        summary: { elements: [{ id: 'show', type: 'Button', props: { label: 'Inspect', actionRef: 'inspect' } }] }
      }
    if (name === 'plugin.surface.select') return selected.promise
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
      return { ...publication, declaration: { routes: declaration.routes, header: { id: 'tasks', label: 'Tasks' } } }
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        refs: ['task'],
        header: { elements: [{ id: 'open', type: 'Button', props: { label: 'Open task', actionRef: 'task' } }] }
      }
    if (name === 'plugin.surface.select') return 'selection'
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
      return { ...publication, declaration: { ...declaration, header: { id: 'tasks', label: 'Tasks' } } }
    if (name === 'plugin.surface.read')
      return {
        revision: 7,
        refs: ['build'],
        header: { elements: [{ id: 'open', type: 'Button', props: { label: 'Open build', actionRef: 'build' } }] },
        summary: { elements: [{ id: 'status', type: 'Text', props: { text: 'Running' } }] },
        summaryCount: 3
      }
    if (name === 'plugin.surface.select') return 'selected'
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
  expect(request).toHaveBeenCalledWith('plugin.surface.select', expect.objectContaining({ revision: 7, ref: 'build' }))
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

it('preserves literal labels in the header and launchpad when the declaration has no language bundle', async () => {
  const host = new UiPluginRegistry()
  const bridge = attachPluginI18nBridge(host)
  on.mockReturnValue(() => {})
  request.mockResolvedValueOnce({
    ...publication,
    declaration: {
      ...declaration,
      i18n: undefined,
      header: { ...declaration.header, label: 'Review:Status' },
      routes: declaration.routes.map((route) => (route.launchpad ? { ...route, label: 'Review:Inbox' } : route))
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
  const List = host.getExtensions(appLaunchpadPageSlot)[0].contribution.component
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

it.each(['accept', 'switched', 'gone', 'cancel', 'offline'])(
  'appends a quote only to the original live composer on approval (%s)',
  async (reason) => {
    const { PluginPage } = await import('../PluginPage')
    const events = new Map<string, (event: unknown) => void>()
    on.mockImplementation((name, listener) => {
      events.set(name, listener)
      return () => events.delete(name)
    })
    const pending = Promise.withResolvers<unknown>()
    request.mockImplementation(async (name) => {
      if (name === 'plugin.page.open') return { id: '1', src: 'https://plugin.invalid/', partition: 'plugin-page:1' }
      if (name === 'plugin.page.decide') return pending.promise
      return undefined
    })
    const sink = vi.fn(() => true)
    const remove = composerReplyDraftService.register(null, buildAgentSessionTopicId(scope.sessionId), sink)
    const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(reason !== 'offline')
    try {
      const view = render(
        <PluginPage
          pluginId={active.id}
          generation={4}
          label="review"
          route={{ kind: 'selection', token: 'selection', scope: { ...scope, environmentId: null, locale: 'en-us' } }}
        />
      )
      await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull())
      const action = { token: 'abc', kind: 'quote', preview: 'A:1' }
      act(() => events.get('plugin.page.pending')!({ id: '2', action }))
      expect(view.queryByText('A:1')).toBeNull()
      act(() => events.get('plugin.page.pending')!({ id: '1', action }))
      expect(view.getByText('A:1')).toBeInTheDocument()
      expect(sink).not.toHaveBeenCalled()
      fireEvent.click(within(view.container).getAllByRole('button')[reason === 'cancel' ? 0 : 1])
      expect(request).toHaveBeenCalledWith('plugin.page.decide', {
        id: '1',
        token: 'abc',
        accept: reason !== 'cancel' && reason !== 'offline'
      })
      if (reason === 'gone') view.unmount()
      await act(async () =>
        pending.resolve({
          kind: 'quote',
          sessionId: reason === 'switched' ? 'elsewhere' : scope.sessionId,
          selectedText: 'A:1'
        })
      )
      if (reason === 'accept') {
        expect(sink).toHaveBeenCalledExactlyOnceWith({ selectedText: 'A:1', text: '' })
      } else expect(sink).not.toHaveBeenCalled()
    } finally {
      remove()
      connected.mockRestore()
    }
  }
)
