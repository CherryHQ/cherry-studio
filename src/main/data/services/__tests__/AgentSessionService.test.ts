import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'path'

import { insertAgentSessionMessages, setupTestDatabase, seedSessionRoot } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentRuntimeBackendTable } from '@data/db/schemas/agentRuntimeBackend'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobTable } from '@data/db/schemas/job'
import { pinTable } from '@data/db/schemas/pin'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { pinService } from '@data/services/PinService'
import * as workspaceAccess from '@main/utils/isDirectoryAccessible'
import { ErrorCode } from '@shared/data/api/errors'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

const recoveryMocks = vi.hoisted(() => ({ recover: vi.fn() }))
vi.mock('@main/ai/runtime/claudeCode', () => ({
  recoverClaudeWorkspaceHistory: recoveryMocks.recover
}))

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

// The data-service layer is synchronous under better-sqlite3: failing calls
// throw inline instead of rejecting a promise. Capture the thrown error so we
// can assert on its shape.
function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('Expected the call to throw, but it returned normally')
}

describe('AgentSessionService', () => {
  const dbh = setupTestDatabase()
  const root = path.join('/tmp', 'cherry-session-service')

  beforeEach(async () => {
    ;(application.get('DbService').withWriteTx as Mock).mockImplementation((fn) => dbh.db.transaction(fn as never))
    notifyDataApiDataChangeMock.mockClear()
    recoveryMocks.recover.mockReset().mockResolvedValue(undefined)
    await dbh.db.insert(agentTable).values({
      id: 'agent-session-test',
      type: 'claude-code',
      name: 'Session Test Agent',
      instructions: 'Test instructions',
      model: null,
      orderKey: 'a0'
    })
  })

  afterEach(() => {
    ;(application.get('DbService').withWriteTx as Mock).mockReset()
  })

  function workspacePath(...segments: string[]) {
    return path.join(root, ...segments)
  }

  async function createWorkspace(name: string): Promise<AgentWorkspaceEntity> {
    return dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, workspacePath(name)))
  }

  async function createSession(name: string, workspaceId?: string) {
    const workspace = workspaceId ? null : await createWorkspace(`${name}-workspace`)
    return agentSessionService.create({
      agentId: 'agent-session-test',
      name,
      workspace: { type: 'user', workspaceId: workspaceId ?? workspace!.id }
    })
  }

  it('updates generated titles while preserving manual names and ignoring empty titles', async () => {
    const session = await createSession('initial')
    expect(agentSessionService.updateGeneratedName(session.id, 'Native title')).toBe(true)
    expect(agentSessionService.getById(session.id)).toMatchObject({ name: 'Native title', isNameManuallyEdited: false })
    expect(agentSessionService.updateGeneratedName(session.id, '  ')).toBe(false)
    expect(agentSessionService.updateGeneratedName(session.id, 'Native title')).toBe(false)
    agentSessionService.update(session.id, { name: 'My title' })
    expect(agentSessionService.updateGeneratedName(session.id, 'Agent replacement')).toBe(false)
    expect(agentSessionService.getById(session.id)).toMatchObject({ name: 'My title', isNameManuallyEdited: true })
  })

  async function insertSessionMessage(sessionId: string, id: string) {
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, sessionId),
      id,
      sessionId,
      role: 'user',
      data: { parts: [{ type: 'text', text: 'hello' }] },
      searchableText: 'hello',
      status: 'success'
    })
  }

  function createTaskSchedule(agentId = 'agent-session-test') {
    return jobScheduleService.create({
      type: 'agent.task',
      name: `task-${crypto.randomUUID()}`,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId, prompt: 'test', timeoutMinutes: 0, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' },
      metadata: { reuse: { enabled: true, revision: 0 } }
    })
  }

  function bindTaskSession(sessionId: string, taskScheduleId: string, agentId = 'agent-session-test'): void {
    dbh.db.transaction((tx) => {
      expect(agentSessionService.bindTaskScheduleTx(tx, { sessionId, taskScheduleId, expectedAgentId: agentId })).toBe(
        true
      )
    })
  }

  it('identifies task sessions that can be reclaimed without losing the next scheduled run', async () => {
    const task = createTaskSchedule()
    const ordinary = await createSession('ordinary')
    const disposable = agentSessionService.create(
      { agentId: 'agent-session-test', name: 'one-off', workspace: { type: 'system' } },
      'conversation',
      task.id
    )
    expect(agentSessionService.isOneOffTaskSession(ordinary.id)).toBe(false)
    expect(agentSessionService.isOneOffTaskSession(disposable.id)).toBe(true)

    bindTaskSession(disposable.id, task.id)
    expect(agentSessionService.isOneOffTaskSession(disposable.id)).toBe(false)
  })

  it('keeps task sessions out of conversations after job retention cleanup', async () => {
    const task = createTaskSchedule()
    const workspace = await createWorkspace('task-runs')
    const sessions = ['run-one', 'run-two'].map((name) =>
      agentSessionService.create(
        {
          agentId: 'agent-session-test',
          name,
          workspace: { type: 'user', workspaceId: workspace.id }
        },
        'conversation',
        task.id
      )
    )
    for (const session of sessions) {
      dbh.db
        .insert(jobTable)
        .values({
          type: 'agent.task',
          status: 'completed',
          queue: 'agent',
          scheduleId: task.id,
          scheduledAt: 0,
          finishedAt: 1,
          input: {},
          metadata: { sessionId: session.id }
        })
        .run()
    }
    expect(agentSessionService.listTaskSessionIds(task.id).sort()).toEqual(sessions.map((s) => s.id).sort())
    expect(agentSessionService.getLatestActive()).toBeNull()
    dbh.db.delete(jobTable).run()
    expect(agentSessionService.listTaskSessionIds(task.id).sort()).toEqual(sessions.map((s) => s.id).sort())
    expect(agentSessionService.getLatestActive()).toBeNull()
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items).toEqual([])
    expect(agentSessionService.listByCursor({ scope: 'ordinary', ids: sessions.map((s) => s.id) }).items).toHaveLength(
      2
    )
    expect(agentSessionService.getByTaskScheduleId(task.id)).toBeNull()
    dbh.db.transaction((tx) => agentSessionService.trashByIdsTx(tx, [sessions[0].id]))
    agentSessionService.restore(sessions[0].id)
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items.map((s) => s.id)).toEqual([sessions[0].id])
    expect(agentSessionService.listTaskSessionIds(task.id)).toEqual([sessions[1].id])
  })

  it('orders matching sessions and exposes timestamps by conversation activity', async () => {
    const workspace = await createWorkspace('search')
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-search-old',
        agentId: 'agent-session-test',
        name: 'Needle Old Session',
        workspaceId: workspace.id,
        orderKey: 'a0',
        lastActivityAt: 100,
        updatedAt: 300
      },
      {
        id: 'session-search-new',
        agentId: 'agent-session-test',
        name: 'Needle New Session',
        workspaceId: workspace.id,
        orderKey: 'a1',
        lastActivityAt: 200,
        updatedAt: 100
      },
      {
        id: 'session-search-miss',
        agentId: 'agent-session-test',
        name: 'Other Session',
        workspaceId: workspace.id,
        orderKey: 'a2',
        lastActivityAt: 300,
        updatedAt: 300
      }
    ])

    const result = agentSessionService.search({ q: 'Needle', limit: 5 })

    expect(result).toEqual([
      {
        type: 'session',
        id: 'session-search-new',
        title: 'Needle New Session',
        subtitle: 'Session Test Agent',
        lastActivityAt: '1970-01-01T00:00:00.200Z',
        target: { sessionId: 'session-search-new', agentId: 'agent-session-test' }
      },
      {
        type: 'session',
        id: 'session-search-old',
        title: 'Needle Old Session',
        subtitle: 'Session Test Agent',
        lastActivityAt: '1970-01-01T00:00:00.100Z',
        target: { sessionId: 'session-search-old', agentId: 'agent-session-test' }
      }
    ])
    expect(result[0]).not.toHaveProperty('workspace')
  })

  it('applies the Agent metadata filter before the search limit', async () => {
    const workspace = await createWorkspace('search-agent-filter')
    await dbh.db.insert(agentTable).values({
      id: 'agent-search-target',
      type: 'claude-code',
      name: 'Search Target',
      instructions: '',
      model: null,
      orderKey: 'b0'
    })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-search-other-agent',
        agentId: 'agent-session-test',
        name: 'Needle Other Agent',
        workspaceId: workspace.id,
        orderKey: 'b0',
        updatedAt: 300
      },
      {
        id: 'session-search-target-agent',
        agentId: 'agent-search-target',
        name: 'Needle Target Agent',
        workspaceId: workspace.id,
        orderKey: 'b1',
        updatedAt: 100
      }
    ])

    const result = agentSessionService.search({ q: 'Needle', agentId: 'agent-search-target', limit: 1 })

    expect(result.map((item) => item.id)).toEqual(['session-search-target-agent'])
  })

  it('returns explicit Session name and description evidence', async () => {
    const workspace = await createWorkspace('search-evidence')
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-name-evidence',
        agentId: 'agent-session-test',
        name: '中文问候 Session',
        workspaceId: workspace.id,
        orderKey: 'c0',
        lastActivityAt: 200,
        updatedAt: 200
      },
      {
        id: 'session-description-evidence',
        agentId: 'agent-session-test',
        name: 'Other Session',
        description: '记录中文问候的测试过程',
        workspaceId: workspace.id,
        orderKey: 'c1',
        lastActivityAt: 100,
        updatedAt: 100
      }
    ])

    const result = agentSessionService.searchWithMetadataEvidence({ q: '问候', limit: 5 })

    expect(result).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ id: 'session-name-evidence' }),
        matches: [{ field: 'name', snippet: '中文问候 Session' }]
      }),
      expect.objectContaining({
        item: expect.objectContaining({ id: 'session-description-evidence' }),
        matches: [{ field: 'description', snippet: '记录中文问候的测试过程' }]
      })
    ])
  })

  it('keeps orphaned Sessions globally searchable but excludes them from addressable search', async () => {
    const workspace = await createWorkspace('search-orphan')
    await dbh.db.insert(agentSessionTable).values({
      id: 'orphan-search-result',
      name: 'Preserved orphan evidence',
      workspaceId: workspace.id,
      orderKey: 'orphan-search'
    })

    expect(agentSessionService.search({ q: 'orphan evidence', limit: 5 })).toEqual([
      expect.objectContaining({
        id: 'orphan-search-result',
        subtitle: undefined,
        target: { sessionId: 'orphan-search-result', agentId: null }
      })
    ])
    expect(
      agentSessionService.searchWithMetadataEvidence({ q: 'orphan evidence', limit: 5, addressableOnly: true })
    ).toEqual([])
  })

  it('keeps retained history visible for a trashed owner but excludes it from addressable queries', async () => {
    const workspace = await createWorkspace('trashed-owner-visibility')
    await dbh.db.insert(agentTable).values({
      id: 'agent-trashed-owner',
      type: 'claude-code',
      name: 'Trashed Owner',
      instructions: '',
      orderKey: 'trashed-owner',
      deletedAt: 100
    })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-trashed-owner',
        agentId: 'agent-trashed-owner',
        name: 'Trashed owner evidence',
        workspaceId: workspace.id,
        orderKey: 'a0',
        lastActivityAt: 300
      },
      {
        id: 'session-true-orphan',
        agentId: null,
        name: 'True orphan evidence',
        workspaceId: workspace.id,
        orderKey: 'a1',
        lastActivityAt: 200
      }
    ])

    expect(agentSessionService.search({ q: 'owner evidence', limit: 5 })).toEqual([
      expect.objectContaining({
        id: 'session-trashed-owner',
        subtitle: undefined,
        target: { sessionId: 'session-trashed-owner', agentId: 'agent-trashed-owner' }
      })
    ])
    expect(
      agentSessionService.searchWithMetadataEvidence({ q: 'owner evidence', limit: 5, addressableOnly: true })
    ).toEqual([])
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items.map((session) => session.id)).toEqual([
      'session-trashed-owner',
      'session-true-orphan'
    ])
    expect(agentSessionService.listByCursor({ scope: 'ordinary', agentId: 'agent-trashed-owner' }).items).toEqual([])
    expect(agentSessionService.listAddressableByCursor({ agentId: 'agent-trashed-owner' }).items).toEqual([])
    expect(agentSessionService.getLatestActive()?.id).toBe('session-trashed-owner')
    expect(agentSessionService.getLatestActive({ agentId: 'unlinked' })?.id).toBe('session-trashed-owner')
    expect(agentSessionService.getLatestActive({ agentId: 'agent-trashed-owner' })).toBeNull()
    expect(agentSessionService.getById('session-trashed-owner').id).toBe('session-trashed-owner')
    expect(agentSessionService.getById('session-true-orphan').id).toBe('session-true-orphan')

    await dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: 400 })
      .where(eq(agentSessionTable.id, 'session-trashed-owner'))
    const trash = agentSessionService.listByCursor({ scope: 'ordinary', agentId: 'agent-trashed-owner', inTrash: true })
    expect(trash.items.map((session) => session.id)).toEqual(['session-trashed-owner'])
  })

  it('pages only Sessions whose active Agent can receive a delivery', async () => {
    const workspace = await createWorkspace('addressable')
    await dbh.db.insert(agentTable).values({
      id: 'agent-deleted',
      type: 'claude-code',
      name: 'Deleted Agent',
      instructions: '',
      orderKey: 'deleted',
      deletedAt: Date.now()
    })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'addressable-a',
        agentId: 'agent-session-test',
        name: 'Addressable A',
        workspaceId: workspace.id,
        orderKey: 'a'
      },
      {
        id: 'addressable-b',
        agentId: 'agent-session-test',
        name: 'Addressable B',
        workspaceId: workspace.id,
        orderKey: 'b'
      },
      { id: 'orphan', name: 'Orphan', workspaceId: workspace.id, orderKey: 'c' },
      {
        id: 'soft-deleted-agent',
        agentId: 'agent-deleted',
        name: 'Deleted target',
        workspaceId: workspace.id,
        orderKey: 'd'
      }
    ])

    const first = agentSessionService.listAddressableByCursor({ limit: 1 })
    const second = agentSessionService.listAddressableByCursor({ limit: 1, cursor: first.nextCursor })

    expect([...first.items, ...second.items].map((item) => item.sessionId)).toEqual(['addressable-a', 'addressable-b'])
    expect(second.nextCursor).toBeUndefined()
  })

  describe('getLatestActive', () => {
    it('returns the globally most-recently-active session, independent of orderKey and updatedAt', async () => {
      const workspace = await createWorkspace('latest')
      // `active-latest` has the largest orderKey (oldest-created → last under `orderKey ASC` paging) yet
      // the highest lastActivityAt despite an older updatedAt, proving activity drives this query.
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'created-newest',
          agentId: 'agent-session-test',
          name: 'A',
          workspaceId: workspace.id,
          orderKey: 'a0',
          lastActivityAt: 100,
          updatedAt: 300
        },
        {
          id: 'mid',
          agentId: 'agent-session-test',
          name: 'B',
          workspaceId: workspace.id,
          orderKey: 'a1',
          lastActivityAt: 200,
          updatedAt: 200
        },
        {
          id: 'active-latest',
          agentId: 'agent-session-test',
          name: 'C',
          workspaceId: workspace.id,
          orderKey: 'a2',
          lastActivityAt: 300,
          updatedAt: 100
        }
      ])

      const latest = agentSessionService.getLatestActive()
      expect(latest?.id).toBe('active-latest')
      // Fully hydrated (workspace joined), matching getById.
      expect(latest?.workspace.id).toBe(workspace.id)
    })

    it('returns latest activity within a live or unlinked agent scope', async () => {
      const workspace = await createWorkspace('latest-owner-scope')
      await dbh.db.insert(agentTable).values([
        {
          id: 'agent-other-scope',
          type: 'claude-code',
          name: 'Other Agent',
          instructions: 'Other instructions',
          model: null,
          orderKey: 'a1'
        },
        {
          id: 'agent-deleted-scope',
          type: 'claude-code',
          name: 'Deleted Agent',
          instructions: 'Deleted instructions',
          model: null,
          orderKey: 'a2',
          deletedAt: 100
        }
      ])
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'session-scoped',
          agentId: 'agent-session-test',
          name: 'Scoped',
          workspaceId: workspace.id,
          orderKey: 'a0',
          lastActivityAt: 100
        },
        {
          id: 'session-other',
          agentId: 'agent-other-scope',
          name: 'Other',
          workspaceId: workspace.id,
          orderKey: 'a1',
          lastActivityAt: 500
        },
        {
          id: 'session-unassigned',
          agentId: null,
          name: 'Unassigned',
          workspaceId: workspace.id,
          orderKey: 'a2',
          lastActivityAt: 200
        },
        {
          id: 'session-deleted-owner',
          agentId: 'agent-deleted-scope',
          name: 'Deleted owner',
          workspaceId: workspace.id,
          orderKey: 'a3',
          lastActivityAt: 300
        }
      ])

      expect(agentSessionService.getLatestActive({ agentId: 'agent-session-test' })?.id).toBe('session-scoped')
      expect(agentSessionService.getLatestActive({ agentId: 'unlinked' })?.id).toBe('session-deleted-owner')
    })

    it('does not treat task relation changes as session activity', async () => {
      const workspace = await createWorkspace('relation-recency')
      const task = createTaskSchedule()
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'bound-older',
          agentId: 'agent-session-test',
          name: 'Bound older',
          workspaceId: workspace.id,
          orderKey: 'a0',
          lastActivityAt: 100,
          updatedAt: 100
        },
        {
          id: 'actually-latest',
          agentId: 'agent-session-test',
          name: 'Actually latest',
          workspaceId: workspace.id,
          orderKey: 'a1',
          lastActivityAt: 200,
          updatedAt: 200
        }
      ])

      bindTaskSession('bound-older', task.id)

      expect(agentSessionService.getById('bound-older').updatedAt).toBe('1970-01-01T00:00:00.100Z')
      expect(agentSessionService.getLatestActive()?.id).toBe('actually-latest')

      dbh.db.transaction((tx) => agentSessionService.clearTaskScheduleTx(tx, task.id))

      expect(agentSessionService.getById('bound-older').updatedAt).toBe('1970-01-01T00:00:00.100Z')
      expect(agentSessionService.getLatestActive()?.id).toBe('actually-latest')
    })

    it('returns null when there are no sessions', () => {
      expect(agentSessionService.getLatestActive()).toBeNull()
    })
  })

  describe('reuseOrCreatePlaceholderWithImpact', () => {
    it('filters by exact workspace and message emptiness, ordered by updatedAt', async () => {
      const userWorkspace = await createWorkspace('reusable-user')
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'reusable-system-workspace',
        name: 'System',
        path: workspacePath('reusable-system'),
        type: 'system',
        orderKey: 'a1'
      })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'reusable-system-workspace-old',
        name: 'System old',
        path: workspacePath('reusable-system-old'),
        type: 'system',
        orderKey: 'a2'
      })
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'user-created-later',
          agentId: 'agent-session-test',
          name: '',
          workspaceId: userWorkspace.id,
          orderKey: 'a0',
          createdAt: 300,
          updatedAt: 200
        },
        {
          id: 'user-updated-later',
          agentId: 'agent-session-test',
          name: '  ',
          workspaceId: userWorkspace.id,
          orderKey: 'a1',
          createdAt: 100,
          updatedAt: 400
        },
        {
          id: 'user-with-message',
          agentId: 'agent-session-test',
          name: '',
          workspaceId: userWorkspace.id,
          orderKey: 'a2',
          updatedAt: 900
        },
        {
          id: 'system-empty',
          agentId: 'agent-session-test',
          name: '',
          workspaceId: 'reusable-system-workspace',
          orderKey: 'a3',
          updatedAt: 800
        },
        {
          id: 'system-empty-old',
          agentId: 'agent-session-test',
          name: '',
          workspaceId: 'reusable-system-workspace-old',
          orderKey: 'a4',
          updatedAt: 600
        },
        {
          id: 'manually-named',
          agentId: 'agent-session-test',
          name: '',
          isNameManuallyEdited: true,
          workspaceId: userWorkspace.id,
          orderKey: 'a5',
          updatedAt: 700
        }
      ])
      await insertSessionMessage('user-with-message', 'message-prevents-reuse')

      expect(
        agentSessionService.reuseOrCreatePlaceholderWithImpact({
          agentId: 'agent-session-test',
          workspace: { type: 'user', workspaceId: userWorkspace.id }
        })
      ).toMatchObject({ session: { id: 'user-updated-later' }, created: false, deletedDuplicateSessionIds: [] })
      expect(
        agentSessionService.reuseOrCreatePlaceholderWithImpact({
          agentId: 'agent-session-test',
          workspace: { type: 'system' }
        })
      ).toMatchObject({
        session: { id: 'system-empty' },
        created: false,
        deletedDuplicateSessionIds: ['system-empty-old']
      })
      expect(() => agentSessionService.getById('system-empty-old')).toThrow()
    })

    it('creates at most one reusable placeholder for repeated exact targets', async () => {
      const userWorkspace = await createWorkspace('create-reusable-user')

      const first = agentSessionService.reuseOrCreatePlaceholderWithImpact({
        agentId: 'agent-session-test',
        workspace: { type: 'user', workspaceId: userWorkspace.id }
      })
      const second = agentSessionService.reuseOrCreatePlaceholderWithImpact({
        agentId: 'agent-session-test',
        workspace: { type: 'user', workspaceId: userWorkspace.id }
      })

      expect(first.created).toBe(true)
      expect(second).toMatchObject({
        session: { id: first.session.id },
        created: false,
        deletedDuplicateSessionIds: []
      })
    })

    it('updates lastActivityAt when reusing an empty placeholder', async () => {
      const userWorkspace = await createWorkspace('reuse-activity')
      const oldActivityAt = Date.now() - 86_400_000 // yesterday
      await dbh.db.insert(agentSessionTable).values({
        id: 'reuse-activity-session',
        agentId: 'agent-session-test',
        name: '',
        workspaceId: userWorkspace.id,
        orderKey: 'a0',
        lastActivityAt: oldActivityAt,
        updatedAt: oldActivityAt
      })

      const result = agentSessionService.reuseOrCreatePlaceholderWithImpact({
        agentId: 'agent-session-test',
        workspace: { type: 'user', workspaceId: userWorkspace.id }
      })

      expect(result.created).toBe(false)
      expect(result.session.id).toBe('reuse-activity-session')
      expect(result.session.lastActivityAt).not.toBe(oldActivityAt)
      expect(new Date(result.session.lastActivityAt).getTime()).toBeGreaterThanOrEqual(Date.now() - 1000)
    })

    it('publishes pin membership after deleting a pinned system placeholder duplicate', async () => {
      const retained = agentSessionService.create({
        agentId: 'agent-session-test',
        name: '',
        workspace: { type: 'system' }
      })
      const duplicate = agentSessionService.create({
        agentId: 'agent-session-test',
        name: '',
        workspace: { type: 'system' }
      })
      await dbh.db.update(agentSessionTable).set({ updatedAt: 200 }).where(eq(agentSessionTable.id, retained.id))
      await dbh.db.update(agentSessionTable).set({ updatedAt: 100 }).where(eq(agentSessionTable.id, duplicate.id))
      pinService.pin({ entityType: 'session', entityId: duplicate.id })
      notifyDataApiDataChangeMock.mockClear()

      const result = agentSessionService.reuseOrCreatePlaceholderWithImpact({
        agentId: 'agent-session-test',
        workspace: { type: 'system' }
      })

      expect(result).toMatchObject({
        session: { id: retained.id },
        created: false,
        deletedDuplicateSessionIds: [duplicate.id]
      })
      expect(await dbh.db.select().from(pinTable).where(eq(pinTable.entityId, duplicate.id))).toHaveLength(0)
      expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(1, [
        { endpoint: '/agent-sessions', kind: 'membership', entityIds: [duplicate.id] },
        { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: [duplicate.id] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: [duplicate.id] },
        { endpoint: '/agent-sessions/latest' },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])
      expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(2, [{ endpoint: '/pins', kind: 'membership' }])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('touchUpdatedAtTx', () => {
    it('bumps only the target session updatedAt', async () => {
      const workspace = await createWorkspace('touch')
      await dbh.db.insert(agentSessionTable).values([
        {
          id: 'touched',
          agentId: 'agent-session-test',
          name: 'A',
          workspaceId: workspace.id,
          orderKey: 'a0',
          updatedAt: 100
        },
        {
          id: 'untouched',
          agentId: 'agent-session-test',
          name: 'B',
          workspaceId: workspace.id,
          orderKey: 'a1',
          updatedAt: 100
        }
      ])

      dbh.db.transaction((tx) => agentSessionService.touchUpdatedAtTx(tx, 'touched', 999))

      const rows = await dbh.db.select().from(agentSessionTable)
      const byId = new Map(rows.map((row) => [row.id, row.updatedAt]))
      expect(byId.get('touched')).toBe(999)
      expect(byId.get('untouched')).toBe(100)
    })
  })

  it('keeps audit and activity timestamps unchanged for an older activity signal', async () => {
    const workspace = await createWorkspace('stale-activity')
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-stale-activity',
      agentId: 'agent-session-test',
      name: 'Stale activity',
      workspaceId: workspace.id,
      orderKey: 'a0',
      lastActivityAt: 500,
      createdAt: 100,
      updatedAt: 700
    })

    dbh.db.transaction((tx) => agentSessionService.advanceLastActivityAtTx(tx, 'session-stale-activity', 400))

    const [row] = await dbh.db
      .select()
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'session-stale-activity'))
    expect(row).toMatchObject({ lastActivityAt: 500, updatedAt: 700 })
  })

  it('binds a session to an explicit workspace', async () => {
    const workspace = await createWorkspace('explicit')
    notifyDataApiDataChangeMock.mockClear()

    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Explicit',
      workspace: { type: 'user', workspaceId: workspace.id }
    })

    expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
      { endpoint: '/agent-sessions', kind: 'membership', entityIds: [session.id] },
      { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: [session.id] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: [session.id] },
      { endpoint: '/agent-sessions/latest' },
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
    expect(session.workspaceId).toBe(workspace.id)
    expect(session.workspace.path).toBe(workspace.path)
  })

  it('rejects a user workspace source that points at a system workspace row', async () => {
    const systemWorkspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'system-owned-session',
        createdAt: Date.parse('2026-07-27T10:00:00Z')
      })
    )

    expect(
      captureError(() =>
        agentSessionService.create({
          agentId: 'agent-session-test',
          name: 'Invalid user source',
          workspace: { type: 'user', workspaceId: systemWorkspace.id }
        })
      )
    ).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })
  })

  it('requires an explicit workspace source', async () => {
    expect(() =>
      agentSessionService.create({
        agentId: 'agent-session-test',
        name: 'Missing workspace'
      } as never)
    ).toThrow()
  })

  it('does not inherit the latest sibling workspace', async () => {
    const firstWorkspace = await createWorkspace('first')
    const secondWorkspace = await createWorkspace('second')

    agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'First',
      workspace: { type: 'user', workspaceId: firstWorkspace.id }
    })
    agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Second',
      workspace: { type: 'user', workspaceId: secondWorkspace.id }
    })

    expect(() =>
      agentSessionService.create({
        agentId: 'agent-session-test',
        name: 'Inherited'
      } as never)
    ).toThrow()
  })

  it('creates and binds a system workspace row without creating a directory', async () => {
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'System',
      workspace: { type: 'system' }
    })

    expect(session.workspaceId).toBeTruthy()
    expect(session.workspace.type).toBe('system')

    const rows = await dbh.db.select().from(agentWorkspaceTable)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(session.workspaceId)
  })

  it('throws not found for missing sessions', async () => {
    expect(captureError(() => agentSessionService.getById('missing-session'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('creates and reuses a session-level trace id', async () => {
    const session = await createSession('Trace')
    expect(session.traceId ?? null).toBeNull()

    const traceId = agentSessionService.ensureTraceId(session.id)

    expect(traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(agentSessionService.ensureTraceId(session.id)).toBe(traceId)
    expect(agentSessionService.getById(session.id).traceId).toBe(traceId)
  })

  it('refuses to mutate a trashed session through the write paths that outlive it', async () => {
    // Delete closes the runtime, but an in-flight turn or a stale order request can
    // still arrive afterwards; those writes must not land on a trashed row.
    const session = await createSession('Trashed writer')
    const sibling = await createSession('Sibling')
    agentSessionService.delete(session.id)

    expect(
      captureError(() => dbh.db.transaction((tx) => agentSessionService.advanceLastActivityAtTx(tx, session.id, 999)))
    ).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(captureError(() => agentSessionService.ensureTraceId(session.id))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(captureError(() => agentSessionService.reorder(session.id, { after: sibling.id }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })

    const [row] = await dbh.db
      .select({ lastActivityAt: agentSessionTable.lastActivityAt, traceId: agentSessionTable.traceId })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, session.id))
    expect(row.lastActivityAt).not.toBe(999)
    expect(row.traceId).toBeNull()
  })

  it('updates a session and returns the updated entity', async () => {
    const session = await createSession('Before update')
    notifyDataApiDataChangeMock.mockClear()

    const updated = agentSessionService.update(session.id, {
      name: 'After update',
      description: 'Updated description',
      isNameManuallyEdited: true
    })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: [session.id] },
      { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: [session.id] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: [session.id] },
      { endpoint: '/agent-sessions/latest' },
      { endpoint: '/ai-usage-records/local', kind: 'projection' }
    ])

    expect(updated).toMatchObject({
      id: session.id,
      name: 'After update',
      description: 'Updated description',
      isNameManuallyEdited: true
    })
  })

  it('treats name-only updates as manual session renames', async () => {
    const session = await createSession('Before name-only update')

    const updated = agentSessionService.update(session.id, {
      name: 'Manual name'
    })

    expect(updated).toMatchObject({
      id: session.id,
      name: 'Manual name',
      isNameManuallyEdited: true
    })
  })

  it('preserves explicit automatic session renames', async () => {
    const session = await createSession('Before automatic update')

    const updated = agentSessionService.update(session.id, {
      name: 'Automatic name',
      isNameManuallyEdited: false
    })

    expect(updated).toMatchObject({
      id: session.id,
      name: 'Automatic name',
      isNameManuallyEdited: false
    })
  })

  it('updates an empty session workspace', async () => {
    const firstWorkspace = await createWorkspace('before-switch')
    const secondWorkspace = await createWorkspace('after-switch')
    const session = await createSession('Workspace switch', firstWorkspace.id)

    const updated = agentSessionService.setWorkspace(session.id, {
      type: 'user',
      workspaceId: secondWorkspace.id
    })

    expect(updated.workspaceId).toBe(secondWorkspace.id)
    expect(updated.workspace.path).toBe(secondWorkspace.path)
  })

  it('deletes the previous system workspace row when switching to a user workspace', async () => {
    const userWorkspace = await createWorkspace('system-to-user')
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'System to user',
      workspace: { type: 'system' }
    })
    const previousSystemWorkspaceId = session.workspaceId

    const updated = agentSessionService.setWorkspace(session.id, {
      type: 'user',
      workspaceId: userWorkspace.id
    })

    expect(updated.workspaceId).toBe(userWorkspace.id)
    expect(updated.workspace.type).toBe('user')
    const previousSystemRows = await dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, previousSystemWorkspaceId))
    expect(previousSystemRows).toHaveLength(0)
  })

  it('creates a new system workspace row when switching from a user workspace', async () => {
    const userWorkspace = await createWorkspace('user-to-system')
    const session = await createSession('User to system', userWorkspace.id)

    const updated = agentSessionService.setWorkspace(session.id, { type: 'system' })

    expect(updated.workspaceId).not.toBe(userWorkspace.id)
    expect(updated.workspace.type).toBe('system')

    const [systemWorkspaceRow] = await dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, updated.workspaceId))
    expect(systemWorkspaceRow).toMatchObject({
      id: updated.workspaceId,
      type: 'system'
    })
    expect(agentWorkspaceService.getById(userWorkspace.id)).toMatchObject({
      id: userWorkspace.id,
      type: 'user'
    })
  })

  it('keeps the system workspace path stable across a cross-day system to user to system switch', async () => {
    const firstDay = Date.parse('2026-07-27T10:00:00Z')
    const secondDay = Date.parse('2026-07-28T10:00:00Z')
    const now = vi.spyOn(Date, 'now').mockReturnValue(firstDay)

    try {
      const userWorkspace = await createWorkspace('cross-day-system-roundtrip')
      const session = agentSessionService.create({
        agentId: 'agent-session-test',
        name: 'Cross-day system roundtrip',
        workspace: { type: 'system' }
      })
      const originalSystemPath = session.workspace.path

      agentSessionService.setWorkspace(session.id, {
        type: 'user',
        workspaceId: userWorkspace.id
      })
      now.mockReturnValue(secondDay)
      const restored = agentSessionService.setWorkspace(session.id, { type: 'system' })

      expect(restored.workspace.path).toBe(originalSystemPath)
    } finally {
      now.mockRestore()
    }
  })

  it('keeps the system workspace path stable across a timezone change', async () => {
    const createdAt = Date.parse('2026-07-27T00:30:00Z')
    const now = vi.spyOn(Date, 'now').mockReturnValue(createdAt)
    const originalTimezone = process.env.TZ

    try {
      process.env.TZ = 'UTC'
      const userWorkspace = await createWorkspace('cross-timezone-system-roundtrip')
      const session = agentSessionService.create({
        agentId: 'agent-session-test',
        name: 'Cross-timezone system roundtrip',
        workspace: { type: 'system' }
      })
      const originalSystemPath = session.workspace.path

      agentSessionService.setWorkspace(session.id, {
        type: 'user',
        workspaceId: userWorkspace.id
      })
      process.env.TZ = 'America/Los_Angeles'
      const restored = agentSessionService.setWorkspace(session.id, { type: 'system' })

      expect(restored.workspace.path).toBe(originalSystemPath)
    } finally {
      now.mockRestore()
      if (originalTimezone === undefined) delete process.env.TZ
      else process.env.TZ = originalTimezone
    }
  })

  it('is a no-op when re-setting an empty system session to a system workspace', async () => {
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'System to system',
      workspace: { type: 'system' }
    })
    const originalSystemWorkspaceId = session.workspaceId

    const updated = agentSessionService.setWorkspace(session.id, { type: 'system' })

    // Idempotent: the existing system workspace is already correct, so the binding must not change
    // and no second system workspace row may be created (which would repoint the session and leak
    // the original row + its directory).
    expect(updated.workspaceId).toBe(originalSystemWorkspaceId)
    expect(updated.workspace.type).toBe('system')
    const allWorkspaceRows = await dbh.db.select().from(agentWorkspaceTable)
    expect(allWorkspaceRows).toHaveLength(1)
    expect(allWorkspaceRows[0]?.id).toBe(originalSystemWorkspaceId)
  })

  it('rejects workspace updates after messages are sent', async () => {
    const firstWorkspace = await createWorkspace('before-locked-switch')
    await mkdir(firstWorkspace.path, { recursive: true })
    const secondWorkspace = await createWorkspace('after-locked-switch')
    const session = await createSession('Locked workspace switch', firstWorkspace.id)
    await insertSessionMessage(session.id, 'message-locks-workspace')

    expect(
      captureError(() =>
        agentSessionService.setWorkspace(session.id, {
          type: 'user',
          workspaceId: secondWorkspace.id
        })
      )
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })

    expect(agentSessionService.getById(session.id)).toMatchObject({
      workspaceId: firstWorkspace.id
    })
  })

  it('rejects switching a messaged system workspace session to a user workspace', async () => {
    const userWorkspace = await createWorkspace('locked-system-to-user')
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Locked system workspace',
      workspace: { type: 'system' }
    })
    await insertSessionMessage(session.id, 'message-locks-system-to-user')

    expect(
      captureError(() =>
        agentSessionService.setWorkspace(session.id, {
          type: 'user',
          workspaceId: userWorkspace.id
        })
      )
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })

    expect(agentSessionService.getById(session.id)).toMatchObject({
      workspaceId: session.workspaceId,
      workspace: { type: 'system' }
    })
    const [systemWorkspaceRow] = await dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, session.workspaceId))
    expect(systemWorkspaceRow).toMatchObject({
      id: session.workspaceId,
      type: 'system'
    })
  })

  it('rejects switching a messaged user workspace session to a system workspace', async () => {
    const userWorkspace = await createWorkspace('locked-user-to-system')
    const session = await createSession('Locked user workspace', userWorkspace.id)
    await insertSessionMessage(session.id, 'message-locks-user-to-system')

    expect(captureError(() => agentSessionService.setWorkspace(session.id, { type: 'system' }))).toMatchObject({
      code: ErrorCode.INVALID_OPERATION
    })

    expect(agentSessionService.getById(session.id)).toMatchObject({
      workspaceId: userWorkspace.id,
      workspace: { type: 'user' }
    })
    const systemWorkspaceRows = await dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.type, 'system'))
    expect(systemWorkspaceRows).toHaveLength(0)
  })

  it('probes workspace access before opening the write transaction', async () => {
    const missing = await createWorkspace('probe-before-transaction')
    const replacement = await createWorkspace('probe-replacement')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Probe outside transaction', missing.id)
    await insertSessionMessage(session.id, 'probe-message')
    const probe = workspaceAccess.isDirectoryAccessible
    const transactions: boolean[] = []
    const spy = vi.spyOn(workspaceAccess, 'isDirectoryAccessible').mockImplementation((directory) => {
      transactions.push(dbh.sqlite.inTransaction)
      return probe(directory)
    })
    try {
      expect(agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })).toMatchObject(
        {
          workspaceId: replacement.id
        }
      )
      expect(transactions).toEqual([false, false])
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects a replacement folder that is also missing and keeps the original binding', async () => {
    const missing = await createWorkspace('first-missing')
    const alsoMissing = await createWorkspace('second-missing')
    const session = await createSession('Both missing', missing.id)
    await insertSessionMessage(session.id, 'message-both-missing')

    expect(
      captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: alsoMissing.id }))
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
    expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
  })

  it('rejects recovery when the native Claude history belongs to a config directory that no longer exists', async () => {
    const missing = await createWorkspace('claude-missing')
    const replacement = await createWorkspace('claude-replacement')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Cross profile', missing.id)
    await insertSessionMessage(session.id, 'message-cross-profile')
    const [backend] = await dbh.db
      .insert(agentRuntimeBackendTable)
      .values({
        locator: { version: 1, kind: 'claude-code', configDir: workspacePath('gone-profile-claude-config') },
        state: 'bound'
      })
      .returning()
    await dbh.db
      .insert(agentSessionContextTable)
      .values({ sessionId: session.id, backendId: backend.id, nativeThreadId: 'native-1', bindingState: 'bound' })

    expect(
      captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
    expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
  })

  async function createMessagedSessionWithBackend(name: string, locator: object, bindingState = 'bound') {
    const missing = await createWorkspace(`${name}-missing`)
    const replacement = await createWorkspace(`${name}-replacement`)
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession(name, missing.id)
    await insertSessionMessage(session.id, `message-${name}`)
    await dbh.db
      .insert(agentRuntimeBackendTable)
      .values({ locator: locator as never, state: 'bound' })
      .onConflictDoNothing()
    const [backend] = await dbh.db
      .select()
      .from(agentRuntimeBackendTable)
      .where(eq(agentRuntimeBackendTable.locator, locator as never))
    await dbh.db.insert(agentSessionContextTable).values({
      sessionId: session.id,
      backendId: backend.id,
      nativeThreadId: 'native-thread-1',
      bindingState: bindingState as never
    })
    return { session, missing, replacement }
  }

  it('rejects recovery when the Claude history config directory still exists but differs from the runtime one', async () => {
    const otherConfig = workspacePath('other-profile-claude-config')
    await mkdir(otherConfig, { recursive: true })
    const previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = workspacePath('current-profile-claude-config')
    try {
      const { session, missing, replacement } = await createMessagedSessionWithBackend('claude-other-existing', {
        version: 1,
        kind: 'claude-code',
        configDir: otherConfig
      })
      expect(
        captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
    }
  })

  it('rejects recovery when a bound Pi branch has no native session file', async () => {
    const piSessions = workspacePath('pi-sessions-empty')
    await rm(piSessions, { recursive: true, force: true })
    await mkdir(piSessions, { recursive: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.pi.sessions' ? path.join(piSessions, ...rest) : original?.(key, ...rest)
    )
    try {
      const { session, missing, replacement } = await createMessagedSessionWithBackend('pi-missing-file', {
        version: 1,
        kind: 'pi'
      })
      expect(
        captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })

      await writeFile(path.join(piSessions, '2026-01-01T00-00-00-000Z_native-thread-1.jsonl'), '')
      expect(agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })).toMatchObject(
        {
          workspaceId: replacement.id
        }
      )
    } finally {
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('does not waive backend validation for an unused cross-home Claude Login reservation', async () => {
    const { session, replacement, missing } = await createMessagedSessionWithBackend(
      'claude-unused-login',
      { version: 1, kind: 'claude-code', configDir: '/old/home/.claude' },
      'pending'
    )
    await expect(
      agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_OPERATION })
    expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
    expect(recoveryMocks.recover).not.toHaveBeenCalled()
  })

  it('allows unused pending Claude reservations without requiring a transcript', async () => {
    const { session, replacement } = await createMessagedSessionWithBackend(
      'claude-unused-pending',
      {
        version: 1,
        kind: 'claude-code',
        configDir: '/old/profile/Agents/.claude'
      },
      'pending'
    )
    await expect(
      agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
    ).resolves.toMatchObject({ workspaceId: replacement.id })
    expect(recoveryMocks.recover).not.toHaveBeenCalled()
  })

  it('does not save renamed Claude recovery unless its native history reopens from the replacement cwd', async () => {
    const configDir = workspacePath('native-recovery-config')
    const previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    try {
      const { session, replacement, missing } = await createMessagedSessionWithBackend('claude-native-recovery', {
        version: 1,
        kind: 'claude-code',
        configDir
      })
      recoveryMocks.recover.mockRejectedValueOnce(new Error('native reopen failed'))
      await expect(
        agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
      expect(recoveryMocks.recover).toHaveBeenCalledWith({
        configDir,
        targetCwd: replacement.path,
        sourceCwd: missing.path,
        nativeThreadId: 'native-thread-1'
      })
      await expect(
        agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
      ).resolves.toMatchObject({ workspaceId: replacement.id })
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
    }
  })

  it('accepts a Claude branch saved under the managed config root', async () => {
    const managedRoot = workspacePath('managed-claude-root')
    await mkdir(managedRoot, { recursive: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.claude.root' ? managedRoot : original?.(key, ...rest)
    )
    const previous = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR
    try {
      const { session, replacement } = await createMessagedSessionWithBackend('claude-managed', {
        version: 1,
        kind: 'claude-code',
        configDir: managedRoot
      })
      expect(
        await agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
      ).toMatchObject({
        workspaceId: replacement.id
      })
    } finally {
      if (previous !== undefined) process.env.CLAUDE_CONFIG_DIR = previous
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('recovers a managed Claude chat restored from a backup made under another profile path', async () => {
    const managedRoot = workspacePath('restored-profile', 'Data', 'Agents', '.claude')
    await rm(workspacePath('restored-profile'), { recursive: true, force: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.claude.root' ? managedRoot : original?.(key, ...rest)
    )
    const previous = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR
    try {
      const sourceLocator = { version: 1, kind: 'claude-code', configDir: '/Users/old-machine/Data/Agents/.claude' }
      const missingTranscript = await createMessagedSessionWithBackend('claude-restore-missing', sourceLocator)
      expect(
        captureError(() =>
          agentSessionService.setWorkspace(missingTranscript.session.id, {
            type: 'user',
            workspaceId: missingTranscript.replacement.id
          })
        )
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })

      await mkdir(path.join(managedRoot, 'projects', 'project-a'), { recursive: true })
      await writeFile(path.join(managedRoot, 'projects', 'project-a', 'native-thread-1.jsonl'), '')
      const restored = await createMessagedSessionWithBackend('claude-restore-ok', sourceLocator)
      await dbh.db
        .update(agentSessionContextTable)
        .set({
          checkpointMapping: {
            fork: {
              'message-claude-restore-ok': {
                runtime: 'claude-code',
                runtimeSessionId: 'native-thread-1',
                messageUuid: 'edited-reply',
                configDir: sourceLocator.configDir
              }
            }
          }
        })
        .where(eq(agentSessionContextTable.sessionId, restored.session.id))
      await dbh.db
        .update(agentSessionMessageTable)
        .set({
          data: {
            parts: [{ type: 'text', text: 'old reply' }],
            runtimeAnchor: {
              checkpoint: {
                runtime: 'claude-code',
                runtimeSessionId: 'native-thread-1',
                messageUuid: 'message-uuid',
                configDir: sourceLocator.configDir
              }
            }
          } as never
        })
        .where(eq(agentSessionMessageTable.sessionId, restored.session.id))
      expect(
        await agentSessionService.setWorkspaceRecovering(restored.session.id, {
          type: 'user',
          workspaceId: restored.replacement.id
        })
      ).toMatchObject({ workspaceId: restored.replacement.id })
      const [backend] = await dbh.db
        .select({ locator: agentRuntimeBackendTable.locator })
        .from(agentSessionContextTable)
        .innerJoin(agentRuntimeBackendTable, eq(agentSessionContextTable.backendId, agentRuntimeBackendTable.id))
        .where(eq(agentSessionContextTable.sessionId, restored.session.id))
      expect(backend.locator).toEqual({ version: 1, kind: 'claude-code', configDir: managedRoot })
      const edited = dbh.db
        .select({ mapping: agentSessionContextTable.checkpointMapping })
        .from(agentSessionContextTable)
        .where(eq(agentSessionContextTable.sessionId, restored.session.id))
        .get()
      expect(edited?.mapping?.fork?.['message-claude-restore-ok']).toMatchObject({
        configDir: managedRoot,
        messageUuid: 'edited-reply'
      })

      const [reply] = await dbh.db
        .select({ data: agentSessionMessageTable.data })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, 'message-claude-restore-ok'))
      expect(reply.data).toMatchObject({
        runtimeAnchor: {
          checkpoint: { configDir: managedRoot, runtimeSessionId: 'native-thread-1', messageUuid: 'message-uuid' }
        }
      })
    } finally {
      if (previous !== undefined) process.env.CLAUDE_CONFIG_DIR = previous
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('rejects a Pi history path that is not a regular file and requires a file for a pending branch with input', async () => {
    const piSessions = workspacePath('pi-sessions-dir-case')
    await rm(piSessions, { recursive: true, force: true })
    await mkdir(path.join(piSessions, '2026-01-01T00-00-00-000Z_native-thread-1.jsonl'), { recursive: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.pi.sessions' ? path.join(piSessions, ...rest) : original?.(key, ...rest)
    )
    try {
      const bound = await createMessagedSessionWithBackend('pi-dir', { version: 1, kind: 'pi' })
      expect(
        captureError(() =>
          agentSessionService.setWorkspace(bound.session.id, { type: 'user', workspaceId: bound.replacement.id })
        )
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })

      await rm(path.join(piSessions, '2026-01-01T00-00-00-000Z_native-thread-1.jsonl'), { recursive: true })
      const pending = await createMessagedSessionWithBackend('pi-pending', { version: 1, kind: 'pi' }, 'pending')
      const [context] = await dbh.db
        .select()
        .from(agentSessionContextTable)
        .where(eq(agentSessionContextTable.sessionId, pending.session.id))
      await dbh.db
        .update(agentSessionMessageTable)
        .set({ inputContextId: context.id })
        .where(eq(agentSessionMessageTable.sessionId, pending.session.id))
      expect(
        captureError(() =>
          agentSessionService.setWorkspace(pending.session.id, { type: 'user', workspaceId: pending.replacement.id })
        )
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(pending.session.id)).toMatchObject({ workspaceId: pending.missing.id })
    } finally {
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('rejects recovery when a bound Pi Durable branch has no native store', async () => {
    const durableStores = workspacePath('durable-stores-empty')
    await rm(durableStores, { recursive: true, force: true })
    await mkdir(durableStores, { recursive: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.durable.stores' ? path.join(durableStores, ...rest) : original?.(key, ...rest)
    )
    try {
      const { session, missing, replacement } = await createMessagedSessionWithBackend('pi-durable-missing', {
        version: 1,
        kind: 'pi-durable',
        fileName: 'native-thread-1.store'
      })
      expect(
        captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })

      await writeFile(path.join(durableStores, 'native-thread-1.store'), '')
      expect(agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })).toMatchObject(
        {
          workspaceId: replacement.id
        }
      )
    } finally {
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('rejects recovery when a bound Pi archive holds a truncated record, and accepts a complete one', async () => {
    const piSessions = workspacePath('pi-sessions-truncated')
    await rm(piSessions, { recursive: true, force: true })
    await mkdir(piSessions, { recursive: true })
    const getPath = application.getPath as Mock
    const original = getPath.getMockImplementation()
    getPath.mockImplementation((key: string, ...rest: string[]) =>
      key === 'feature.agents.pi.sessions' ? path.join(piSessions, ...rest) : original?.(key, ...rest)
    )
    try {
      const { session, missing, replacement } = await createMessagedSessionWithBackend('pi-truncated', {
        version: 1,
        kind: 'pi'
      })
      const archive = path.join(piSessions, '2026-01-01T00-00-00-000Z_native-thread-1.jsonl')
      await writeFile(archive, '{"type":"session","id":"native-th')
      expect(
        captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
      ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })

      await writeFile(archive, '{"type":"session","id":"native-thread-1"}\n')
      expect(agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })).toMatchObject(
        {
          workspaceId: replacement.id
        }
      )
    } finally {
      if (original) getPath.mockImplementation(original)
      else getPath.mockReset()
    }
  })

  it('moves subagent archives with the recovered parent', async () => {
    const missing = await createWorkspace('child-missing')
    const replacement = await createWorkspace('child-replacement')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Parent with archive', missing.id)
    await insertSessionMessage(session.id, 'message-parent-archive')
    const childId = dbh.sqlite.transaction(() =>
      agentSessionService.createChildArchiveTx(dbh.db as never, session.id, 'child archive')
    )()
    agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })
    const [child] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, childId))
    expect(child.workspaceId).toBe(replacement.id)
  })

  it('rejects a recovery whose conversation was rebound while its folders were being probed', async () => {
    const missing = await createWorkspace('overlap-missing')
    const first = await createWorkspace('overlap-first')
    const second = await createWorkspace('overlap-second')
    await mkdir(first.path, { recursive: true })
    await mkdir(second.path, { recursive: true })
    const session = await createSession('Overlap', missing.id)
    await insertSessionMessage(session.id, 'message-overlap')
    agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: first.id })
    expect(
      captureError(() =>
        agentSessionService.setWorkspace(
          session.id,
          { type: 'user', workspaceId: second.id },
          { currentAccessible: false, targetAccessible: true, expectedWorkspaceId: missing.id }
        )
      )
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
    expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: first.id })
  })

  it('does not probe folders when switching an empty chat', async () => {
    const missing = await createWorkspace('empty-missing')
    const replacement = await createWorkspace('empty-replacement')
    const session = await createSession('Empty switch', missing.id)
    const spy = vi.spyOn(workspaceAccess, 'isDirectoryAccessible')
    try {
      agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('rechecks a replacement that disconnects while the final original-folder check is pending', async () => {
    const missing = await createWorkspace('disconnect-original')
    const replacement = await createWorkspace('disconnect-replacement')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Disconnected replacement', missing.id)
    await insertSessionMessage(session.id, 'message-disconnect-target')
    let originalChecks = 0
    let targetConnected = true
    const spy = vi.spyOn(workspaceAccess, 'isDirectoryAccessibleAsync').mockImplementation(async (folder) => {
      if (folder === missing.path) {
        originalChecks++
        if (originalChecks === 2) targetConnected = false
        return false
      }
      return targetConnected
    })
    try {
      await expect(
        agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_OPERATION })
      expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: missing.id })
    } finally {
      spy.mockRestore()
    }
  })

  it('recovers through async probes and treats a stalled probe as inaccessible', async () => {
    const missing = await createWorkspace('async-missing')
    const replacement = await createWorkspace('async-replacement')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Async recovery', missing.id)
    await insertSessionMessage(session.id, 'message-async')
    const syncSpy = vi.spyOn(workspaceAccess, 'isDirectoryAccessible')
    try {
      await expect(
        agentSessionService.setWorkspaceRecovering(session.id, { type: 'user', workspaceId: replacement.id })
      ).resolves.toMatchObject({ workspaceId: replacement.id })
      expect(syncSpy).not.toHaveBeenCalled()
    } finally {
      syncSpy.mockRestore()
    }
    await expect(workspaceAccess.isDirectoryAccessibleAsync(replacement.path, 10)).resolves.toBe(true)
    await expect(workspaceAccess.withProbeTimeout(new Promise(() => {}), 10)).rejects.toThrow('timed out')
  })

  it('rebinds a messaged session whose user workspace folder is missing', async () => {
    const missingWorkspace = await createWorkspace('missing-folder')
    const replacement = await createWorkspace('replacement-folder')
    await mkdir(replacement.path, { recursive: true })
    const session = await createSession('Recoverable', missingWorkspace.id)
    await insertSessionMessage(session.id, 'message-recoverable')

    expect(agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })).toMatchObject({
      workspaceId: replacement.id,
      workspace: { type: 'user', path: replacement.path }
    })
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rebinds a messaged session whose existing directory cannot be read',
    async () => {
      const unreadable = await createWorkspace('unreadable-folder')
      const replacement = await createWorkspace('readable-folder')
      await mkdir(unreadable.path, { recursive: true })
      await mkdir(replacement.path, { recursive: true })
      const session = await createSession('Unreadable', unreadable.id)
      await insertSessionMessage(session.id, 'message-unreadable')
      await chmod(unreadable.path, 0)
      try {
        expect(
          agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id })
        ).toMatchObject({
          workspaceId: replacement.id
        })
      } finally {
        await chmod(unreadable.path, 0o700)
      }
    }
  )

  it('keeps a messaged session bound while its user workspace folder exists', async () => {
    const userWorkspace = await createWorkspace('present-folder')
    const replacement = await createWorkspace('other-folder')
    await mkdir(userWorkspace.path, { recursive: true })
    const session = await createSession('Present', userWorkspace.id)
    await insertSessionMessage(session.id, 'message-present')

    expect(
      captureError(() => agentSessionService.setWorkspace(session.id, { type: 'user', workspaceId: replacement.id }))
    ).toMatchObject({ code: ErrorCode.INVALID_OPERATION })
    expect(agentSessionService.getById(session.id)).toMatchObject({ workspaceId: userWorkspace.id })
  })

  it('deletes a session', async () => {
    const session = await createSession('Delete me')
    notifyDataApiDataChangeMock.mockClear()

    agentSessionService.delete(session.id)

    expect(captureError(() => agentSessionService.getById(session.id))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(1, [
      { endpoint: '/agent-sessions', kind: 'membership', entityIds: [session.id] },
      { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: [session.id] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: [session.id] },
      { endpoint: '/agent-sessions/latest' },
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
    expect(notifyDataApiDataChangeMock).toHaveBeenNthCalledWith(2, [{ endpoint: '/pins', kind: 'membership' }])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(2)
  })

  it('clears a paused task projection immediately when its bound session is deleted', async () => {
    const task = createTaskSchedule()
    jobScheduleService.setEnabled(task.id, false)
    const session = await createSession('Bound paused task')
    bindTaskSession(session.id, task.id)

    expect(agentTaskService.getTaskById(task.id)).toMatchObject({
      reuseSessionId: session.id,
      status: 'paused',
      nextRun: null
    })

    agentSessionService.delete(session.id)

    expect(agentTaskService.getTaskById(task.id)).toMatchObject({
      reuseSessionId: null,
      status: 'paused',
      nextRun: null
    })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-tasks', kind: 'projection', entityIds: [task.id] },
      { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [task.id] },
      { endpoint: '/agent-tasks/:taskId', entityIds: [task.id] },
      { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [task.id] },
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
  })

  it('binds only an existing session owned by the expected agent and keeps the internal column private', async () => {
    const task = createTaskSchedule()
    const session = await createSession('Validated task binding')

    expect(
      dbh.db.transaction((tx) =>
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: session.id,
          taskScheduleId: task.id,
          expectedAgentId: 'other-agent'
        })
      )
    ).toBe(false)
    expect(
      captureError(() =>
        dbh.db.transaction((tx) =>
          agentSessionService.bindTaskScheduleTx(tx, {
            sessionId: 'missing-session',
            taskScheduleId: task.id,
            expectedAgentId: 'agent-session-test'
          })
        )
      )
    ).toMatchObject({ code: ErrorCode.NOT_FOUND })

    bindTaskSession(session.id, task.id)
    expect(
      dbh.db.transaction((tx) =>
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: session.id,
          taskScheduleId: task.id,
          expectedAgentId: 'agent-session-test'
        })
      )
    ).toBe(false)
    expect(agentSessionService.getById(session.id)).not.toHaveProperty('taskId')
  })

  it('retains every owned session when the reuse target changes', async () => {
    const task = createTaskSchedule()
    const first = await createSession('First task run')
    const second = agentSessionService.create(
      { agentId: 'agent-session-test', name: 'Second task run', workspace: { type: 'system' } },
      'conversation',
      task.id
    )
    bindTaskSession(first.id, task.id)
    expect(agentSessionService.listTaskSessionIds(task.id).sort()).toEqual([first.id, second.id].sort())

    dbh.db.transaction((tx) => agentSessionService.clearTaskScheduleTx(tx, task.id))
    expect(agentSessionService.getByTaskScheduleId(task.id)).toBeNull()
    expect(agentSessionService.listTaskSessionIds(task.id).sort()).toEqual([first.id, second.id].sort())
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items).toEqual([])

    bindTaskSession(second.id, task.id)
    expect(agentSessionService.getByTaskScheduleId(task.id)?.id).toBe(second.id)
    expect(agentSessionService.listTaskSessionIds(task.id).sort()).toEqual([first.id, second.id].sort())
  })

  it('rejects a reuse target owned by another task', async () => {
    const owner = createTaskSchedule()
    const other = createTaskSchedule()
    const session = agentSessionService.create(
      { agentId: 'agent-session-test', name: 'Owned run', workspace: { type: 'system' } },
      'conversation',
      owner.id
    )
    expect(
      dbh.db.transaction((tx) =>
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: session.id,
          taskScheduleId: other.id,
          expectedAgentId: 'agent-session-test'
        })
      )
    ).toBe(false)
    expect(agentSessionService.listTaskSessionIds(owner.id)).toEqual([session.id])
    expect(agentSessionService.getByTaskScheduleId(other.id)).toBeNull()
  })

  it('enforces one reuse target per task and requires a task owner in SQLite', async () => {
    const task = createTaskSchedule()
    const first = await createSession('Selected run')
    const second = await createSession('Other run')
    bindTaskSession(first.id, task.id)
    expect(() =>
      dbh.db
        .update(agentSessionTable)
        .set({ taskId: task.id, isTaskReuseTarget: true })
        .where(eq(agentSessionTable.id, second.id))
        .run()
    ).toThrow()
    expect(() =>
      dbh.db.update(agentSessionTable).set({ isTaskReuseTarget: true }).where(eq(agentSessionTable.id, second.id)).run()
    ).toThrow()
    expect(agentSessionService.getByTaskScheduleId(task.id)?.id).toBe(first.id)
    expect(agentSessionService.listTaskSessionIds(task.id)).toEqual([first.id])
  })

  it('clears the task relation atomically when a session is reassigned', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-session-reassigned',
      type: 'claude-code',
      name: 'Reassigned Agent',
      instructions: '',
      orderKey: 'z0'
    })
    const task = createTaskSchedule()
    const session = await createSession('Bound reassigned task')
    bindTaskSession(session.id, task.id)
    notifyDataApiDataChangeMock.mockClear()

    agentSessionService.update(session.id, { agentId: 'agent-session-reassigned' })

    expect(agentTaskService.getTaskById(task.id)?.reuseSessionId).toBeNull()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: [session.id] },
      { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: [session.id] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: [session.id] },
      { endpoint: '/agent-sessions/latest' }
    ])
  })

  it('clears the session model override when reassignment crosses runtimes (inv_f15449b3ea653a29)', async () => {
    // A subscription override selected under Claude Code is not servable by a
    // Pi agent: retaining it makes Pi reject the first message with
    // PiUnsupportedProviderError. The cross-runtime reassignment must clear
    // the override atomically so the new agent's default applies.
    await dbh.db.insert(agentTable).values({
      id: 'agent-pi-reassigned',
      type: 'pi',
      name: 'Pi Reassigned Agent',
      instructions: '',
      orderKey: 'z1'
    })
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: 'p0' })
      .onConflictDoNothing()
    await dbh.db
      .insert(userModelTable)
      .values({
        id: 'anthropic::claude-sonnet-4-5',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        name: 'claude-sonnet-4-5',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'm0'
      })
      .onConflictDoNothing()
    const session = await createSession('Cross-runtime override')
    agentSessionService.update(session.id, { model: 'anthropic::claude-sonnet-4-5' })

    const updated = agentSessionService.update(session.id, { agentId: 'agent-pi-reassigned' })

    expect(updated.agentId).toBe('agent-pi-reassigned')
    expect(updated.model).toBeNull()
  })

  it.each(['pi-durable'] as const)(
    'clears an orphan session override that the new %s agent cannot serve',
    async (runtimeType) => {
      // The previous agent was permanently deleted: SQLite nulled the session's
      // agentId, so the cross-runtime comparison has no previous type to read.
      // Reassigning the orphan to a Pi agent must still clear an override Pi
      // cannot serve — a non-chat (embedding) model is not gateway-routable.
      await dbh.db.insert(agentTable).values({
        id: 'agent-pi-orphan-target',
        type: runtimeType,
        name: 'Pi Orphan Target',
        instructions: '',
        orderKey: 'z3'
      })
      await dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'anthropic', name: 'anthropic', orderKey: 'p0' })
        .onConflictDoNothing()
      await dbh.db
        .insert(userModelTable)
        .values({
          id: 'anthropic::claude-embed-1',
          providerId: 'anthropic',
          modelId: 'claude-embed-1',
          name: 'claude-embed-1',
          capabilities: ['embedding'],
          supportsStreaming: false,
          orderKey: 'm1'
        })
        .onConflictDoNothing()
      const session = await createSession('Orphaned unservable override')
      agentSessionService.update(session.id, { model: 'anthropic::claude-embed-1' })
      await dbh.db.delete(agentTable).where(eq(agentTable.id, 'agent-session-test'))
      await dbh.db.update(agentSessionTable).set({ agentId: null }).where(eq(agentSessionTable.id, session.id))

      const updated = agentSessionService.update(session.id, { agentId: 'agent-pi-orphan-target' })

      expect(updated.agentId).toBe('agent-pi-orphan-target')
      expect(updated.model).toBeNull()
    }
  )

  it.each(['pi-durable'] as const)(
    'keeps an orphan session override that the new %s agent can serve',
    async (runtimeType) => {
      // Same orphan recovery, but the inherited override is an ordinary
      // gateway-routable model: validation clears only what Pi cannot serve.
      await dbh.db.insert(agentTable).values({
        id: 'agent-pi-orphan-serve',
        type: runtimeType,
        name: 'Pi Orphan Serve',
        instructions: '',
        orderKey: 'z4'
      })
      await dbh.db
        .insert(userProviderTable)
        .values({ providerId: 'anthropic', name: 'anthropic', orderKey: 'p0' })
        .onConflictDoNothing()
      await dbh.db
        .insert(userModelTable)
        .values({
          id: 'anthropic::claude-sonnet-4-5',
          providerId: 'anthropic',
          modelId: 'claude-sonnet-4-5',
          name: 'claude-sonnet-4-5',
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'm0'
        })
        .onConflictDoNothing()
      const session = await createSession('Orphaned servable override')
      agentSessionService.update(session.id, { model: 'anthropic::claude-sonnet-4-5' })
      await dbh.db.delete(agentTable).where(eq(agentTable.id, 'agent-session-test'))
      await dbh.db.update(agentSessionTable).set({ agentId: null }).where(eq(agentSessionTable.id, session.id))

      const updated = agentSessionService.update(session.id, { agentId: 'agent-pi-orphan-serve' })

      expect(updated.agentId).toBe('agent-pi-orphan-serve')
      expect(updated.model).toBe('anthropic::claude-sonnet-4-5')
    }
  )

  it('keeps an orphan session override when the new agent is not Pi (inv_d8d804d915e34926)', async () => {
    // Claude Code serves the runtimes' full model surface: an inherited
    // override survives orphan recovery onto another Claude Code agent.
    await dbh.db.insert(agentTable).values({
      id: 'agent-cc-orphan-target',
      type: 'claude-code',
      name: 'Claude Orphan Target',
      instructions: '',
      orderKey: 'z5'
    })
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: 'p0' })
      .onConflictDoNothing()
    await dbh.db
      .insert(userModelTable)
      .values({
        id: 'anthropic::claude-sonnet-4-5',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        name: 'claude-sonnet-4-5',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'm0'
      })
      .onConflictDoNothing()
    const session = await createSession('Orphaned claude-code override')
    agentSessionService.update(session.id, { model: 'anthropic::claude-sonnet-4-5' })
    await dbh.db.delete(agentTable).where(eq(agentTable.id, 'agent-session-test'))
    await dbh.db.update(agentSessionTable).set({ agentId: null }).where(eq(agentSessionTable.id, session.id))

    const updated = agentSessionService.update(session.id, { agentId: 'agent-cc-orphan-target' })

    expect(updated.agentId).toBe('agent-cc-orphan-target')
    expect(updated.model).toBe('anthropic::claude-sonnet-4-5')
  })

  it('keeps the session model override when reassignment stays within one runtime', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-cc-reassigned',
      type: 'claude-code',
      name: 'Claude Reassigned Agent',
      instructions: '',
      orderKey: 'z2'
    })
    await dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: 'p0' })
      .onConflictDoNothing()
    await dbh.db
      .insert(userModelTable)
      .values({
        id: 'anthropic::claude-sonnet-4-5',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        name: 'claude-sonnet-4-5',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'm0'
      })
      .onConflictDoNothing()
    const session = await createSession('Same-runtime override')
    agentSessionService.update(session.id, { model: 'anthropic::claude-sonnet-4-5' })

    const updated = agentSessionService.update(session.id, { agentId: 'agent-cc-reassigned' })

    expect(updated.agentId).toBe('agent-cc-reassigned')
    expect(updated.model).toBe('anthropic::claude-sonnet-4-5')
  })

  it('does not clear a task relation when updating a trashed session fails', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-session-reassigned',
      type: 'claude-code',
      name: 'Reassigned Agent',
      instructions: '',
      orderKey: 'z0'
    })
    const task = createTaskSchedule()
    const session = await createSession('Trashed bound session')
    bindTaskSession(session.id, task.id)
    await dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id))
    notifyDataApiDataChangeMock.mockClear()

    expect(
      captureError(() => agentSessionService.update(session.id, { agentId: 'agent-session-reassigned' }))
    ).toMatchObject({ code: ErrorCode.NOT_FOUND })

    const [row] = await dbh.db
      .select({ isTaskReuseTarget: agentSessionTable.isTaskReuseTarget })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, session.id))
    expect(row.isTaskReuseTarget).toBe(true)
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })

  it('rejects reassignment to a trashed agent', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-session-trashed-target',
      type: 'claude-code',
      name: 'Trashed target',
      instructions: '',
      orderKey: 'z0',
      deletedAt: 100
    })
    const session = await createSession('Active session')

    expect(
      captureError(() => agentSessionService.update(session.id, { agentId: 'agent-session-trashed-target' }))
    ).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(agentSessionService.getById(session.id).agentId).toBe('agent-session-test')
  })

  it('keeps a binding and emits nothing when an outer transaction rolls back session deletion', async () => {
    const task = createTaskSchedule()
    const session = await createSession('Rollback bound task')
    bindTaskSession(session.id, task.id)
    notifyDataApiDataChangeMock.mockClear()

    expect(() =>
      dbh.db.transaction((tx) => {
        agentSessionService.deleteTx(tx, session.id)
        throw new Error('rollback')
      })
    ).toThrow('rollback')

    expect(agentTaskService.getTaskById(task.id)?.reuseSessionId).toBe(session.id)
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })

  it('clears bindings for bulk, workspace, and agent session deletion paths', async () => {
    const bulkTask = createTaskSchedule()
    const bulkSession = await createSession('Bulk bound task')
    bindTaskSession(bulkSession.id, bulkTask.id)
    agentSessionService.deleteByIds([bulkSession.id])

    const workspace = await createWorkspace('workspace-bound-task')
    const workspaceTask = createTaskSchedule()
    const workspaceSession = await createSession('Workspace bound task', workspace.id)
    bindTaskSession(workspaceSession.id, workspaceTask.id)
    agentSessionService.deleteWorkspaceCascade(workspace.id)

    const agentTask = createTaskSchedule()
    const agentSession = await createSession('Agent bound task')
    bindTaskSession(agentSession.id, agentTask.id)
    agentSessionService.deleteByAgentId('agent-session-test')

    expect(agentTaskService.getTaskById(bulkTask.id)?.reuseSessionId).toBeNull()
    expect(agentTaskService.getTaskById(workspaceTask.id)?.reuseSessionId).toBeNull()
    expect(agentTaskService.getTaskById(agentTask.id)?.reuseSessionId).toBeNull()
  })

  it('sets the internal relation null when its task schedule is deleted', async () => {
    const task = createTaskSchedule()
    const session = await createSession('Task deletion FK')
    bindTaskSession(session.id, task.id)

    expect(() => jobScheduleService.delete(task.id)).toThrow()
    expect(agentSessionService.getByTaskScheduleId(task.id)?.id).toBe(session.id)
    expect(() =>
      dbh.db.transaction((tx) => {
        agentTaskService.deleteScheduleTx(tx, task.id)
        throw new Error('rollback task deletion')
      })
    ).toThrow('rollback task deletion')
    expect(jobScheduleService.getById(task.id)?.id).toBe(task.id)
    expect(agentSessionService.getByTaskScheduleId(task.id)?.id).toBe(session.id)

    dbh.db.transaction((tx) => agentTaskService.deleteScheduleTx(tx, task.id))

    expect(agentSessionService.getByTaskScheduleId(task.id)).toBeNull()
    expect(agentSessionService.getById(session.id)).toMatchObject({ id: session.id })
  })

  it('leaves a user workspace and sibling sessions intact when deleting one session', async () => {
    const workspace = await createWorkspace('shared-user')
    const first = await createSession('Shared first', workspace.id)
    const second = await createSession('Shared second', workspace.id)

    agentSessionService.delete(first.id)

    expect(agentWorkspaceService.getById(workspace.id)).toMatchObject({
      id: workspace.id,
      type: 'user'
    })
    expect(captureError(() => agentSessionService.getById(first.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(agentSessionService.getById(second.id)).toMatchObject({
      id: second.id,
      workspaceId: workspace.id
    })
  })

  it('moves to the Recycle Bin by default, keeping messages and the workspace so restore is lossless', async () => {
    const session = await createSession('Move me to the Recycle Bin')
    await insertSessionMessage(session.id, 'msg-trash-1')
    await insertSessionMessage(session.id, 'msg-trash-2')

    agentSessionService.delete(session.id)

    expect(captureError(() => agentSessionService.getById(session.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect((await dbh.db.select().from(agentSessionMessageTable)).filter((row) => row.role !== 'root')).toHaveLength(2)

    const restored = agentSessionService.restore(session.id)

    expect(restored).toMatchObject({ id: session.id, workspaceId: session.workspaceId })
    expect(
      (await dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, session.id)))
        .filter((row) => row.role !== 'root')
        .map((row) => row.id)
        .sort()
    ).toEqual(['msg-trash-1', 'msg-trash-2'])
  })

  it('lists only active Session ids for an Agent in stable id order', async () => {
    const first = await createSession('Active B')
    const second = await createSession('Active A')
    const trashed = await createSession('Trashed')
    agentSessionService.delete(trashed.id)

    expect(agentSessionService.listActiveIdsByAgent('agent-session-test')).toEqual([first.id, second.id].sort())
  })

  it('restores a session independently while its owner remains in the Recycle Bin', async () => {
    const workspace = await createWorkspace('independent-session-restore')
    await dbh.db.update(agentTable).set({ deletedAt: 500 }).where(eq(agentTable.id, 'agent-session-test'))
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-independent-restore',
      agentId: 'agent-session-test',
      name: 'Restore independently',
      workspaceId: workspace.id,
      orderKey: 'a0',
      lastActivityAt: 600,
      deletedAt: 500
    })
    await insertSessionMessage('session-independent-restore', 'message-independent-restore')

    const restored = agentSessionService.restore('session-independent-restore')

    expect(restored).toMatchObject({
      id: 'session-independent-restore',
      agentId: 'agent-session-test',
      workspaceId: workspace.id,
      deletedAt: undefined
    })
    expect(agentSessionService.getLatestActive({ agentId: 'unlinked' })?.id).toBe('session-independent-restore')
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items.map((session) => session.id)).toEqual([
      'session-independent-restore'
    ])
    expect(
      await dbh.db
        .select()
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, 'message-independent-restore'))
    ).toHaveLength(1)
  })

  it('rejects permanent deletion of an active session and keeps it active', async () => {
    const session = await createSession('Active permanent delete')

    expect(captureError(() => agentSessionService.delete(session.id, { permanent: true }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })

    const [row] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id))
    expect(row).toMatchObject({ id: session.id, deletedAt: null })
  })

  it('rejects a stale permanent delete after the session has been restored', async () => {
    const session = await createSession('Restored permanent delete')
    agentSessionService.delete(session.id)
    agentSessionService.restore(session.id)

    expect(captureError(() => agentSessionService.delete(session.id, { permanent: true }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })

    const [row] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id))
    expect(row).toMatchObject({ id: session.id, deletedAt: null })
  })

  it('rechecks expiration before purging a selected Session', async () => {
    const session = await createSession('Restore during retention purge')
    await dbh.db.update(agentSessionTable).set({ deletedAt: 100 }).where(eq(agentSessionTable.id, session.id))

    expect(agentSessionService.listExpiredTrashIds(200, 10)).toEqual([session.id])
    expect(agentSessionService.isExpiredTrash(session.id, 200)).toBe(true)
    agentSessionService.restore(session.id)

    expect(agentSessionService.isExpiredTrash(session.id, 200)).toBe(false)
    expect(dbh.db.transaction((tx) => agentSessionService.purgeExpiredByIdsTx(tx, [session.id], 200))).toEqual([])
    expect(agentSessionService.getById(session.id)).toMatchObject({ id: session.id, deletedAt: undefined })
  })

  it('detaches a bound task schedule when a session moves to the Recycle Bin', async () => {
    const session = await createSession('Scheduled')
    const task = createTaskSchedule()
    bindTaskSession(session.id, task.id)

    agentSessionService.delete(session.id)

    const [row] = await dbh.db
      .select({ isTaskReuseTarget: agentSessionTable.isTaskReuseTarget })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, session.id))
    expect(row.isTaskReuseTarget).toBe(false)
  })

  it('deletes the system workspace row when deleting a no-project session', async () => {
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Delete system workspace',
      workspace: { type: 'system' }
    })

    agentSessionService.delete(session.id)
    agentSessionService.delete(session.id, { permanent: true })

    expect(captureError(() => agentSessionService.getById(session.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(await dbh.db.select().from(agentWorkspaceTable)).toHaveLength(0)
  })

  it('deletes sessions for one agent without deleting the agent', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'other-agent',
      type: 'claude-code',
      name: 'Other Agent',
      instructions: 'Test instructions',
      model: null,
      orderKey: 'a1'
    })
    const first = await createSession('First')
    const second = await createSession('Second')
    const otherWorkspace = await createWorkspace('other-agent-workspace')
    const other = agentSessionService.create({
      agentId: 'other-agent',
      name: 'Other',
      workspace: { type: 'user', workspaceId: otherWorkspace.id }
    })
    await dbh.db.insert(pinTable).values({
      id: 'pin-first',
      entityType: 'session',
      entityId: first.id,
      orderKey: 'a0',
      createdAt: 1,
      updatedAt: 1
    })

    agentSessionService.deleteByAgentId('agent-session-test')

    const result = agentSessionService.deleteByAgentId('agent-session-test', { permanent: true })

    expect(result).toEqual({ deletedIds: expect.arrayContaining([first.id, second.id]) })
    expect(captureError(() => agentSessionService.getById(first.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(captureError(() => agentSessionService.getById(second.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(agentSessionService.getById(other.id)).toMatchObject({ id: other.id })
    expect(await dbh.db.select().from(agentTable)).toHaveLength(2)
    expect(await dbh.db.select().from(pinTable)).toHaveLength(0)
  })

  it('returns an empty result for an active agent with no sessions', async () => {
    expect(agentSessionService.deleteByAgentId('agent-session-test')).toEqual({ deletedIds: [] })
  })

  it('throws not found when deleting sessions for a missing agent', async () => {
    expect(captureError(() => agentSessionService.deleteByAgentId('missing-agent'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('throws not found when deleting sessions for a soft-deleted agent', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'soft-deleted-agent',
      type: 'claude-code',
      name: 'Soft Deleted Agent',
      instructions: 'Test instructions',
      model: null,
      orderKey: 'z0',
      deletedAt: 1
    })
    const workspace = await createWorkspace('soft-deleted-agent-workspace')
    await dbh.db.insert(agentSessionTable).values({
      id: 'soft-deleted-agent-session',
      agentId: 'soft-deleted-agent',
      name: 'Should remain',
      workspaceId: workspace.id,
      orderKey: 'a0'
    })

    expect(captureError(() => agentSessionService.deleteByAgentId('soft-deleted-agent'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })

    const [session] = await dbh.db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, 'soft-deleted-agent-session'))
    expect(session).toEqual({ id: 'soft-deleted-agent-session' })
  })

  it('deletes selected sessions by ids', async () => {
    const first = await createSession('First')
    const second = await createSession('Second')
    const third = await createSession('Third')
    await dbh.db.insert(pinTable).values({
      id: 'pin-second',
      entityType: 'session',
      entityId: second.id,
      orderKey: 'a0',
      createdAt: 1,
      updatedAt: 1
    })

    const result = agentSessionService.deleteByIds([first.id, second.id])

    expect(result).toEqual({ deletedIds: expect.arrayContaining([first.id, second.id]) })
    expect(captureError(() => agentSessionService.getById(first.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(captureError(() => agentSessionService.getById(second.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(agentSessionService.getById(third.id)).toMatchObject({ id: third.id })
    expect(await dbh.db.select().from(pinTable)).toHaveLength(0)
  })

  it('ignores missing ids when deleting selected sessions', async () => {
    const first = await createSession('First')
    const second = await createSession('Second')

    agentSessionService.deleteByIds([first.id])

    const result = agentSessionService.deleteByIds([first.id, second.id, 'missing-session'])

    expect(result).toEqual({ deletedIds: [second.id] })
    expect(captureError(() => agentSessionService.getById(first.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(captureError(() => agentSessionService.getById(second.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
  })

  it('deletes selected system workspace sessions and their workspace rows by ids', async () => {
    const systemSession = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Bulk system workspace',
      workspace: { type: 'system' }
    })
    const normalSession = await createSession('Normal session')
    agentSessionService.delete(systemSession.id)

    const result = agentSessionService.deleteByIds([systemSession.id], { permanent: true })

    expect(result).toEqual({ deletedIds: [systemSession.id] })
    expect(captureError(() => agentSessionService.getById(systemSession.id))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(agentSessionService.getById(normalSession.id)).toMatchObject({ id: normalSession.id })
    expect(await dbh.db.select().from(agentWorkspaceTable)).toHaveLength(1)
  })

  it('returns purged system workspace paths for post-commit cleanup', async () => {
    const systemSession = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'System workspace cleanup target',
      workspace: { type: 'system' }
    })
    const userSession = await createSession('User workspace retained')
    agentSessionService.deleteByIds([systemSession.id, userSession.id])

    const result = agentSessionService.deleteByIdsWithImpact([systemSession.id, userSession.id], {
      permanent: true
    })

    expect(result.deletedIds).toEqual(expect.arrayContaining([systemSession.id, userSession.id]))
    expect(result.purgedSystemWorkspacePaths).toEqual([systemSession.workspace.path])
  })

  it('permanently deletes only trashed sessions from a mixed batch', async () => {
    const trashed = await createSession('Trashed batch session')
    const active = await createSession('Active batch session')
    agentSessionService.delete(trashed.id)

    const result = agentSessionService.deleteByIds([trashed.id, active.id], { permanent: true })

    expect(result).toEqual({ deletedIds: [trashed.id] })
    expect(await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, trashed.id))).toEqual([])
    const [activeRow] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, active.id))
    expect(activeRow).toMatchObject({ id: active.id, deletedAt: null })
  })

  describe('beyond the SQLite bound-parameter limit', () => {
    const SESSION_COUNT = 33_000

    async function seedTaskSessions(): Promise<{ taskId: string; ids: string[] }> {
      const task = createTaskSchedule()
      const workspace = await createWorkspace('high-frequency-task')
      const ids = Array.from({ length: SESSION_COUNT }, (_, i) => `task-run-${i}`)
      dbh.db.transaction((tx) => {
        for (let i = 0; i < ids.length; i += 500) {
          tx.insert(agentSessionTable)
            .values(
              ids.slice(i, i + 500).map((id, offset) => ({
                id,
                agentId: 'agent-session-test',
                name: id,
                workspaceId: workspace.id,
                taskId: task.id,
                orderKey: `a${String(i + offset).padStart(6, '0')}`
              }))
            )
            .run()
        }
      })
      pinService.pin({ entityType: 'session', entityId: ids[SESSION_COUNT - 1] })
      return { taskId: task.id, ids }
    }

    it('trashes and then permanently deletes every session of a task', async () => {
      const { taskId, ids } = await seedTaskSessions()

      const trashed = dbh.db.transaction((tx) => agentSessionService.trashByIdsTx(tx, ids))

      expect(trashed.trashedIds).toHaveLength(SESSION_COUNT)
      const deletedAts = new Set(
        (await dbh.db.select({ deletedAt: agentSessionTable.deletedAt }).from(agentSessionTable)).map(
          (row) => row.deletedAt
        )
      )
      expect(deletedAts.size).toBe(1)
      expect([...deletedAts][0]).not.toBeNull()
      expect(await dbh.db.select().from(pinTable)).toEqual([])

      const purged = agentSessionService.deleteByIdsWithImpact(agentSessionService.listTaskSessionIds(taskId), {
        permanent: true
      })

      expect(purged.deletedIds).toHaveLength(SESSION_COUNT)
      expect(await dbh.db.select().from(agentSessionTable)).toEqual([])
    })

    it('resolves pre-deletion lookups for every session of a task', async () => {
      const { ids } = await seedTaskSessions()
      const systemSession = agentSessionService.create({
        agentId: 'agent-session-test',
        name: 'System workspace run',
        workspace: { type: 'system' }
      })
      const lookupIds = [...ids, systemSession.id]
      const lastTaskSessionId = ids[SESSION_COUNT - 1]
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: lastTaskSessionId,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native-last-run',
        status: 'active'
      })
      insertAgentSessionMessages(dbh.db, {
        id: crypto.randomUUID(),
        sessionId: lastTaskSessionId,
        parentId: seedSessionRoot(dbh.db, lastTaskSessionId),
        contextId: context.id,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Last run' }] }
      })

      expect(agentSessionService.listSystemWorkspaceSessions(lookupIds).map((row) => row.id)).toEqual([
        systemSession.id
      ])
      expect(agentSessionMessageService.listRuntimeResumeTokensBySession(lookupIds)).toEqual(
        new Map([[lastTaskSessionId, new Set(['native-last-run'])]])
      )
    })

    it('purges every expired trashed session of a task', async () => {
      const { ids } = await seedTaskSessions()
      dbh.db.transaction((tx) => agentSessionService.trashByIdsTx(tx, ids, { deletedAt: 100 }))

      const purgedIds = dbh.db.transaction((tx) => agentSessionService.purgeExpiredByIdsTx(tx, ids, 200))

      expect(purgedIds).toHaveLength(SESSION_COUNT)
      expect(await dbh.db.select().from(agentSessionTable)).toEqual([])
    })
  })

  it('deletes system workspace rows when deleting agent sessions', async () => {
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'Agent system workspace',
      workspace: { type: 'system' }
    })

    agentSessionService.deleteByAgentId('agent-session-test')

    const result = agentSessionService.deleteByAgentId('agent-session-test', { permanent: true })

    expect(result).toEqual({ deletedIds: [session.id] })
    expect(captureError(() => agentSessionService.getById(session.id))).toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(await dbh.db.select().from(agentWorkspaceTable)).toHaveLength(0)
  })

  it('reorders sessions with single and batch moves', async () => {
    const first = await createSession('First')
    const second = await createSession('Second')
    const third = await createSession('Third')

    agentSessionService.reorder(first.id, { position: 'first' })
    let list = agentSessionService.listByCursor({ scope: 'ordinary' })
    expect(list.items.map((item) => item.id)).toEqual([first.id, third.id, second.id])

    agentSessionService.reorderBatch([
      { id: second.id, anchor: { before: first.id } },
      { id: third.id, anchor: { position: 'last' } }
    ])
    list = agentSessionService.listByCursor({ scope: 'ordinary' })
    expect(list.items.map((item) => item.id)).toEqual([second.id, first.id, third.id])
  })

  it('paginates sessions with a cursor', async () => {
    const first = await createSession('First')
    const second = await createSession('Second')
    const third = await createSession('Third')

    const page1 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual([third.id, second.id])
    expect(page1.nextCursor).toBeTruthy()

    const page2 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 2, cursor: page1.nextCursor })
    expect(page2.items.map((item) => item.id)).toEqual([first.id])
    expect(page2.nextCursor).toBeUndefined()
  })

  it('filters exact ids across pinned and unpinned sections', async () => {
    const pinned = await createSession('Pinned')
    const unpinned = await createSession('Unpinned')
    await createSession('Other')
    await dbh.db.insert(pinTable).values({
      id: 'pin-exact-session',
      entityType: 'session',
      entityId: pinned.id,
      orderKey: 'a0',
      createdAt: 1,
      updatedAt: 1
    })

    const result = agentSessionService.listByCursor({ scope: 'ordinary', ids: [pinned.id, unpinned.id], limit: 2 })

    expect(result.items.map((session) => session.id)).toEqual([pinned.id, unpinned.id])
    expect(result.nextCursor).toBeUndefined()
  })

  it('returns pinned sessions first ordered by pin.orderKey, then unpinned by orderKey', async () => {
    // Pinned sessions float to the top ordered by pin.orderKey (user drag),
    // independent of their own orderKey; unpinned follow session.orderKey ASC.
    // s1/s2 are created first (largest orderKey → last under orderKey ASC) yet
    // pinning floats them ahead of the unpinned s3/s4, proving pin precedence.
    const s1 = await createSession('S1')
    const s2 = await createSession('S2')
    const s3 = await createSession('S3')
    const s4 = await createSession('S4')
    await dbh.db.insert(pinTable).values([
      { id: 'pin-a', entityType: 'session', entityId: s1.id, orderKey: 'a0', createdAt: 1, updatedAt: 1 },
      { id: 'pin-b', entityType: 'session', entityId: s2.id, orderKey: 'a1', createdAt: 1, updatedAt: 1 }
    ])

    const result = agentSessionService.listByCursor({ scope: 'ordinary' })
    // pinned by pin.orderKey → [s1, s2]; unpinned by orderKey ASC → [s4, s3].
    expect(result.items.map((item) => item.id)).toEqual([s1.id, s2.id, s4.id, s3.id])
    expect(result.nextCursor).toBeUndefined()
  })

  it('paginates the session pin section then unpinned section via cursor', async () => {
    const s1 = await createSession('S1')
    const s2 = await createSession('S2')
    const s3 = await createSession('S3')
    await dbh.db.insert(pinTable).values([
      { id: 'pin-a', entityType: 'session', entityId: s1.id, orderKey: 'a0', createdAt: 1, updatedAt: 1 },
      { id: 'pin-b', entityType: 'session', entityId: s2.id, orderKey: 'a1', createdAt: 1, updatedAt: 1 }
    ])

    // limit=1: page1 = first pinned, page2 = second pinned (spills to entity start),
    // page3 = the single unpinned session.
    const page1 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 1 })
    expect(page1.items.map((item) => item.id)).toEqual([s1.id])
    expect(page1.nextCursor).toBeDefined()

    const page2 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 1, cursor: page1.nextCursor })
    expect(page2.items.map((item) => item.id)).toEqual([s2.id])
    expect(page2.nextCursor).toBeDefined()

    const page3 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 1, cursor: page2.nextCursor })
    expect(page3.items.map((item) => item.id)).toEqual([s3.id])
    expect(page3.nextCursor).toBeUndefined()
  })

  it('does not skip pinned sessions with the same orderKey across pages', async () => {
    const workspace = await createWorkspace('duplicate-pin-order-key')
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'session-pinned-1',
        agentId: 'agent-session-test',
        name: 'Pinned 1',
        workspaceId: workspace.id,
        orderKey: 'a0'
      },
      {
        id: 'session-pinned-2',
        agentId: 'agent-session-test',
        name: 'Pinned 2',
        workspaceId: workspace.id,
        orderKey: 'a1'
      }
    ])
    await dbh.db.insert(pinTable).values([
      {
        id: 'pin-a',
        entityType: 'session',
        entityId: 'session-pinned-1',
        orderKey: 'a0',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'pin-b',
        entityType: 'session',
        entityId: 'session-pinned-2',
        orderKey: 'a0',
        createdAt: 1,
        updatedAt: 1
      }
    ])

    const page1 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 1 })
    const page2 = agentSessionService.listByCursor({ scope: 'ordinary', limit: 1, cursor: page1.nextCursor })

    expect(page1.items.map((session) => session.id)).toEqual(['session-pinned-1'])
    expect(page2.items.map((session) => session.id)).toEqual(['session-pinned-2'])
  })

  it('deletes sessions when the workspace row is deleted', async () => {
    const workspace = await createWorkspace('transient')
    const session = await createSession('Workspace delete', workspace.id)

    await dbh.db.delete(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, workspace.id))

    expect(captureError(() => agentSessionService.getById(session.id))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('treats a corrupt session that references a missing workspace as not found', async () => {
    dbh.sqlite.pragma('foreign_keys = OFF')
    try {
      await dbh.db.insert(agentSessionTable).values({
        id: 'corrupt-session',
        agentId: 'agent-session-test',
        name: 'Corrupt',
        workspaceId: 'missing-workspace',
        orderKey: 'a0'
      })
    } finally {
      dbh.sqlite.pragma('foreign_keys = ON')
    }

    expect(captureError(() => agentSessionService.getById('corrupt-session'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('deletes a backing system workspace row when deleting its session', async () => {
    const session = agentSessionService.create({
      agentId: 'agent-session-test',
      name: 'System delete',
      workspace: { type: 'system' }
    })

    agentSessionService.delete(session.id)
    agentSessionService.delete(session.id, { permanent: true })

    const rows = await dbh.db.select().from(agentWorkspaceTable)
    expect(rows).toHaveLength(0)
  })
})

describe('task session ownership migration', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0035_agent_session_task_ownership' })

  it('backfills sticky, metadata and legacy output links without changing ordinary sessions', () => {
    dbh.sqlite.exec(`
      INSERT INTO agent (id, type, name, instructions, order_key, created_at, updated_at)
      VALUES ('agent', 'claude-code', 'Agent', '', 'a0', 1, 1);
      INSERT INTO agent_workspace (id, name, path, order_key, created_at, updated_at)
      VALUES ('workspace', 'Workspace', '/task-migration', 'a0', 1, 1);
      INSERT INTO job_schedule (id, type, name, trigger, job_input_template, catch_up_policy, created_at, updated_at)
      VALUES ('task', 'agent.task', 'Task', '{}', '{}', '{}', 1, 1);
    `)
    for (const id of ['sticky', 'metadata', 'output', 'ordinary']) {
      dbh.sqlite
        .prepare(`INSERT INTO agent_session
        (id, name, agent_id, workspace_id, order_key, last_activity_at, created_at, updated_at, task_schedule_id)
        VALUES (?, ?, 'agent', 'workspace', ?, 1, 1, 1, ?)`)
        .run(id, id, id, id === 'sticky' ? 'task' : null)
    }
    for (const field of ['metadata', 'output']) {
      dbh.sqlite
        .prepare(`INSERT INTO job
        (id, type, status, queue, schedule_id, scheduled_at, input, created_at, updated_at, ${field})
        VALUES (?, 'agent.task', 'completed', 'agent', 'task', 1, '{}', 1, 1, ?)`)
        .run(field, JSON.stringify({ sessionId: field }))
    }
    dbh.sqlite.exec(`
      UPDATE agent_session SET owner_session_id = 'sticky' WHERE id = 'metadata';
      INSERT INTO agent_session_message (id, session_id, role, data, status, created_at, updated_at)
      VALUES ('message', 'sticky', 'user', '{"parts":[{"type":"text","text":"preserved"}]}', 'success', 1, 1);
    `)
    applyMigrations(dbh.db, resolveMigrationsPath())
    expect(
      dbh.sqlite.prepare('SELECT session_id, data FROM agent_session_message WHERE id = ?').get('message')
    ).toEqual({ session_id: 'sticky', data: '{}' })
    expect(
      dbh.sqlite.prepare('SELECT payload FROM agent_session_message_part WHERE message_id = ?').all('message')
    ).toEqual([{ payload: '{"type":"text","text":"preserved"}' }])
    expect(dbh.sqlite.prepare('SELECT owner_session_id FROM agent_session WHERE id = ?').get('metadata')).toEqual({
      owner_session_id: 'sticky'
    })
    expect(dbh.sqlite.prepare('SELECT task_id, is_task_reuse_target FROM agent_session ORDER BY id').all()).toEqual([
      { task_id: 'task', is_task_reuse_target: 0 },
      { task_id: null, is_task_reuse_target: 0 },
      { task_id: 'task', is_task_reuse_target: 0 },
      { task_id: 'task', is_task_reuse_target: 1 }
    ])
    expect(
      dbh.sqlite.prepare('SELECT DISTINCT created_at, updated_at, last_activity_at FROM agent_session').all()
    ).toEqual([{ created_at: 1, updated_at: 1, last_activity_at: 1 }])
    dbh.db.delete(jobTable).run()
    expect(agentSessionService.listTaskSessionIds('task').sort()).toEqual(['metadata', 'output', 'sticky'])
    expect(agentSessionService.listByCursor({ scope: 'ordinary' }).items.map((s) => s.id)).toEqual(['ordinary'])
    expect(agentSessionService.getByTaskScheduleId('task')?.id).toBe('sticky')
    dbh.db.transaction((tx) => agentTaskService.deleteScheduleTx(tx, 'task'))
    expect(agentSessionService.listTaskSessionIds('task')).toEqual([])
    expect(dbh.sqlite.prepare('SELECT count(*) AS count FROM agent_session').get()).toEqual({ count: 4 })
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
