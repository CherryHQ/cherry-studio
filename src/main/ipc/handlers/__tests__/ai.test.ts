import { APICallError, RetryError } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generateImage as aiCoreGenerateImage } from '@cherrystudio/ai-core'
import { AgentSessionForkSourceError } from '@data/services/AgentSessionForkService'
import { temporaryChatService } from '@data/services/TemporaryChatService'
import { AgentTaskDomainError } from '@main/ai/agents/AgentJobsService'
import { AgentSessionArchiveBusyError } from '@main/ai/agents/AgentLifecycleService'
import { WorkspaceInstallDirectoryError } from '@main/ai/agents/agentWorkspaceInstallDirectory'
import { BuiltinAssistantMissingError } from '@main/ai/agents/requireBuiltinAssistant'
import { AgentSessionForkError } from '@main/ai/runtime/fork/checkpoint'
import { AiStreamAdmissionError } from '@main/ai/streamManager'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { aiErrorCodes, aiErrorDetail } from '@shared/ipc/errors/ai'
import { IpcError, type SerializedIpcError } from '@shared/ipc/errors/IpcError'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const {
  appGetMock,
  agentProviderService,
  agentService,
  BuiltinAgentAlreadyActiveError,
  agentSessionMessageService,
  agentSessionService,
  fileEntryService,
  messageService,
  createAgent,
  createBuiltinAssistantSession,
  createBuiltinSkillSession,
  createFeedbackSession,
  localAgentAuthService,
  openRequestPath,
  mockSafeStorage
} = vi.hoisted(() => ({
  appGetMock: vi.fn(),
  agentProviderService: {
    getRuntime: vi.fn(),
    getRuntimeByPresetId: vi.fn(),
    listBoundAgentIds: vi.fn<() => string[]>(() => [])
  },
  agentService: {
    getAgent: vi.fn(),
    updateAgent: vi.fn(),
    createLocalRuntime: vi.fn(),
    updateLocalRuntime: vi.fn(),
    deleteLocalRuntime: vi.fn()
  },
  BuiltinAgentAlreadyActiveError: class extends Error {},
  agentSessionMessageService: {
    getSessionMessage: vi.fn(),
    getSessionToolOutput: vi.fn(),
    getSessionToolOutputRange: vi.fn()
  },
  agentSessionService: { getById: vi.fn() },
  fileEntryService: { findById: vi.fn() },
  messageService: { getById: vi.fn() },
  createAgent: vi.fn(),
  createBuiltinAssistantSession: vi.fn(),
  createBuiltinSkillSession: vi.fn(),
  createFeedbackSession: vi.fn(),
  localAgentAuthService: {
    invalidateAgentSubscriptionUsage: vi.fn(),
    onLocalAgentEnabled: vi.fn(),
    onLocalAgentDisabled: vi.fn()
  },
  openRequestPath: vi.fn(),
  mockSafeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((text: string) => Buffer.from(`enc:${text}`, 'utf8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''))
  }
}))
vi.mock('electron', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeStorage: mockSafeStorage
}))
vi.mock('@application', () => ({
  application: {
    get: appGetMock,
    getExisting: (name: string) => {
      try {
        return appGetMock(name)
      } catch {
        return undefined
      }
    }
  }
}))
vi.mock('@data/services/AgentProviderService', () => ({ agentProviderService }))
vi.mock('@data/services/AgentService', () => ({ agentService, BuiltinAgentAlreadyActiveError }))
vi.mock('@data/services/AgentSessionMessageService', () => ({ agentSessionMessageService }))
vi.mock('@data/services/AgentSessionService', () => ({ agentSessionService }))
vi.mock('@data/services/FileEntryService', () => ({ fileEntryService }))
vi.mock('@data/services/MessageService', () => ({ messageService }))
vi.mock('@main/services/file', () => ({ openRequestPath }))
vi.mock('@main/ai/agents/createAgent', () => ({ createAgent }))
vi.mock('@main/ai/agents/createBuiltinAssistantSession', () => ({ createBuiltinAssistantSession }))
vi.mock('@main/ai/agents/createBuiltinSkillSession', () => ({ createBuiltinSkillSession }))
vi.mock('@main/ai/agents/createFeedbackSession', () => ({ createFeedbackSession }))
vi.mock('@main/ai/agents/AgentLifecycleService', () => ({
  AgentSessionArchiveBusyError: class AgentSessionArchiveBusyError extends Error {
    constructor(readonly sessionIds: string[]) {
      super('Agent Sessions are busy')
    }
  }
}))

import { aiHandlers } from '../ai'

const aiService = {
  generateText: vi.fn(),
  checkModel: vi.fn(),
  embedMany: vi.fn(),
  runTextRequest: vi.fn(),
  runTextStreamRequest: vi.fn(),
  runImageRequest: vi.fn(),
  abortRequest: vi.fn(),
  listModels: vi.fn(),
  respondToolApproval: vi.fn()
}

const aiStreamManager = {
  dispatchCommand: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  abort: vi.fn(),
  abortAndDrain: vi.fn(),
  getDeferredToolOutput: vi.fn()
}

/** A settled tool part as the persistence layer actually stores it. */
const toolPart = (toolCallId: string, output: unknown) => ({
  type: 'dynamic-tool',
  toolName: 'Read',
  toolCallId,
  state: 'output-available',
  input: {},
  output
})

const fileManager = { read: vi.fn(), readChunk: vi.fn() }

const claudeCodeWarmQueryManager = { prewarmAgentSession: vi.fn() }
const agentSessionRuntimeService = {
  listSessionCommands: vi.fn(),
  forkSession: vi.fn(),
  getTransitionPreview: vi.fn()
}
const agentLifecycleService = {
  archiveSessions: vi.fn(),
  deleteActiveSessionsPermanently: vi.fn(),
  restoreSession: vi.fn(),
  reassignSession: vi.fn(),
  restoreAgent: vi.fn(),
  reuseOrCreateSession: vi.fn(),
  archiveAgent: vi.fn(),
  deleteActiveAgentPermanently: vi.fn(),
  archiveAgentSessions: vi.fn(),
  deleteWorkspace: vi.fn(),
  stopLocalRuntimeAgents: vi.fn().mockResolvedValue(undefined)
}
const claudeCodeTraceBridgeService = { isTraceModeEnabled: vi.fn() }
const agentWorkspaceStorageService = {
  registerWorkspace: vi.fn(),
  createEmptyWorkspace: vi.fn()
}
const agentJobsService = {
  createTask: vi.fn(),
  updateTask: vi.fn(),
  pauseTask: vi.fn(),
  resumeTask: vi.fn(),
  deleteTask: vi.fn(),
  runTask: vi.fn()
}

// WebContentsListener (constructed in the stream_open handler) wires once()/isDestroyed().
const fakeWebContents = { id: 1, once: vi.fn(), isDestroyed: () => false, send: vi.fn() }
const windowManager = { getWindow: vi.fn() }
const ipcApiService = { send: vi.fn() }
const localAgentInstallService = { onLocalAgentEnabled: vi.fn(), getVersion: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  mockSafeStorage.isEncryptionAvailable.mockReturnValue(true)
  mockSafeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  mockSafeStorage.encryptString.mockImplementation((text: string) => Buffer.from(`enc:${text}`, 'utf8'))
  mockSafeStorage.decryptString.mockImplementation((buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''))
  agentLifecycleService.stopLocalRuntimeAgents.mockResolvedValue(undefined)
  createAgent.mockImplementation(async (request: object) => ({ id: 'agent-1', ...request }))
  createBuiltinSkillSession.mockReturnValue({ id: 'skill-session', agentId: 'cherry-assistant' })
  createFeedbackSession.mockReturnValue({ id: 'feedback-session', agentId: 'cherry-support' })
  // The ownership gate's happy path: entries with the tool-output store's fixed attributes.
  fileEntryService.findById.mockReturnValue({
    origin: 'internal',
    cleanupPolicy: 'delete_when_unreferenced',
    ext: 'txt'
  })
  windowManager.getWindow.mockReturnValue({ webContents: fakeWebContents })
  appGetMock.mockImplementation((name: string) => {
    switch (name) {
      case 'AiService':
        return aiService
      case 'AiStreamManager':
        return aiStreamManager
      case 'ClaudeCodeWarmQueryManager':
        return claudeCodeWarmQueryManager
      case 'AgentSessionRuntimeService':
        return agentSessionRuntimeService
      case 'AgentLifecycleService':
        return agentLifecycleService
      case 'ClaudeCodeTraceBridgeService':
        return claudeCodeTraceBridgeService
      case 'AgentWorkspaceStorageService':
        return agentWorkspaceStorageService
      case 'AgentJobsService':
        return agentJobsService
      case 'WindowManager':
        return windowManager
      case 'FileManager':
        return fileManager
      case 'LocalAgentAuthService':
        return localAgentAuthService
      case 'LocalAgentInstallService':
        return localAgentInstallService
      case 'IpcApiService':
        return ipcApiService
      default:
        throw new Error(`Unexpected application.get(${name})`)
    }
  })
})

// AI handlers act on provider/model capabilities, not the caller's window, so they
// ignore IpcContext — pass a stable stub.
const ctx = { senderId: 'w1' }

afterEach(() => vi.restoreAllMocks())

describe('aiHandlers', () => {
  it('translates installation-directory rejection into a branchable IPC error with both paths', async () => {
    const workspacePath = AbsoluteFilePathSchema.parse('/opt/cherry/work')
    const installDirectory = '/opt/cherry'
    agentWorkspaceStorageService.registerWorkspace.mockImplementation(() => {
      throw new WorkspaceInstallDirectoryError(workspacePath, installDirectory)
    })
    const result = aiHandlers['ai.agent.workspace.register']({ path: workspacePath }, ctx)
    await expect(result).rejects.toBeInstanceOf(IpcError)
    await expect(result).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_WORKSPACE_INSTALL_DIRECTORY,
      message: expect.stringContaining(workspacePath),
      data: { workspacePath, installDirectory }
    })
  })

  it('translates installation-directory rejection from empty workspace creation into the same IPC error', async () => {
    const workspacePath = AbsoluteFilePathSchema.parse('/opt/cherry/work')
    const installDirectory = '/opt/cherry'
    agentWorkspaceStorageService.createEmptyWorkspace.mockRejectedValue(
      new WorkspaceInstallDirectoryError(workspacePath, installDirectory)
    )
    const result = aiHandlers['ai.agent.workspace.create_empty'](
      { parentDir: AbsoluteFilePathSchema.parse('/opt/cherry'), name: 'work' },
      ctx
    )
    await expect(result).rejects.toBeInstanceOf(IpcError)
    await expect(result).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_WORKSPACE_INSTALL_DIRECTORY,
      message: expect.stringContaining(workspacePath),
      data: { workspacePath, installDirectory }
    })
  })

  it('preserves unrelated workspace registration failures', async () => {
    const error = new Error('Workspace storage is in use')
    agentWorkspaceStorageService.registerWorkspace.mockImplementation(() => {
      throw error
    })
    await expect(
      aiHandlers['ai.agent.workspace.register']({ path: AbsoluteFilePathSchema.parse('/projects/work') }, ctx)
    ).rejects.toBe(error)
  })

  it('forwards a native fork request with its target and cancellation identity', async () => {
    agentSessionRuntimeService.forkSession.mockResolvedValue('child')
    const targetEnvironment = {
      kind: 'provision' as const,
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'child' }
    }
    await expect(
      aiHandlers['ai.agent.session.fork'](
        {
          sourceSessionId: 'source',
          messageId: 'selected',
          targetEnvironment,
          operationId: 'operation'
        },
        ctx
      )
    ).resolves.toEqual({ sessionId: 'child' })
    expect(agentSessionRuntimeService.forkSession).toHaveBeenCalledWith(
      'source',
      'selected',
      targetEnvironment,
      'operation'
    )
  })

  it('forwards transition preview requests with sessionId and optional branchHeadId', async () => {
    const preview = {
      kind: 'delta' as const,
      fromAgent: { id: 'agent-a', name: 'Agent A', type: 'pi-durable' },
      toAgent: { id: 'agent-b', name: 'Agent B', type: 'pi-durable' },
      deltaMessageCount: 3
    }
    agentSessionRuntimeService.getTransitionPreview.mockResolvedValue(preview)
    await expect(
      aiHandlers['ai.agent.session.get_transition_preview']({ sessionId: 'session-1', branchHeadId: 'msg-2' }, ctx)
    ).resolves.toEqual(preview)
    expect(agentSessionRuntimeService.getTransitionPreview).toHaveBeenCalledWith('session-1', 'msg-2')
  })

  it.each([
    [new AgentSessionForkError('history_changed'), 'history_changed'],
    [new AgentSessionForkError('cancelled'), 'cancelled'],
    [new AgentSessionForkSourceError('source_missing'), 'source_missing'],
    [new AgentSessionForkSourceError('source_changed'), 'source_changed'],
    [new AgentSessionForkError('unrecognized SDK failure'), 'operation_failed'],
    [new Error('history_missing'), 'operation_failed']
  ])('serializes fork failures by domain type, not their message: %s', async (error, reason) => {
    agentSessionRuntimeService.forkSession.mockRejectedValue(error)
    const result = aiHandlers['ai.agent.session.fork'](
      {
        sourceSessionId: 'source',
        messageId: 'selected'
      },
      ctx
    )
    await expect(result).rejects.toBeInstanceOf(IpcError)
    await expect(result).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED,
      data: { reason }
    })
  })

  it('delegates mixed-effect Session deletion to the delivery owner', async () => {
    agentLifecycleService.archiveSessions.mockResolvedValue({
      deletedIds: ['session-1'],
      deferredWorkspacePaths: ['/data/feature.agents.system_workspaces/session-1']
    })

    await expect(aiHandlers['ai.agent.session.delete']({ sessionIds: ['session-1'] }, ctx)).resolves.toEqual({
      deletedIds: ['session-1']
    })
    expect(agentLifecycleService.archiveSessions).toHaveBeenCalledWith(['session-1'])
  })

  it('projects internal cleanup details out of permanent Session deletion', async () => {
    agentLifecycleService.deleteActiveSessionsPermanently.mockResolvedValue({
      deletedIds: ['session-1'],
      deferredWorkspacePaths: ['/data/feature.agents.system_workspaces/session-1']
    })

    await expect(
      aiHandlers['ai.agent.session.delete_permanently']({ sessionIds: ['session-1'] }, ctx)
    ).resolves.toEqual({ deletedIds: ['session-1'] })
    expect(agentLifecycleService.deleteActiveSessionsPermanently).toHaveBeenCalledWith(['session-1'])
  })

  it('delegates Session restoration to the delivery owner', async () => {
    const restored = { id: 'session-1' }
    agentLifecycleService.restoreSession.mockResolvedValue(restored)

    await expect(aiHandlers['ai.agent.session.restore']({ sessionId: 'session-1' }, ctx)).resolves.toBe(restored)
    expect(agentLifecycleService.restoreSession).toHaveBeenCalledWith('session-1')
  })

  it('reassigns a Session agent through the lifecycle service', async () => {
    const reassigned = { id: 'session-1', agentId: 'agent-2' }
    agentLifecycleService.reassignSession.mockResolvedValue(reassigned)

    await expect(
      aiHandlers['ai.agent.session.reassign']({ sessionId: 'session-1', agentId: 'agent-2' }, ctx)
    ).resolves.toBe(reassigned)
    expect(agentLifecycleService.reassignSession).toHaveBeenCalledWith('session-1', { agentId: 'agent-2' })
  })

  it.each([
    [
      'a busy Session',
      DataApiErrorFactory.resourceLocked('Agent session', 'session-1', 'unsettled work'),
      aiErrorCodes.AI_AGENT_SESSION_REASSIGN_REJECTED
    ],
    [
      'a disabled local target Agent',
      DataApiErrorFactory.invalidOperation('change agent', 'Local agent is disabled'),
      aiErrorCodes.AI_AGENT_SESSION_REASSIGN_REJECTED
    ],
    ['a missing target Agent', DataApiErrorFactory.notFound('Agent', 'agent-2'), aiErrorCodes.AI_AGENT_NOT_FOUND],
    ['a missing Session', DataApiErrorFactory.notFound('Session', 'session-1'), aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND]
  ])('keeps reassignment of %s an expected, branchable rejection', async (_case, error, code) => {
    agentLifecycleService.reassignSession.mockRejectedValue(error)

    await expect(
      aiHandlers['ai.agent.session.reassign']({ sessionId: 'session-1', agentId: 'agent-2' }, ctx)
    ).rejects.toMatchObject({ code, message: error.message })
  })

  it('preserves a branchable error when Session restoration loses the lifecycle race', async () => {
    agentLifecycleService.restoreSession.mockRejectedValue(DataApiErrorFactory.notFound('Session', 'session-1'))

    await expect(aiHandlers['ai.agent.session.restore']({ sessionId: 'session-1' }, ctx)).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND
    })
  })

  it('projects strict output fields on Agent deletion routes', async () => {
    agentLifecycleService.archiveAgent.mockResolvedValue({
      deleted: true,
      deletedSessionIds: ['session-1'],
      deferredWorkspacePaths: ['/data/feature.agents.system_workspaces/session-1']
    })

    await expect(aiHandlers['ai.agent.delete']({ agentId: 'agent-1', deleteSessions: true }, ctx)).resolves.toEqual({
      deleted: true,
      deletedSessionIds: ['session-1']
    })
    expect(agentLifecycleService.archiveAgent).toHaveBeenCalledWith('agent-1', { archiveSessions: true })

    agentLifecycleService.deleteActiveAgentPermanently.mockResolvedValue({
      deleted: true,
      deletedSessionIds: ['session-1'],
      deferredWorkspacePaths: ['/data/feature.agents.system_workspaces/session-1']
    })
    await expect(
      aiHandlers['ai.agent.delete_permanently']({ agentId: 'agent-1', deleteSessions: true }, ctx)
    ).resolves.toEqual({
      deleted: true,
      deletedSessionIds: ['session-1']
    })
    expect(agentLifecycleService.deleteActiveAgentPermanently).toHaveBeenCalledWith('agent-1', true)
  })

  it('delegates mixed-effect Agent Session deletion to the delivery owner', async () => {
    agentLifecycleService.archiveAgentSessions.mockResolvedValue({ deletedIds: ['session-1'] })

    await expect(aiHandlers['ai.agent.sessions.delete']({ agentId: 'agent-1' }, ctx)).resolves.toEqual({
      deletedIds: ['session-1']
    })
    expect(agentLifecycleService.archiveAgentSessions).toHaveBeenCalledWith('agent-1')
  })

  it('delegates mixed-effect workspace deletion to the delivery owner', async () => {
    agentLifecycleService.deleteWorkspace.mockResolvedValue({ deletedIds: ['session-1'] })

    await expect(aiHandlers['ai.agent.workspace.delete']({ workspaceId: 'workspace-1' }, ctx)).resolves.toEqual({
      deletedIds: ['session-1']
    })
    expect(agentLifecycleService.deleteWorkspace).toHaveBeenCalledWith('workspace-1')
  })

  it('reports a missing workspace as a branchable Assistant-session error', async () => {
    createBuiltinAssistantSession.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Workspace', 'gone')
    })

    await expect(
      aiHandlers['ai.agent.assistant_session.create']({ workspace: { type: 'user', workspaceId: 'gone' } }, ctx)
    ).rejects.toMatchObject({ code: aiErrorCodes.AI_AGENT_WORKSPACE_NOT_FOUND })
  })

  it.each([
    ['ai.agent.feedback_session.create', undefined, createFeedbackSession],
    ['ai.agent.assistant_session.create', {}, createBuiltinAssistantSession],
    ['ai.agent.skill_session.create', { skillId: 'skill-1' }, createBuiltinSkillSession]
  ] as const)('reports a missing Cherry Assistant from %s as a branchable error', async (route, input, command) => {
    command.mockImplementationOnce(() => {
      throw new BuiltinAssistantMissingError()
    })

    const error = await (aiHandlers[route] as (input: unknown, context: typeof ctx) => Promise<unknown>)(
      input,
      ctx
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toMatchObject({ code: aiErrorCodes.AI_AGENT_ASSISTANT_MISSING })
  })

  it('reports a refused restore of a built-in Agent as a branchable error', async () => {
    agentLifecycleService.restoreAgent.mockRejectedValueOnce(new BuiltinAgentAlreadyActiveError('already active'))

    await expect(aiHandlers['ai.agent.restore']({ agentId: 'archived' }, ctx)).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_BUILTIN_ALREADY_ACTIVE
    })
  })

  it('delegates Skill-session creation with the selected Skill and returns its id', async () => {
    const result = await aiHandlers['ai.agent.skill_session.create']({ skillId: 'skill-1' }, ctx)

    expect(createBuiltinSkillSession).toHaveBeenCalledExactlyOnceWith('skill-1')
    expect(result).toEqual({ sessionId: 'skill-session' })
  })

  it('generate_text forwards the request and returns the AiService result', async () => {
    const request = { uniqueModelId: 'openai::gpt-4o', system: 'sys', prompt: 'hi' } as const
    const out = { text: 'hello', usage: { inputTokens: 1, outputTokens: 2 } }
    aiService.generateText.mockResolvedValue(out)

    const result = await aiHandlers['ai.text.generate'](request, ctx)

    expect(aiService.generateText).toHaveBeenCalledWith({
      ...request,
      conversation: { id: expect.stringMatching(/^one-shot:/) }
    })
    expect(result).toBe(out)
  })

  it('generate_text routes a requestId through runTextRequest without leaking it into the request', async () => {
    const out = { text: 'hello' }
    aiService.runTextRequest.mockResolvedValue(out)

    const result = await aiHandlers['ai.text.generate'](
      { requestId: 'r1', uniqueModelId: 'openai::gpt-4o', prompt: 'hi' },
      ctx
    )

    expect(aiService.runTextRequest).toHaveBeenCalledWith('r1', {
      uniqueModelId: 'openai::gpt-4o',
      prompt: 'hi',
      conversation: { id: expect.stringMatching(/^one-shot:/) }
    })
    expect(aiService.generateText).not.toHaveBeenCalled()
    expect(result).toBe(out)
  })

  // Catches deltas lost on the way to the caller, or sent to another window, while a one-shot call streams.
  it('generate_text with streamDeltas pushes each delta to the calling window under its requestId', async () => {
    const out = { text: 'hello world' }
    aiService.runTextStreamRequest.mockImplementation(async (_id, _request, onTextDelta: (delta: string) => void) => {
      onTextDelta('hello ')
      onTextDelta('world')
      return out
    })

    const result = await aiHandlers['ai.text.generate'](
      { requestId: 'r1', streamDeltas: true, uniqueModelId: 'openai::gpt-4o', prompt: 'hi' },
      ctx
    )

    expect(result).toBe(out)
    expect(ipcApiService.send.mock.calls).toEqual([
      ['w1', 'ai.text.delta', { requestId: 'r1', delta: 'hello ' }],
      ['w1', 'ai.text.delta', { requestId: 'r1', delta: 'world' }]
    ])
    expect(aiService.runTextStreamRequest.mock.calls[0][1]).not.toHaveProperty('streamDeltas')
    expect(aiService.runTextRequest).not.toHaveBeenCalled()
  })

  it('generate_image unwraps { requestId, payload } into runImageRequest', async () => {
    const payload = {
      uniqueModelId: 'openai::img' as const,
      prompt: 'a fox',
      paramValues: {},
      cleanupPolicy: 'delete_when_unreferenced' as const
    }
    const out = { files: [] }
    aiService.runImageRequest.mockResolvedValue(out)

    const result = await aiHandlers['ai.image.generate']({ requestId: 'r1', payload }, ctx)

    expect(aiService.runImageRequest).toHaveBeenCalledWith('r1', payload)
    expect(result).toBe(out)
  })

  it.each([504, 503])(
    'preserves the safe terminal status after real image SDK retries (terminal %s)',
    async (status) => {
      const secret = 'test-only-private-provider-detail'
      const onFetch = vi.fn(async () =>
        Response.json(
          { error: { message: 'Provider unavailable' }, trace: secret },
          { status, headers: { 'retry-after': '0', 'x-fixture-private': secret } }
        )
      )
      if (status === 503) {
        onFetch.mockResolvedValueOnce(
          Response.json(
            { error: { message: 'Gateway timeout' } },
            {
              status: 504,
              headers: { 'retry-after': '0' }
            }
          )
        )
      }
      aiService.runImageRequest.mockImplementationOnce(() =>
        aiCoreGenerateImage(
          'openai-compatible',
          {
            name: 'fixture',
            baseURL: 'https://image-fixture.invalid/v1',
            apiKey: 'fixture-only',
            fetch: onFetch
          },
          { model: 'test-image', prompt: secret, maxRetries: 2, onProviderCallStart: () => () => undefined }
        )
      )
      const outcome: unknown = await aiHandlers['ai.image.generate'](
        {
          requestId: 'image-timeout',
          payload: {
            uniqueModelId: 'fixture::test-image',
            prompt: secret,
            paramValues: {},
            cleanupPolicy: 'delete_when_unreferenced'
          }
        },
        ctx
      ).catch((error: unknown) => error)
      expect(onFetch).toHaveBeenCalledTimes(3)
      expect(outcome).toBeInstanceOf(IpcError)
      if (!(outcome instanceof IpcError)) throw new Error('Expected the AI IPC error envelope')
      const wire = JSON.stringify(outcome.toJSON())
      const envelope = JSON.parse(wire) as SerializedIpcError
      const detail = aiErrorDetail(IpcError.fromJSON(envelope))
      expect(detail).toMatchObject({
        name: 'AI_RetryError',
        reason: 'maxRetriesExceeded',
        lastError: { name: 'AI_APICallError', statusCode: status, responseBody: null, responseHeaders: null },
        errors: [{ statusCode: 504 }, { statusCode: status }, { statusCode: status }]
      })
      expect(wire).not.toContain(secret)
    }
  )

  it('abort_image delegates to AiService.abortRequest and resolves void', async () => {
    const result = await aiHandlers['ai.image.abort']({ requestId: 'r1' }, ctx)
    expect(aiService.abortRequest).toHaveBeenCalledWith('r1')
    expect(result).toBeUndefined()
  })

  it('abort_text delegates to AiService.abortRequest and resolves void', async () => {
    const result = await aiHandlers['ai.text.abort']({ requestId: 'r1' }, ctx)
    expect(aiService.abortRequest).toHaveBeenCalledWith('r1')
    expect(result).toBeUndefined()
  })

  // The point of the migration: a provider failure is re-thrown as an AI_REQUEST_FAILED
  // IpcError that carries the full SerializedError in `data`, so the renderer can read
  // detail Electron's invoke reject would otherwise drop.
  it('wraps a provider failure as an AI_REQUEST_FAILED IpcError carrying the serialized error', async () => {
    const failure = Object.assign(new Error('401 Unauthorized'), { statusCode: 401, responseBody: 'bad key' })
    aiService.generateText.mockRejectedValue(failure)

    const error = await aiHandlers['ai.text.generate']({ uniqueModelId: 'openai::gpt-4o', prompt: 'hi' }, ctx).catch(
      (e) => e
    )

    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_REQUEST_FAILED)
    expect(error.message).toBe('401 Unauthorized')
    // data is the SerializedError — provider detail survives the boundary.
    expect(error.data).toMatchObject({ message: '401 Unauthorized', statusCode: 401, responseBody: 'bad key' })
  })

  it('exposes only safe details from a direct APICallError', async () => {
    const providerError = new APICallError({
      message: 'Forbidden',
      url: 'https://api.example.com/chat?token=url-secret',
      requestBodyValues: { prompt: 'private user prompt' },
      statusCode: 403,
      responseHeaders: { 'set-cookie': 'session=header-secret' },
      responseBody: JSON.stringify({ error: { message: 'provider access denied' }, trace: 'response-secret' }),
      data: { apiKey: 'data-secret' },
      cause: new Error('Authorization: Bearer cause-secret'),
      isRetryable: false
    })
    aiService.checkModel.mockRejectedValue(providerError)

    const error = await aiHandlers['ai.provider.model.check']({ uniqueModelId: 'openai::gpt-4o' }, ctx).catch((e) => e)

    expect(error).toBeInstanceOf(IpcError)
    expect(error.message).toBe('provider access denied')
    expect(error.data).toEqual({
      name: 'AI_APICallError',
      message: 'provider access denied',
      providerErrorCategory: 'permission',
      stack: null,
      cause: null,
      url: '',
      requestBodyValues: null,
      statusCode: 403,
      responseHeaders: null,
      responseBody: null,
      isRetryable: false,
      data: null
    })
    expect(JSON.stringify(error)).not.toMatch(
      /url-secret|private user prompt|header-secret|response-secret|data-secret|cause-secret/
    )
  })

  it('normalizes a non-Error throw into an AI_REQUEST_FAILED IpcError', async () => {
    aiService.checkModel.mockRejectedValue('boom')

    const error = await aiHandlers['ai.provider.model.check']({ uniqueModelId: 'openai::gpt-4o' }, ctx).catch((e) => e)

    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_REQUEST_FAILED)
    expect(error.message).toBe('boom')
  })

  it('does not expose a RetryError wrapper payload through the AI IPC error', async () => {
    const terminalError = new Error('Rate limit reached')
    const privatePayload = '{"prompt":"private user prompt","trace":"internal trace"'
    const retryError = new RetryError({
      message: `Failed after 3 attempts. Last error: Provider failed: ${privatePayload}`,
      reason: 'maxRetriesExceeded',
      errors: [terminalError]
    })
    aiService.checkModel.mockRejectedValue(retryError)

    const error = await aiHandlers['ai.provider.model.check']({ uniqueModelId: 'openai::gpt-4o' }, ctx).catch((e) => e)

    expect(error).toBeInstanceOf(IpcError)
    expect(error.message).toBe('')
    expect(error.stack).not.toMatch(/private user prompt|internal trace/)
    expect(error.data).toMatchObject({
      message: '',
      stack: null,
      lastError: { message: 'Rate limit reached', stack: null }
    })
  })
})

describe('aiHandlers — streaming', () => {
  it('reports an unsupported edit checkpoint as an edit failure while preserving other fork failures', async () => {
    const input = {
      sessionId: 'session-1',
      target: { messageId: 'user-1', version: 'version-1' },
      userMessageParts: [{ type: 'text', text: 'Replacement' }]
    } as never

    aiStreamManager.dispatchCommand.mockRejectedValueOnce(new AgentSessionForkError('unsupported_checkpoint'))
    await expect(aiHandlers['ai.agent.session.edit_resend'](input, ctx)).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED,
      data: { reason: 'checkpoint_unsupported' }
    })

    aiStreamManager.dispatchCommand.mockRejectedValueOnce(new AgentSessionForkError('workspace_changed'))
    await expect(aiHandlers['ai.agent.session.edit_resend'](input, ctx)).rejects.toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED,
      data: { reason: 'workspace_changed' }
    })
  })

  it.each([
    {
      route: 'ai.stream.open',
      input: { trigger: 'submit-message', topicId: 't', userMessageParts: [] },
      command: { trigger: 'submit-message', topicId: 't', userMessageParts: [] }
    },
    {
      route: 'ai.agent.session.edit_resend',
      input: {
        sessionId: 'session-1',
        target: { messageId: 'user-1', version: 'version-1' },
        userMessageParts: [{ type: 'text', text: 'Replacement' }]
      },
      command: {
        trigger: 'edit-agent-message',
        topicId: 'agent-session:session-1',
        editTarget: { messageId: 'user-1', version: 'version-1' },
        userMessageParts: [{ type: 'text', text: 'Replacement' }]
      }
    }
  ] as const)('$route binds interaction requests to the managed sender window', async ({ route, input, command }) => {
    aiStreamManager.dispatchCommand.mockResolvedValue({ mode: 'started' })

    const result = await aiHandlers[route](input as never, { senderId: 'w1' })

    expect(aiStreamManager.dispatchCommand.mock.calls.map(([request]) => request)).toEqual([
      { ...command, interactionWindowId: 'w1' }
    ])
    expect(result).toEqual({ mode: 'started' })
  })

  it.each(['ai.stream.open', 'ai.agent.session.edit_resend'] as const)(
    '%s rejects input from an unmanaged sender window',
    async (route) => {
      windowManager.getWindow.mockReturnValue(undefined)
      await expect(
        aiHandlers[route]({ topicId: 't', sessionId: 'session-1' } as never, { senderId: null })
      ).rejects.toThrow('requires a managed window')
      expect(aiStreamManager.dispatchCommand).not.toHaveBeenCalled()
    }
  )

  it('stream_open exposes a branchable admission reason without leaking a hardcoded message', async () => {
    aiStreamManager.dispatchCommand.mockRejectedValue(
      new AiStreamAdmissionError(aiStreamAdmissionReasons.MODEL_ALREADY_IN_LIVE_GROUP)
    )

    const error = await aiHandlers['ai.stream.open'](
      { trigger: 'regenerate-message', topicId: 't', parentAnchorId: 'u1' } as never,
      { senderId: 'w1' }
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toMatchObject({
      code: aiErrorCodes.AI_STREAM_ADMISSION_REJECTED,
      data: { reason: aiStreamAdmissionReasons.MODEL_ALREADY_IN_LIVE_GROUP }
    })
  })

  it('stream_attach delegates to AiStreamManager.attach and returns its response', async () => {
    aiStreamManager.attach.mockReturnValue({ status: 'not-found' })

    const result = await aiHandlers['ai.stream.attach']({ topicId: 't' }, { senderId: 'w1' })

    expect(aiStreamManager.attach).toHaveBeenCalledWith(fakeWebContents, { topicId: 't' })
    expect(result).toEqual({ status: 'not-found' })
  })

  it('stream_attach throws when the sender is not a managed window', async () => {
    windowManager.getWindow.mockReturnValue(undefined)
    await expect(aiHandlers['ai.stream.attach']({ topicId: 't' }, { senderId: null })).rejects.toThrow(
      'requires a managed window'
    )
    expect(aiStreamManager.attach).not.toHaveBeenCalled()
  })

  it('stream_detach delegates when the sender window exists', async () => {
    await aiHandlers['ai.stream.detach']({ topicId: 't' }, { senderId: 'w1' })
    expect(aiStreamManager.detach).toHaveBeenCalledWith(fakeWebContents, { topicId: 't' })
  })

  it('stream_detach is a no-op when the sender window is gone', async () => {
    windowManager.getWindow.mockReturnValue(undefined)
    await aiHandlers['ai.stream.detach']({ topicId: 't' }, { senderId: 'w1' })
    expect(aiStreamManager.detach).not.toHaveBeenCalled()
  })

  it('stream_abort resolves only after the topic has drained without resolving a WebContents', async () => {
    let finishDrain!: () => void
    aiStreamManager.abortAndDrain.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishDrain = resolve
      })
    )

    const aborting = aiHandlers['ai.stream.abort']({ topicId: 't' }, { senderId: null })
    let settled = false
    void aborting.then(() => {
      settled = true
    })
    await Promise.resolve()

    expect(settled).toBe(false)
    expect(aiStreamManager.abortAndDrain).toHaveBeenCalledWith('t', 'user-requested')
    expect(windowManager.getWindow).not.toHaveBeenCalled()

    finishDrain()
    await expect(aborting).resolves.toBeUndefined()
  })

  it('get_tool_result prefers the active stream over the persisted copy', async () => {
    const output = { content: 'large live output' }
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: true, output })

    const result = await aiHandlers['ai.tool.get_result'](
      { topicId: 'agent-session:session-1', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )

    expect(aiStreamManager.getDeferredToolOutput).toHaveBeenCalledWith(
      'agent-session:session-1',
      'call-1',
      'assistant-1'
    )
    expect(agentSessionMessageService.getSessionMessage).not.toHaveBeenCalled()
    expect(result).toEqual({ status: 'ready', purpose: 'full', output })
  })

  it('get_tool_result falls back to the stored agent-session message', async () => {
    const output = { content: 'large stored output' }
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    agentSessionMessageService.getSessionToolOutput.mockImplementation((sessionId, messageId, toolCallId) =>
      sessionId === 'session-1' && messageId === 'assistant-1' && toolCallId === 'call-1'
        ? { found: true, output }
        : { found: false }
    )

    const result = await aiHandlers['ai.tool.get_result'](
      { topicId: 'agent-session:session-1', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )

    expect(result).toEqual({ status: 'ready', purpose: 'full', output })
  })

  it('get_tool_result resolves an ordinary chat topic through the message table', async () => {
    const output = { content: 'large chat output' }
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({ topicId: 'topic-42', data: { parts: [toolPart('call-1', output)] } })

    const result = await aiHandlers['ai.tool.get_result'](
      { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )

    expect(messageService.getById).toHaveBeenCalledWith('assistant-1')
    expect(result).toEqual({ status: 'ready', purpose: 'full', output })
  })

  it('get_tool_result reports a miss instead of throwing when nothing holds the output', async () => {
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockImplementation(() => {
      throw new Error('not found')
    })

    await expect(
      aiHandlers['ai.tool.get_result'](
        { topicId: 'topic-42', messageId: 'gone', toolCallId: 'call-1', purpose: 'full' },
        { senderId: null }
      )
    ).resolves.toEqual({ status: 'unavailable' })
  })

  const persistedEnvelope = {
    $persistedToolOutput: {
      fileEntryId: 'entry-1',
      vfsFilename: 'vfs_0123456789abcdef.txt',
      head: 'HEAD LINES',
      tail: 'TAIL LINES',
      totalChars: 200_000,
      totalLines: 5_000,
      shape: 'text' as const
    }
  }

  it('get_tool_result reconstructs a persisted envelope from the FileManager blob', async () => {
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({
      topicId: 'topic-42',
      data: { parts: [toolPart('call-1', persistedEnvelope)] }
    })
    fileManager.read.mockResolvedValue({ content: 'the full persisted text', mime: 'text/plain', version: null })

    const result = await aiHandlers['ai.tool.get_result'](
      { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )

    expect(fileManager.read).toHaveBeenCalledWith('entry-1', { encoding: 'text' })
    expect(result).toEqual({ status: 'ready', purpose: 'full', output: 'the full persisted text' })

    fileManager.read.mockRejectedValueOnce(new Error('missing blob'))
    await expect(
      aiHandlers['ai.tool.get_result'](
        { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full', allowExcerpt: false },
        { senderId: null }
      )
    ).rejects.toThrow('missing blob')
  })

  it('reads a bounded legacy blob range without hydrating the full output', async () => {
    const bytes = Buffer.from('汉😀'.repeat(100_000))
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({
      topicId: 'topic-42',
      data: { parts: [toolPart('call-1', persistedEnvelope)] }
    })
    fileEntryService.findById.mockReturnValue({
      id: 'entry-1',
      origin: 'internal',
      cleanupPolicy: 'delete_when_unreferenced',
      ext: 'txt',
      size: bytes.length
    })
    fileManager.readChunk.mockImplementation(async (_id, offset, length) => ({
      content: bytes.subarray(offset, offset + length)
    }))
    const result = await aiHandlers['ai.tool.get_result'](
      { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'text-range' },
      { senderId: null }
    )
    expect(result).toMatchObject({ status: 'ready', purpose: 'text-range', nextCursor: 262143 })
    if (result.status !== 'ready' || result.purpose !== 'text-range') throw Error('Expected a range')
    expect(result.text).toBe(bytes.subarray(0, 262143).toString('utf8'))
    expect(result.text).not.toContain('�')
    expect(fileManager.read).not.toHaveBeenCalled()
  })

  it('keeps legacy entity identities, inline values and blob boundaries across bounded pages', async () => {
    const bodies = new Map([
      ['entry-1', Buffer.from('first body ' + '汉😀'.repeat(60_000))],
      ['entry-2', Buffer.from('second body')]
    ])
    const skeleton = [
      { id: 'first-entity', content: 'first excerpt' },
      { id: 'second-entity', content: 'second excerpt' },
      { id: 'inline-entity', content: 'inline third body' }
    ]
    const blobRefs = [...bodies].map(([fileEntryId, bytes], index) => ({
      key: `/${index}/content`,
      fileEntryId,
      vfsFilename: `vfs_${index}.txt`,
      head: 'head',
      tail: 'tail',
      totalChars: bytes.toString('utf8').length,
      totalLines: 1
    }))
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({
      topicId: 'topic-42',
      data: { parts: [toolPart('call-1', { $persistedToolOutput: { shape: 'entities', skeleton, blobRefs } })] }
    })
    fileEntryService.findById.mockImplementation((id) => ({
      id,
      origin: 'internal',
      cleanupPolicy: 'delete_when_unreferenced',
      ext: 'txt',
      size: bodies.get(id)!.length
    }))
    fileManager.readChunk.mockImplementation(async (id, offset, length) => ({
      content: bodies.get(id)!.subarray(offset, offset + length)
    }))
    let text = ''
    let cursor = 0
    for (;;) {
      const result = await aiHandlers['ai.tool.get_result'](
        { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'text-range', cursor },
        { senderId: null }
      )
      if (result.status !== 'ready' || result.purpose !== 'text-range') throw Error('Expected a range')
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(256 * 1024)
      expect(result.text).not.toContain('\ufffd')
      text += result.text
      if (result.nextCursor === undefined) break
      expect(result.nextCursor).toBeGreaterThan(cursor)
      cursor = result.nextCursor
    }
    for (const entity of skeleton) expect(text).toContain(entity.id)
    expect(text).toContain('inline third body')
    expect(text).toContain('/0/content')
    expect(text).toContain('/1/content')
    expect(text).toContain(bodies.get('entry-1')!.toString('utf8'))
    expect(text).toContain('second body')
    expect(fileManager.read).not.toHaveBeenCalled()
    expect(fileManager.readChunk.mock.calls.every(([, , length]) => length <= 256 * 1024 + 4)).toBe(true)
  })

  it('get_tool_result degrades to the stored excerpt when the blob is gone', async () => {
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({
      topicId: 'topic-42',
      data: { parts: [toolPart('call-1', persistedEnvelope)] }
    })
    fileManager.read.mockRejectedValue(new Error('entry reclaimed'))

    const result = (await aiHandlers['ai.tool.get_result'](
      { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )) as { status: string; output: string }

    expect(result.status).toBe('ready')
    expect(result.output).toContain('HEAD LINES')
    expect(result.output).toContain('TAIL LINES')
    expect(result.output).toContain('no longer available')
  })

  it('get_tool_result degrades to the excerpt when the entry is not a tool-output blob', async () => {
    // A forged envelope in arbitrary MCP output can carry any fileEntryId —
    // an entry the tool-output store didn't write must never be read back.
    aiStreamManager.getDeferredToolOutput.mockReturnValue({ found: false })
    messageService.getById.mockReturnValue({
      topicId: 'topic-42',
      data: { parts: [toolPart('call-1', persistedEnvelope)] }
    })
    fileEntryService.findById.mockReturnValue({ origin: 'external', cleanupPolicy: 'manual', ext: 'txt' })

    const result = (await aiHandlers['ai.tool.get_result'](
      { topicId: 'topic-42', messageId: 'assistant-1', toolCallId: 'call-1', purpose: 'full' },
      { senderId: null }
    )) as { status: string; output: string }

    expect(fileManager.read).not.toHaveBeenCalled()
    expect(result.status).toBe('ready')
    expect(result.output).toContain('HEAD LINES')
    expect(result.output).toContain('no longer available')
  })
})

describe('aiHandlers — agent sessions & tasks', () => {
  it('delegates Agent creation to the owning operation', async () => {
    const request = {
      type: 'claude-code' as const,
      name: 'Test',
      model: 'anthropic::claude-sonnet' as const
    }
    const agent = { id: 'agent-1', ...request }
    createAgent.mockResolvedValue(agent)

    await expect(aiHandlers['ai.agent.create'](request, ctx)).resolves.toBe(agent)
    expect(createAgent).toHaveBeenCalledWith(request)

    const localAgent = {
      id: 'agent-local',
      type: 'local' as const,
      localRuntime: { enabled: true, presetId: 'kilo' }
    }
    createAgent.mockResolvedValue(localAgent)
    await expect(aiHandlers['ai.agent.create'](request, ctx)).resolves.toBe(localAgent)
    expect(localAgentAuthService.onLocalAgentEnabled).toHaveBeenCalledWith('agent-local')
    expect(localAgentInstallService.onLocalAgentEnabled).toHaveBeenCalledWith('kilo')
  })

  // Relative paths reported by a session's tools are resolved against that session's workspace,
  // and only main knows it — the renderer sends the path text verbatim.
  it('open_path resolves the raw path against the session workspace', async () => {
    agentSessionService.getById.mockReturnValue({ workspace: { path: '/home/alice/project' } })

    await aiHandlers['ai.agent.session.open_path']({ sessionId: 's1', path: 'assets/logo.png' }, ctx)

    expect(openRequestPath).toHaveBeenCalledExactlyOnceWith('assets/logo.png', '/home/alice/project', {
      channel: 'ai.agent.session.open_path'
    })
  })

  // A workspace row that is not an absolute path must not steer resolution; the caller's own
  // absolute path still opens, and a relative one fails rather than resolving against the cwd.
  it('open_path drops a workspace path that is not absolute', async () => {
    agentSessionService.getById.mockReturnValue({ workspace: { path: 'project' } })

    await aiHandlers['ai.agent.session.open_path']({ sessionId: 's1', path: '/opt/out.png' }, ctx)

    expect(openRequestPath).toHaveBeenCalledExactlyOnceWith('/opt/out.png', undefined, {
      channel: 'ai.agent.session.open_path'
    })
  })

  it('respond_tool_approval delegates to AiService with the resolved sender WebContents', async () => {
    aiService.respondToolApproval.mockResolvedValue({ ok: true })
    const payload = { approvalId: 'a1', approved: true }

    const result = await aiHandlers['ai.tool.respond_approval'](payload, { senderId: 'w1' })

    expect(aiService.respondToolApproval).toHaveBeenCalledWith(payload, fakeWebContents)
    expect(result).toEqual({ ok: true })
  })

  it('respond_tool_approval passes undefined WebContents when the sender is not a managed window', async () => {
    aiService.respondToolApproval.mockResolvedValue({ ok: false })
    const payload = { approvalId: 'a1', approved: false }

    await aiHandlers['ai.tool.respond_approval'](payload, { senderId: null })

    expect(aiService.respondToolApproval).toHaveBeenCalledWith(payload, undefined)
    expect(windowManager.getWindow).not.toHaveBeenCalled()
  })
})

describe('aiHandlers — local agent enable-time notifications', () => {
  it('notifies the installer when ai.local_runtimes.update enables a local runtime', async () => {
    agentProviderService.getRuntime.mockReturnValue({
      id: 'preset:kilo',
      runtimeId: 'preset:kilo',
      name: 'Kilo',
      enabled: false,
      presetId: 'kilo',
      providerId: 'prov-kilo',
      args: [],
      env: {}
    })
    agentProviderService.listBoundAgentIds.mockReturnValue(['agent-local'])
    const runtime = {
      id: 'preset:kilo',
      runtimeId: 'preset:kilo',
      name: 'Kilo',
      enabled: true,
      presetId: 'kilo' as const,
      providerId: 'prov-kilo',
      args: [],
      env: {}
    }
    agentService.updateLocalRuntime.mockReturnValue({
      runtime,
      affectedAgentIds: ['agent-local']
    })

    await expect(
      aiHandlers['ai.local_runtimes.update'](
        { runtimeId: 'preset:kilo', name: 'Kilo', settings: { enabled: true, presetId: 'kilo' } },
        ctx
      )
    ).resolves.toEqual({ runtime })

    expect(localAgentAuthService.onLocalAgentEnabled).toHaveBeenCalledWith('agent-local')
    expect(localAgentInstallService.onLocalAgentEnabled).toHaveBeenCalledExactlyOnceWith('kilo')
  })

  it('does not notify the installer when ai.local_runtimes.update keeps an already enabled local runtime enabled', async () => {
    agentProviderService.getRuntime.mockReturnValue({
      id: 'preset:kilo',
      runtimeId: 'preset:kilo',
      name: 'Kilo',
      enabled: true,
      presetId: 'kilo',
      providerId: 'prov-kilo',
      args: [],
      env: {}
    })
    agentProviderService.listBoundAgentIds.mockReturnValue(['agent-local'])
    const runtime = {
      id: 'preset:kilo',
      runtimeId: 'preset:kilo',
      name: 'Kilo',
      enabled: true,
      presetId: 'kilo' as const,
      providerId: 'prov-kilo',
      args: [],
      env: {}
    }
    agentService.updateLocalRuntime.mockReturnValue({
      runtime,
      affectedAgentIds: ['agent-local']
    })

    await aiHandlers['ai.local_runtimes.update'](
      { runtimeId: 'preset:kilo', name: 'Kilo', settings: { enabled: true, presetId: 'kilo' } },
      ctx
    )

    expect(localAgentAuthService.invalidateAgentSubscriptionUsage).toHaveBeenCalledWith('agent-local')
    expect(localAgentInstallService.onLocalAgentEnabled).not.toHaveBeenCalled()
  })

  it('creates an unconfigured runtime with protected API key credentials without leaking clearEnvironment', async () => {
    agentProviderService.getRuntimeByPresetId.mockReturnValue(undefined)
    agentProviderService.listBoundAgentIds.mockReturnValue([])
    const createdRuntime = {
      id: 'preset:cursor',
      runtimeId: 'preset:cursor',
      name: 'Cursor',
      enabled: true,
      presetId: 'cursor' as const,
      providerId: 'prov-cursor',
      args: [],
      env: {}
    }
    agentService.createLocalRuntime.mockReturnValue(createdRuntime)

    await expect(
      aiHandlers['ai.local_runtimes.create'](
        {
          name: 'Cursor',
          settings: {
            presetId: 'cursor',
            enabled: true,
            env: { CURSOR_API_KEY: 'sk-test-key', FOO: 'bar' }
          },
          createDefaultAgent: false
        },
        ctx
      )
    ).resolves.toEqual({ runtime: createdRuntime })

    const createArg = agentService.createLocalRuntime.mock.calls.at(-1)?.[0]
    expect(createArg).toMatchObject({
      name: 'Cursor',
      settings: {
        presetId: 'cursor',
        enabled: true,
        env: { FOO: 'bar' }
      }
    })
    expect(Object.hasOwn(createArg.settings, 'clearEnvironment')).toBe(false)
    expect(typeof createArg.settings.encryptedEnv).toBe('string')
  })

  it('interrupts active bound agent turns when disabling or deleting a local runtime', async () => {
    agentProviderService.getRuntime.mockReturnValue({
      id: 'preset:codex',
      runtimeId: 'preset:codex',
      name: 'Codex',
      enabled: true,
      presetId: 'codex',
      providerId: 'prov-codex',
      args: [],
      env: {}
    })
    const disabledRuntime = {
      id: 'preset:codex',
      runtimeId: 'preset:codex',
      name: 'Codex',
      enabled: false,
      presetId: 'codex' as const,
      providerId: 'prov-codex',
      args: [],
      env: {}
    }
    agentService.updateLocalRuntime.mockReturnValue({
      runtime: disabledRuntime,
      affectedAgentIds: ['agent-1', 'agent-2']
    })

    await aiHandlers['ai.local_runtimes.update']({ runtimeId: 'preset:codex', settings: { enabled: false } }, ctx)
    expect(agentLifecycleService.stopLocalRuntimeAgents).toHaveBeenCalledWith(['agent-1', 'agent-2'])

    agentLifecycleService.stopLocalRuntimeAgents.mockClear()
    agentProviderService.getRuntime.mockReturnValue({
      id: 'custom-rt',
      runtimeId: 'custom-rt',
      name: 'Custom ACP',
      enabled: true,
      executableOverride: '/bin/acp',
      providerId: 'prov-custom',
      args: [],
      env: {}
    })
    agentService.deleteLocalRuntime.mockReturnValue({
      deleted: true,
      softDeleted: true,
      affectedAgentIds: ['agent-custom'],
      taskScheduleIds: []
    })

    await aiHandlers['ai.local_runtimes.delete']({ runtimeId: 'custom-rt' }, ctx)
    expect(agentLifecycleService.stopLocalRuntimeAgents).toHaveBeenCalledWith(['agent-custom'])
  })

  it('notifies the installer when creating an enabled local agent and skips disabled ones', async () => {
    const request = {
      type: 'local' as const,
      name: 'Kilo',
      model: null,
      localRuntime: { runtimeId: 'preset:kilo', enabled: true }
    }
    const created = {
      id: 'agent-local',
      type: 'local' as const,
      localRuntime: { runtimeId: 'preset:kilo', enabled: true, presetId: 'kilo' }
    }
    createAgent.mockResolvedValue(created)

    await expect(aiHandlers['ai.agent.create'](request, ctx)).resolves.toBe(created)
    expect(localAgentAuthService.onLocalAgentEnabled).toHaveBeenCalledWith('agent-local')
    expect(localAgentInstallService.onLocalAgentEnabled).toHaveBeenCalledExactlyOnceWith('kilo')

    localAgentInstallService.onLocalAgentEnabled.mockClear()
    createAgent.mockResolvedValue({
      id: 'agent-disabled',
      type: 'local' as const,
      localRuntime: { runtimeId: 'preset:kilo', enabled: false, presetId: 'kilo' }
    })

    await expect(aiHandlers['ai.agent.create'](request, ctx)).resolves.toMatchObject({ id: 'agent-disabled' })
    expect(localAgentAuthService.onLocalAgentDisabled).toHaveBeenCalledWith('agent-disabled')
    expect(localAgentInstallService.onLocalAgentEnabled).not.toHaveBeenCalled()
  })

  it('notifies the installer when restoring an enabled local agent and skips disabled ones', async () => {
    const restored = {
      id: 'agent-local',
      type: 'local' as const,
      localRuntime: { enabled: true, presetId: 'kilo' }
    }
    agentLifecycleService.restoreAgent.mockResolvedValue(restored)

    await expect(aiHandlers['ai.agent.restore']({ agentId: 'agent-local' }, ctx)).resolves.toBe(restored)
    expect(localAgentAuthService.onLocalAgentEnabled).toHaveBeenCalledWith('agent-local')
    expect(localAgentInstallService.onLocalAgentEnabled).toHaveBeenCalledExactlyOnceWith('kilo')

    localAgentInstallService.onLocalAgentEnabled.mockClear()
    agentLifecycleService.restoreAgent.mockResolvedValue({
      id: 'agent-disabled',
      type: 'local' as const,
      localRuntime: { enabled: false, presetId: 'kilo' }
    })

    await aiHandlers['ai.agent.restore']({ agentId: 'agent-disabled' }, ctx)
    expect(localAgentAuthService.invalidateAgentSubscriptionUsage).toHaveBeenCalledWith('agent-disabled')
    expect(localAgentInstallService.onLocalAgentEnabled).not.toHaveBeenCalled()
  })

  it('forwards the opt-in autoUpgrade flag on ai.local_agents.version while keeping default lookups read-only', async () => {
    const version = { current: '1.0.0', latest: '2.0.0', canUpgrade: true }
    localAgentInstallService.getVersion.mockResolvedValue(version)

    await expect(aiHandlers['ai.local_agents.version']({ presetId: 'kilo', latest: true }, ctx)).resolves.toBe(version)
    expect(localAgentInstallService.getVersion).toHaveBeenCalledWith('kilo', true, { autoUpgrade: undefined })

    await expect(
      aiHandlers['ai.local_agents.version']({ presetId: 'kilo', latest: true, autoUpgrade: true }, ctx)
    ).resolves.toBe(version)
    expect(localAgentInstallService.getVersion).toHaveBeenLastCalledWith('kilo', true, { autoUpgrade: true })
  })
})

describe('aiHandlers — Agent Session archive commands', () => {
  it.each([
    ['ai.agent.session.delete', { sessionIds: ['session-a'] }, 'archiveSessions'],
    ['ai.agent.sessions.delete', { agentId: 'agent-1' }, 'archiveAgentSessions'],
    ['ai.agent.delete', { agentId: 'agent-1', deleteSessions: true }, 'archiveAgent']
  ] as const)('maps busy errors from %s to a branchable IPC error', async (route, input, serviceMethod) => {
    agentLifecycleService[serviceMethod].mockRejectedValueOnce(new AgentSessionArchiveBusyError(['session-a']))

    const error = await (aiHandlers[route] as (input: never, context: typeof ctx) => Promise<unknown>)(
      input as never,
      ctx
    ).catch((caught) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_ARCHIVE_BUSY,
      data: { sessionIds: ['session-a'] }
    })
  })
})

describe('aiHandlers — agent task commands', () => {
  const taskEntity = { id: 'task-1', agentId: 'agent-1', name: 'daily', enabled: true } as never
  const form = {
    name: 'daily',
    prompt: 'do it',
    trigger: { kind: 'interval', ms: 60_000 },
    workspace: { type: 'system' }
  } as never

  it('create delegates once to AgentJobsService and returns the committed entity', async () => {
    agentJobsService.createTask.mockReturnValue(taskEntity)

    const result = await aiHandlers['ai.agent.task.create']({ agentId: 'agent-1', ...(form as object) } as never, ctx)

    expect(agentJobsService.createTask).toHaveBeenCalledTimes(1)
    expect(agentJobsService.createTask).toHaveBeenCalledWith('agent-1', form)
    expect(result).toBe(taskEntity)
  })

  // The four-segment trigger-invalid chain: JobManager's coded Error must be
  // translated to the AI-domain IpcError, or IpcError.from would flatten it to
  // INTERNAL and the renderer form could not branch.
  it('create translates JOB_SCHEDULE_TRIGGER_INVALID into AI_AGENT_TASK_TRIGGER_INVALID', async () => {
    const domainError = Object.assign(new Error('JOB_SCHEDULE_TRIGGER_INVALID: Invalid trigger: bad expr'), {
      code: 'JOB_SCHEDULE_TRIGGER_INVALID'
    })
    agentJobsService.createTask.mockImplementation(() => {
      throw domainError
    })

    const error = await aiHandlers['ai.agent.task.create'](
      { agentId: 'agent-1', ...(form as object) } as never,
      ctx
    ).catch((e) => e)

    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_AGENT_TASK_TRIGGER_INVALID)
  })

  it('update delegates and maps a null result to AI_AGENT_TASK_NOT_FOUND', async () => {
    agentJobsService.updateTask.mockReturnValueOnce(taskEntity)
    const patch = { name: 'renamed' }

    const result = await aiHandlers['ai.agent.task.update']({ agentId: 'agent-1', taskId: 'task-1', patch }, ctx)
    expect(agentJobsService.updateTask).toHaveBeenCalledWith('agent-1', 'task-1', patch)
    expect(result).toBe(taskEntity)

    agentJobsService.updateTask.mockReturnValueOnce(null)
    const error = await aiHandlers['ai.agent.task.update']({ agentId: 'agent-1', taskId: 'gone', patch }, ctx).catch(
      (e) => e
    )
    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_AGENT_TASK_NOT_FOUND)
  })

  it('update translates JOB_SCHEDULE_TRIGGER_INVALID and AgentTaskDomainError(TRIGGER_INVALID) into AI_AGENT_TASK_TRIGGER_INVALID', async () => {
    agentJobsService.updateTask.mockImplementationOnce(() => {
      throw Object.assign(new Error('bad tz'), { code: 'JOB_SCHEDULE_TRIGGER_INVALID' })
    })

    const legacyError = await aiHandlers['ai.agent.task.update'](
      { agentId: 'agent-1', taskId: 'task-1', patch: {} },
      ctx
    ).catch((e) => e)

    expect(legacyError).toBeInstanceOf(IpcError)
    expect(legacyError.code).toBe(aiErrorCodes.AI_AGENT_TASK_TRIGGER_INVALID)

    agentJobsService.updateTask.mockImplementationOnce(() => {
      throw new AgentTaskDomainError('TRIGGER_INVALID', 'Invalid trigger: bad cron')
    })

    const domainError = await aiHandlers['ai.agent.task.update'](
      { agentId: 'agent-1', taskId: 'task-1', patch: {} },
      ctx
    ).catch((e) => e)

    expect(domainError).toBeInstanceOf(IpcError)
    expect(domainError.code).toBe(aiErrorCodes.AI_AGENT_TASK_TRIGGER_INVALID)
  })

  it('pause / resume delegate and map null to AI_AGENT_TASK_NOT_FOUND', async () => {
    agentJobsService.pauseTask.mockResolvedValueOnce(taskEntity)
    expect(await aiHandlers['ai.agent.task.pause']({ agentId: 'agent-1', taskId: 'task-1' }, ctx)).toBe(taskEntity)
    expect(agentJobsService.pauseTask).toHaveBeenCalledWith('agent-1', 'task-1')

    agentJobsService.resumeTask.mockReturnValueOnce(null)
    const error = await aiHandlers['ai.agent.task.resume']({ agentId: 'agent-1', taskId: 'gone' }, ctx).catch((e) => e)
    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_AGENT_TASK_NOT_FOUND)
  })

  // Catches the handler dropping the choice to also delete the task's related conversations.
  it.each([undefined, false, true])('delete forwards deleteConversations %s and resolves void', async (choice) => {
    agentJobsService.deleteTask.mockResolvedValueOnce(true)
    const input = {
      agentId: 'agent-1',
      taskId: 'task-1',
      ...(choice === undefined ? {} : { deleteConversations: choice })
    }
    expect(await aiHandlers['ai.agent.task.delete'](input, ctx)).toBeUndefined()
    expect(agentJobsService.deleteTask).toHaveBeenCalledWith('agent-1', 'task-1', { deleteConversations: choice })
  })

  // Catches a conversation still replying surfacing as a generic failure instead of the archive-busy message.
  it('delete maps a conversation that blocks archiving to a branchable IPC error', async () => {
    agentJobsService.deleteTask.mockRejectedValueOnce(new AgentSessionArchiveBusyError(['session-a']))
    const error = await aiHandlers['ai.agent.task.delete'](
      { agentId: 'agent-1', taskId: 'task-1', deleteConversations: true },
      ctx
    ).catch((caught) => caught)
    expect(error).toMatchObject({
      code: aiErrorCodes.AI_AGENT_SESSION_ARCHIVE_BUSY,
      data: { sessionIds: ['session-a'] }
    })
  })

  it('delete maps false to AI_AGENT_TASK_NOT_FOUND', async () => {
    agentJobsService.deleteTask.mockResolvedValueOnce(false)
    const error = await aiHandlers['ai.agent.task.delete']({ agentId: 'agent-1', taskId: 'gone' }, ctx).catch((e) => e)
    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_AGENT_TASK_NOT_FOUND)
  })

  it('run delegates with the owning agent id and maps false to AI_AGENT_TASK_NOT_FOUND', async () => {
    agentJobsService.runTask.mockResolvedValueOnce(true)
    await aiHandlers['ai.agent.task.run']({ agentId: 'agent-1', taskId: 'task-1' }, ctx)
    expect(agentJobsService.runTask).toHaveBeenCalledWith('agent-1', 'task-1')

    agentJobsService.runTask.mockResolvedValueOnce(false)
    const error = await aiHandlers['ai.agent.task.run']({ agentId: 'agent-1', taskId: 'gone' }, ctx).catch((e) => e)
    expect(error).toBeInstanceOf(IpcError)
    expect(error.code).toBe(aiErrorCodes.AI_AGENT_TASK_NOT_FOUND)
  })
})

describe('aiHandlers — temporary topics', () => {
  it('releases a leased temporary topic on delete', async () => {
    const topic = await aiHandlers['ai.temporary_topic.create']({ name: 'Quick question' }, ctx)
    expect(temporaryChatService.hasTopic(topic.id)).toBe(true)

    await aiHandlers['ai.temporary_topic.delete']({ id: topic.id }, ctx)

    expect(temporaryChatService.hasTopic(topic.id)).toBe(false)
    await expect(aiHandlers['ai.temporary_topic.persist']({ id: topic.id }, ctx)).rejects.toThrow(/not found/i)
  })
})
