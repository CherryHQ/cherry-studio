import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text as readStreamText } from 'node:stream/consumers'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { createTestFileServer } from '@test-helpers/mcp/assistantFiles'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { mcpServerService } from '@data/services/McpServerService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { type CoordinatorAdmission, coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { persistToolOutputText } from '@main/ai/contextBuild/toolOutputStore'
import {
  liveCoordinatedAttachments,
  readLiveCoordinatorMaterial,
  readPaPlanSourceTx,
  readPaWorkspaceFileTx
} from '@main/ai/messages/coordinatorAttachments'
import { runWithCoordinatorToolScope } from '@main/ai/runtime/piDurable/durableCoordinatorToolScope'
import { buildPiMcpToolName } from '@main/ai/runtime/piDurable/piMcpExtension'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AiStreamManager, MainDispatchRequest, StreamListener } from '@main/ai/streamManager'
import { createPiInteractionPorts, type PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { WindowType } from '@main/core/window/types'
import { aiHandlers } from '@main/ipc/handlers/ai'
import { fileHandlers } from '@main/ipc/handlers/file'
import { IpcRouter } from '@main/ipc/IpcRouter'
import { FileManager, openPersonalAssistantWorkspaceFile } from '@main/services/file'
import { buildAgentSessionTopicId, extractAgentSessionId } from '@shared/ai/agentSessionTopic'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { aiRequestSchemas } from '@shared/ipc/schemas/ai'
import { fileRequestSchemas } from '@shared/ipc/schemas/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

vi.mock('@main/ai/messages/attachmentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker('./src/main/ai/messages/attachmentWorker.ts', {
        ...options,
        execArgv: ['--require', 'tsx/cjs'],
        env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.node.json' }
      })
  }
})

const router = new IpcRouter(aiRequestSchemas, aiHandlers)
const fileRouter = new IpcRouter(fileRequestSchemas, fileHandlers)
const window = { senderId: 'pa-window' }
const text = [{ type: 'text', text: 'Continue this report' }]

describe('Personal Assistant command and approval boundaries', () => {
  const dbh = setupTestDatabase()
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() })
  const invalidate = vi.fn()
  const otherWindow = { senderId: 'other-window' }
  const otherWebContents = { isDestroyed: () => false, send: vi.fn() }
  let files: FileManager
  let binding: ReturnType<typeof personalAssistantService.ensureGlobal>
  let directory: string
  let runtime: AgentSessionRuntimeService
  let currentTurn: 'interactive' | 'headless'
  let liveReply: string

  beforeEach(async () => {
    BaseService.resetInstances()
    directory = await mkdtemp(join(tmpdir(), 'pa-entry-'))
    const locations = {
      'app.userdata': join(directory, 'managed'),
      'app.database.file': dbh.sqlite.name,
      'feature.personal_assistant.project_workspaces': join(directory, 'projects'),
      'feature.files.data': join(directory, 'managed', 'files'),
      'feature.files.tempcopy.temp': join(directory, 'staging', 'files-tempcopy'),
      'app.temp': join(directory, 'staging')
    } as const
    const defaultPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      const root = locations[key as keyof typeof locations]
      return root ? (file ? join(root, file) : root) : defaultPath(key, file)
    })
    await mkdir(locations['feature.files.data'], { recursive: true })
    await mkdir(locations['feature.files.tempcopy.temp'], { recursive: true })
    files = new FileManager()
    MockApplicationUtils.setService('FileManager', files)
    MockApplicationUtils.setService('WindowManager', {
      getWindow: (senderId: string) => {
        if (senderId === window.senderId) return { webContents }
        if (senderId === otherWindow.senderId) return { webContents: otherWebContents }
        return undefined
      },
      getWindowType: () => WindowType.SubWindow
    })
    MockApplicationUtils.setService('IpcApiService', { broadcastToType: invalidate })
    MockApplicationUtils.setService('AiStreamManager', { resolveToolApproval: vi.fn() })
    binding = personalAssistantService.ensureGlobal()
    runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    currentTurn = 'interactive'
    liveReply = 'coordinator-live-reply'
    vi.spyOn(runtime, 'getInteractionState').mockImplementation((sessionId, contextId) =>
      sessionId === binding.mainSessionId && contextId === 'context'
        ? { currentTurn, userResponse: currentTurn === 'interactive' ? 'stream' : 'unavailable' }
        : { currentTurn: 'none', userResponse: 'unavailable' }
    )
    vi.spyOn(runtime, 'getLiveAssistantMessageId').mockImplementation((sessionId) =>
      sessionId === binding.mainSessionId ? liveReply : undefined
    )
    invalidate.mockClear()
    webContents.send.mockClear()
  })

  afterEach(async () => {
    toolApprovalRegistry.clear()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
    await rm(directory, { recursive: true, force: true })
  })

  it('only lets an app window restore the verified coordinator and rejects caller-supplied session IDs', async () => {
    MockApplicationUtils.setService('AgentLifecycleService', new AgentLifecycleService())
    MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, binding.mainSessionId))
      .run()
    const route = 'ai.personal_assistant.restore_session'
    await expect(router.dispatch(route, {}, { senderId: null })).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
    await expect(router.dispatch(route, { sessionId: binding.mainSessionId }, window)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    await expect(router.dispatch(route, {}, window)).resolves.toEqual(binding)
    expect(personalAssistantService.getGlobalBinding()).toEqual(binding)
  })

  it('allocates one managed project only from a trusted window and a stable create request', async () => {
    MockApplicationUtils.setService('AgentWorkspaceStorageService', new AgentWorkspaceStorageService())
    const create = (body: unknown, sender: { senderId: string | null } = window) =>
      router.dispatch('ai.personal_assistant.projects.create', body, sender)
    const request = { name: 'Reports', operationKey: crypto.randomUUID() }
    await expect(create(request, { senderId: null })).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
    await expect(create({ ...request, path: directory })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(create({ name: 'Report' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(create({ ...request, operationKey: 'unsafe' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(personalAssistantService.listProjects()).toHaveLength(0)
    const [a, b] = await Promise.all([create(request), create(request, otherWindow)])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ name: 'Reports', managed: true, binding: 'unbound', state: 'active' })
    expect(personalAssistantService.listProjects()).toEqual([a])
  })

  it('parses only explicit PA user input and projects the admission response before IPC', async () => {
    const secret = 'private assistant draft'
    const submit = vi.spyOn(coordinatorService, 'submit').mockResolvedValue({
      mode: 'injected',
      reservedMessages: [{ id: 'hidden-row', role: 'assistant', parts: [{ type: 'text', text: secret }] }]
    })
    const input = { userMessageParts: text, reasoningEffort: 'high', workRef: 'approved-work', expectedRevision: 3 }
    const send = (value: unknown) => router.dispatch('ai.personal_assistant.submit', value, window)

    await expect(send({ ...input, topicId: buildAgentSessionTopicId(binding.mainSessionId) })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    await expect(send({ ...input, reasoningEffort: 'invalid' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(send({ ...input, expectedRevision: undefined })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(send({ userMessageParts: [{ type: 'dynamic-tool', input: {} }] })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    await expect(router.dispatch('ai.personal_assistant.submit', input, { senderId: null })).rejects.toMatchObject({
      code: 'FORBIDDEN_SENDER'
    })
    expect(submit).not.toHaveBeenCalled()

    const result = await send(input)
    expect(result).toEqual({ mode: 'accepted' })
    const [submitted, listener, interactionWindowId] = submit.mock.calls[0]
    expect(submitted).toEqual(input)
    expect(interactionWindowId).toBe(window.senderId)
    listener.onChunk({ type: 'text-delta', id: 'hidden-row', delta: secret })
    expect(webContents.send).not.toHaveBeenCalled()
  })

  it('admits an explicit next-turn submission on the same coordinator and preserves its work reference', async () => {
    const dispatch = vi.fn<AiStreamManager['dispatch']>().mockResolvedValue({ mode: 'injected', activeExecutions: [] })
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    const submit = (value: unknown) => router.dispatch('ai.personal_assistant.submit', value, window)
    const input = { userMessageParts: text, workRef: 'approved-work', expectedRevision: 3 }

    await expect(submit({ ...input, followUp: 'later' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(dispatch).not.toHaveBeenCalled()

    await expect(submit({ ...input, followUp: true })).resolves.toEqual({ mode: 'accepted' })
    await expect(
      router.dispatch('ai.personal_assistant.submit', { ...input, followUp: true }, { senderId: null })
    ).rejects.toMatchObject({ code: 'FORBIDDEN_SENDER' })
    await expect(submit(input)).resolves.toEqual({ mode: 'accepted' })
    expect(dispatch.mock.calls.map(([, request]) => request)).toEqual([
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: buildAgentSessionTopicId(binding.mainSessionId),
        followUp: true,
        userMessageParts: text,
        interactionWindowId: window.senderId
      }),
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: buildAgentSessionTopicId(binding.mainSessionId),
        followUp: undefined,
        userMessageParts: text,
        interactionWindowId: window.senderId
      })
    ])
    expect(dispatch.mock.calls[0][2]).toMatchObject({
      recover: false,
      selection: { workRef: 'approved-work', expectedRevision: 3 }
    })
  })

  async function project(name: string) {
    const path = join(directory, name)
    await mkdir(path)
    const workspaceId = agentWorkspaceService.findOrCreateByPath(path).id
    personalAssistantService.enableProject({ workspaceId })
    return workspaceId
  }

  it.each(['ai.agent.session.commands', 'ai.agent.session.refresh_context_usage'])(
    'limits %s to ordinary sessions or the active coordinator in the requested scope',
    async (route) => {
      const workspaceId = await project('Reports')
      const { mainSessionId } = personalAssistantService.ensureProjectCoordinator(workspaceId)
      const coordinator = { coordinatorWorkspaceId: workspaceId }
      dbh.db
        .insert(agentSessionTable)
        .values([
          { id: 'ordinary', name: 'Conversation', workspaceId, orderKey: 'a1' },
          { id: 'worker', name: 'Private', purpose: 'worker', workspaceId, orderKey: 'a2' }
        ])
        .run()
      const refresh =
        route === 'ai.agent.session.commands'
          ? vi.spyOn(runtime, 'refreshSessionCommands').mockResolvedValue([])
          : vi.spyOn(runtime, 'refreshContextUsageOnDemand').mockReturnValue(undefined)
      const request = (sessionId: string, scope?: object, sender: { senderId: string | null } = window) =>
        router.dispatch(
          route,
          {
            sessionId,
            ...(scope && { coordinator: scope }),
            ...(route === 'ai.agent.session.commands' && { refresh: true })
          },
          sender
        )
      await expect(request('ordinary')).resolves.toBeUndefined()
      await expect(request(binding.mainSessionId, {})).resolves.toBeUndefined()
      await expect(request(mainSessionId, coordinator)).resolves.toBeUndefined()
      await expect(request(mainSessionId, coordinator, { senderId: null })).rejects.toMatchObject({
        code: 'FORBIDDEN_SENDER'
      })
      await expect(request(binding.mainSessionId)).rejects.toThrow()
      await expect(request(mainSessionId, {})).rejects.toThrow()
      await expect(request(binding.mainSessionId, coordinator)).rejects.toThrow()
      await expect(request('worker', coordinator)).rejects.toThrow()
      await expect(request('worker')).rejects.toThrow()
      personalAssistantService.updateProject(workspaceId, { expectedRevision: 1, state: 'paused' })
      await expect(request(mainSessionId, coordinator)).rejects.toThrow()
      expect(refresh.mock.calls).toEqual([['ordinary'], [binding.mainSessionId], [mainSessionId]])
    }
  )

  it('rejects goal and clear invocations without swallowing discussion or skill inputs', async () => {
    const coordinatorWorkspaceId = await project('Reports')
    personalAssistantService.ensureProjectCoordinator(coordinatorWorkspaceId)
    const dispatch = vi.fn<AiStreamManager['dispatch']>().mockResolvedValue({ mode: 'injected', activeExecutions: [] })
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    const run = vi.spyOn(runtime, 'runSlashCommand').mockResolvedValue({ accepted: true })
    for (const scope of [{}, { coordinatorWorkspaceId }]) {
      const send = (value: string) =>
        router.dispatch(
          'ai.personal_assistant.submit',
          {
            ...scope,
            userMessageParts: [{ type: 'text', text: value }]
          },
          window
        )
      for (const command of ['/clear', '  /clear now', '/goal', '/goal pause', '/goal\nfinish this']) {
        await expect(send(command)).resolves.toMatchObject({
          mode: 'command',
          accepted: false,
          notice: { severity: 'warning', title: expect.any(String) }
        })
      }
      for (const message of ['Compare /clear and /goal', '/skill:review /goal', '/goals']) {
        await expect(send(message)).resolves.toEqual({ mode: 'accepted' })
      }
    }
    expect(dispatch).toHaveBeenCalledTimes(6)
    expect(run).not.toHaveBeenCalled()
  })

  it('returns only the runtime compaction result, allowing retry without a pending PA reply', async () => {
    const workspaceId = await project('Reports')
    const { mainSessionId } = personalAssistantService.ensureProjectCoordinator(workspaceId)
    const scope = { coordinatorWorkspaceId: workspaceId }
    const notice = { severity: 'warning' as const, title: 'Busy' }
    const run = vi
      .spyOn(runtime, 'runSlashCommand')
      .mockResolvedValueOnce({ accepted: false, notice, generation: 'private' })
      .mockResolvedValue({ accepted: true, commandName: 'compact' })
    const dispatch = vi.fn<AiStreamManager['dispatch']>().mockResolvedValue({ mode: 'injected', activeExecutions: [] })
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    const submit = (fields: object) =>
      router.dispatch(
        'ai.personal_assistant.submit',
        {
          commandName: 'compact',
          userMessageParts: [{ type: 'text', text: '/compact' }],
          ...fields
        },
        window
      )
    // Generated reply buttons can contain the same text, but do not carry a composer command intent.
    await expect(
      router.dispatch(
        'ai.personal_assistant.submit',
        {
          userMessageParts: [{ type: 'text', text: '/compact' }]
        },
        window
      )
    ).resolves.toMatchObject({
      mode: 'command',
      accepted: false,
      notice: { severity: 'warning', title: expect.any(String) }
    })
    await expect(submit({ userMessageParts: text })).resolves.toMatchObject({
      mode: 'command',
      accepted: false,
      notice: { severity: 'warning', title: expect.any(String) }
    })
    await expect(submit({ workspaceId })).resolves.toEqual({ mode: 'command', accepted: false, notice })
    await expect(submit({ workspaceId })).resolves.toEqual({ mode: 'command', accepted: true })
    await expect(
      submit({ ...scope, userMessageParts: [{ type: 'text', text: '/compact keep sources' }] })
    ).resolves.toEqual({ mode: 'command', accepted: true })
    await expect(
      submit({
        ...scope,
        userMessageParts: [
          { type: 'text', text: '/compact' },
          { type: 'workspace-file', id: crypto.randomUUID() }
        ]
      })
    ).resolves.toMatchObject({
      mode: 'command',
      accepted: false,
      notice: { severity: 'warning', title: expect.any(String) }
    })
    await expect(submit({ coordinatorWorkspaceId: 'missing' })).resolves.toMatchObject({ mode: 'blocked' })
    await expect(submit({ ...scope, workspaceId: 'other' })).resolves.toMatchObject({ mode: 'blocked' })
    personalAssistantService.updateProject(workspaceId, { expectedRevision: 1, state: 'paused' })
    await expect(submit(scope)).resolves.toMatchObject({ mode: 'blocked' })
    await expect(
      router.dispatch(
        'ai.agent.session.run_slash_command',
        { sessionId: binding.mainSessionId, text: '/clear' },
        window
      )
    ).rejects.toThrow()
    expect(run.mock.calls.map(([id, value]) => [id, value])).toEqual([
      [binding.mainSessionId, '/compact'],
      [binding.mainSessionId, '/compact'],
      [mainSessionId, '/compact keep sources']
    ])
    expect(dispatch).not.toHaveBeenCalled()
    expect(assistantPublicationService.conversation().entries).toEqual([])
    expect(assistantPublicationService.conversation(workspaceId).entries).toEqual([])
  })

  it('admits trusted project input only to the fixed binding and publishes its scoped history', async () => {
    const a = await project('A')
    const b = await project('B')
    const first = personalAssistantService.ensureProjectCoordinator(a)
    const send = (fields: object, sender: { senderId: string | null } = window) =>
      router.dispatch('ai.personal_assistant.submit', { userMessageParts: text, ...fields }, sender)
    const dispatch = vi.fn(
      async (_subscriber: StreamListener, request: MainDispatchRequest, admission: CoordinatorAdmission) => {
        if (admission.recover || request.trigger !== 'submit-message') throw new Error('Expected fresh input')
        const sessionId = extractAgentSessionId(request.topicId)
        application.get('DbService').withWriteTx((tx) => {
          coordinatorService.assertInputTx(tx, sessionId, admission)
          const input = agentSessionMessageService.saveMessage(
            { sessionId, message: { role: 'user', status: 'success', data: { parts: request.userMessageParts } } },
            { db: tx }
          )
          assistantPublicationService.recordInputTx(tx, sessionId, input.id, admission.selection, admission.workspaceId)
        })
        return { mode: 'started' }
      }
    )
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    await expect(send({ coordinatorWorkspaceId: a }, { senderId: null })).rejects.toMatchObject({
      code: 'FORBIDDEN_SENDER'
    })
    await expect(send({ coordinatorWorkspaceId: b })).resolves.toEqual({
      mode: 'blocked',
      reason: 'binding-unavailable'
    })
    await expect(send({ coordinatorWorkspaceId: a, workspaceId: b })).resolves.toEqual({
      mode: 'blocked',
      reason: 'binding-unavailable'
    })
    expect(personalAssistantService.resolveProject(b).binding).toBe('unbound')
    expect(dispatch).not.toHaveBeenCalled()
    await expect(send({ coordinatorWorkspaceId: a })).resolves.toEqual({ mode: 'accepted' })
    expect(dispatch.mock.calls[0][1].topicId).toBe(buildAgentSessionTopicId(first.mainSessionId))
    expect(assistantPublicationService.conversation(a).entries).toMatchObject([{ kind: 'input', workspaceId: a }])
    expect(assistantPublicationService.conversation().entries).toEqual([])
    personalAssistantService.updateProject(a, { expectedRevision: 1, state: 'paused' })
    await expect(send({ coordinatorWorkspaceId: a })).resolves.toEqual({ mode: 'blocked', reason: 'paused' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  const cleanupPolicy = 'delete_when_unreferenced'
  const purpose = 'personal-assistant-upload'
  const createFile = async (input: unknown) =>
    (await fileRouter.dispatch('file.create_internal_entry', input, window)) as { id: string }
  const submitFile = (id: string, sender = window) =>
    router.dispatch('ai.personal_assistant.submit', { userMessageParts: [{ type: 'file', fileEntryId: id }] }, sender)

  it('uses only a fresh desktop upload and copies the selected bytes without accepting sources inside managed storage', async () => {
    const path = join(directory, 'source.txt')
    await writeFile(path, 'selected bytes', 'utf8')
    const fakeDispatch = vi.spyOn(coordinatorService, 'submit').mockResolvedValue({ mode: 'started' })
    const ordinary = await createFile({ source: 'path', path, cleanupPolicy })
    const protectedOutput = await persistToolOutputText('Private internal tool output')
    const external = (await fileRouter.dispatch(
      'file.ensure_external_entry',
      { externalPath: path, cleanupPolicy },
      window
    )) as {
      id: string
    }
    await expect(submitFile(protectedOutput.entry.id)).resolves.toEqual({
      mode: 'blocked',
      reason: 'attachment-unavailable'
    })
    await expect(submitFile(ordinary.id)).resolves.toEqual({ mode: 'blocked', reason: 'attachment-unavailable' })
    await expect(submitFile(external.id)).resolves.toEqual({ mode: 'blocked', reason: 'attachment-unavailable' })
    await expect(
      createFile({ source: 'path', path: files.getPhysicalPath(ordinary.id), cleanupPolicy, purpose })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(fakeDispatch).not.toHaveBeenCalled()

    const uploaded = await createFile({ source: 'path', path, cleanupPolicy, purpose })
    expect(uploaded.id).not.toBe(ordinary.id)
    expect(await readFile(files.getPhysicalPath(uploaded.id), 'utf8')).toBe('selected bytes')
    await expect(submitFile(uploaded.id, otherWindow)).resolves.toEqual({
      mode: 'blocked',
      reason: 'attachment-unavailable'
    })
    await expect(
      router.dispatch(
        'ai.personal_assistant.submit',
        {
          userMessageParts: [{ type: 'file', fileEntryId: uploaded.id, url: 'file:///tmp/renderer-path' }]
        },
        window
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(submitFile(uploaded.id)).resolves.toEqual({ mode: 'accepted' })
    const [attachment] = fakeDispatch.mock.calls[0][0].userMessageParts
    expect(attachment).toMatchObject({
      type: 'file',
      url: toFileUrl(files.getPhysicalPath(uploaded.id)),
      filename: 'source.txt'
    })
    expect(readCherryMeta(attachment)).toEqual({ fileEntryId: uploaded.id })
  })

  it('links one workspace file through a native picker and reopens the admitted source by its private token', async () => {
    const root = await realpath(directory)
    const project = join(root, 'project')
    const outside = join(root, 'other')
    await Promise.all([mkdir(project), mkdir(outside)])
    const workspaceId = 'workspace-active'
    const foreignId = 'workspace-foreign'
    dbh.db
      .insert(agentWorkspaceTable)
      .values([
        { id: workspaceId, name: 'Project', path: project, orderKey: 'a1' },
        { id: foreignId, name: 'Other', path: outside, orderKey: 'a2' }
      ])
      .run()
    const { revision } = personalAssistantService.enableProject({ workspaceId })
    personalAssistantService.enableProject({ workspaceId: foreignId })
    const chosen = join(project, 'register.txt')
    const foreign = join(outside, 'register.txt')
    const escape = join(project, 'escape.txt')
    await Promise.all([writeFile(chosen, 'A'), writeFile(foreign, 'private')])
    await symlink(foreign, escape, 'file')

    const picker = vi.mocked(dialog.showOpenDialog)
    const pick = (input: unknown = { workspaceId }) =>
      router.dispatch('ai.personal_assistant.workspace_file.select', input, window) as Promise<{
        id: string
        filename: string
      }>
    await expect(pick({ workspaceId, path: chosen })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    const mention = (path: string, expectedRevision = revision) =>
      pick({ workspaceId, suggestion: { path, expectedRevision } })
    await expect(mention(foreign)).rejects.toMatchObject({ code: 'INTERNAL' })
    await expect(mention(escape)).rejects.toMatchObject({ code: 'INTERNAL' })
    await expect(mention(chosen, revision + 1)).rejects.toMatchObject({ code: 'INTERNAL' })
    expect(picker).not.toHaveBeenCalled()
    picker.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(mention(chosen)).resolves.toBeNull()
    expect(picker).toHaveBeenLastCalledWith(expect.objectContaining({ webContents }), {
      defaultPath: chosen,
      properties: ['openFile']
    })
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [foreign] })
    await expect(mention(chosen)).rejects.toMatchObject({ code: 'INTERNAL' })
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [escape] })
    await expect(pick()).rejects.toMatchObject({ code: 'INTERNAL' })
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [chosen] })
    const selected = await pick()
    expect(selected).toEqual({ id: expect.any(String), filename: 'register.txt' })
    expect(picker).toHaveBeenLastCalledWith(expect.objectContaining({ webContents }), {
      defaultPath: project,
      properties: ['openFile']
    })

    const dispatch = vi.fn(
      async (_subscriber: StreamListener, request: MainDispatchRequest, admission: CoordinatorAdmission) => {
        if (request.trigger !== 'submit-message' || admission.recover) throw new Error('Expected new input')
        application.get('DbService').withWriteTx((tx) => {
          coordinatorService.assertInputTx(tx, binding.mainSessionId, admission)
          agentSessionMessageService.saveMessage(
            {
              sessionId: binding.mainSessionId,
              message: { id: admission.ref, role: 'user', status: 'success', data: { parts: request.userMessageParts } }
            },
            { db: tx }
          )
          assistantPublicationService.recordInputTx(
            tx,
            binding.mainSessionId,
            admission.ref,
            admission.selection,
            admission.workspaceId,
            admission.workspaceFiles?.map(({ source }) => source)
          )
        })
        return { mode: 'started' }
      }
    )
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    const submit = (scope: string, sender = window, id = selected.id) =>
      router.dispatch(
        'ai.personal_assistant.submit',
        {
          workspaceId: scope,
          userMessageParts: [{ type: 'workspace-file', id }]
        },
        sender
      )
    const blocked = { mode: 'blocked', reason: 'attachment-unavailable' }
    await expect(submit(foreignId)).resolves.toEqual(blocked)
    await expect(submit(workspaceId, otherWindow)).resolves.toEqual(blocked)
    await expect(submit(workspaceId, window, crypto.randomUUID())).resolves.toEqual(blocked)
    expect(dispatch).not.toHaveBeenCalled()

    await expect(submit(workspaceId)).resolves.toEqual({ mode: 'accepted' })
    await expect(submit(workspaceId)).resolves.toEqual(blocked)
    const [, request, admission] = dispatch.mock.calls[0]
    const readPlanSource = (scope?: string, ref = 'f1') =>
      readPaPlanSourceTx(dbh.db, binding.mainSessionId, admission.ref, ref, scope)
    const planned = readPlanSource(workspaceId)
    expect(planned).toEqual({
      ref: 'f1',
      name: selected.filename,
      sessionId: binding.mainSessionId,
      sourceRef: admission.ref,
      workspaceFileId: selected.id
    })
    expect(() => readPlanSource()).toThrow()
    expect(() => readPlanSource(foreignId)).toThrow()
    expect(() => readPlanSource(workspaceId, 'f2')).toThrow()
    expect(() =>
      readPaWorkspaceFileTx(dbh.db, { ...planned, workspaceFileId: crypto.randomUUID() }, workspaceId)
    ).toThrow()
    expect(JSON.stringify(request)).not.toContain(root)
    expect(assistantPublicationService.conversation().entries[0]).toMatchObject({
      workspaceId,
      workspaceFiles: ['register.txt'],
      attachments: []
    })
    expect(
      assistantPublicationService.inputWorkspaceFileTx(
        dbh.db,
        binding.mainSessionId,
        admission.ref,
        foreignId,
        selected.id
      )
    ).toBeUndefined()
    const grant = assistantPublicationService.inputWorkspaceFileTx(
      dbh.db,
      binding.mainSessionId,
      admission.ref,
      workspaceId,
      selected.id
    )!

    const read = async () => {
      const source = await openPersonalAssistantWorkspaceFile(AbsoluteFilePathSchema.parse(project), grant)
      try {
        const text = await readStreamText(source.opened.createReadStream())
        source.assertCurrent()
        return text
      } finally {
        await source.opened.close()
      }
    }
    await expect(read()).resolves.toBe('A')
    const replacement = join(project, 'replacement.txt')
    await writeFile(replacement, 'A+B')
    await rename(replacement, chosen)
    await expect(read()).resolves.toBe('A+B')
    const live = await openPersonalAssistantWorkspaceFile(AbsoluteFilePathSchema.parse(project), grant)
    try {
      await rm(chosen)
      await symlink(foreign, chosen, 'file')
      expect(live.assertCurrent).toThrow()
    } finally {
      await live.opened.close()
    }
    await expect(read()).rejects.toThrow()
    personalAssistantService.updateProject(workspaceId, {
      state: 'paused',
      expectedRevision: personalAssistantService.resolveProject(workspaceId).revision
    })
    expect(() => readPaWorkspaceFileTx(dbh.db, planned, workspaceId)).toThrow()
  })

  async function pickerWork(route: string, uploadId?: string) {
    const workspaceId = await project('selected')
    const foreignId = await project('other')
    const root = await realpath(directory)
    const chosen = join(root, 'selected', 'report.txt')
    const other = join(root, 'selected', 'other.txt')
    const foreign = join(root, 'other', 'report.txt')
    await Promise.all([writeFile(chosen, 'original'), writeFile(other, 'private'), writeFile(foreign, 'foreign')])
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [chosen] })
    const { id } = (await router.dispatch('ai.personal_assistant.workspace_file.select', { workspaceId }, window)) as {
      id: string
    }
    dbh.db
      .insert(agentTable)
      .values({
        id: 'report-worker',
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Analyst',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
    const host = seedCoordinatorTurn(dbh.db)
    onTestFinished(() => runtimeDriverRegistry.clearForTest())
    let origin!: ReturnType<typeof host.next>
    const message = 'Read this report.'
    MockApplicationUtils.setService('AiStreamManager', {
      ...application.get('AiStreamManager'),
      dispatch: async (_subscriber: StreamListener, request: MainDispatchRequest, admission: CoordinatorAdmission) => {
        if (request.trigger !== 'submit-message' || admission.recover) throw new Error('Expected new input')
        application.get('DbService').withWriteTx((tx) => {
          coordinatorService.assertInputTx(tx, host.sessionId, admission)
          origin = host.next(admission.ref, message)
          agentSessionMessageService.replaceMessageParts(host.sessionId, admission.ref, request.userMessageParts)
          assistantPublicationService.recordInputTx(
            tx,
            host.sessionId,
            admission.ref,
            admission.selection,
            admission.workspaceId,
            admission.workspaceFiles?.map(({ source }) => source)
          )
        })
        return { mode: 'started' }
      }
    })
    await expect(
      router.dispatch(
        'ai.personal_assistant.submit',
        {
          workspaceId,
          userMessageParts: [
            { type: 'text', text: message },
            ...(uploadId ? [{ type: 'file', fileEntryId: uploadId }] : []),
            { type: 'workspace-file', id }
          ]
        },
        window
      )
    ).resolves.toEqual({ mode: 'accepted' })
    const input = { message, attachments: uploadId ? ['f1', 'f2'] : ['f1'] }
    await expect(dispatchWork(origin, { ...input, workspace_id: foreignId })).rejects.toThrow()
    await expect(dispatchWork(origin, { ...input, attachments: [uploadId ? 'f3' : 'f2'] })).rejects.toThrow()
    const assignment =
      route === 'handoff' && (await coordinateProject(origin, { ...input, project: workspaceId, acceptance: message }))
    const owner = assignment ? seedCoordinatorTurn(dbh.db, workspaceId) : host
    const { sessionId, deliveryId } = await dispatchWork(
      assignment ? owner.receive(assignment.deliveryId) : origin,
      input
    )
    const delivery = agentSessionMessageService.getSessionMessage(sessionId, deliveryId)
    expect(JSON.stringify(delivery.data.parts)).not.toContain(uploadId ? join(root, 'selected') : root)
    const turn = crypto.randomUUID()
    insertAgentSessionMessages(dbh.db, {
      id: turn,
      sessionId,
      parentId: deliveryId,
      role: 'assistant',
      status: 'success',
      data: { parts: [] }
    })
    agentSessionMessageService.linkReply(sessionId, [deliveryId], turn)
    expect(agentSessionMessageService.claimSessionDeliveryTx(dbh.db, sessionId, deliveryId, turn)).not.toBeNull()
    owner.setWorkerTurn(turn)
    const scope = { sessionId, deliveryId, isCurrent: () => true }
    const read = (path = chosen) =>
      runWithCoordinatorToolScope(scope, () => readLiveCoordinatorMaterial(sessionId, path))
    const attachments = () => runWithCoordinatorToolScope(scope, () => liveCoordinatedAttachments(sessionId))
    const workspacePath = join(root, 'selected')
    return { workspaceId, workspacePath, chosen, other, foreign, assignment, origin, message, read, attachments, scope }
  }

  async function pickerTools(uploadId?: string) {
    const work = await pickerWork('handoff', uploadId)
    const { scope, workspacePath } = work
    const client = await connectMcpTestClient(() =>
      createTestFileServer({ sessionId: scope.sessionId, workspacePath, workspaceType: 'user' })
    )
    onTestFinished(() => client.close())
    const call = (name: string, args: Record<string, unknown>) =>
      runWithCoordinatorToolScope(scope, () => client.callTool({ name, arguments: args }))
    return {
      ...work,
      readTool: (filename: string) => call('read_file', { filename }),
      saveTool: (filename: string, output_path: string) => call('save_attachment', { filename, output_path })
    }
  }

  it.each(['direct', 'handoff'])(
    'delivers only the picker file to same-project %s work while its source is live',
    async (route) => {
      const { workspaceId, chosen, other, foreign, assignment, origin, message, read, attachments } =
        await pickerWork(route)
      const files = await attachments()
      expect(files).toMatchObject([{ displayName: 'report.txt', readCurrent: true }])
      const rebind = (path: string) =>
        dbh.db
          .update(fileEntryTable)
          .set({ externalPath: path })
          .where(eq(fileEntryTable.id, files![0].fileEntryId))
          .run()
      rebind(other)
      expect(await read(other)).toBeUndefined()
      expect(await attachments()).toEqual([])
      rebind(chosen)
      expect(await read(other)).toBeUndefined()
      expect(await read(foreign)).toBeUndefined()
      await writeFile(chosen, 'updated')
      expect((await read())?.data).toBe(Buffer.from('updated').toString('base64'))
      await rm(chosen)
      await symlink(other, chosen, 'file')
      expect(await read()).toBeUndefined()
      expect(await attachments()).toEqual([])
      await rm(chosen)
      await writeFile(chosen, 'restored')
      expect((await read())?.data).toBe(Buffer.from('restored').toString('base64'))
      if (assignment) {
        replaceAgentSessionMessagePartsTx(dbh.db, {
          sessionId: origin.sessionId,
          messageId: origin.sourceRef,
          parts: [{ type: 'text', text: message }],
          timestampMs: Date.now()
        })
      } else {
        personalAssistantService.updateProject(workspaceId, {
          state: 'paused',
          expectedRevision: personalAssistantService.resolveProject(workspaceId).revision
        })
      }
      expect(await read()).toBeUndefined()
      expect(await attachments()).toEqual([])
    }
  )

  it('reads and saves current picker bytes through the tools without reopening the external entry', async () => {
    const { chosen, workspacePath, attachments, readTool, saveTool } = await pickerTools()
    const [picked] = (await attachments())!
    const entries = () => dbh.db.select({ id: fileEntryTable.id }).from(fileEntryTable).orderBy(fileEntryTable.id).all()
    const before = entries()
    const readEntry = files.read.bind(files)
    const copyEntry = files.withTempCopy.bind(files)
    vi.spyOn(files, 'read').mockImplementation((id, options) => {
      if (id === picked.fileEntryId) throw new Error('Reopened external picker entry')
      return readEntry(id, options)
    })
    vi.spyOn(files, 'withTempCopy').mockImplementation((id, finish) => {
      if (id === picked.fileEntryId) throw new Error('Copied from external picker entry')
      return copyEntry(id, finish)
    })
    await writeFile(chosen, 'read this version')
    const result = await readTool(picked.handle)
    await writeFile(chosen, 'save this version')
    const saved = await saveTool(picked.handle, 'saved.txt')
    expect.soft(result.content).toEqual([{ type: 'text', text: 'read this version' }])
    expect(saved.isError).toBeFalsy()
    expect(await readFile(join(workspacePath, 'saved.txt'), 'utf8')).toBe('save this version')
    expect(entries()).toEqual(before)
    await writeFile(chosen, 'do not overwrite')
    expect((await saveTool(picked.handle, 'saved.txt')).isError).toBe(true)
    expect(await readFile(join(workspacePath, 'saved.txt'), 'utf8')).toBe('save this version')
    expect(entries()).toEqual(before)
    await rm(chosen)
    expect((await readTool(picked.handle)).isError).toBe(true)
    expect((await saveTool(picked.handle, 'missing.txt')).isError).toBe(true)
    await expect(readFile(join(workspacePath, 'missing.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a forwarded upload readable after only the picker file is removed', async () => {
    const upload = await createFile({
      source: 'bytes',
      data: new TextEncoder().encode('uploaded text'),
      name: 'upload',
      ext: 'txt',
      cleanupPolicy,
      purpose
    })
    const { origin, attachments, readTool, saveTool, workspacePath } = await pickerTools(upload.id)
    const [uploaded, picked] = (await attachments())!
    expect(uploaded.fileEntryId).toBe(upload.id)
    expect((await readTool(uploaded.handle)).content).toEqual([{ type: 'text', text: 'uploaded text' }])
    const source = agentSessionMessageService.getSessionMessage(origin.sessionId, origin.sourceRef)
    agentSessionMessageService.replaceMessageParts(
      origin.sessionId,
      origin.sourceRef,
      source.data.parts!.filter((part) => part.type !== 'file' || readCherryMeta(part)?.fileEntryId === upload.id)
    )
    expect((await readTool(picked.handle)).isError).toBe(true)
    expect((await saveTool(picked.handle, 'revoked.txt')).isError).toBe(true)
    await expect(readFile(join(workspacePath, 'revoked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readTool(uploaded.handle)).content).toEqual([{ type: 'text', text: 'uploaded text' }])
  })

  it('checks the upload inside the admission transaction and consumes it only after acceptance', async () => {
    const create = () =>
      createFile({
        source: 'bytes',
        data: new Uint8Array([1, 2, 3]),
        name: 'selected',
        ext: 'txt',
        cleanupPolicy,
        purpose
      })
    const replaced = await create()
    const original = await create()
    const target = join(directory, 'unselected.txt')
    await writeFile(target, 'unselected bytes')
    const opened = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const dispatch = vi.fn(
      async (_subscriber: StreamListener, _request: MainDispatchRequest, admission: CoordinatorAdmission) => {
        if (dispatch.mock.calls.length === 1) {
          opened.resolve()
          await resume.promise
        }
        application
          .get('DbService')
          .withWriteTx((tx) => coordinatorService.assertInputTx(tx, binding.mainSessionId, admission))
        return { mode: 'started' }
      }
    )
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
    const submitted = submitFile(replaced.id)
    await opened.promise
    const physical = files.getPhysicalPath(replaced.id)
    await rm(physical)
    await symlink(target, physical)
    resume.resolve()
    await expect(submitted).resolves.toEqual({ mode: 'blocked', reason: 'attachment-unavailable' })

    await expect(submitFile(original.id)).resolves.toEqual({ mode: 'accepted' })
    await expect(submitFile(original.id)).resolves.toEqual({ mode: 'blocked', reason: 'attachment-unavailable' })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('rejects a tracked upload once an existing result message owns the file', async () => {
    const file = await createFile({
      source: 'bytes',
      data: new Uint8Array([9]),
      name: 'output',
      ext: 'txt',
      cleanupPolicy,
      purpose
    })
    const owner = agentSessionMessageService.saveMessage({
      sessionId: binding.mainSessionId,
      message: { role: 'assistant', status: 'success', data: { parts: [] } }
    })
    dbh.db
      .insert(agentSessionMessageFileRefTable)
      .values({ sourceId: owner.id, fileEntryId: file.id, role: 'attachment' })
      .run()
    const fakeDispatch = vi.spyOn(coordinatorService, 'submit').mockResolvedValue({ mode: 'started' })
    await expect(submitFile(file.id)).resolves.toEqual({ mode: 'blocked', reason: 'attachment-unavailable' })
    expect(fakeDispatch).not.toHaveBeenCalled()
  })

  function prepareApproval(mode: 'auto' | 'default' = 'auto', mounts?: Pick<PiApprovalContext, 'mcp' | 'servers'>) {
    const call = { thread: runtimeId<'thread'>('pa-root'), key: callKeyOf('approval-call') }
    const ready = Promise.withResolvers<string>()
    const signal = new AbortController()
    const ports = createPiInteractionPorts({
      input: { sessionId: binding.mainSessionId, agentId: binding.agentId, modelId: 'test::model' },
      coordinatorRoot: true,
      contextId: 'context',
      root: () => call.thread,
      approval: {
        sessionId: binding.mainSessionId,
        workspacePath: directory,
        agentDataPath: directory,
        additionalReadOnlyRoots: [],
        sandboxed: true,
        ...mounts,
        getPermissionMode: () => mode,
        getInteractionState: () => runtime.getInteractionState(binding.mainSessionId, 'context'),
        isDisabled: () => false
      },
      toolCallIdentity: async () => ({ toolCallId: 'private-call-id' }),
      emit: (event) => {
        if (event.type === 'tool-approval-request') ready.resolve(event.request.approvalId)
      }
    })
    const ask = (name: string, args: Record<string, string>) =>
      ports.approvals.authorize(
        { ...call, tool: name, args, nested: false, signal: signal.signal },
        async () => false,
        (request) => request()
      )
    return { ask, ready: ready.promise, signal, ports, call }
  }

  const list = () => router.dispatch('ai.personal_assistant.approvals.list', undefined, window)
  const respond = (value: unknown) => router.dispatch('ai.personal_assistant.approvals.respond', value, window)

  it('shows the exact PA shell approval and resolves only the live registered call once', async () => {
    const { ask, ready } = prepareApproval()
    const registeredAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(registeredAt)
    const result = ask('bash', { command: 'git reset --hard' })
    const approvalId = await Promise.race([
      ready,
      result.then((decision) => {
        throw new Error('Expected approval card, got ' + decision.kind)
      })
    ])
    clock.mockReturnValue(registeredAt + 1000)
    await expect(list()).resolves.toEqual([
      {
        approvalId,
        createdAt: registeredAt,
        preview: {
          kind: 'shell',
          shell: 'bash',
          command: 'git reset --hard',
          cwd: directory,
          scope: 'sandbox',
          timeoutSeconds: 120,
          risks: ['destructive', 'irreversible']
        }
      }
    ])
    clock.mockReturnValue(registeredAt + 2000)
    await expect(
      router.dispatch('ai.personal_assistant.approvals.list', undefined, otherWindow)
    ).resolves.toMatchObject([{ approvalId, createdAt: registeredAt }])
    clock.mockRestore()
    const decision = { approvalId, approved: true }
    await expect(router.dispatch('ai.tool.respond_approval', decision, window)).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(respond({ ...decision, updatedInput: { command: 'printf replacement' } })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
    await expect(respond({ ...decision, updatedInput: { answers: { Language: 'English' } } })).resolves.toEqual({
      ok: false,
      reason: 'rejected'
    })
    liveReply = 'successor'
    await expect(respond(decision)).resolves.toEqual({ ok: false, reason: 'rejected' })
    liveReply = 'coordinator-live-reply'
    await expect(respond(decision)).resolves.toEqual({ ok: true })
    await expect(result).resolves.toEqual({ kind: 'granted' })
    await expect(respond(decision)).resolves.toEqual({ ok: false, reason: 'rejected' })
    await expect(list()).resolves.toEqual([])
    expect(invalidate.mock.calls).toEqual([
      [WindowType.Main, 'ai.personal_assistant.approvals.changed', undefined],
      [WindowType.SubWindow, 'ai.personal_assistant.approvals.changed', undefined],
      [WindowType.Main, 'ai.personal_assistant.approvals.changed', undefined],
      [WindowType.SubWindow, 'ai.personal_assistant.approvals.changed', undefined]
    ])
  })

  it('accepts only an answer for the live question in its original project, once across windows', async () => {
    const coordinatorWorkspaceId = await project('Reports')
    const owner = personalAssistantService.ensureProjectCoordinator(coordinatorWorkspaceId)
    const approvalId = 'worker-questions'
    const questions = [
      {
        header: 'Report',
        question: 'Language',
        multiSelect: false,
        options: [{ label: 'English' }, { label: 'German' }]
      }
    ]
    const resolve = vi.fn()
    toolApprovalRegistry.register({
      sessionId: 'worker',
      toolCallId: 'ask',
      toolName: 'AskUserQuestion',
      originalInput: { questions },
      approvalId,
      resolve,
      coordinator: {
        contextId: 'context',
        turnRef: 'turn',
        preview: { kind: 'question', questions },
        canApprove: () => false,
        worker: {
          ownerSessionId: owner.mainSessionId,
          deliveryId: 'report',
          rootDeliveryId: 'report',
          source: { agentName: 'Assistant', workTitle: 'Report' },
          isCurrent: () => true
        }
      }
    })
    const decision = { approvalId, approved: true, coordinatorWorkspaceId }
    const answers = { Language: 'French' }
    const annotations = { Language: { notes: 'Use formal language.' } }
    const updatedInput = { answers, annotations }
    const rejected = { ok: false, reason: 'rejected' }
    await expect(list()).resolves.toEqual([])
    await expect(respond({ approvalId, approved: true, updatedInput })).resolves.toEqual(rejected)
    await expect(respond(decision)).resolves.toEqual(rejected)
    await expect(respond({ ...decision, approved: false, updatedInput })).resolves.toEqual(rejected)
    await expect(respond({ ...decision, updatedInput: { answers: {} } })).resolves.toEqual(rejected)
    await expect(respond({ ...decision, updatedInput: { answers: { Audience: 'Developers' } } })).resolves.toEqual(
      rejected
    )
    await expect(
      respond({ ...decision, updatedInput: { answers, annotations: { Audience: { notes: 'Developers' } } } })
    ).resolves.toEqual(rejected)
    await expect(
      router.dispatch('ai.tool.respond_approval', { approvalId, approved: true, updatedInput }, window)
    ).resolves.toEqual(rejected)
    expect(resolve).not.toHaveBeenCalled()
    const response = { ...decision, updatedInput: { ...updatedInput, questions: [] } }
    await expect(router.dispatch('ai.personal_assistant.approvals.respond', response, otherWindow)).resolves.toEqual({
      ok: true
    })
    await expect(respond(response)).resolves.toEqual(rejected)
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ approved: true, updatedInput })
  })

  it('lists and resolves a live project approval only from that project scope', async () => {
    const a = await project('A')
    const b = await project('B')
    binding = personalAssistantService.ensureProjectCoordinator(a)
    personalAssistantService.ensureProjectCoordinator(b)
    const { ask, ready } = prepareApproval()
    const result = ask('bash', { command: 'git reset --hard' })
    const approvalId = await Promise.race([
      ready,
      result.then((decision) => {
        throw new Error('Expected approval card, got ' + decision.kind)
      })
    ])
    const listProject = (coordinatorWorkspaceId: string) =>
      router.dispatch('ai.personal_assistant.approvals.list', { coordinatorWorkspaceId }, window)
    await expect(list()).resolves.toEqual([])
    await expect(listProject(b)).resolves.toEqual([])
    await expect(listProject(a)).resolves.toMatchObject([{ approvalId, preview: { kind: 'shell' } }])
    const decision = { approvalId, approved: true }
    await expect(respond(decision)).resolves.toEqual({ ok: false, reason: 'rejected' })
    await expect(respond({ ...decision, coordinatorWorkspaceId: b })).resolves.toEqual({
      ok: false,
      reason: 'rejected'
    })
    const paused = personalAssistantService.updateProject(a, { expectedRevision: 1, state: 'paused' })
    await expect(listProject(a)).resolves.toEqual([])
    await expect(respond({ ...decision, coordinatorWorkspaceId: a })).resolves.toEqual({
      ok: false,
      reason: 'rejected'
    })
    personalAssistantService.updateProject(a, { expectedRevision: paused.revision, state: 'active' })
    await expect(respond({ ...decision, coordinatorWorkspaceId: a })).resolves.toEqual({ ok: true })
    await expect(result).resolves.toEqual({ kind: 'granted' })
  })

  it('blocks an unreviewable call without publishing an approval or its private arguments', async () => {
    const { ask } = prepareApproval('default')
    const result = await ask('unrecognized-tool', { privateArgument: 'private provider input' })
    expect(result).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(/\S/) })
    expect(JSON.stringify(result)).not.toContain('private provider input')
    await expect(list()).resolves.toEqual([])
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('rejects replay of a saved approval after an external MCP endpoint changes', async () => {
    const server = mcpServerService.create({
      name: 'Reports',
      type: 'streamableHttp',
      baseUrl: 'http://127.0.0.1/reports',
      isActive: true,
      toolSettings: { submit: { autoApprove: false } }
    })
    const tool = buildPiMcpToolName(server.id, 'submit')
    const target = { serverId: server.id, serverName: server.id, name: 'submit' }
    let saved: unknown
    async function remember<T>(ask: () => Promise<T>): Promise<T> {
      saved ??= await ask()
      return saved as T
    }
    function attempt() {
      const { call, ready, signal, ports } = prepareApproval('default', {
        mcp: new Map([[tool, target]]),
        servers: new Map([[server.id, mcpServerService.getById(server.id)]])
      })
      const result = ports.approvals.authorize(
        { ...call, nested: false, tool, args: { receipt: 'synthetic' }, signal: signal.signal },
        async () => false,
        remember
      )
      return { ready, result }
    }
    const initial = attempt()
    toolApprovalRegistry.dispatch(await initial.ready, { approved: true })
    await expect(initial.result).resolves.toMatchObject({ kind: 'granted' })
    mcpServerService.update(server.id, { description: 'New description' })
    await expect(attempt().result).resolves.toMatchObject({ kind: 'granted' })
    mcpServerService.update(server.id, { baseUrl: 'http://127.0.0.1/replacement' })
    await expect(attempt().result).resolves.toMatchObject({ kind: 'block' })
    await expect(list()).resolves.toEqual([])
  })

  it.each(['name only', 'unmounted', 'reserved name', 'nested', 'subagent', 'headless'] as const)(
    'withholds coordinator MCP approvals (%s)',
    async (scenario) => {
      const server = mcpServerService.create({
        name: 'Reports',
        isActive: true,
        toolSettings: { submit: { autoApprove: false } }
      })
      const tool = buildPiMcpToolName(scenario === 'reserved name' ? 'workspace' : server.id, 'submit')
      const target = { serverId: server.id, serverName: server.id, name: 'submit' }
      const { call, ready, signal, ports } = prepareApproval('default', {
        mcp: scenario === 'name only' ? new Map() : new Map([[tool, target]]),
        servers: scenario === 'unmounted' ? new Map() : new Map([[server.id, server]])
      })
      if (scenario === 'headless') currentTurn = 'headless'
      const result = ports.approvals.authorize(
        {
          ...call,
          thread: scenario === 'subagent' ? runtimeId<'thread'>('child') : call.thread,
          nested: scenario === 'nested',
          tool,
          args: { receipt: 'synthetic' },
          signal: signal.signal
        },
        async () => false,
        (request) => request()
      )
      await expect(Promise.race([result, ready])).resolves.toMatchObject({
        kind: scenario === 'unmounted' || scenario === 'headless' ? 'block' : 'unavailable'
      })
      await expect(list()).resolves.toEqual([])
    }
  )

  it('leaves unattended shell calls and coordinator AskUserQuestion without an approval capability', async () => {
    const { ask, call, ports, signal } = prepareApproval()
    await expect(ports.questions.ask({ call, questions: [] }, signal.signal)).resolves.toEqual({
      status: 'unavailable'
    })
    currentTurn = 'headless'
    await expect(ask('bash', { command: 'git reset --hard' })).resolves.toMatchObject({
      kind: 'block',
      reason: expect.stringContaining('approval')
    })
    await expect(list()).resolves.toEqual([])
    expect(invalidate).not.toHaveBeenCalled()
  })
})
