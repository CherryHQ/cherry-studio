import { insertAgentSessionMessages, setupTestDatabase, seedSessionRoot } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessageHandlers } from '@data/api/handlers/agentSessionMessages'
import { agentSessionHandlers } from '@data/api/handlers/agentSessions'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { jobScheduleTable } from '@data/db/schemas/job'
import { pinTable } from '@data/db/schemas/pin'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import '@data/services/AgentTaskService'
import { listArchives } from '@data/services/archive'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { pinService } from '@data/services/PinService'
import { assertSessionAccess, ordinarySessionAccess } from '@main/ai/agentSession/paAccess'
import { ErrorCode } from '@shared/data/api/errors'

const { notify } = vi.hoisted(() => ({ notify: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notify }))

describe('ordinary session visibility', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    notify.mockClear()
  })

  function create(name: string, type: 'conversation' | 'background' = 'conversation') {
    return agentSessionService.create({ agentId: 'agent', name, workspace: { type: 'system' } }, type)
  }

  it('archives only conversations when a session type scope is supplied', () => {
    const first = create('first')
    const second = create('second')
    const backgrounds = [create('heartbeat', 'background'), create('sticky task', 'background')]

    const result = agentSessionService.deleteByAgentIdWithImpact('agent', {
      permanent: false,
      sessionTypes: ['conversation']
    })

    expect(result.deletedIds.sort()).toEqual([first.id, second.id].sort())
    for (const session of [first, second]) {
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
      ).toEqual(expect.any(Number))
    }
    for (const background of backgrounds) {
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, background.id)).get()?.deletedAt
      ).toBeNull()
    }
  })

  it.each([undefined, []] as const)('archives all session types with scope %j', (sessionTypes) => {
    const conversation = create('conversation')
    const background = create('heartbeat', 'background')

    const result = agentSessionService.deleteByAgentIdWithImpact('agent', { permanent: false, sessionTypes })

    expect(result.deletedIds.sort()).toEqual([conversation.id, background.id].sort())
    for (const session of [conversation, background]) {
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
      ).toEqual(expect.any(Number))
    }
  })

  it('filters active IDs by session type while retaining the unfiltered default', () => {
    const conversation = create('conversation')
    const background = create('heartbeat', 'background')
    const trashed = create('already archived')
    agentSessionService.delete(trashed.id)

    expect(agentSessionService.listActiveIdsByAgent('agent', { sessionTypes: ['conversation'] })).toEqual([
      conversation.id
    ])
    expect(agentSessionService.listActiveIdsByAgent('agent')).toEqual([conversation.id, background.id].sort())
    expect(agentSessionService.listActiveIdsByAgent('agent', { sessionTypes: [] })).toEqual(
      [conversation.id, background.id].sort()
    )
  })

  it('keeps permanent agent-session deletion unfiltered even when a session type scope is supplied', () => {
    const conversation = create('conversation')
    const background = create('heartbeat', 'background')

    const result = agentSessionService.deleteByAgentIdWithImpact('agent', {
      permanent: true,
      sessionTypes: ['conversation']
    })

    expect(result.deletedIds.sort()).toEqual([conversation.id, background.id].sort())
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
  })

  it('excludes background rows before DataApi pin pagination and latest selection, including orphaned sessions', async () => {
    const first = create('first')
    const second = create('second')
    const background = create('background', 'background')
    const unpinnedBackground = create('unpinned background', 'background')
    dbh.db
      .insert(pinTable)
      .values([
        { id: 'pin-background', entityType: 'session', entityId: background.id, orderKey: 'a0' },
        { id: 'pin-conversation', entityType: 'session', entityId: first.id, orderKey: 'a1' }
      ])
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ lastActivityAt: Date.now() + 60_000 })
      .where(eq(agentSessionTable.type, 'background'))
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ lastActivityAt: Date.now() + 1_000 })
      .where(eq(agentSessionTable.id, second.id))
      .run()

    const ids: string[] = []
    let cursor: string | undefined
    do {
      const response = await agentSessionHandlers['/agent-sessions'].GET({ query: { limit: '1', cursor } })
      const page = 'data' in response ? response.data : response
      expect(page.items).toHaveLength(1)
      ids.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(ids).toEqual([first.id, second.id])
    expect(agentSessionService.getLatestActive()?.id).toBe(second.id)
    expect(agentSessionService.listByCursor({ agentId: 'agent' }).items.map((row) => row.id)).toEqual(ids)

    dbh.db.update(agentSessionTable).set({ agentId: null }).run()
    expect(agentSessionService.getLatestActive({ agentId: 'unlinked' })?.id).toBe(second.id)
    expect(agentSessionService.getById(background.id).id).toBe(background.id)
    expect(agentSessionService.getById(unpinnedBackground.id).id).toBe(unpinnedBackground.id)
  })

  // AC10: catches a task-linked conversation, bound or not, missing from DataApi pagination, latest restore or reads.
  it('lists task-linked conversations in DataApi pagination, latest restore and reads like any other', async () => {
    const ordinary = create('ordinary')
    const sticky = create('sticky task')
    const perRun = create('per-run task')
    const legacy = create('legacy task')
    dbh.db
      .insert(jobScheduleTable)
      .values({
        id: 'task',
        type: 'agent.task',
        name: 'task',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      .run()
    dbh.db
      .insert(agentTaskConversationTable)
      .values(
        [sticky, perRun, legacy].map((session) => ({
          taskId: 'task',
          sessionId: session.id,
          isBound: session === sticky,
          hasDelivered: session !== sticky,
          createdAt: 1,
          updatedAt: 1
        }))
      )
      .run()
    for (const [session, offset] of [
      [sticky, 20_000],
      [perRun, 40_000],
      [legacy, 60_000]
    ] as const) {
      dbh.db
        .update(agentSessionTable)
        .set({ lastActivityAt: Date.now() + offset })
        .where(eq(agentSessionTable.id, session.id))
        .run()
    }
    dbh.db.insert(pinTable).values({ id: 'task-pin', entityType: 'session', entityId: perRun.id, orderKey: 'a0' }).run()
    const ids: string[] = []
    let cursor: string | undefined
    do {
      const response = await agentSessionHandlers['/agent-sessions'].GET({
        query: { agentId: 'agent', limit: '1', cursor }
      })
      const page = 'data' in response ? response.data : response
      for (const row of page.items) {
        expect(row.linkedSource).toBe(row.id === perRun.id || row.id === legacy.id ? 'scheduled' : undefined)
      }
      ids.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(ids[0]).toBe(perRun.id)
    expect(new Set(ids)).toEqual(new Set([ordinary.id, sticky.id, perRun.id, legacy.id]))
    expect(ids).toHaveLength(4)
    expect(agentSessionService.getLatestActive()?.id).toBe(legacy.id)
    expect(agentSessionService.getLatestActive({ agentId: 'agent' })?.id).toBe(legacy.id)
    for (const session of [ordinary, sticky, perRun, legacy]) {
      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId'].GET({ params: { sessionId: session.id } })
      ).resolves.toMatchObject({ id: session.id })
      expect(agentSessionService.listByCursor({ ids: [session.id] }).items.map((row) => row.id)).toEqual([session.id])
    }
    agentSessionService.delete(perRun.id)
    expect(agentSessionService.listByCursor({ inTrash: true }).items.map((row) => row.id)).toEqual([perRun.id])
  })

  // Catches a conversation vanishing from Work, which hides the scheduled source, once a task binds it.
  it('classifies a conversation as scheduled only while no task binds it', () => {
    const conversation = create('follow-up')
    dbh.db
      .insert(jobScheduleTable)
      .values(
        ['binding', 'reporting'].map((id) => ({
          id,
          type: 'agent.task',
          name: id,
          trigger: { kind: 'interval' as const, ms: 60_000 },
          jobInputTemplate: {},
          catchUpPolicy: { kind: 'skip-missed' as const }
        }))
      )
      .run()
    const source = () => agentSessionService.listByCursor({ ids: [conversation.id] }).items[0].linkedSource

    agentTaskConversationService.bindTx(dbh.db, 'binding', conversation.id)
    expect(source()).toBeUndefined()

    agentTaskConversationService.linkTx(dbh.db, 'binding', conversation.id)
    agentTaskConversationService.linkTx(dbh.db, 'reporting', conversation.id)
    expect(source()).toBeUndefined()

    agentTaskConversationService.unbindTaskTx(dbh.db, 'binding')
    expect(source()).toBe('scheduled')
  })

  it('keeps background sessions out of both active and trash conversation lists', () => {
    const active = create('needle active')
    const trashed = create('needle trash')
    const background = create('needle background', 'background')
    const trashedBackground = create('needle background trash', 'background')
    for (const session of [trashed, trashedBackground]) {
      dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()
    }

    expect(agentSessionService.listByCursor({}).items.map((row) => row.id)).toEqual([active.id])
    expect(agentSessionService.listByCursor({ inTrash: true }).items.map((row) => row.id)).toEqual([trashed.id])
    expect(agentSessionService.search({ q: 'needle', limit: 10 }).map((row) => row.id)).toEqual([active.id])
    expect(agentSessionService.listAddressableByCursor({}).items.map((row) => row.sessionId)).toEqual([active.id])
    expect(agentSessionService.getById(background.id).id).toBe(background.id)
  })

  it.each(['coordinator', 'worker'] as const)(
    'rejects a managed %s ID through ordinary session and history routes',
    async (purpose) => {
      const ordinary = create('ordinary')
      const managed = create('managed')
      dbh.db.update(agentSessionTable).set({ purpose }).where(eq(agentSessionTable.id, managed.id)).run()

      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId'].GET({ params: { sessionId: managed.id } })
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
      await expect(
        agentSessionMessageHandlers['/agent-sessions/:sessionId/messages'].GET({ params: { sessionId: managed.id } })
      ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
      await expect(
        agentSessionHandlers['/agent-sessions/:sessionId'].GET({ params: { sessionId: ordinary.id } })
      ).resolves.toMatchObject({ id: ordinary.id })
      expect(agentSessionService.getById(managed.id).id).toBe(managed.id)
    }
  )

  it('excludes managed work before pin pagination, latest selection, and exact-ID lists while preserving task bindings', () => {
    const ordinary = create('ordinary')
    const sticky = create('bound task')
    const worker = create('worker')
    const workerInTrash = create('worker trash')
    const ordinaryInTrash = create('ordinary trash')
    const now = Date.now()
    dbh.db
      .insert(jobScheduleTable)
      .values({
        id: 'task',
        type: 'agent.task',
        name: 'task',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      .run()
    dbh.db
      .insert(agentTaskConversationTable)
      .values({
        taskId: 'task',
        sessionId: sticky.id,
        isBound: true,
        hasDelivered: false,
        createdAt: now,
        updatedAt: now
      })
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ lastActivityAt: now + 1000 })
      .where(eq(agentSessionTable.id, sticky.id))
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ purpose: 'worker', lastActivityAt: now + 2000 })
      .where(eq(agentSessionTable.id, worker.id))
      .run()
    dbh.db
      .update(agentSessionTable)
      .set({ purpose: 'worker', deletedAt: now })
      .where(eq(agentSessionTable.id, workerInTrash.id))
      .run()
    agentSessionService.delete(ordinaryInTrash.id)
    dbh.db
      .insert(pinTable)
      .values({ id: 'worker-pin', entityType: 'session', entityId: worker.id, orderKey: 'a0' })
      .run()

    expect(pinService.listByEntityType('session')).toEqual([])
    expect(() => pinService.getById('worker-pin')).toThrow(expect.objectContaining({ code: ErrorCode.NOT_FOUND }))
    expect(() => pinService.pin({ entityType: 'session', entityId: worker.id })).toThrow(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
    const first = agentSessionService.listByCursor({
      agentId: 'agent',
      limit: 1,
      sortBy: 'lastActivityAt'
    })
    expect(first.items.map((row) => row.id)).toEqual([sticky.id])
    expect(
      agentSessionService
        .listByCursor({ limit: 1, sortBy: 'lastActivityAt', cursor: first.nextCursor })
        .items.map((row) => row.id)
    ).toEqual([ordinary.id])
    expect(agentSessionService.getLatestActive({ agentId: 'agent' })?.id).toBe(sticky.id)
    expect(agentSessionService.listByCursor({ ids: [ordinary.id, worker.id] }).items.map((row) => row.id)).toEqual([
      ordinary.id
    ])
    expect(agentSessionService.listByCursor({ inTrash: true }).items.map((row) => row.id)).toEqual([ordinaryInTrash.id])
    expect(listArchives({ domain: 'sessions', limit: 10 }).items.map((row) => row.entityId)).toEqual([
      ordinaryInTrash.id
    ])
  })

  it('filters managed titles and message text from both search paths and addressable sessions', () => {
    const ordinary = create('needle 项目')
    const worker = create('needle 项目')
    dbh.db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, worker.id)).run()
    for (const session of [ordinary, worker]) {
      insertAgentSessionMessages(dbh.db, {
        parentId: seedSessionRoot(dbh.db, session.id),
        id: crypto.randomUUID(),
        sessionId: session.id,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'needle 项目' }] },
        searchableText: 'needle 项目',
        status: 'success'
      })
    }
    expect(agentSessionService.search({ q: 'needle', limit: 10 }).map((row) => row.id)).toEqual([ordinary.id])
    expect(agentSessionService.listAddressableByCursor({}).items.map((row) => row.sessionId)).toEqual([ordinary.id])
    for (const q of ['needle', '项']) {
      expect(agentSessionMessageService.search({ q }).items.map((row) => row.sessionId)).toEqual([ordinary.id])
      expect(agentSessionMessageService.searchRanked({ q }).map((row) => row.sessionId)).toEqual([ordinary.id])
    }
  })

  it('admits only the fixed coordinator input or an accepted Main delivery addressed to the worker', () => {
    const binding = personalAssistantService.ensureGlobal()
    const ordinary = create('ordinary work')
    const worker = create('managed work')
    dbh.db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, worker.id)).run()

    expect(() => assertSessionAccess(binding.mainSessionId, { kind: 'coordinator-input' })).not.toThrow()
    expect(() => assertSessionAccess(ordinary.id, { kind: 'coordinator-input' })).toThrow()
    expect(() => assertSessionAccess(worker.id, ordinarySessionAccess)).toThrow()
    expect(() => assertSessionAccess(ordinary.id, ordinarySessionAccess)).not.toThrow()
    expect(() => assertSessionAccess(worker.id, { kind: 'work-card', workRef: worker.id })).toThrow()
    expect(() =>
      agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent',
        senderSessionId: ordinary.id,
        receiverSessionId: worker.id,
        content: 'unauthorized'
      })
    ).toThrow(expect.objectContaining({ code: 'TARGET_SESSION_NOT_FOUND' }))

    const deliveryId = crypto.randomUUID()
    const turnRef = crypto.randomUUID()
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, worker.id),
      id: deliveryId,
      sessionId: worker.id,
      role: 'user',
      data: { parts: [{ type: 'text', text: 'authorized work request' }] },
      status: 'success',
      delivery: {
        version: 1,
        sender: { agentId: binding.agentId, sessionId: binding.mainSessionId },
        receiver: { agentId: 'agent', sessionId: worker.id },
        replyPolicy: 'completion',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString()
      },
      deliveryStatus: 'accepted'
    })
    const access = { kind: 'authorized-delivery', deliveryId } as const
    expect(() => assertSessionAccess(worker.id, access)).not.toThrow()
    expect(() => assertSessionAccess(ordinary.id, access)).toThrow()
    expect(() => assertSessionAccess(worker.id, { ...access, deliveryId: crypto.randomUUID() })).toThrow()
    agentSessionMessageService.transitionSessionDelivery(worker.id, deliveryId, 'delivering', {
      expected: ['accepted'],
      turnRef
    })
    expect(() => assertSessionAccess(worker.id, access)).toThrow()
    expect(() => assertSessionAccess(worker.id, { ...access, turnRef })).not.toThrow()
    agentSessionMessageService.transitionSessionDelivery(worker.id, deliveryId, 'consumed', {
      expected: ['delivering']
    })
    expect(() => assertSessionAccess(worker.id, { ...access, turnRef })).toThrow()
  })

  it('does not reuse or remove a managed placeholder when opening an ordinary session', () => {
    const worker = create('')
    dbh.db.update(agentSessionTable).set({ purpose: 'worker' }).where(eq(agentSessionTable.id, worker.id)).run()
    const result = agentSessionService.reuseOrCreatePlaceholderWithImpact({
      agentId: 'agent',
      workspace: { type: 'system' }
    })
    expect(result.created).toBe(true)
    expect(result.session.id).not.toBe(worker.id)
    expect(agentSessionService.getById(worker.id).id).toBe(worker.id)
  })

  it('rejects a background ID at the conversation API while retaining internal execution access', async () => {
    const background = create('heartbeat', 'background')
    await expect(
      agentSessionHandlers['/agent-sessions/:sessionId'].GET({ params: { sessionId: background.id } })
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(agentSessionService.getById(background.id).id).toBe(background.id)
    expect(agentSessionService.getLatestActive()).toBeNull()
    const conversation = create('conversation')
    await expect(
      agentSessionHandlers['/agent-sessions/:sessionId'].GET({ params: { sessionId: conversation.id } })
    ).resolves.toMatchObject({ id: conversation.id })
  })

  it('rejects background IDs on session mutations and message routes while retaining internal access', async () => {
    const background = create('heartbeat', 'background')
    const expectNotFound = (call: Promise<unknown>) => expect(call).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    const sessionRoutes = agentSessionHandlers
    const messageRoutes = agentSessionMessageHandlers

    await expectNotFound(
      sessionRoutes['/agent-sessions/:sessionId'].PATCH({ params: { sessionId: background.id }, body: { name: 'x' } })
    )
    await expectNotFound(
      messageRoutes['/agent-sessions/:sessionId/messages'].GET({ params: { sessionId: background.id } })
    )
    await expectNotFound(
      messageRoutes['/agent-sessions/:sessionId/messages/:messageId'].DELETE({
        params: { sessionId: background.id, messageId: crypto.randomUUID() }
      })
    )
    // The runtime retains access: the row stays intact for internal reads.
    expect(agentSessionService.getById(background.id).name).toBe('heartbeat')
  })

  it('does not reuse or delete an empty background session as an interactive placeholder', () => {
    const background = create('', 'background')
    const placeholder = agentSessionService.reuseOrCreatePlaceholderWithImpact({
      agentId: 'agent',
      workspace: { type: 'system' }
    })
    expect(placeholder.created).toBe(true)
    expect(placeholder.session.id).not.toBe(background.id)
    expect(agentSessionService.getById(background.id).id).toBe(background.id)
    expect(agentSessionService.listByCursor({}).items.map((row) => row.id)).toEqual([placeholder.session.id])
  })

  it('excludes background metadata and message results from discovery, including short-term search', () => {
    const conversation = create('needle 项目')
    const background = create('needle 项目', 'background')
    for (const session of [conversation, background]) {
      insertAgentSessionMessages(dbh.db, {
        parentId: seedSessionRoot(dbh.db, session.id),
        id: crypto.randomUUID(),
        sessionId: session.id,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'needle 项目' }] },
        searchableText: 'needle 项目',
        status: 'success'
      })
    }
    expect(agentSessionService.search({ q: 'needle', limit: 10 }).map((row) => row.id)).toEqual([conversation.id])
    expect(agentSessionService.listAddressableByCursor({}).items.map((row) => row.sessionId)).toEqual([conversation.id])
    for (const q of ['needle', '项']) {
      expect(agentSessionMessageService.search({ q }).items.map((row) => row.sessionId)).toEqual([conversation.id])
      expect(agentSessionMessageService.searchRanked({ q }).map((row) => row.sessionId)).toEqual([conversation.id])
    }
  })

  it('does not invalidate conversation navigation when a background session is created or receives a message', () => {
    const background = create('background', 'background')
    agentSessionMessageService.saveMessage(
      {
        sessionId: background.id,
        message: {
          id: crypto.randomUUID(),
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'check' }] }
        }
      },
      { publishDataChange: true }
    )
    const effects = notify.mock.calls.flatMap(([effects]) => effects)
    expect(effects.some((effect) => effect.endpoint === '/agent-sessions/:sessionId/messages')).toBe(true)
    expect(effects.filter((effect) => ['/agent-sessions', '/agent-sessions/latest'].includes(effect.endpoint))).toEqual(
      []
    )
  })
})
