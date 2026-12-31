import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ViewRequest } from '@cherrystudio/plugin-sdk/gen-ui/worker'
import { AgentSessionPluginProvider } from '@renderer/hooks/plugins/agentScope'
import { attachPluginI18nBridge, UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { SurfaceViews } from '@renderer/services/SurfaceViews'
import { agentRightPanelSlot, agentSessionDetailsSlot, agentSessionHeaderSlot } from '@renderer/utils/agentPluginSlots'
import type { OutputFor } from '@shared/ipc/types'

import { SurfaceBadge, SurfaceContent } from '../PluginSurface'

vi.unmock('@cherrystudio/ui')

const { request, on, notify } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn(), notify: vi.fn() }))
vi.mock('@renderer/hooks/plugins/pluginScope', () => ({ useWindow: () => ({ notify }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on } }))

const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const digest = 'a'.repeat(128)
const workers: MockWorker[] = []
const revoked = vi.fn()

class MockWorker {
  onmessage?: (event: { data: string }) => void
  onerror?: () => void
  onmessageerror?: () => void
  terminate = vi.fn()
  postMessage = vi.fn<(message: ViewRequest) => void>()
  constructor(readonly url: string) {
    workers.push(this)
  }
  get latest() {
    return this.postMessage.mock.calls.at(-1)![0]
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }))
  }
  crash() {
    act(() => this.onerror?.())
  }
}

beforeEach(() => {
  on.mockReturnValue(() => {})
  vi.stubGlobal('Worker', MockWorker)
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:worker-' + workers.length
      static revokeObjectURL = revoked
    }
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  workers.length = 0
  request.mockReset()
  on.mockReset()
  notify.mockReset()
  revoked.mockReset()
})

const loadSurfaces = () => import('../surfaceModule')

describe('contributionId routing, placement policies, settings.section & Worker ceiling (AC6-AC8, AC10)', () => {
  it('never spawns a Worker for agent.session.badge even when viewProps and code exist (AC6)', async () => {
    const views = new SurfaceViews('cherry.policy', 1, {
      protocol: 2,
      digest,
      views: [{ id: 'badge-view', source: 'worker-code' }]
    })
    request.mockResolvedValue({
      revision: 1,
      bindings: [],
      contributions: {
        'badge-item': {
          badge: { label: '2 alerts', tone: 'error' },
          content: { elements: [{ id: 'txt', type: 'Text', props: { text: 'Static badge' } }] },
          viewProps: { count: 2 }
        }
      }
    } satisfies OutputFor<'plugin.surface.read'>)

    const view = render(
      <>
        <SurfaceBadge views={views} scope={scope} slot="badge-item" />
        <SurfaceContent
          views={views}
          scope={scope}
          slot="badge-item"
          placement="agent.session.badge"
          viewId="badge-view"
          open={async () => {}}
        />
      </>
    )
    expect(await view.findByText('2 alerts')).toBeTruthy()
    expect(await view.findByText('Static badge')).toBeTruthy()
    expect(workers).toHaveLength(0)
    act(() => views.dispose())
  })

  it('isolates two independent agent.overview contributions from one plugin across updates and Worker crashes (AC7)', async () => {
    const host = new UiPluginRegistry()
    const publication = {
      kind: 'surfaces',
      pluginId: 'cherry.multi',
      generation: 1,
      declaration: {
        panel: { id: 'panel', titleKey: 'Details' },
        contributions: [
          { id: 'prs', placement: 'agent.overview', kind: 'section', labelKey: 'PRs', viewId: 'pr-view' },
          { id: 'checks', placement: 'agent.overview', kind: 'section', labelKey: 'Checks', viewId: 'check-view' }
        ]
      },
      workers: {
        protocol: 2,
        digest,
        views: [
          { id: 'pr-view', source: 'pr-worker' },
          { id: 'check-view', source: 'check-worker' }
        ]
      }
    }
    const readResult: OutputFor<'plugin.surface.read'> = {
      revision: 1,
      bindings: [
        { kind: 'page', slot: 'prs', ref: 'open-pr' },
        { kind: 'page', slot: 'checks', ref: 'open-check' }
      ],
      contributions: {
        prs: {
          content: {
            elements: [{ id: 'pr-btn', type: 'Button', props: { label: 'Static PR', actionRef: 'open-pr' } }]
          },
          viewProps: { count: 1 }
        },
        checks: {
          content: {
            elements: [{ id: 'check-btn', type: 'Button', props: { label: 'Static Check', actionRef: 'open-check' } }]
          },
          viewProps: { failed: 2 }
        }
      }
    }
    request.mockImplementation(async (method: string) => {
      if (method === 'plugin.ui_manifest') return publication
      if (method === 'plugin.surface.read') return readResult
      return undefined
    })

    await host.sync(
      { id: 'cherry.multi', generation: 1, revision: 1, runtimeState: 'active', installState: 'installed-enabled' },
      false,
      loadSurfaces
    )
    const overviewExts = host.getExtensions(agentSessionDetailsSlot)
    expect(overviewExts).toHaveLength(2)
    const First = overviewExts[0].contribution.component
    const Second = overviewExts[1].contribution.component

    const app = render(
      <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel: vi.fn() }}>
        <First scope={scope} />
        <Second scope={scope} />
      </AgentSessionPluginProvider>
    )
    await app.findByRole('button', { name: 'Static PR' })
    await app.findByRole('button', { name: 'Static Check' })
    expect(workers).toHaveLength(2)
    const [prWorker, checkWorker] = workers

    // Emit live interactive frames for both contributions.
    prWorker.emit({
      mountId: prWorker.latest.mountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'pr-filter', eventId: 1 }],
      elements: [
        { id: 'pr-filter', type: 'Button', props: { label: 'PR Live Filter' } },
        { id: 'pr-btn', type: 'Button', props: { label: 'Static PR', actionRef: 'open-pr' } }
      ]
    })
    checkWorker.emit({
      mountId: checkWorker.latest.mountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'check-filter', eventId: 1 }],
      elements: [
        { id: 'check-filter', type: 'Button', props: { label: 'Check Live Filter' } },
        { id: 'check-btn', type: 'Button', props: { label: 'Static Check', actionRef: 'open-check' } }
      ]
    })
    expect(app.getByText('PR Live Filter')).toBeTruthy()
    expect(app.getByText('Check Live Filter')).toBeTruthy()

    // Crashing PR's Worker restores PR's static fallback while Checks' live Worker stays active.
    prWorker.crash()
    expect(app.queryByText('PR Live Filter')).toBeNull()
    expect(app.getByRole('button', { name: 'Static PR' })).toBeTruthy()
    expect(app.getByText('Check Live Filter')).toBeTruthy()
    expect(prWorker.terminate).toHaveBeenCalledOnce()
    expect(checkWorker.terminate).not.toHaveBeenCalled()

    // Sibling Worker still receives local click events cleanly.
    fireEvent.click(app.getByRole('button', { name: 'Check Live Filter' }))
    expect(checkWorker.latest).toMatchObject({ kind: 'click', eventId: 1 })

    app.unmount()
    host.releaseInstallations()
    expect(checkWorker.terminate).toHaveBeenCalledOnce()
  })

  it('mounts a named Worker in settings.section, preserves state across refreshes, and falls back on timeout (AC8)', async () => {
    const host = new UiPluginRegistry()
    const publication = {
      kind: 'surfaces',
      pluginId: 'cherry.settings',
      generation: 2,
      declaration: {
        settings: { titleKey: 'Settings', schema: [] },
        contributions: [
          {
            id: 'diag-section',
            placement: 'settings.section',
            kind: 'canvas',
            labelKey: 'Diagnostics',
            viewId: 'diag-view'
          }
        ]
      },
      workers: {
        protocol: 2,
        digest,
        views: [{ id: 'diag-view', source: 'diag-worker' }]
      }
    }
    let rev = 1
    request.mockImplementation(async (method: string) => {
      if (method === 'plugin.ui_manifest') return publication
      if (method === 'plugin.surface.read') {
        return {
          revision: rev,
          bindings: [],
          contributions: {
            'diag-section': {
              content: { elements: [{ id: 'static', type: 'Text', props: { text: `Static Diag v${rev}` } }] },
              viewProps: { version: rev }
            }
          }
        } satisfies OutputFor<'plugin.surface.read'>
      }
      return undefined
    })

    await host.sync(
      { id: 'cherry.settings', generation: 2, revision: 1, runtimeState: 'active', installState: 'installed-enabled' },
      false,
      loadSurfaces
    )
    const SettingsCard = host.getSettingsPage('cherry.settings')!.contribution.component!
    const app = render(<SettingsCard pluginId="cherry.settings" enabled />)
    expect(await app.findByText('Static Diag v1')).toBeTruthy()
    expect(workers).toHaveLength(1)
    const [diagWorker] = workers
    const mountId = diagWorker.latest.mountId

    // Worker renders live view in settings.section.
    diagWorker.emit({
      mountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'toggle', eventId: 1 }],
      elements: [{ id: 'toggle', type: 'Button', props: { label: 'Live Diag Filtered' } }]
    })
    expect(app.getByText('Live Diag Filtered')).toBeTruthy()

    // Triggering a prop refresh reuses the same Worker mountId (preserving Worker React state).
    vi.useFakeTimers()
    rev = 2
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(workers).toHaveLength(1)
    expect(diagWorker.latest).toMatchObject({ kind: 'render', mountId, revision: 2, props: { version: 2 } })

    // If Worker times out (3000ms), host terminates it and falls back cleanly to static GenUI.
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(diagWorker.terminate).toHaveBeenCalledOnce()
    expect(app.queryByText('Live Diag Filtered')).toBeNull()
    expect(app.getByText('Static Diag v2')).toBeTruthy()

    app.unmount()
    host.releaseInstallations()
  })

  it('enforces the 8-Worker per-renderer ceiling, unmount termination, and generation teardown across placements (AC10)', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `view-${i}`)
    const views = new SurfaceViews('cherry.cap', 3, {
      protocol: 2,
      digest,
      views: ids.slice(0, 8).map((id) => ({ id, source: `code-${id}` }))
    })
    const secondGen = new SurfaceViews('cherry.cap2', 4, {
      protocol: 2,
      digest,
      views: [{ id: 'view-8', source: 'code-view-8' }]
    })
    const contributions = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          content: { elements: [{ id: `txt-${id}`, type: 'Text' as const, props: { text: `Static ${id}` } }] },
          viewProps: { id }
        }
      ])
    )
    request.mockResolvedValue({
      revision: 1,
      bindings: [],
      contributions
    } satisfies OutputFor<'plugin.surface.read'>)

    const mounts = ids
      .slice(0, 8)
      .map((id, i) =>
        render(
          <SurfaceContent
            views={views}
            scope={scope}
            slot={id}
            placement={i % 2 === 0 ? 'agent.overview' : 'settings.section'}
            viewId={id}
            open={async () => {}}
          />
        )
      )
    await waitFor(() => expect(workers).toHaveLength(8))

    // 9th contribution hits the 8-Worker per-renderer ceiling and stays on static fallback.
    const ninth = render(
      <SurfaceContent
        views={secondGen}
        scope={scope}
        slot="view-8"
        placement="agent.header"
        viewId="view-8"
        open={async () => {}}
      />
    )
    expect(await ninth.findByText('Static view-8')).toBeTruthy()
    expect(workers).toHaveLength(8)

    // Unmounting 1 of the 8 terminates that Worker, freeing capacity for a new mount.
    mounts[0].unmount()
    expect(workers[0].terminate).toHaveBeenCalledOnce()
    expect(revoked).toHaveBeenCalledTimes(1)

    ninth.unmount()
    const ninthRetry = render(
      <SurfaceContent
        views={secondGen}
        scope={scope}
        slot="view-8"
        placement="agent.header"
        viewId="view-8"
        open={async () => {}}
      />
    )
    await waitFor(() => expect(workers).toHaveLength(9))
    const ninthWorker = workers[8]

    // Generation teardown terminates every remaining Worker and ignores late callbacks.
    act(() => {
      views.dispose()
      secondGen.dispose()
    })
    for (const worker of workers) {
      expect(worker.terminate).toHaveBeenCalledOnce()
    }
    expect(revoked).toHaveBeenCalledTimes(9)
    // Late message on disposed Worker is a safe no-op.
    ninthWorker.emit({
      mountId: ninthWorker.latest.mountId,
      revision: 1,
      frame: 1,
      events: [],
      elements: [{ id: 'stale', type: 'Text', props: { text: 'Stale frame' } }]
    })
    expect(ninthRetry.queryByText('Stale frame')).toBeNull()
  })

  it('publishes standalone settings.section without declaration.settings and routes two fixed named agent.header buttons independently (F2, F4)', async () => {
    const host = new UiPluginRegistry()
    const bridge = attachPluginI18nBridge(host)
    const publication = {
      kind: 'surfaces',
      pluginId: 'cherry.headers',
      generation: 1,
      declaration: {
        i18n: { 'en-us': { 'Open A': 'Open A', 'Open B': 'Open B', Standalone: 'Standalone', Details: 'Details' } },
        panel: { id: 'panel', titleKey: 'Details' },
        contributions: [
          { id: 'hdr-a', placement: 'agent.header', kind: 'action', labelKey: 'Open A', route: 'route-a' },
          { id: 'hdr-b', placement: 'agent.header', kind: 'action', labelKey: 'Open B', route: 'route-b' },
          { id: 'standalone-settings', placement: 'settings.section', kind: 'canvas', labelKey: 'Standalone' }
        ]
      }
    }
    let pageSeq = 0
    request.mockImplementation(async (method: string) => {
      if (method === 'plugin.ui_manifest') return publication
      if (method === 'plugin.page.open')
        return { id: String(++pageSeq), src: 'https://plugin.invalid/', partition: 'plugin-page:' + pageSeq }
      return undefined
    })

    try {
      await host.sync(
        { id: 'cherry.headers', generation: 1, revision: 1, runtimeState: 'active', installState: 'installed-enabled' },
        false,
        loadSurfaces
      )

      // F4: standalone settings.section still publishes a settings page with an empty schema.
      const settingsPage = host.getSettingsPage('cherry.headers')
      expect(settingsPage?.contribution.component).toBeTypeOf('function')
      expect(settingsPage?.contribution.schema).toEqual([])

      // F2: clicking two distinct named fixed headers opens the panel with each contributionId.
      const headers = host.getExtensions(agentSessionHeaderSlot)
      expect(headers).toHaveLength(2)
      const HeaderA = headers[0].contribution.component
      const HeaderB = headers[1].contribution.component
      const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
      const Panel = panel.component!
      const openRightPanel = vi.fn()

      const app = render(
        <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
          <HeaderA scope={scope} />
          <HeaderB scope={scope} />
          <Panel active panelId={panel.id} scope={scope} />
        </AgentSessionPluginProvider>
      )
      fireEvent.click(await app.findByRole('button', { name: 'Open A' }))
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          'plugin.page.open',
          expect.objectContaining({ route: expect.objectContaining({ kind: 'header', contributionId: 'hdr-a' }) })
        )
      )
      fireEvent.click(await app.findByRole('button', { name: 'Open B' }))
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          'plugin.page.open',
          expect.objectContaining({ route: expect.objectContaining({ kind: 'header', contributionId: 'hdr-b' }) })
        )
      )
      expect(openRightPanel).toHaveBeenCalledTimes(2)
      app.unmount()
    } finally {
      host.releaseInstallations()
      bridge.dispose()
    }
  })

  it('mounts the named protocol-2 summary Worker when directly opening the right panel before selecting an item', async () => {
    const host = new UiPluginRegistry()
    const publication = {
      kind: 'surfaces',
      pluginId: 'cherry.panelworker',
      generation: 1,
      declaration: {
        panel: { id: 'github-pr', titleKey: 'PRs' },
        summary: { id: 'github-pr-summary', viewId: 'pr-review-list', labelKey: 'Pull Requests' }
      },
      workers: {
        protocol: 2,
        digest,
        views: [{ id: 'pr-review-list', source: 'panel-v2-worker' }]
      }
    }
    request.mockImplementation(async (method: string) => {
      if (method === 'plugin.ui_manifest') return publication
      if (method === 'plugin.surface.read') {
        return {
          revision: 1,
          bindings: [
            { kind: 'page', slot: 'summary', ref: 'pr-42' },
            { kind: 'page', slot: 'summary', ref: 'pr-43' }
          ],
          summary: {
            elements: [
              { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } },
              { id: 'pr-43', type: 'Button', props: { label: 'PR #43 Static', actionRef: 'pr-43' } }
            ]
          },
          viewProps: {
            summary: {
              items: [
                { id: 'pr-42', openRef: 'pr-42', label: 'PR #42', failed: true },
                { id: 'pr-43', openRef: 'pr-43', label: 'PR #43', failed: false }
              ]
            }
          }
        } satisfies OutputFor<'plugin.surface.read'>
      }
      return undefined
    })

    await host.sync(
      {
        id: 'cherry.panelworker',
        generation: 1,
        revision: 1,
        runtimeState: 'active',
        installState: 'installed-enabled'
      },
      false,
      loadSurfaces
    )
    const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
    const Panel = panel.component!

    const app = render(
      <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel: vi.fn() }}>
        <Panel active panelId={panel.id} scope={scope} />
      </AgentSessionPluginProvider>
    )
    await app.findByRole('button', { name: 'PR #42 Static' })
    expect(workers).toHaveLength(1)
    workers[0].emit({
      mountId: workers[0].latest.mountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'filter', eventId: 1 }],
      elements: [
        { id: 'filter', type: 'Button', props: { label: 'Failed only' } },
        { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } },
        { id: 'pr-43', type: 'Button', props: { label: 'PR #43 Static', actionRef: 'pr-43' } }
      ]
    })
    expect(app.getByRole('button', { name: 'Failed only' })).toBeTruthy()
    app.unmount()
    host.releaseInstallations()
  })

  it('runs a workers.protocol = 2 GitHub plugin alongside a protocol = 1 official fixture on the same host (AC9)', async () => {
    const host = new UiPluginRegistry()
    const v2Publication = {
      kind: 'surfaces',
      pluginId: 'cherry.github',
      generation: 1,
      declaration: {
        panel: { id: 'github-pr', titleKey: 'PRs' },
        summary: { id: 'github-pr-summary', viewId: 'pr-review-list', labelKey: 'Pull Requests' }
      },
      workers: {
        protocol: 2,
        digest,
        views: [{ id: 'pr-review-list', source: 'github-v2-worker' }]
      }
    }
    const v1Publication = {
      kind: 'surfaces',
      pluginId: 'cherry.legacy',
      generation: 1,
      declaration: {
        panel: { id: 'legacy-panel', titleKey: 'Legacy' },
        summary: { id: 'legacy-list', labelKey: 'Legacy Items' }
      },
      workers: {
        protocol: 1,
        digest,
        summary: { id: 'legacy-list', source: 'legacy-v1-worker' }
      }
    }
    let githubRev = 0
    let legacyRev = 0
    request.mockImplementation(async (method: string, body?: { pluginId?: string }) => {
      if (method === 'plugin.ui_manifest') {
        return body?.pluginId === 'cherry.github' ? v2Publication : v1Publication
      }
      if (method === 'plugin.surface.read') {
        if (body?.pluginId === 'cherry.github') {
          const revision = ++githubRev
          return {
            revision,
            bindings: [
              { kind: 'page', slot: 'summary', ref: 'pr-42' },
              { kind: 'page', slot: 'summary', ref: 'pr-43' }
            ],
            summary: {
              elements: [
                { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } },
                { id: 'pr-43', type: 'Button', props: { label: 'PR #43 Static', actionRef: 'pr-43' } }
              ]
            },
            viewProps: {
              summary: {
                items: [
                  { id: 'pr-42', openRef: 'pr-42', label: 'PR #42 Static', failed: true },
                  { id: 'pr-43', openRef: 'pr-43', label: 'PR #43 Static', failed: false }
                ],
                showAll: 'All',
                showFailed: 'Failed only',
                resetFilter: 'Reset',
                showLess: 'Less',
                empty: 'None'
              }
            }
          } satisfies OutputFor<'plugin.surface.read'>
        }
        const revision = ++legacyRev
        return {
          revision,
          bindings: [{ kind: 'page', slot: 'summary', ref: 'legacy-1' }],
          summary: {
            elements: [{ id: 'legacy-1', type: 'Button', props: { label: 'Legacy Static', actionRef: 'legacy-1' } }]
          },
          viewProps: { summary: { count: revision } }
        } satisfies OutputFor<'plugin.surface.read'>
      }
      return undefined
    })

    await host.sync(
      { id: 'cherry.github', generation: 1, revision: 1, runtimeState: 'active', installState: 'installed-enabled' },
      false,
      loadSurfaces
    )
    await host.sync(
      { id: 'cherry.legacy', generation: 1, revision: 1, runtimeState: 'active', installState: 'installed-enabled' },
      false,
      loadSurfaces
    )

    const overviewExts = host.getExtensions(agentSessionDetailsSlot)
    expect(overviewExts).toHaveLength(2)
    const First = overviewExts[0].contribution.component
    const Second = overviewExts[1].contribution.component

    const app = render(
      <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel: vi.fn() }}>
        <First scope={scope} />
        <Second scope={scope} />
      </AgentSessionPluginProvider>
    )
    await app.findByRole('button', { name: 'PR #42 Static' })
    await app.findByRole('button', { name: 'PR #43 Static' })
    await app.findByRole('button', { name: 'Legacy Static' })
    expect(workers).toHaveLength(2)
    const [githubWorker, legacyWorker] = workers
    const githubMountId = githubWorker.latest.mountId
    const legacyMountId = legacyWorker.latest.mountId

    githubWorker.emit({
      mountId: githubMountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'filter', eventId: 1 }],
      elements: [
        { id: 'filter', type: 'Button', props: { label: 'Failed only' } },
        { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } },
        { id: 'pr-43', type: 'Button', props: { label: 'PR #43 Static', actionRef: 'pr-43' } }
      ]
    })
    legacyWorker.emit({
      mountId: legacyMountId,
      revision: 1,
      frame: 1,
      events: [{ id: 'legacy-toggle', eventId: 1 }],
      elements: [
        { id: 'legacy-toggle', type: 'Button', props: { label: 'Legacy Live' } },
        { id: 'legacy-1', type: 'Button', props: { label: 'Legacy Static', actionRef: 'legacy-1' } }
      ]
    })

    // Click the GitHub filter button and verify click dispatch reaches only the v2 Worker.
    fireEvent.click(app.getByRole('button', { name: 'Failed only' }))
    expect(githubWorker.latest).toMatchObject({
      kind: 'click',
      mountId: githubMountId,
      revision: 1,
      frame: 1,
      eventId: 1
    })
    expect(legacyWorker.postMessage.mock.calls.some(([msg]) => msg.kind === 'click')).toBe(false)

    githubWorker.emit({
      mountId: githubMountId,
      revision: 1,
      frame: 2,
      events: [{ id: 'filter', eventId: 2 }],
      elements: [
        { id: 'filter', type: 'Button', props: { label: 'Reset' } },
        { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } }
      ]
    })
    expect(app.getByRole('button', { name: 'Reset' })).toBeTruthy()
    expect(app.queryByRole('button', { name: 'PR #43 Static' })).toBeNull()
    expect(app.getByText('Legacy Live')).toBeTruthy()

    // Refresh both snapshots; both Workers preserve mountId while GitHub keeps its filter and legacy stays unfiltered.
    await act(async () => {
      host.notifyStorageCleared('cherry.github', 'cache', 2)
      host.notifyStorageCleared('cherry.legacy', 'cache', 2)
    })
    await waitFor(() => {
      expect(githubWorker.latest).toMatchObject({ kind: 'render', mountId: githubMountId, revision: 2 })
      expect(legacyWorker.latest).toMatchObject({ kind: 'render', mountId: legacyMountId, revision: 2 })
    })
    githubWorker.emit({
      mountId: githubMountId,
      revision: 2,
      frame: 3,
      events: [{ id: 'filter', eventId: 3 }],
      elements: [
        { id: 'filter', type: 'Button', props: { label: 'Reset' } },
        { id: 'pr-42', type: 'Button', props: { label: 'PR #42 Static', actionRef: 'pr-42' } }
      ]
    })
    legacyWorker.emit({
      mountId: legacyMountId,
      revision: 2,
      frame: 2,
      events: [{ id: 'legacy-toggle', eventId: 2 }],
      elements: [
        { id: 'legacy-toggle', type: 'Button', props: { label: 'Legacy Live' } },
        { id: 'legacy-1', type: 'Button', props: { label: 'Legacy Static', actionRef: 'legacy-1' } }
      ]
    })
    expect(app.getByRole('button', { name: 'Reset' })).toBeTruthy()
    expect(app.queryByRole('button', { name: 'PR #43 Static' })).toBeNull()
    expect(app.getByText('Legacy Live')).toBeTruthy()

    // Crashing the v2 Worker restores v2 static fallback while the v1 official fixture stays live.
    githubWorker.crash()
    expect(app.queryByRole('button', { name: 'Reset' })).toBeNull()
    expect(app.getByRole('button', { name: 'PR #42 Static' })).toBeTruthy()
    expect(app.getByRole('button', { name: 'PR #43 Static' })).toBeTruthy()
    expect(app.getByText('Legacy Live')).toBeTruthy()

    app.unmount()
    host.releaseInstallations()
  })
})
