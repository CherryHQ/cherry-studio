/**
 * Tests for the DataApi post-commit DomainEvent projector (`domainEventProjector.ts`)
 * and its lifecycle registration in `DataApiService`.
 */

import path from 'path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { notifyDataApiDataChangeMock, ipcAdapterSetupMock, ipcAdapterDisposeMock } = vi.hoisted(() => ({
  notifyDataApiDataChangeMock: vi.fn(),
  ipcAdapterSetupMock: vi.fn(),
  ipcAdapterDisposeMock: vi.fn()
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyDataApiDataChangeMock
}))

vi.mock('@data/api', () => ({
  apiHandlers: [],
  ApiServer: {
    initialize: vi.fn(() => ({
      getSystemInfo: () => ({ handlers: { total: 0 }, middlewares: [] })
    }))
  },
  IpcAdapter: class MockIpcAdapter {
    setup = ipcAdapterSetupMock
    dispose = ipcAdapterDisposeMock
  }
}))

import type * as DataApiServiceModule from '@data/DataApiService'
import { DomainEventBus, domainEventBus } from '@data/db/domainEvents'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  installDataApiDomainEventProjector,
  projectDomainEventsToDataApiEffects,
  projectDomainEventToDataApiEffects
} from '@data/domainEventProjector'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'

const { DataApiService: ProductionDataApiService } =
  await vi.importActual<typeof DataApiServiceModule>('@data/DataApiService')

describe('projectDomainEventToDataApiEffects', () => {
  it('projects workspace.created to membership invalidation', () => {
    expect(projectDomainEventToDataApiEffects({ type: 'workspace.created', workspaceId: 'ws-1' })).toEqual([
      { endpoint: '/agent-workspaces', kind: 'membership', entityIds: ['ws-1'] }
    ])
  })

  it('projects workspace.updated with and without affected sessions', () => {
    expect(
      projectDomainEventToDataApiEffects({
        type: 'workspace.updated',
        workspaceId: 'ws-1',
        affectedSessionIds: ['sess-1', 'sess-2']
      })
    ).toEqual([
      { endpoint: '/agent-workspaces', kind: 'projection', entityIds: ['ws-1'] },
      { endpoint: '/agent-workspaces/:workspaceId', entityIds: ['ws-1'] },
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['sess-1', 'sess-2'] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['sess-1', 'sess-2'] }
    ])

    expect(
      projectDomainEventToDataApiEffects({
        type: 'workspace.updated',
        workspaceId: 'ws-2',
        affectedSessionIds: []
      })
    ).toEqual([
      { endpoint: '/agent-workspaces', kind: 'projection', entityIds: ['ws-2'] },
      { endpoint: '/agent-workspaces/:workspaceId', entityIds: ['ws-2'] },
      { endpoint: '/agent-sessions', kind: 'projection' }
    ])
  })

  it('projects workspace.deleted and workspace.reordered (skipping empty reorder batches)', () => {
    expect(projectDomainEventToDataApiEffects({ type: 'workspace.deleted', workspaceId: 'ws-del' })).toEqual([
      { endpoint: '/agent-workspaces', kind: 'membership', entityIds: ['ws-del'] },
      { endpoint: '/agent-workspaces/:workspaceId', entityIds: ['ws-del'] }
    ])

    expect(projectDomainEventToDataApiEffects({ type: 'workspace.reordered', workspaceIds: ['ws-a', 'ws-b'] })).toEqual(
      [{ endpoint: '/agent-workspaces', kind: 'order', dimension: 'orderKey', entityIds: ['ws-a', 'ws-b'] }]
    )

    expect(projectDomainEventToDataApiEffects({ type: 'workspace.reordered', workspaceIds: [] })).toEqual([])
  })

  it('flattens a multi-event batch in FIFO order', () => {
    expect(
      projectDomainEventsToDataApiEffects([
        { type: 'workspace.created', workspaceId: 'ws-1' },
        { type: 'workspace.reordered', workspaceIds: ['ws-1'] }
      ])
    ).toEqual([
      { endpoint: '/agent-workspaces', kind: 'membership', entityIds: ['ws-1'] },
      { endpoint: '/agent-workspaces', kind: 'order', dimension: 'orderKey', entityIds: ['ws-1'] }
    ])
  })
})

describe('installDataApiDomainEventProjector & DataApiService lifecycle', () => {
  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
    ipcAdapterSetupMock.mockClear()
    ipcAdapterDisposeMock.mockClear()
    domainEventBus.clearForTests()
  })

  afterEach(() => {
    domainEventBus.clearForTests()
  })

  it('forwards non-empty batches to notifyDataApiDataChange and stops after idempotent dispose', () => {
    const bus = new DomainEventBus()
    const subscription = installDataApiDomainEventProjector(bus)

    bus.publish([{ type: 'workspace.reordered', workspaceIds: [] }])
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()

    bus.publish([{ type: 'workspace.created', workspaceId: 'ws-live' }])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/agent-workspaces', kind: 'membership', entityIds: ['ws-live'] }
    ])

    subscription.dispose()
    subscription.dispose()
    notifyDataApiDataChangeMock.mockClear()

    bus.publish([{ type: 'workspace.created', workspaceId: 'ws-after-dispose' }])
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })

  it('wires projector installation and teardown into DataApiService lifecycle', async () => {
    const service = new ProductionDataApiService()
    await service._doInit()
    expect(ipcAdapterSetupMock).toHaveBeenCalledTimes(1)

    domainEventBus.publish([{ type: 'workspace.created', workspaceId: 'ws-via-service' }])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/agent-workspaces', kind: 'membership', entityIds: ['ws-via-service'] }
    ])

    notifyDataApiDataChangeMock.mockClear()
    await service._doDestroy()
    expect(ipcAdapterDisposeMock).toHaveBeenCalledTimes(1)

    domainEventBus.publish([{ type: 'workspace.created', workspaceId: 'ws-after-destroy' }])
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })
})

describe('AgentWorkspaceService -> withDomainTx -> DataApiDomainEventProjector integration', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
    domainEventBus.clearForTests()
  })

  afterEach(() => {
    domainEventBus.clearForTests()
  })

  it('projects create, update, reorder, and reorderBatch automatically after SQLite commit and stays silent on no-ops/errors', async () => {
    const projector = installDataApiDomainEventProjector()
    try {
      const first = agentWorkspaceService.findOrCreateByPathResult(path.join('/tmp', 'projector-ws', 'first'), {
        name: 'First'
      })
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/agent-workspaces', kind: 'membership', entityIds: [first.workspace.id] }
      ])

      // Idempotent hit emits no event and triggers no broadcast.
      notifyDataApiDataChangeMock.mockClear()
      agentWorkspaceService.findOrCreateByPathResult(path.join('/tmp', 'projector-ws', 'first'))
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()

      const second = agentWorkspaceService.findOrCreateByPathResult(
        path.join('/tmp', 'projector-ws', 'second')
      ).workspace
      await dbh.db.insert(agentSessionTable).values({
        id: 'sess-projector-sync',
        name: 'Synced Session',
        workspaceId: first.workspace.id,
        orderKey: 'a0'
      })

      notifyDataApiDataChangeMock.mockClear()
      agentWorkspaceService.update(first.workspace.id, { name: 'Renamed' })
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/agent-workspaces', kind: 'projection', entityIds: [first.workspace.id] },
        { endpoint: '/agent-workspaces/:workspaceId', entityIds: [first.workspace.id] },
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['sess-projector-sync'] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['sess-projector-sync'] }
      ])

      notifyDataApiDataChangeMock.mockClear()
      agentWorkspaceService.reorder(first.workspace.id, { position: 'first' })
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/agent-workspaces', kind: 'order', dimension: 'orderKey', entityIds: [first.workspace.id] }
      ])

      notifyDataApiDataChangeMock.mockClear()
      agentWorkspaceService.reorderBatch([{ id: second.id, anchor: { before: first.workspace.id } }])
      expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
        { endpoint: '/agent-workspaces', kind: 'order', dimension: 'orderKey', entityIds: [second.id] }
      ])

      notifyDataApiDataChangeMock.mockClear()
      expect(() => agentWorkspaceService.update('missing-workspace', { name: 'Nope' })).toThrow()
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    } finally {
      projector.dispose()
    }
  })
})
