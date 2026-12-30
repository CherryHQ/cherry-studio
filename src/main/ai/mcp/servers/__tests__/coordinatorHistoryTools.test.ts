import path from 'node:path'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import type { TrustedTurn } from '@main/ai/agentSession/paAccess'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { createCoordinatorTools } from '../coordinatorTools'

describe('PA history on an interactive coordinator root', () => {
  const fixture = setupTestDatabase()
  const call = (origin: TrustedTurn, name: string, args: Record<string, unknown>) => {
    const tool = createCoordinatorTools().find((entry) => entry.name === name)
    if (!tool) throw new Error('Missing history tool ' + name)
    return tool.execute(origin, args, new AbortController().signal)
  }
  const original = vi.mocked(application.getPath).getMockImplementation()!
  beforeEach(() => {
    vi.mocked(application.getPath).mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? path.resolve('resources/builtin-agents') : original(key, file)
    )
  })
  afterEach(() => {
    vi.mocked(application.getPath).mockImplementation(original)
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
  })

  it('distinguishes invalid history argument combinations without revealing private sessions', async () => {
    const turn = seedCoordinatorTurn(fixture.db).next('history-combinations')
    const read = (session_id: string, args = {}) => call(turn, 'session_read', { session_id, ...args })
    const missing = '/private/unknown'
    for (const args of [{ tool_call_id: 'tool' }, { message_id: 'message', cursor: 'cursor' }]) {
      const result = await read(missing, args)
      expect(result.isError).toBe(true)
      expect(result.output).toContain('message_id')
      expect(result.output).not.toContain(missing)
      expect(await read(turn.sessionId, args)).toEqual(result)
    }
    const denied = await read(turn.sessionId)
    expect(denied.isError).toBe(true)
    expect(await read(missing)).toEqual(denied)
  })

  it('finds and reads an ordinary target before dispatch and does not reveal a private PA handoff', async () => {
    const host = seedCoordinatorTurn(fixture.db)
    const turn = host.next('ordinary', 'Find the database discussion')
    const worker = await dispatchWork(turn, { message: 'An independent task' })
    const { agentId } = sessions.getById(worker.sessionId)
    const target = sessions.create({
      agentId: agentId!,
      model: seedCoordinatorTargetModel(fixture.db),
      name: 'Review',
      workspace: { type: 'system' }
    })
    const note = messages.saveMessage({
      sessionId: target.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'SQLite design rationale' }] } }
    })
    const found = await call(turn, 'session_search', { query: 'SQLite' })
    expect(found.isError, found.output).toBeFalsy()
    expect(JSON.parse(found.output).sessions).toMatchObject([
      { session_id: target.id, matches: [{ message_id: note.id }] }
    ])
    const read = await call(turn, 'session_read', { session_id: target.id, message_id: note.id })
    expect(read.output).toContain('SQLite design rationale')
    expect(JSON.parse(read.output).sessionName).toBe('Review')
    const job = await dispatchWork(turn, {
      message: 'Private coordinated request',
      target_session_id: target.id
    })
    expect((await call(turn, 'session_read', { session_id: target.id, message_id: job.deliveryId })).isError).toBe(true)
    expect((await call(turn, 'session_read', { session_id: host.sessionId })).isError).toBe(true)
    expect((await call(turn, 'session_read', { session_id: target.id, work_id: worker.workRef })).isError).toBe(true)
    const page = await call(turn, 'session_read', { session_id: target.id })
    expect(JSON.parse(page.output).sessionName).toBe('Review')
    expect(page.output).not.toContain('Private coordinated request')
  })

  it('pins ordinary work history to its delivery and excludes follow-ups waiting for another turn', async () => {
    const host = seedCoordinatorTurn(fixture.db)
    const turn = host.next('branches', 'Use the selected branch')
    const worker = await dispatchWork(turn, { message: 'Other work' })
    const { agentId } = sessions.getById(worker.sessionId)
    const { id: sessionId } = sessions.create({
      agentId: agentId!,
      model: seedCoordinatorTargetModel(fixture.db),
      name: 'Branches',
      workspace: { type: 'system' }
    })
    const save = (text: string, stageFollowup?: true) =>
      messages.saveMessage({
        sessionId,
        stageFollowup,
        parentId: seedSessionRoot(fixture.db, sessionId),
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    const initial = save('Accepted branch')
    const job = await dispatchWork(turn, {
      message: 'Private coordinated request',
      target_session_id: sessionId
    })
    const other = save('Switched branch')
    fixture.db
      .update(agentSessionTable)
      .set({ activeNodeId: other.id })
      .where(eq(agentSessionTable.id, sessionId))
      .run()
    const staged = save('Unsent follow-up', true)
    const byWork = { session_id: sessionId, work_id: job.workRef }
    const page = await call(turn, 'session_read', byWork)
    expect.soft(page.output).toContain('Accepted branch')
    expect.soft(page.output).not.toContain('Switched branch')
    expect.soft(page.output).not.toContain('Private coordinated request')
    expect
      .soft((await call(turn, 'session_read', { ...byWork, message_id: initial.id })).output)
      .toContain('Accepted branch')
    expect.soft((await call(turn, 'session_read', { ...byWork, message_id: other.id })).isError).toBe(true)
    expect.soft((await call(turn, 'session_read', { session_id: sessionId, message_id: staged.id })).isError).toBe(true)
  })

  it('lets a project read its direct worker history but never a second project or stale caller', async () => {
    const host = seedCoordinatorTurn(fixture.db)
    const a = workspaces.findOrCreateByPath('/tmp/pa-lookup-a')
    const b = workspaces.findOrCreateByPath('/tmp/pa-lookup-b')
    pa.enableProject({ workspaceId: a.id })
    pa.enableProject({ workspaceId: b.id })
    const allowed = await dispatchWork(host.next('first', 'Private unrelated detail'), {
      message: 'SQLite tradeoffs',
      workspace_id: a.id
    })
    const other = await dispatchWork(host.next('second'), { message: 'SQLite elsewhere', workspace_id: b.id })
    const project = seedCoordinatorTurn(fixture.db, a.id)
    const record = (sessionId: string, inputId: string) => {
      publications.recordInputTx(fixture.db, sessionId, inputId)
    }
    const selected = project.next('review', 'Check the earlier design', record)
    const args = { session_id: allowed.sessionId, work_id: allowed.workRef }
    const history = await call(selected, 'session_read', args)
    expect(history.isError, history.output).toBeFalsy()
    expect(history.output).toContain('SQLite tradeoffs')
    expect(history.output).not.toContain('Private unrelated detail')
    const matches = await call(selected, 'session_search', { query: 'SQLite', session_id: allowed.sessionId })
    expect(matches.output).toContain(allowed.deliveryId)
    expect((await call(selected, 'session_read', { session_id: other.sessionId })).isError).toBe(true)
    expect((await call(selected, 'session_search', { query: 'SQLite' })).output).not.toContain('elsewhere')
    project.next('next', undefined, record)
    expect((await call(selected, 'session_read', args)).isError).toBe(true)
  })
})
