import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text as readStreamText } from 'node:stream/consumers'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { callKeyOf } from '@cherrystudio/agent-behavior'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { type CoordinatorAdmission, coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { persistToolOutputText } from '@main/ai/contextBuild/toolOutputStore'
import { readPaPlanSourceTx, readPaWorkspaceFileTx } from '@main/ai/messages/coordinatorAttachments'
import { createPiInteractionPorts } from '@main/ai/runtime/piDurable/piBehaviorHost'
import type { AiStreamManager, MainDispatchRequest, StreamListener } from '@main/ai/streamManager'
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
      'feature.personal_assistant.project_workspaces': join(directory, 'projects'),
      'feature.files.data': join(directory, 'managed', 'files'),
      'app.temp': join(directory, 'staging')
    } as const
    const defaultPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      const root = locations[key as keyof typeof locations]
      return root ? (file ? join(root, file) : root) : defaultPath(key, file)
    })
    await mkdir(locations['feature.files.data'], { recursive: true })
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
    const input = { userMessageParts: text, workRef: 'approved-work', expectedRevision: 3 }
    const send = (value: unknown) => router.dispatch('ai.personal_assistant.submit', value, window)

    await expect(send({ ...input, topicId: buildAgentSessionTopicId(binding.mainSessionId) })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
    })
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
    personalAssistantService.enableProject({ workspaceId })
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
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [foreign] })
    await expect(pick()).rejects.toMatchObject({ code: 'INTERNAL' })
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

  function prepareApproval() {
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
        getPermissionMode: () => 'default',
        getInteractionState: () => runtime.getInteractionState(binding.mainSessionId, 'context'),
        isDisabled: () => false,
        autoApprovedTools: new Set(),
        approvalRequiredTools: new Set(),
        nonBypassableApprovalTools: new Set(),
        delegationTools: new Set()
      },
      toolCallIdentity: async () => ({ toolCallId: 'private-call-id' }),
      emit: (event) => {
        if (event.type === 'tool-approval-request') ready.resolve(event.request.approvalId)
      }
    })
    const ask = (name: string, args: Record<string, string>) =>
      ports.approvals.ask(
        { call, tool: { callId: 'native-call', callKey: call.key, name, args }, presentation: 'stream' },
        signal.signal
      )
    return { ask, ready: ready.promise, signal, ports, call }
  }

  const list = () => router.dispatch('ai.personal_assistant.approvals.list', undefined, window)
  const respond = (value: unknown) => router.dispatch('ai.personal_assistant.approvals.respond', value, window)

  it('shows the exact PA shell approval and resolves only the live registered call once', async () => {
    const { ask, ready } = prepareApproval()
    const result = ask('bash', { command: 'printf ready > report.txt' })
    const approvalId = await ready
    await expect(list()).resolves.toEqual([
      {
        approvalId,
        preview: {
          kind: 'shell',
          shell: 'bash',
          command: 'printf ready > report.txt',
          cwd: directory,
          scope: 'sandbox',
          timeoutSeconds: 120,
          risks: ['destructive', 'irreversible']
        }
      }
    ])
    const decision = { approvalId, approved: true }
    await expect(router.dispatch('ai.tool.respond_approval', decision, window)).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(respond({ ...decision, updatedInput: { command: 'printf replacement' } })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED'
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

  it('lists and resolves a live project approval only from that project scope', async () => {
    const a = await project('A')
    const b = await project('B')
    binding = personalAssistantService.ensureProjectCoordinator(a)
    personalAssistantService.ensureProjectCoordinator(b)
    const { ask, ready } = prepareApproval()
    const result = ask('bash', { command: 'printf scoped' })
    const approvalId = await ready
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

  it('permits only denial when effective arguments cannot be presented', async () => {
    const { ask, ready } = prepareApproval()
    const result = ask('unrecognized-tool', { privateArgument: 'private provider input' })
    const approvalId = await ready
    await expect(list()).resolves.toEqual([{ approvalId, preview: { kind: 'preview-unavailable' } }])
    await expect(respond({ approvalId, approved: true })).resolves.toEqual({ ok: false, reason: 'rejected' })
    await expect(respond({ approvalId, approved: false, reason: 'Need a reviewable action.' })).resolves.toEqual({
      ok: true
    })
    await expect(result).resolves.toEqual({ kind: 'denied', feedback: 'Need a reviewable action.' })
  })

  it('leaves unattended shell calls and coordinator AskUserQuestion without an approval capability', async () => {
    const { ask, call, ports, signal } = prepareApproval()
    await expect(ports.questions.ask({ call, questions: [] }, signal.signal)).resolves.toEqual({
      status: 'unavailable'
    })
    currentTurn = 'headless'
    await expect(ask('bash', { command: 'printf ready' })).resolves.toEqual({ kind: 'unavailable' })
    await expect(list()).resolves.toEqual([])
    expect(invalidate).not.toHaveBeenCalled()
  })
})
