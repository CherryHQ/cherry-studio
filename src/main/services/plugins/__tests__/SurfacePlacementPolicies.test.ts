import { describe, expect, it, vi } from 'vitest'

import { SurfacePublication } from '@main/services/plugins/SurfacePublication'
import { PLACEMENT_POLICIES } from '@shared/utils/surfacePlacements'

const scope = {
  sessionId: 'session-1',
  workspaceId: 'ws-1',
  environmentId: null,
  workspacePath: '/repo',
  locale: 'en-us'
}

const owner = { windowId: 'win-1', instance: '00000000-0000-4000-8000-000000000001' }
const digest = 'a'.repeat(128)

describe('SurfacePublication placement policies and contributionId routing (AC6, AC7)', () => {
  it('enforces PLACEMENT_POLICIES allowed kinds and strips viewProps on allowWorker: false placements (AC6)', async () => {
    expect(PLACEMENT_POLICIES['agent.session.badge'].allowWorker).toBe(false)
    expect(PLACEMENT_POLICIES['agent.overview'].allowWorker).toBe(true)
    expect(PLACEMENT_POLICIES['settings.section'].allowWorker).toBe(true)

    // Disallowed kind in placement is rejected at registration.
    expect(
      () =>
        new SurfacePublication({
          declaration: {
            contributions: [{ id: 'bad-badge', placement: 'agent.session.badge', kind: 'canvas', labelKey: 'Bad' }]
          },
          identity: async () => 'acct',
          read: async () => ({ actions: [] })
        })
    ).toThrow()

    // Undeclared viewId on an allowWorker: true placement fails closed at registration.
    expect(
      () =>
        new SurfacePublication(
          {
            declaration: {
              contributions: [
                {
                  id: 'overview-a',
                  placement: 'agent.overview',
                  kind: 'section',
                  labelKey: 'A',
                  viewId: 'missing-view'
                }
              ]
            },
            identity: async () => 'acct',
            read: async () => ({ actions: [] })
          },
          undefined,
          { protocol: 2, digest, views: [{ id: 'other-view', source: 'self.onmessage = () => {}' }] }
        )
    ).toThrow('Wrong Worker contribution')

    // agent.session.badge strips viewProps even if a verified package bundles a matching viewId.
    const pub = new SurfacePublication(
      {
        declaration: {
          panel: { id: 'panel', titleKey: 'Details' },
          contributions: [
            {
              id: 'badge-status',
              placement: 'agent.session.badge',
              kind: 'badge',
              labelKey: 'Status',
              viewId: 'badge-view'
            },
            {
              id: 'settings-diag',
              placement: 'settings.section',
              kind: 'canvas',
              labelKey: 'Diagnostics',
              viewId: 'diag-view'
            }
          ]
        },
        identity: async () => 'acct',
        read: async () => ({
          contributions: {
            'badge-status': {
              badge: { label: '2 checks', tone: 'error', actionRef: 'open-pr' },
              viewProps: { shouldBeStripped: true }
            },
            'settings-diag': {
              content: { elements: [{ id: 'diag', type: 'Text', props: { text: 'OK' } }] },
              viewProps: { status: 'healthy' }
            }
          },
          actions: [{ ref: 'open-pr', route: 'detail', target: { number: 1 } }]
        })
      },
      '<html></html>',
      {
        protocol: 2,
        digest,
        views: [
          { id: 'badge-view', source: 'self.onmessage = () => {}' },
          { id: 'diag-view', source: 'self.onmessage = () => {}' }
        ]
      }
    )

    const reading = await pub.read(owner, scope, new AbortController().signal, ['badge-status', 'settings-diag'])
    expect(reading.contributions?.['badge-status']).toEqual({
      badge: { label: '2 checks', tone: 'error', actionRef: 'open-pr' }
    })
    expect(reading.contributions?.['badge-status']?.viewProps).toBeUndefined()
    expect(reading.contributions?.['settings-diag']?.viewProps).toEqual({ status: 'healthy' })
  })

  it('isolates two independent contributions from the same plugin in agent.overview (AC7)', async () => {
    const runA = vi.fn(async () => ({ status: 'success' as const, message: 'Ran A' }))
    const runB = vi.fn(async () => ({ status: 'success' as const, message: 'Ran B' }))

    const pub = new SurfacePublication(
      {
        declaration: {
          panel: { id: 'panel', titleKey: 'Details' },
          contributions: [
            { id: 'prs', placement: 'agent.overview', kind: 'section', labelKey: 'PRs', viewId: 'pr-view' },
            { id: 'checks', placement: 'agent.overview', kind: 'section', labelKey: 'Checks', viewId: 'check-view' }
          ]
        },
        identity: async () => 'acct',
        read: async () => ({
          contributions: {
            prs: {
              count: 2,
              content: {
                elements: [{ id: 'btn-a', type: 'Button', props: { label: 'Run A', actionRef: 'run-a' } }]
              },
              viewProps: { filter: 'open' }
            },
            checks: {
              count: 3,
              content: {
                elements: [{ id: 'btn-b', type: 'Button', props: { label: 'Run B', actionRef: 'run-b' } }]
              },
              viewProps: { failed: 1 }
            }
          },
          actions: [
            {
              kind: 'command',
              ref: 'run-a',
              form: 'form-a',
              fields: [],
              prepare: async () => runA
            },
            {
              kind: 'command',
              ref: 'run-b',
              form: 'form-b',
              fields: [],
              prepare: async () => runB
            }
          ]
        })
      },
      '<html></html>',
      {
        protocol: 2,
        digest,
        views: [
          { id: 'pr-view', source: 'self.onmessage = () => {}' },
          { id: 'check-view', source: 'self.onmessage = () => {}' }
        ]
      }
    )

    // Demand filtering returns only requested contribution and its bindings.
    const onlyPrs = await pub.read(owner, scope, new AbortController().signal, ['prs'])
    expect(Object.keys(onlyPrs.contributions ?? {})).toEqual(['prs'])
    expect(onlyPrs.bindings).toEqual([{ kind: 'command', slot: 'prs', ref: 'run-a', form: 'form-a', fields: [] }])

    // Reading both returns distinct contribution bindings and viewProps.
    const both = await pub.read(owner, scope, new AbortController().signal, ['prs', 'checks'])
    expect(both.contributions?.prs?.viewProps).toEqual({ filter: 'open' })
    expect(both.contributions?.checks?.viewProps).toEqual({ failed: 1 })
    expect(both.bindings).toEqual([
      { kind: 'command', slot: 'prs', ref: 'run-a', form: 'form-a', fields: [] },
      { kind: 'command', slot: 'checks', ref: 'run-b', form: 'form-b', fields: [] }
    ])

    // Cross-slot invocation fails closed; owning contribution invocation succeeds cleanly.
    await expect(
      pub.invoke(
        owner,
        { slot: 'checks', revision: both.revision, ref: 'run-a', form: { id: 'form-a', values: {} } },
        new AbortController().signal
      )
    ).rejects.toThrow('Unknown surface action')

    const resultA = await pub.invoke(
      owner,
      { slot: 'prs', revision: both.revision, ref: 'run-a', form: { id: 'form-a', values: {} } },
      new AbortController().signal
    )
    expect(resultA).toEqual({ kind: 'command', result: { status: 'success', message: 'Ran A' } })
    expect(runA).toHaveBeenCalledOnce()
    expect(runB).not.toHaveBeenCalled()
  })
})
