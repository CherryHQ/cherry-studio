import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  insertAgentSessionMessages,
  linkSessionMessageChain,
  seedSessionRoot,
  setupTestDatabase
} from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers as handlers } from '@data/api/handlers/personalAssistant'
import * as change from '@data/dataApiDataChange'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { ErrorCode } from '@shared/data/api/errors'

import { describeDispatchWork, dispatchWork, listWorkTargets } from '../coordinatorDispatch'
import { createManagedProject, readProjectBrief } from '../coordinatorProjects'
import { assertSessionAccess, readCoordinatorFacts } from '../paAccess'

describe('project scopes', () => {
  const dbh = setupTestDatabase({ wal: true })
  let root: string
  const getPath = vi.mocked(application.getPath)
  const original = getPath.getMockImplementation()!
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-projects-'))
    BaseService.resetInstances()
    const storage = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', storage)
    getPath.mockImplementation((key, file) => {
      if (key === 'feature.personal_assistant.project_workspaces') return path.join(root, 'projects')
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents')
      return original(key, file)
    })
  })
  afterEach(async () => {
    getPath.mockImplementation(original)
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    await rm(root, { recursive: true, force: true })
  })

  const create = (name = 'Team') => createManagedProject({ name, operationKey: randomUUID() })

  it('discovers an ordinary workspace and creates one coordinator only on approved admission', async () => {
    const origin = seedCoordinatorTurn(dbh.db).next('first', 'Prepare reports.')
    const workspace = workspaces.findOrCreateByPath(root)
    const tools = createCoordinatorTools()
    const signal = new AbortController().signal
    const result = await tools.find((t) => t.name === 'list_work')!.execute(origin, {}, signal)
    expect(JSON.parse(result.output).workspaces).toContainEqual(expect.objectContaining({ workspace_id: workspace.id }))
    const tool = tools.find((t) => t.name === 'coordinate_project')!
    const args = { title: 'Reports', workspace_id: workspace.id, acceptance: 'Include risks.' }
    const view = tool.describeApproval!(origin, args)
    expect(pa.listProjects()).toEqual([])
    const [first, replay] = await Promise.all([
      tool.execute(origin, args, signal, view.identity),
      tool.execute(origin, args, signal, view.identity)
    ])
    expect(first.isError, first.output).toBeFalsy()
    expect(replay.output).toBe(first.output)
    expect(pa.listProjects()).toMatchObject([{ workspaceId: workspace.id, binding: 'bound', revision: 1 }])
    const session = pa.getScopeBindingTx(dbh.db, workspace.id)!.mainSessionId
    expect(messages.listAcceptedSessionDeliveries(session)).toHaveLength(1)
  })

  it('creates settings only for a first instruction save and rejects stale overwrites', async () => {
    const { id: workspaceId } = workspaces.findOrCreateByPath(root)
    const save = (instructions: string, name?: string) =>
      handlers['/pa/projects/:workspaceId'].PUT({
        params: { workspaceId },
        body: { expectedRevision: 0, instructions, name }
      })
    await expect(save('  ', 'Unwanted')).rejects.toThrow()
    expect(pa.listProjects()).toEqual([])
    const first = await save('Keep citations.', 'Research')
    expect(first).toMatchObject({
      workspaceId,
      name: 'Research',
      revision: 1,
      binding: 'unbound',
      instructions: 'Keep citations.'
    })
    await expect(save('Changed.', 'Stale')).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(pa.listProjects()).toEqual([first])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
  })

  it('refreshes project order across windows for single and batched workspace moves without rewriting settings', () => {
    const a = create('A')
    const b = create('B')
    const notify = vi.spyOn(change, 'notifyDataApiDataChange')
    const expectOrder = (names: string[]) => {
      expect(pa.listProjects().map(({ name, revision }) => [name, revision])).toEqual(names.map((name) => [name, 1]))
      expect(notify).toHaveBeenCalledWith(
        expect.arrayContaining([{ endpoint: '/pa/scopes', kind: 'order', dimension: 'orderKey' }])
      )
      notify.mockClear()
    }
    workspaces.reorder(b.workspaceId, { before: a.workspaceId })
    expectOrder(['B', 'A'])
    workspaces.reorderBatch([{ id: a.workspaceId, anchor: { position: 'first' } }])
    expectOrder(['A', 'B'])
  })

  it('resolves distinct fixed project coordinators even when a project opens before the global scope', async () => {
    const a = create()
    const b = create()
    const ensure = (workspaceId: string) => handlers['/pa/scopes/ensure'].POST({ body: { workspaceId } })
    const [first, reopened] = await Promise.all([ensure(a.workspaceId), ensure(a.workspaceId)])
    expect(first).toEqual(reopened)
    expect(pa.resolveProject(b.workspaceId).binding).toBe('unbound')
    const ownA = pa.ensureProjectCoordinator(a.workspaceId)
    expect(first).toEqual(ownA)
    const global = pa.ensureGlobal()
    const ownB = pa.ensureProjectCoordinator(b.workspaceId)
    expect(new Set([ownA.agentId, ownB.agentId, global.agentId]).size).toBe(3)
    expect(new Set([ownA.mainSessionId, ownB.mainSessionId, global.mainSessionId]).size).toBe(3)
    for (const [scope, binding] of [
      [a, ownA],
      [b, ownB]
    ] as const) {
      const session = sessions.getById(binding.mainSessionId)
      expect(session).toMatchObject({ agentId: binding.agentId, workspace: { id: scope.workspaceId, type: 'user' } })
      expect(pa.getPurpose(session.id)).toBe('coordinator')
      expect(pa.getCoordinatorBinding(session.id)).toEqual({ ...binding, workspaceId: scope.workspaceId })
      expect(pa.resolveProject(scope.workspaceId)).toMatchObject({ binding: 'bound', revision: 1 })
    }
    expect(pa.ensureGlobal()).toEqual(global)
    expect(pa.getCoordinatorBinding(global.mainSessionId)).toEqual(global)
    expect(agentService.listAgents().agents).toEqual([])
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(3)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(3)
  })

  it('does not start a paused project or provision a replacement for a damaged binding', () => {
    const scope = create()
    const { workspaceId } = scope
    const paused = pa.updateProject(workspaceId, { expectedRevision: 1, state: 'paused' })
    expect(() => pa.ensureProjectCoordinator(workspaceId)).toThrow(
      expect.objectContaining({ code: ErrorCode.RESOURCE_LOCKED })
    )
    expect(pa.resolveProject(workspaceId).binding).toBe('unbound')
    const live = pa.updateProject(workspaceId, { expectedRevision: paused.revision, state: 'active' })
    const first = pa.ensureProjectCoordinator(workspaceId)
    const archived = pa.updateProject(workspaceId, { expectedRevision: live.revision, state: 'archived' })
    expect(archived.binding).toBe('bound')
    pa.updateProject(workspaceId, { expectedRevision: archived.revision, state: 'active' })
    expect(pa.ensureProjectCoordinator(workspaceId)).toEqual(first)
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, first.mainSessionId))
      .run()
    expect(pa.resolveProject(workspaceId).binding).toBe('needs_repair')
    expect(pa.getCoordinatorBinding(first.mainSessionId)).toBeUndefined()
    expect(() => pa.ensureProjectCoordinator(workspaceId)).toThrow(
      expect.objectContaining({ code: ErrorCode.CONFLICT })
    )
    expect(dbh.db.select().from(agentTable).all()).toHaveLength(1)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
  })

  it('rolls back the entire coordinator identity when its binding cannot be saved', () => {
    const { workspaceId } = create()
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER fail_binding BEFORE UPDATE OF main_session_id ON assistant_project BEGIN SELECT RAISE(ABORT, 'project binding failed'); END;"
    )
    try {
      expect(() => pa.ensureProjectCoordinator(workspaceId)).toThrow()
      expect(pa.resolveProject(workspaceId).binding).toBe('unbound')
      expect(dbh.db.select().from(agentTable).all()).toHaveLength(0)
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(0)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_binding')
    }
    expect(pa.ensureProjectCoordinator(workspaceId)).toBeDefined()
  })
  it('derives project titles from delivered instructions when earlier global work becomes project work', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const workdir = workspaces.findOrCreateByPath(root)
    const turn = host.next('before-enable', 'Write report. Private salary.')
    const first = await dispatchWork(turn, {
      title: 'Write report. Private salary.',
      message: 'Write report.',
      workspace_id: workdir.id
    })
    const delivered = messages.getSessionMessage(first.sessionId, first.deliveryId)
    expect(sessions.getById(first.sessionId).name).toBe('Write report.')
    expect(delivered.delivery?.receiverSnapshot?.sessionName).toBe('Write report.')
    const tool = createCoordinatorTools().find(({ name }) => name === 'dispatch_work')!
    const ref = listWorkTargets(turn).visible.workspaces.find(({ name }) => name === workdir.name)!.workspace_id
    const assigned = await tool.execute(
      turn,
      {
        title: 'Report with private salary',
        workspace_id: ref,
        message: 'Write report.'
      },
      new AbortController().signal
    )
    expect(assigned.isError).toBeFalsy()
    const third = await dispatchWork(turn, {
      title: 'Write',
      message: 'Write report.',
      workspace_id: workdir.id
    })
    expect(publications.work(third.workRef).title).toBe('Write')
    expect(publications.work(first.workRef).workspaceId).toBeUndefined()
    expect(publications.work(first.workRef).title).toContain('Private salary.')
    expect(pa.listProjects()).toEqual([])
    pa.enableProject({ workspaceId: workdir.id })
    const summary = readProjectBrief(turn, workdir.id)
    expect(summary.map((card) => card.title)).toEqual(['Write report.', 'Write report.', 'Write report.'])
    expect(publications.work(third.workRef, workdir.id).title).toBe('Write report.')
    expect(publications.work(first.workRef, workdir.id).title).toBe('Write report.')
    const next = host.next('next', 'Show my work.')
    publications.recordInputTx(dbh.db, next.sessionId, next.sourceRef, undefined, workdir.id)
    expect(JSON.stringify(listWorkTargets(next).visible)).not.toMatch(/private salary/i)
    expect(publications.work(first.workRef).title).toContain('Private salary.')
    expect(publications.work(first.workRef).workspaceId).toBe(workdir.id)
  })

  it('keeps the chosen project’s card title without copying it to the worker', async () => {
    const workspace = workspaces.findOrCreateByPath(root)
    pa.enableProject({ workspaceId: workspace.id })
    const origin = seedCoordinatorTurn(dbh.db).next('project-input', 'Prepare the latest status.')
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef, undefined, workspace.id)
    const input = { title: 'Weekly report', message: 'Summarize completed work and open risks.' }
    const work = await dispatchWork(origin, input)
    expect(publications.work(work.workRef, workspace.id).title).toBe(input.title)
    expect(readProjectBrief(origin, workspace.id).map((card) => card.title)).toEqual([input.title])
    expect(listWorkTargets(origin).visible.work).toMatchObject([{ title: input.title }])
    expect(sessions.getById(work.sessionId).name).toBe(input.message)
  })

  it('refreshes existing global cards when project membership changes', () => {
    const workspace = workspaces.findOrCreateByPath(root)
    const changed = vi.spyOn(change, 'notifyDataApiDataChange')
    pa.enableProject({ workspaceId: workspace.id })
    expect(changed).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ endpoint: '/pa/scopes' }),
        expect.objectContaining({ endpoint: '/pa/conversation' }),
        expect.objectContaining({ endpoint: '/pa/works' }),
        expect.objectContaining({ endpoint: '/pa/works/:id' })
      ])
    )
  })

  it('never opens a bound coordinator through the ordinary route after purpose corruption', () => {
    const { workspaceId } = create()
    const global = pa.ensureGlobal()
    const local = pa.ensureProjectCoordinator(workspaceId)
    for (const binding of [global, local]) {
      dbh.db
        .update(agentSessionTable)
        .set({ purpose: 'ordinary' })
        .where(eq(agentSessionTable.id, binding.mainSessionId))
        .run()
      expect(publications.destination(binding.mainSessionId)).toEqual({ kind: 'unavailable' })
      expect(() => assertSessionAccess(binding.mainSessionId, { kind: 'ordinary' })).toThrow()
      expect(pa.getCoordinatorBinding(binding.mainSessionId)).toBeUndefined()
    }
  })

  it('keeps a corrupted coordinator out of ordinary message and session change signals', () => {
    const binding = pa.ensureProjectCoordinator(create().workspaceId)
    const sessionId = binding.mainSessionId
    const input = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Private note' }] } }
    })
    dbh.db.update(agentSessionTable).set({ purpose: 'ordinary' }).where(eq(agentSessionTable.id, sessionId)).run()
    const notify = vi.spyOn(change, 'notifyDataApiDataChange')
    const sessionUpdate = vi.spyOn(sessions, 'notifySessionUpdated')
    messages.publishDeliveryChanges([messages.getSessionMessage(sessionId, input.id)])
    expect(JSON.stringify(notify.mock.calls)).not.toContain(input.id)
    expect(JSON.stringify(notify.mock.calls)).not.toContain(sessionId)
    expect(sessionUpdate).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ endpoint: '/pa/conversation' })])
    )
  })

  it('rejects both sides of a project and global session identity collision', () => {
    const { workspaceId } = create()
    pa.ensureGlobal()
    const local = pa.ensureProjectCoordinator(workspaceId)
    dbh.sqlite.prepare("UPDATE personal_assistant SET main_session_id=? WHERE scope='global'").run(local.mainSessionId)
    expect(() => pa.ensureGlobal()).toThrow()
    expect(pa.resolveProject(workspaceId).binding).toBe('needs_repair')
    expect(() => pa.ensureProjectCoordinator(workspaceId)).toThrow()
  })

  it('recovers only authorized direct work, without private input or lookalike project history', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const a = create()
    const b = create()
    const seed = async (workspaceId: string, key: string) => {
      const origin = host.next(key, 'Write the report. Confidential user note.')
      return dispatchWork(origin, { title: 'Report', message: 'Write the report.', workspace_id: workspaceId })
    }
    const original = await seed(a.workspaceId, 'first')
    const different = await seed(b.workspaceId, 'second')
    expect(pa.resolveProject(a.workspaceId).binding).toBe('unbound')
    expect(pa.resolveProject(b.workspaceId).binding).toBe('unbound')
    const aIdentity = pa.ensureProjectCoordinator(a.workspaceId)
    const origin = host.next('inspect', 'Summarize A.')
    const brief = readProjectBrief(origin, a.workspaceId)
    const list = createCoordinatorTools().find((tool) => tool.name === 'list_work')!
    const read = (work_id?: string) =>
      list.execute(origin, { workspace_id: a.workspaceId, work_id }, new AbortController().signal)
    const result = await read()
    expect(JSON.parse(result.output).work).toMatchObject([{ work_id: original.workRef, revision: 1 }])
    expect(result.output).not.toContain(different.workRef)
    expect((await read(different.workRef)).isError).toBe(true)
    expect(brief).toMatchObject([
      { workRef: original.workRef, revision: 1, title: 'Write the report.', status: 'accepted' }
    ])
    expect(JSON.stringify(brief)).not.toContain('Confidential')
    expect(JSON.stringify(brief)).not.toContain(different.workRef)
    expect(JSON.stringify(brief)).not.toContain(original.sessionId)
    expect(pa.resolveProject(b.workspaceId).binding).toBe('unbound')
    await expect(handlers['/pa/works'].GET({ query: { workspaceId: a.workspaceId } })).resolves.toEqual(brief)
    await expect(
      handlers['/pa/works/:id'].GET({ params: { id: different.workRef }, query: { workspaceId: a.workspaceId } })
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(pa.ensureProjectCoordinator(a.workspaceId)).toEqual(aIdentity)
    await expect(handlers['/pa/scopes/ensure'].POST({ body: { workspaceId: 'missing' } })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(() => readProjectBrief({ ...origin }, a.workspaceId)).toThrow()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, original.sessionId))
      .run()
    expect(readProjectBrief(origin, a.workspaceId)).toEqual([])
  })

  it('looks up current project rules by ID without binding it or changing the global input', async () => {
    const a = create('Reports')
    const b = create('Reports')
    const host = seedCoordinatorTurn(dbh.db)
    const turn = host.next('lookup', 'Check the saved rules.')
    publications.recordInputTx(dbh.db, turn.sessionId, turn.sourceRef)
    const list = createCoordinatorTools().find((tool) => tool.name === 'list_work')!
    const lookup = (id: string) => list.execute(turn, { workspace_id: id }, new AbortController().signal)
    const facts = readCoordinatorFacts(turn.sessionId, turn.sourceRef)
    pa.updateProject(b.workspaceId, { expectedRevision: b.revision, instructions: 'Require approval.' })
    const updated = pa.updateProject(a.workspaceId, { expectedRevision: a.revision, instructions: 'Record only.' })
    const result = await lookup(a.workspaceId)
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.output)).toMatchObject({
      project: { workspace_id: a.workspaceId, revision: updated.revision, instructions: 'Record only.' }
    })
    expect(result.output).not.toContain('Require approval.')
    expect(result.output).not.toContain(b.workspaceId)
    expect(JSON.parse((await lookup(b.workspaceId)).output).project.instructions).toBe('Require approval.')
    expect(listWorkTargets(turn).visible.project).toBeUndefined()
    expect(readCoordinatorFacts(turn.sessionId, turn.sourceRef)).toEqual(facts)
    expect(pa.resolveProject(a.workspaceId).binding).toBe('unbound')
    expect(host.kick).not.toHaveBeenCalled()
    pa.updateProject(a.workspaceId, { expectedRevision: updated.revision, state: 'paused' })
    expect((await lookup(a.workspaceId)).isError).toBe(true)
    expect((await lookup('not-a-project')).isError).toBe(true)
  })

  it('keeps an admitted project selection on the global turn and never silently substitutes a different workspace', async () => {
    const a = create('Reports')
    const b = create('Reports')
    const host = seedCoordinatorTurn(dbh.db)
    const turn = host.next('scoped', 'Prepare the report.')
    publications.recordInputTx(dbh.db, turn.sessionId, turn.sourceRef, undefined, a.workspaceId)
    const facts = readCoordinatorFacts(turn.sessionId, turn.sourceRef)
    const project = facts.find((f) => f.kind === 'project')
    const targets = listWorkTargets(turn)
    expect(targets.visible.workspaces).toHaveLength(1)
    expect(project).toMatchObject({ workspaceId: targets.visible.workspaces[0].workspace_id, revision: 1 })
    expect(targets.workspace(project!.workspaceId)).toBe(a.workspaceId)
    expect(JSON.stringify(facts)).not.toContain(b.workspaceId)
    await expect(dispatchWork(turn, { message: 'Prepare the report.', workspace_id: b.workspaceId })).rejects.toThrow()
    expect(() => readProjectBrief(turn, b.workspaceId)).toThrow()
    const list = createCoordinatorTools().find((tool) => tool.name === 'list_work')!
    const lookup = await list.execute(turn, { workspace_id: b.workspaceId }, new AbortController().signal)
    expect(lookup.isError).toBe(true)
    expect(lookup.output).not.toContain(b.workspaceId)
    const direct = await dispatchWork(turn, { message: 'Prepare the report.' })
    expect(sessions.getById(direct.sessionId).workspace.id).toBe(a.workspaceId)
    expect(pa.resolveProject(a.workspaceId).binding).toBe('unbound')
    const next = pa.updateProject(a.workspaceId, { expectedRevision: 1, instructions: 'Use the new evidence.' })
    expect(readCoordinatorFacts(turn.sessionId, turn.sourceRef)).toEqual(facts)
    expect(listWorkTargets(turn).visible.project?.instructions).toBe('Use the new evidence.')
    pa.updateProject(a.workspaceId, { expectedRevision: next.revision, state: 'paused' })
    await expect(dispatchWork(turn, { message: 'Review the report.' })).rejects.toThrow()
    expect(host.kick.mock.calls).toEqual([[direct.sessionId]])
  })

  it('rejects an ordinary session or a selected card from a different project without creating a delivery', async () => {
    const a = create()
    const b = create()
    const host = seedCoordinatorTurn(dbh.db)
    const first = await dispatchWork(host.next('original', 'First.'), {
      message: 'First.',
      workspace_id: b.workspaceId
    })
    const agentId = sessions.getById(first.sessionId).agentId!
    const ordinary = sessions.create({
      agentId,
      name: 'Related',
      workspace: { type: 'user', workspaceId: b.workspaceId }
    })
    const turn = host.next('restrict', 'Do more.')
    expect(() =>
      publications.recordInputTx(
        dbh.db,
        turn.sessionId,
        turn.sourceRef,
        { workRef: first.workRef, expectedRevision: 1 },
        a.workspaceId
      )
    ).toThrow()
    publications.recordInputTx(dbh.db, turn.sessionId, turn.sourceRef, undefined, a.workspaceId)
    const visible = listWorkTargets(turn).visible
    expect(visible.sessions).toEqual([])
    expect(visible.work).toEqual([])
    await expect(dispatchWork(turn, { message: 'Do more.', target_session_id: ordinary.id })).rejects.toThrow()
    await expect(
      dispatchWork(turn, { message: 'Do more.', workRef: first.workRef, expectedRevision: 1 })
    ).rejects.toThrow()
    expect(host.kick.mock.calls).toEqual([[first.sessionId]])
  })

  it('identifies project work in the global conversation and handles selected work without a project-level turn', async () => {
    const project = create('Reports')
    const host = seedCoordinatorTurn(dbh.db)
    const task = await dispatchWork(host.next('first', 'Write the report'), {
      message: 'Write the report',
      workspace_id: project.workspaceId
    })
    expect(publications.conversation().work).toMatchObject([
      { workRef: task.workRef, workspaceId: project.workspaceId }
    ])
    expect(publications.work(task.workRef).workspaceId).toBe(project.workspaceId)
    expect(pa.resolveProject(project.workspaceId).binding).toBe('unbound')
    const turn = host.next('edit', 'Shorten it.')
    publications.recordInputTx(dbh.db, turn.sessionId, turn.sourceRef, { workRef: task.workRef, expectedRevision: 1 })
    expect(publications.inputProjectTx(dbh.db, turn.sessionId, turn.sourceRef)?.workspaceId).toBe(project.workspaceId)
    expect(pa.resolveProject(project.workspaceId).binding).toBe('unbound')
  })

  it('does not prepare a worker approval addressed to a project coordinator', () => {
    const host = seedCoordinatorTurn(dbh.db)
    const target = pa.ensureProjectCoordinator(create().workspaceId)
    const origin = host.next('invalid-owner', 'Review the report.')
    expect(() =>
      describeDispatchWork(origin, { message: 'Review the report.', target_agent_id: target.agentId })
    ).toThrow()
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('enables one existing workspace across windows and keeps project decisions lazy', async () => {
    const folder = path.join(root, 'customer')
    await mkdir(folder)
    await writeFile(path.join(folder, 'report.md'), 'keep')
    const workspace = workspaces.findOrCreateByPath(folder)
    const body = { workspaceId: workspace.id }
    const open = () => handlers['/pa/projects'].POST({ body })
    const [a, b] = await Promise.all([open(), open()])
    expect(a).toEqual(b)
    expect(a).toMatchObject({
      name: 'customer',
      workspaceId: workspace.id,
      revision: 1,
      state: 'active',
      binding: 'unbound',
      managed: false
    })
    expect(await handlers['/pa/scopes'].GET({})).toEqual([a])
    const edit = (patch: {
      expectedRevision: number
      name?: string
      instructions?: string
      state?: 'active' | 'archived' | 'paused'
    }) => handlers['/pa/projects/:workspaceId'].PUT({ params: body, body: patch })
    const archived = await edit({
      expectedRevision: 1,
      name: '客户资料',
      instructions: 'Only use signed reports.',
      state: 'archived'
    })
    expect(archived).toMatchObject({
      name: '客户资料',
      instructions: 'Only use signed reports.',
      state: 'archived',
      revision: 2
    })
    await expect(open()).resolves.toEqual(archived)
    await expect(edit({ expectedRevision: 1, name: 'Stale' })).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(workspaces.getById(workspace.id).name).toBe('客户资料')
    await expect(edit({ expectedRevision: 2, state: 'active' })).resolves.toMatchObject({
      state: 'active',
      revision: 3
    })
    expect(await readFile(path.join(folder, 'report.md'), 'utf8')).toBe('keep')
    expect(dbh.db.select().from(agentTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
  })

  it('advances the project revision only for a real name change from Workspace settings', async () => {
    const { workspaceId } = createManagedProject({ name: 'Report', operationKey: randomUUID() })
    workspaces.update(workspaceId, { icon: 'lucide:rocket' })
    workspaces.update(workspaceId, { name: 'Report', icon: null })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Report', revision: 1 }])
    workspaces.update(workspaceId, { name: 'Latest', icon: 'lucide:rocket' })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Latest', revision: 2 }])
    pa.updateProject(workspaceId, { name: 'Revised', expectedRevision: 2 })
    expect(workspaces.getById(workspaceId)).toMatchObject({ name: 'Revised', icon: 'lucide:rocket' })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Revised', revision: 3 }])
  })

  it('replays a named creation by operation key after renaming and permits another project with the same name', async () => {
    const operationKey = randomUUID()
    const request = { name: 'A/../../Reports', operationKey }
    const created = createManagedProject(request)
    const original = workspaces.getById(created.workspaceId)
    expect(path.dirname(original.path)).toBe(path.join(root, 'projects'))
    expect(path.basename(original.path)).not.toContain('Reports')
    await writeFile(path.join(original.path, 'report.md'), 'keep')
    const updated = pa.updateProject(created.workspaceId, { name: 'Reports', expectedRevision: 1, state: 'paused' })
    expect(createManagedProject(request)).toEqual(updated)
    expect(() => createManagedProject({ ...request, name: 'Other' })).toThrow(
      expect.objectContaining({ code: ErrorCode.CONFLICT })
    )
    const other = createManagedProject({ name: 'Reports', operationKey: randomUUID() })
    expect(other.workspaceId).not.toBe(created.workspaceId)
    expect(await readdir(path.join(root, 'projects'))).toHaveLength(2)
    expect(await readFile(path.join(original.path, 'report.md'), 'utf8')).toBe('keep')
    expect(await handlers['/pa/scopes'].GET({})).toHaveLength(2)
    expect(Object.keys(other).sort()).toEqual([
      'binding',
      'instructions',
      'managed',
      'name',
      'revision',
      'state',
      'workspaceId'
    ])
  })

  it('rejects a transient directory and refuses to accept paths or identities as project configuration', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'temporary', name: 'Temporary', path: root, type: 'system', orderKey: 'a1' })
      .run()
    await expect(handlers['/pa/projects'].POST({ body: { workspaceId: 'temporary' } })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    for (const body of [
      { name: 'Missing key' },
      { workspaceId: 'temporary', agentId: 'untrusted' },
      { name: 'Fake', operationKey: randomUUID(), path: root }
    ]) {
      await expect(handlers['/pa/projects'].POST({ body: body as never })).rejects.toThrow()
    }
    expect(await handlers['/pa/scopes'].GET({})).toEqual([])
    expect(await readdir(root)).toEqual([])
  })

  it('rolls back the workspace and removes only the reserved empty directory on a failed insert', async () => {
    const request = { name: 'Retry', operationKey: randomUUID() }
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER fail_project BEFORE INSERT ON assistant_project BEGIN SELECT RAISE(ABORT, 'project write failed'); END;"
    )
    try {
      expect(() => createManagedProject(request)).toThrow()
      expect(workspaces.list()).toEqual([])
      expect(await readdir(path.join(root, 'projects'))).toEqual([])
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_project')
    }
    expect(createManagedProject(request)).toMatchObject({ managed: true, revision: 1 })
  })
})

describe('migration of previously registered workspaces', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0070_pa_projects' })
  it('leaves populated workspaces ordinary until enabled and does not adopt their sessions', () => {
    dbh.sqlite.exec(`
     INSERT INTO agent_workspace (id,name,type,path,order_key,created_at,updated_at) VALUES('legacy','Old','user','/old','a0',1,1);
     INSERT INTO agent_session(id,workspace_id,name,order_key,last_activity_at,created_at,updated_at) VALUES ('kept','legacy','Ordinary','a0',1,1,1)
    `)
    insertAgentSessionMessages(dbh.db, {
      id: 'legacy-entry',
      sessionId: 'kept',
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Retain this' }] }
    })
    dbh.sqlite
      .prepare(
        "INSERT INTO assistant_publication (id,session_id,source_id,kind,intent,text,created_at) VALUES('old-publication','kept','legacy-entry','input','input','Retain this',1)"
      )
      .run()
    applyMigrations(dbh.db, path.resolve('migrations/sqlite-drizzle'))
    expect(
      dbh.sqlite
        .prepare(`SELECT m.data ->> '$.paInput.id' AS id, m.data ->> '$.paInput.project' AS project,
             p.payload ->> '$.text' AS text FROM agent_session_message m
        JOIN agent_session_message_part p ON p.message_id=m.id WHERE m.id=?`)
        .get('legacy-entry')
    ).toEqual({ id: 'old-publication', text: 'Retain this', project: null })
    expect(pa.listProjects()).toEqual([])
    expect(pa.enableProject({ workspaceId: 'legacy' })).toMatchObject({
      name: 'Old',
      state: 'active',
      revision: 1,
      binding: 'unbound'
    })
    expect(pa.getPurpose('kept')).toBe('ordinary')
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(() =>
      dbh.sqlite.exec("UPDATE assistant_project SET main_session_id='kept' WHERE workspace_id='legacy'")
    ).toThrow()
    expect(() => dbh.sqlite.exec("DELETE FROM agent_workspace WHERE id='legacy'")).toThrow()
    expect(pa.resolveProject('legacy').binding).toBe('unbound')
    expect(pa.getPurpose('kept')).toBe('ordinary')
  })
})

describe('migration to session-backed assistant history', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0075_pa_retain_history' })

  it('preserves work selection, one correction and public history without changing the active branch', () => {
    const { mainSessionId: sessionId, agentId } = pa.ensureGlobal()
    const root = seedSessionRoot(dbh.db, sessionId)
    const workspaceId = workspaces.findOrCreateByPath('/tmp/prior-project').id
    pa.enableProject({ workspaceId })
    const project = JSON.stringify({ workspaceId, revision: 1 })
    insertAgentSessionMessages(dbh.db, [
      {
        id: 'source',
        sessionId,
        role: 'user',
        status: 'success',
        createdAt: 10,
        data: { parts: [{ type: 'text', text: 'Revise the report' }] }
      },
      {
        id: 'reply',
        sessionId,
        role: 'assistant',
        status: 'success',
        createdAt: 11,
        data: { parts: [{ type: 'text', text: 'Private notes' }] }
      },
      {
        id: 'unanswered',
        sessionId,
        role: 'user',
        status: 'success',
        createdAt: 50,
        data: { parts: [{ type: 'text', text: 'One more thing' }] }
      }
    ])
    linkSessionMessageChain(dbh.db, sessionId, ['source', 'reply', 'unanswered'])
    const insert = dbh.sqlite.prepare(`INSERT INTO assistant_publication
      (session_id, id, source_id, kind, intent, text, created_at, project, work_ref, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    insert.run(sessionId, 'input', 'source', 'input', 'input', 'Revise the report', 10, project, 'work', 3)
    insert.run(sessionId, 'progress', 'source', 'progress', 'progress', 'Reviewing', 20, null, null, null)
    insert.run(sessionId, 'answer', 'source', 'answer', 'answer', 'Complete', 30, null, 'work', 4)
    // An old work result may still have a file reference after its work card is no longer accessible.
    const file = dbh.db
      .insert(fileEntryTable)
      .values({ origin: 'internal', name: 'old result', ext: 'txt', size: 1 })
      .returning()
      .get()
    dbh.db
      .insert(agentSessionMessageFileRefTable)
      .values({ fileEntryId: file.id, sourceId: 'source', role: 'attachment' })
      .run()
    dbh.sqlite.prepare("UPDATE assistant_publication SET files = json_array(?) WHERE id = 'answer'").run(file.id)
    insert.run(sessionId, 'notice', 'source', 'notice', 'schedule:run', 'Meeting at 10', 40, project, null, null)
    insert.run(sessionId, 'follow-up', 'unanswered', 'input', 'input', 'One more thing', 50, null, null, null)
    insert.run(sessionId, 'retry', 'unanswered', 'correction', 'correction', '', 60, null, null, null)
    const task = schedules.create({
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id: 'run',
        taskId: task.id,
        agentId,
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: 40,
        planRevision: 1,
        report: 'relayed',
        reportSessionId: sessionId,
        localPublicationId: 'notice',
        requestedDelivery: { kind: 'reminder', text: 'Meeting at 10', attachments: [] }
      })
      .run()

    applyMigrations(dbh.db, path.resolve('migrations/sqlite-drizzle'))
    expect(publications.conversation().entries).toMatchObject([
      { id: 'input', kind: 'input', text: 'Revise the report', workspaceId, workRef: 'work', revision: 3 },
      { id: 'progress', kind: 'progress', text: 'Reviewing' },
      { id: 'answer', kind: 'answer', text: 'Complete', workRef: 'work', revision: 4, attachments: [] },
      { id: 'notice', kind: 'notice', text: 'Meeting at 10', workspaceId, createdAt: 40 },
      { id: 'follow-up', kind: 'input', text: 'One more thing', state: 'retry' }
    ])
    const publicData = messages.getSessionMessage(sessionId, 'source').data
    expect(publicData).not.toHaveProperty('paInput')
    expect(publicData).not.toHaveProperty('paHistorical')
    expect(messages.getSessionMessage(sessionId, 'unanswered').data).not.toHaveProperty('paCorrected')
    expect(publications.selectionTx(dbh.db, sessionId, 'source')).toEqual({ workRef: 'work', expectedRevision: 3 })
    expect(publications.claimMissingTx(dbh.db, sessionId, 'unanswered')).toBe(false)
    expect(dbh.db.select().from(agentTaskRunTable).get()?.requestedDelivery).toMatchObject({
      kind: 'reminder',
      text: 'Meeting at 10',
      publication: { sourceId: 'source', workspaceId, at: 40 }
    })
    expect(
      dbh.sqlite
        .prepare('SELECT count(*) FROM agent_session_message WHERE session_id=? AND parent_id=?')
        .pluck()
        .get(sessionId, root)
    ).toBe(1)
    expect(
      dbh.sqlite.prepare("SELECT count(*) FROM sqlite_master WHERE name='assistant_publication'").pluck().get()
    ).toBe(0)
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()?.activeNodeId).toBe(
      'unanswered'
    )
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
